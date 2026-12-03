/**
 * WorkOS user -> CircuitSnips profile, on every sign-in.
 *
 * In order:
 * 1. users_auth.workos_user_id: signed in before.
 * 2. The WorkOS user's external_id: users imported from Supabase carry their
 *    old Supabase uuid, which is their profile id.
 * 3. A verified email that matches a profile's verified email (users_auth),
 *    for imported users WorkOS doesn't know by external_id, e.g. GitHub-only
 *    accounts that WorkOS created on first OAuth sign-in.
 * 4. Otherwise a new profile (username as ensure_profile picked them).
 *
 * The link (workos_user_id, email) is stored in users_auth. Role is never
 * changed here: admins are set by the import or by hand in D1.
 */

import { isUniqueViolation, isUuid, nowIso } from "./db";
import { profileIdForWorkosUser, type WorkosUser } from "./workos";

const MAX_USERNAME = 30;

/**
 * Port of ensure_profile's username rules: the hint with characters outside
 * [A-Za-z0-9_-] removed, cut to 30; `user_<first 8 hex of id>` when fewer
 * than 3 characters remain.
 */
/** Names nobody may take (compared case-insensitively). */
const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "anonymous",
  "api",
  "bot",
  "deleted",
  "help",
  "importer",
  "me",
  "mod",
  "moderator",
  "null",
  "root",
  "settings",
  "staff",
  "support",
  "system",
  "undefined",
  "workos",
]);

/**
 * Whether a username is reserved for the site: the names above and anything
 * starting with "circuitsnips" (e.g. the importer bot, circuitsnips-importer).
 */
export function isReservedUsername(username: string): boolean {
  const name = username.toLowerCase();
  return RESERVED_USERNAMES.has(name) || name.startsWith("circuitsnips");
}

export function baseUsername(hint: string | null | undefined, id: string): string {
  const base = (hint ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, MAX_USERNAME);
  return base.length >= 3 ? base : `user_${id.replace(/-/g, "").slice(0, 8)}`;
}

/** Candidates in order: base, base_1..base_9, then base_<8 random hex>. */
export function usernameCandidate(base: string, attempt: number): string {
  const suffix =
    attempt === 0
      ? ""
      : attempt <= 9
        ? `_${attempt}`
        : `_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  return base.slice(0, MAX_USERNAME - suffix.length) + suffix;
}

/**
 * Create the profile for `id` with a free username, or return the existing
 * one unchanged. Concurrent sign-ups that pick the same name are retried.
 */
export async function ensureProfile(
  db: D1Database,
  id: string,
  usernameHint: string | null,
  avatarUrl: string | null,
): Promise<{ id: string; username: string }> {
  const existing = await db
    .prepare("SELECT id, username FROM profiles WHERE id = ?")
    .bind(id)
    .first<{ id: string; username: string }>();
  if (existing) return existing;

  let base = baseUsername(usernameHint, id);
  if (base.toLowerCase().startsWith("circuitsnips")) base = baseUsername(null, id);
  for (let attempt = 0; attempt < 30; attempt++) {
    const candidate = usernameCandidate(base, attempt);
    if (isReservedUsername(candidate)) continue;
    const taken = await db
      .prepare("SELECT 1 FROM profiles WHERE username = ?")
      .bind(candidate)
      .first();
    if (taken) continue;
    try {
      await db
        .prepare(
          "INSERT INTO profiles (id, username, avatar_url) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
        )
        .bind(id, candidate, avatarUrl)
        .run();
      const row = await db
        .prepare("SELECT id, username FROM profiles WHERE id = ?")
        .bind(id)
        .first<{ id: string; username: string }>();
      if (row) return row;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Username taken concurrently: try the next candidate
    }
  }
  throw new Error(`ensureProfile: no free username for ${id}`);
}

export interface LinkedProfile {
  profileId: string;
  isAdmin: boolean;
  /** How the profile was found (for logs and tests). */
  via: "workos_user_id" | "external_id" | "email" | "created";
}

async function profileExists(db: D1Database, id: string): Promise<boolean> {
  return !!(await db.prepare("SELECT 1 FROM profiles WHERE id = ?").bind(id).first());
}

/** Find or create the profile for a signed-in WorkOS user and record the link. */
export async function linkWorkosUser(
  db: D1Database,
  user: WorkosUser,
): Promise<LinkedProfile> {
  const email = user.email ? user.email.trim().toLowerCase() : null;
  const now = nowIso();

  const byWorkosId = await db
    .prepare("SELECT user_id, role FROM users_auth WHERE workos_user_id = ?")
    .bind(user.id)
    .first<{ user_id: string; role: string }>();

  let profileId: string | null = byWorkosId?.user_id ?? null;
  let via: LinkedProfile["via"] = "workos_user_id";

  if (!profileId && isUuid(user.external_id)) {
    const id = user.external_id.toLowerCase();
    if (await profileExists(db, id)) {
      profileId = id;
      via = "external_id";
    }
  }

  if (!profileId && email && user.email_verified) {
    // Only an unlinked profile whose own email was verified; if several
    // match (shouldn't happen), the oldest wins
    const byEmail = await db
      .prepare(
        `SELECT user_id FROM users_auth
         WHERE email = ? AND email_verified = 1 AND workos_user_id IS NULL
         ORDER BY created_at LIMIT 1`,
      )
      .bind(email)
      .first<{ user_id: string }>();
    if (byEmail) {
      profileId = byEmail.user_id;
      via = "email";
    }
  }

  if (!profileId) {
    // Deterministic id: a retried first sign-in lands on the same profile
    const id = isUuid(user.external_id)
      ? user.external_id.toLowerCase()
      : await profileIdForWorkosUser(user.id);
    const hint = email ? email.split("@")[0] : null;
    await ensureProfile(db, id, hint, user.profile_picture_url);
    profileId = id;
    via = "created";
  }

  // Record the link. A profile can only be linked to one WorkOS user: if this
  // one is already linked to a different WorkOS user, refuse rather than
  // move the link.
  const current = await db
    .prepare("SELECT workos_user_id, role FROM users_auth WHERE user_id = ?")
    .bind(profileId)
    .first<{ workos_user_id: string | null; role: string }>();
  if (current?.workos_user_id && current.workos_user_id !== user.id) {
    throw new Error("profile is linked to a different WorkOS user");
  }

  await db
    .prepare(
      `INSERT INTO users_auth (user_id, workos_user_id, email, email_verified, last_sign_in_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET
         workos_user_id = excluded.workos_user_id,
         email = excluded.email,
         email_verified = excluded.email_verified,
         last_sign_in_at = excluded.last_sign_in_at`,
    )
    .bind(profileId, user.id, email, user.email_verified ? 1 : 0, now)
    .run();

  return {
    profileId,
    isAdmin: (current?.role ?? byWorkosId?.role) === "admin",
    via,
  };
}
