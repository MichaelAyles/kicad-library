/**
 * Create a WorkOS user for every Supabase auth user, keyed by external_id =
 * the Supabase user id (= the profile id), so the worker links each first
 * WorkOS sign-in to the existing profile (worker/identity.ts).
 *
 * Usage:
 *   npx tsx scripts/migrate/import-workos-users.ts --users <auth_users.json>
 *     [--state <file>] [--concurrency 4] [--profiles <profiles.json>]
 *     [--skip-id <uuid>] [--execute]
 *
 * The importer bot is skipped: BOT_USER_ID (env), --skip-id, and any profile
 * named circuitsnips-importer in profiles.json (default: next to the users
 * file). An existing WorkOS user with the same email is linked only if the
 * address is verified in both WorkOS and Supabase; otherwise it's reported
 * as a conflict for manual review.
 *
 * Dry run by default: nothing is written to WorkOS. With WORKOS_API_KEY set,
 * the dry run also looks users up (read-only) to report what already exists;
 * without it, it plans from the file alone. --execute needs WORKOS_API_KEY.
 *
 * <auth_users.json> is the GoTrue admin users export (id, email,
 * email_confirmed_at, user_metadata, app_metadata, and when exported from the
 * database also encrypted_password and identities). Users with a bcrypt
 * encrypted_password are created with it (password_hash_type bcrypt), so
 * their password keeps working. GitHub-only users get no password: signing in
 * with GitHub through AuthKit links to the user by verified email.
 *
 * Resumable and idempotent: completed users are recorded in the state file
 * (default: workos-import-state.json next to the users file) and skipped on
 * re-runs; users already in WorkOS (by external_id, or by email without an
 * external_id) are never created twice. No email is sent: only the users
 * endpoints are called. Output names Supabase ids and masked emails only.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createWorkosClient } from "../../worker/workos";
import {
  botUserIds,
  emptyState,
  importWorkosUsers,
  retryingFetch,
  type ImportState,
  type SupabaseAuthUser,
} from "./lib/workos-import";

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const USERS = option("--users") ?? fail("Pass --users <auth_users.json>");
// Bot accounts to skip: BOT_USER_ID, --skip-id <uuid>, and any profile named
// circuitsnips-importer in profiles.json next to the users file
const PROFILES = option("--profiles") ?? join(dirname(USERS), "profiles.json");
const EXECUTE = process.argv.includes("--execute");
const STATE = option("--state") ?? join(dirname(USERS), "workos-import-state.json");
const CONCURRENCY = Math.max(1, Math.min(8, Number(option("--concurrency") ?? 4) || 4));
const API_KEY = process.env.WORKOS_API_KEY?.trim() || null;

if (EXECUTE && !API_KEY) fail("--execute needs WORKOS_API_KEY in the environment");

const users = JSON.parse(readFileSync(USERS, "utf8")) as SupabaseAuthUser[];
if (!Array.isArray(users)) fail(`${USERS} is not a JSON array`);

const state: ImportState = existsSync(STATE)
  ? (JSON.parse(readFileSync(STATE, "utf8")) as ImportState)
  : emptyState();
if (state.version !== 1 || typeof state.users !== "object") fail(`${STATE} is not a state file`);

const profiles = existsSync(PROFILES)
  ? (JSON.parse(readFileSync(PROFILES, "utf8")) as { id?: unknown; username?: unknown }[])
  : null;
const skipIds = botUserIds(profiles, [process.env.BOT_USER_ID, option("--skip-id")]);

function saveState(s: ImportState) {
  // Write-then-rename so an interrupted run never leaves a torn file
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 2) + "\n");
  renameSync(`${STATE}.tmp`, STATE);
}

globalThis.fetch = retryingFetch(globalThis.fetch.bind(globalThis));
const client = API_KEY ? createWorkosClient(API_KEY) : null;

console.log(
  `${users.length} Supabase user(s) · ${EXECUTE ? "EXECUTE" : client ? "dry run (read-only lookups)" : "dry run (file only, no WORKOS_API_KEY)"}`,
);
console.log(`state: ${STATE}`);

importWorkosUsers({
  users,
  client,
  execute: EXECUTE,
  state,
  saveState: EXECUTE ? saveState : undefined,
  log: (line) => console.log(line),
  concurrency: CONCURRENCY,
  skipIds,
})
  .then((summary) => {
    console.log("\nSummary");
    for (const [outcome, n] of Object.entries(summary.counts)) {
      if (n) console.log(`  ${outcome.padEnd(12)} ${n}`);
    }
    console.log(`  already done (state file): ${summary.alreadyDone}`);
    console.log(`  with bcrypt password: ${summary.withPassword}; GitHub-only: ${summary.githubOnly}`);
    if (summary.conflicts.length) {
      console.log(`  conflicts (email used by a WorkOS user with another external_id): ${summary.conflicts.join(", ")}`);
    }
    if (summary.failed.length) console.log(`  failed (re-run to retry): ${summary.failed.join(", ")}`);
    if (!EXECUTE) console.log("\nDry run: nothing was written. Re-run with --execute.");
    if (summary.failed.length) process.exit(1);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "import failed");
    process.exit(1);
  });
