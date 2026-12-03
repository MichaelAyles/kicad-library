/**
 * Create WorkOS users for the Supabase auth users. Pure logic over a WorkOS
 * client (worker/workos.ts) so it can be tested with a mocked fetch; the CLI
 * is scripts/migrate/import-workos-users.ts.
 *
 * Per user, in order:
 *   1. a WorkOS user with external_id = the Supabase id exists -> done
 *   2. a WorkOS user with the same email exists:
 *        external_id empty, and the email verified on BOTH sides (WorkOS
 *        email_verified and Supabase email_confirmed_at) -> set it (link)
 *        external_id empty but either side unverified -> conflict, left
 *        alone for manual review (linking would hand the account to
 *        whoever registered that address)
 *        external_id different -> conflict, reported, left alone
 *   3. otherwise create it: external_id, email, email_verified, names, and the
 *      bcrypt password hash when Supabase had one. Users who only ever signed
 *      in with GitHub get no password; their GitHub sign-in through AuthKit
 *      links to this user by verified email.
 *
 * The importer bot account (BOT_USER_ID, a profile named
 * circuitsnips-importer, or a user with no sign-in identities and no
 * password) is skipped: it never signs in, so it gets no WorkOS account.
 *
 * Only users/ endpoints are called (no invitations, verification or magic
 * auth), so no email is ever sent. Logs carry Supabase ids and masked emails,
 * never API keys or password hashes.
 */

import { WorkosApiError, type WorkosClient, type WorkosUser } from "../../../worker/workos";

export interface SupabaseAuthUser {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
  confirmed_at?: string | null;
  user_metadata?: Record<string, unknown> | null;
  raw_user_meta_data?: Record<string, unknown> | null;
  encrypted_password?: string | null;
  identities?: { provider?: string }[] | null;
  app_metadata?: { provider?: string; providers?: string[] } | null;
}

export type Outcome =
  | "exists" // already in WorkOS with this external_id
  | "linked" // existing WorkOS user (same email) got this external_id
  | "created"
  | "would-link"
  | "would-create"
  | "conflict" // same email, different external_id
  | "skipped" // no email, the bot account, or an unreadable record
  | "failed";

export interface ImportState {
  version: 1;
  /** Supabase id -> completed outcome. Only exists/linked/created are kept. */
  users: Record<string, { outcome: "exists" | "linked" | "created"; workosUserId: string }>;
}

export function emptyState(): ImportState {
  return { version: 1, users: {} };
}

export interface ImportOptions {
  users: SupabaseAuthUser[];
  /** null in a dry run without an API key: plan from the file only. */
  client: WorkosClient | null;
  execute: boolean;
  state: ImportState;
  /** Called after every completed user (persist the state file). */
  saveState?: (state: ImportState) => void;
  log?: (line: string) => void;
  concurrency?: number;
  /** Supabase ids never to import (the importer bot: BOT_USER_ID, ...). */
  skipIds?: Iterable<string>;
}

export interface ImportSummary {
  counts: Record<Outcome, number>;
  /** Supabase ids, per outcome that needs a look. */
  conflicts: string[];
  failed: string[];
  skipped: string[];
  githubOnly: number;
  withPassword: number;
  alreadyDone: number;
}

const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export function isBcryptHash(value: unknown): value is string {
  return typeof value === "string" && BCRYPT.test(value);
}

/** a***@example.com: enough to recognise in a log, not to harvest. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

export function namesFor(user: SupabaseAuthUser): { first_name?: string; last_name?: string } {
  const meta = user.user_metadata ?? user.raw_user_meta_data ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const first = str(meta.first_name) ?? str(meta.given_name);
  const last = str(meta.last_name) ?? str(meta.family_name);
  if (first || last) return { first_name: first, last_name: last };
  const full = str(meta.full_name) ?? str(meta.name);
  if (!full) return {};
  const [head, ...rest] = full.split(/\s+/);
  return { first_name: head, last_name: rest.length ? rest.join(" ") : undefined };
}

function providers(user: SupabaseAuthUser): string[] {
  const list = new Set<string>();
  for (const i of user.identities ?? []) if (i?.provider) list.add(i.provider);
  for (const p of user.app_metadata?.providers ?? []) list.add(p);
  if (user.app_metadata?.provider) list.add(user.app_metadata.provider);
  return [...list];
}

/** The POST /user_management/users body for a Supabase user (no secrets logged). */
export function createBody(user: SupabaseAuthUser) {
  const email = String(user.email).trim().toLowerCase();
  return {
    email,
    email_verified: Boolean(user.email_confirmed_at ?? user.confirmed_at),
    external_id: user.id.toLowerCase(),
    ...namesFor(user),
    ...(isBcryptHash(user.encrypted_password)
      ? { password_hash: user.encrypted_password, password_hash_type: "bcrypt" as const }
      : {}),
  };
}

async function pool<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await run(item);
    }
  });
  await Promise.all(workers);
}

/** Username of the importer bot profile. */
export const BOT_USERNAME = "circuitsnips-importer";

/**
 * Ids of profiles that are bots (username circuitsnips-importer), from the
 * exported profiles.json, plus any given explicitly (BOT_USER_ID).
 */
export function botUserIds(
  profiles: { id?: unknown; username?: unknown }[] | null,
  extra: (string | undefined | null)[] = [],
): Set<string> {
  const ids = new Set<string>();
  for (const p of profiles ?? []) {
    if (typeof p?.id === "string" && p.username === BOT_USERNAME) ids.add(p.id.toLowerCase());
  }
  for (const id of extra) if (id?.trim()) ids.add(id.trim().toLowerCase());
  return ids;
}

/**
 * Why a user is not a person who signs in, or null. An explicit empty
 * identities list with no password means no way to sign in at all (an
 * account created through the admin API); a missing list (older exports)
 * says nothing.
 */
export function botReason(user: SupabaseAuthUser, skipIds: Set<string>): string | null {
  if (skipIds.has(user.id.toLowerCase())) return "importer bot account";
  const meta = user.user_metadata ?? user.raw_user_meta_data ?? {};
  if (meta.username === BOT_USERNAME || meta.user_name === BOT_USERNAME) {
    return "importer bot account";
  }
  if (
    Array.isArray(user.identities) &&
    user.identities.length === 0 &&
    !isBcryptHash(user.encrypted_password)
  ) {
    return "no sign-in identities or password";
  }
  return null;
}

export async function importWorkosUsers(options: ImportOptions): Promise<ImportSummary> {
  const { users, client, execute, state } = options;
  const skipIds = new Set([...(options.skipIds ?? [])].map((id) => id.toLowerCase()));
  const log = options.log ?? (() => {});
  if (execute && !client) throw new Error("--execute needs a WorkOS client");

  const summary: ImportSummary = {
    counts: {
      exists: 0,
      linked: 0,
      created: 0,
      "would-link": 0,
      "would-create": 0,
      conflict: 0,
      skipped: 0,
      failed: 0,
    },
    conflicts: [],
    failed: [],
    skipped: [],
    githubOnly: 0,
    withPassword: 0,
    alreadyDone: 0,
  };
  const record = (uid: string, outcome: Outcome, detail = "") => {
    summary.counts[outcome]++;
    if (outcome === "conflict") summary.conflicts.push(uid);
    if (outcome === "failed") summary.failed.push(uid);
    if (outcome === "skipped") summary.skipped.push(uid);
    log(`  ${outcome.padEnd(12)} ${uid}${detail ? `  ${detail}` : ""}`);
  };
  const done = (uid: string, outcome: "exists" | "linked" | "created", workos: WorkosUser) => {
    state.users[uid] = { outcome, workosUserId: workos.id };
    options.saveState?.(state);
    record(uid, outcome, workos.id);
  };

  await pool(users, options.concurrency ?? 4, async (user) => {
    const uid = typeof user?.id === "string" ? user.id.toLowerCase() : "";
    if (!uid) {
      record("?", "skipped", "no id");
      return;
    }
    if (state.users[uid]) {
      summary.alreadyDone++;
      return;
    }
    const bot = botReason({ ...user, id: uid }, skipIds);
    if (bot) {
      record(uid, "skipped", bot);
      return;
    }
    const email = typeof user.email === "string" ? user.email.trim().toLowerCase() : "";
    if (!email || !email.includes("@")) {
      record(uid, "skipped", "no email");
      return;
    }
    const hasPassword = isBcryptHash(user.encrypted_password);
    const githubOnly = !hasPassword && providers(user).includes("github");
    if (hasPassword) summary.withPassword++;
    if (githubOnly) summary.githubOnly++;
    const kind = hasPassword ? "password" : githubOnly ? "github-only, links by verified email" : "no password";
    if (user.encrypted_password && !hasPassword) {
      log(`  note         ${uid}  password hash is not bcrypt; created without a password`);
    }

    try {
      if (!client) {
        record(uid, "would-create", `${maskEmail(email)} (${kind}; not checked against WorkOS)`);
        return;
      }
      const byExternal = await client.getUserByExternalId(uid);
      if (byExternal) {
        done(uid, "exists", byExternal);
        return;
      }
      const byEmail = await client.findUserByEmail(email);
      if (byEmail) {
        if (byEmail.external_id && byEmail.external_id.toLowerCase() !== uid) {
          record(uid, "conflict", `${maskEmail(email)} belongs to ${byEmail.id} with another external_id`);
          return;
        }
        // Only link when both sides proved they own the address
        const supabaseVerified = Boolean(user.email_confirmed_at ?? user.confirmed_at);
        if (!byEmail.email_verified || !supabaseVerified) {
          record(
            uid,
            "conflict",
            `${maskEmail(email)} matches ${byEmail.id}, but the email is unverified ` +
              `(${byEmail.email_verified ? "" : "WorkOS"}${!byEmail.email_verified && !supabaseVerified ? " and " : ""}${supabaseVerified ? "" : "Supabase"}); not linked`,
          );
          return;
        }
        if (!execute) {
          record(uid, "would-link", `${maskEmail(email)} -> ${byEmail.id}`);
          return;
        }
        const updated = await client.updateUser(byEmail.id, { external_id: uid });
        done(uid, "linked", updated ?? byEmail);
        return;
      }
      if (!execute) {
        record(uid, "would-create", `${maskEmail(email)} (${kind})`);
        return;
      }
      try {
        const created = await client.createUser(createBody(user));
        if (!created) throw new WorkosApiError(502, "WorkOS create returned no user");
        done(uid, "created", created);
      } catch (error) {
        // A retried or concurrent create may have gone through: look again
        const existing =
          error instanceof WorkosApiError && error.status < 500
            ? await client.getUserByExternalId(uid)
            : null;
        if (existing) done(uid, "exists", existing);
        else throw error;
      }
    } catch (error) {
      const message =
        error instanceof WorkosApiError
          ? `HTTP ${error.status}${error.code ? ` ${error.code}` : ""}`
          : "unexpected error";
      record(uid, "failed", message);
    }
  });
  return summary;
}

/**
 * fetch with retries for WorkOS rate limits and transient errors: 429 is
 * always retried (the request was not processed), 5xx and network errors only
 * for GET/PUT/DELETE (a POST that failed with 5xx may have created the user;
 * the next run finds it by external_id). Honours Retry-After.
 */
export function retryingFetch(
  base: typeof fetch,
  { retries = 5, baseDelayMs = 500, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) } = {},
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const idempotent = method !== "POST";
    for (let attempt = 0; ; attempt++) {
      let response: Response | null = null;
      try {
        response = await base(input, init);
      } catch (error) {
        if (!idempotent || attempt >= retries) throw error;
      }
      const retryable =
        response === null ||
        response.status === 429 ||
        (idempotent && response.status >= 500);
      if (!retryable || attempt >= retries) return response!;
      const header = response?.headers.get("Retry-After");
      const seconds = header ? Number(header) : NaN;
      const delay = Number.isFinite(seconds)
        ? Math.min(seconds * 1000, 60_000)
        : baseDelayMs * 2 ** attempt;
      await sleep(delay);
    }
  }) as typeof fetch;
}
