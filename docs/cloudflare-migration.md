# Moving CircuitSnips from Supabase to Cloudflare D1, R2 and WorkOS

This branch takes Supabase out of CircuitSnips completely. The data lives in
Cloudflare D1, files in R2, and WorkOS AuthKit handles sign-in. The API
worker talks to all three. The browser only ever talks to the worker.

## Architecture

```
browser ──► www.circuitsnips.com (one Worker: "circuitsnips")
              ├─ static assets: out/ (Next.js static export)   ← most requests, free
              └─ worker/index.ts (Hono), for /api/* and asset misses
                   ├─ D1  "circuitsnips"   (binding DB)
                   ├─ R2  "circuitsnips"          (binding SCHEMATICS_BUCKET, public via R2_PUBLIC_URL)
                   ├─ R2  "circuitsnips-sources"  (binding SOURCES_BUCKET, private, no public access)
                   └─ WorkOS User Management API (sign-in code exchange, user admin)
```

- **Pages.** Pages are static, built daily by `.github/workflows/deploy.yml`.
  - The build has no database. `scripts/snapshot-d1.mjs` first writes the
    public circuits to `.data/public-circuits.json`, plus their original
    uploads to `.data/sources/` so the circuit pages can show a parts list.
  - `generateStaticParams`, the circuit pages' metadata and the sitemap all
    read that snapshot.
  - Circuits created since the last build are served by the shell page
    `/circuit/_`, which loads them in the browser.
- **Data access.** Every read and write goes through the worker. The worker
  re-implements what Supabase did with RLS, RPCs and triggers:
  - Authorization rules: `worker/authz.ts`, `worker/auth.ts`.
  - Increment endpoints: `/view`, `/copy`.
  - SQLite triggers for counters, `updated_at`, `is_edited` and the FTS index.
- **Uploads.** The browser parses and validates the schematic, then sends the
  raw text plus what it detected (paper size, component/wire/net counts).
  - The worker only does cheap checks (`src/lib/schematic-check.ts`: size,
    balanced parens, header), so it stays well inside the Workers Free CPU
    budget.
  - It stores the original at `sources/<id>.kicad_sch` in the private
    bucket, and the KiCanvas-ready file at `schematics/<id>.kicad_sch`: in
    the public bucket for public circuits, in the private one otherwise.
  - Thumbnails arrive as PNG files in multipart form data. There is no
    base64 decoding in the worker.
- **Two buckets.** The public bucket `circuitsnips` (r2.dev) only ever holds
  thumbnails and the processed schematics of *public* circuits. The private
  bucket `circuitsnips-sources` holds every original upload plus the
  processed schematics of private and delisted circuits; the worker serves
  those only after the circuit's access check, and never edge-caches them.
  - `schematic_r2_url` is NULL unless the circuit is public.
  - Making a circuit private or delisted (owner edit or admin status change)
    moves `schematics/<id>.kicad_sch` from the public bucket to the private
    one and purges the edge-cached `/api/schematic/<slug>.kicad_sch`
    redirect. Making it public again moves it back (or rebuilds it from the
    source).
  - The Cache API purge only reaches the data centre that handled the
    change. Elsewhere a cached 302 may live on for up to its `max-age`, but it
    points at the deleted public object, so it reveals nothing. Objects
    cached by r2.dev itself can't be purged from the worker; they expire on
    their own.
- **Request limits.** JSON bodies are capped while streaming (64 KB by
  default; 3 MB for uploads, 12 MB for thumbnails, 32 MB for the admin batch
  import): oversized bodies get 413 whatever `Content-Length` says. Search
  queries are cut to 200 characters, cache keys are normalised (unknown
  parameters dropped, `limit` clamped), and searches that miss the edge cache
  are limited to 60 a minute per IP.
- **Supabase is gone.** No supabase-js, no `NEXT_PUBLIC_*` build variables,
  and no Supabase scripts are left.

## Schema (`migrations/0001_initial.sql`, `0002_revoke_sessions.sql`)

| Table | Notes |
|---|---|
| `profiles` | Same uuids as Supabase. Username is 3–30 characters of `[A-Za-z0-9_-]` and unique. |
| `users_auth` | Replaces `auth.users`. Columns: `workos_user_id` (unique), lowercased `email`, `email_verified`, `role` (`user`/`admin`). |
| `sessions` | Columns: `id_hash` (SHA-256 of the cookie token), `user_id`, `workos_session_id`, `expires_at`. Triggers in `migrations/0002_revoke_sessions.sql` delete a user's sessions when their `users_auth.role` changes or their `users_auth` row is deleted. |
| `circuits` | `status` is `public`, `private` or `delisted`; it replaces `is_public`. `tags` holds a JSON array. `paper_size` is the size used for the processed file. There is no `raw_sexpr` column (see R2 below). |
| `favorites`, `circuit_comments`, `comment_likes`, `circuit_flags`, `thumbnail_history`, `import_batches` | Ports of the Supabase tables. |
| `circuits_fts` | FTS5 over title, tags and description (`porter unicode61 remove_diacritics 2`), kept in step by triggers. Delisted circuits are not indexed. |

Timestamps are ISO-8601 UTC strings. Foreign keys are enforced: deleting a
profile cascades to its circuits, comments, favourites and sessions.

### Search

`worker/search.ts` ranks results the way `search_circuits_weighted` did:

1. Exact tag match.
2. Partial tag match.
3. Exact title match.
4. Title contains the query.
5. bm25, weighted tags 1.0 > title 0.4 > description 0.2.
6. `copy_count`.

Matches come from FTS (stemmed, prefix) or a substring `LIKE`, so part
numbers such as `atsamd` still match. Only `status = 'public'` circuits are
ever returned.

### Delisting

Every circuit with `batch_import_id = '5c56aee0-154a-454d-a8c1-349a35fe21c4'`
and `created_at < 2025-11-01` becomes `status = 'delisted'` during the import.
That is 4,291 circuits, the original scraped batch. A delisted circuit:

- is excluded from search, lists, tags, stats, profiles, sitemap and the
  snapshot;
- returns **410 Gone** on `/circuit/<slug>`, `/api/circuits/by-slug/<slug>`
  and `/api/schematic/<slug>.kicad_sch`;
- can't be favourited, commented on or copied;
- has no processed schematic in the public bucket (see the runbook's
  `delete-delisted-schematics.ts` step for the circuits imported from
  Supabase).

Admins can change a circuit's status:

```
POST /api/admin/circuits/<id>/status   {"status": "public" | "private" | "delisted"}
```

Owners can't undo a delisting: the edit form's visibility toggle keeps
`delisted`.

## Auth flow (WorkOS AuthKit, server-side)

1. The browser goes to `/api/auth/login?returnTo=/path`. Add `&screen=sign-up`
   for the sign-up screen.
2. The worker sets `__Host-cs_auth_state` (a random state plus `returnTo`,
   10 minutes, HttpOnly) and redirects to
   `https://api.workos.com/user_management/authorize?provider=authkit&...`.
3. AuthKit's hosted UI handles everything: email and password, GitHub,
   Google, password resets and sign-up.
4. AuthKit redirects to `/api/auth/callback?code&state`. The worker then:
   1. checks `state` with a timing-safe comparison;
   2. exchanges the code with `POST /user_management/authenticate`, using the
      API key as the client secret;
   3. maps the WorkOS user to a profile (`worker/identity.ts`), in this order:
      - an existing `users_auth.workos_user_id`;
      - the WorkOS `external_id`, which imported users carry as their old
        Supabase uuid;
      - a verified email matching an unlinked `users_auth` row whose email is
        also verified;
      - otherwise a new profile. Its id is the `external_id` or a
        deterministic id derived from the WorkOS user id, and its username
        follows the old `ensure_profile` rules.
   4. deletes the session named by any session cookie the browser already
      sent, then creates a new session and redirects to `returnTo`
      (same-origin paths only).
   - New usernames never take a reserved name (`admin`, `api`, `support`,
     `importer`, anything starting with `circuitsnips`, and so on: see
     `RESERVED_USERNAMES` in `worker/identity.ts`), and a user can't rename
     themselves to one.
5. The session cookie is `__Host-cs_session`: 32 random bytes,
   `HttpOnly; Secure; SameSite=Lax; Path=/`, 30 days.
   - Only its SHA-256 is stored in D1.
   - It slides: `/api/me` extends it at most once a day.
   - Changing a user's role (`UPDATE users_auth SET role = ...`) signs them
     out everywhere. Deleting the account does too (the sessions cascade
     with the profile).
6. `GET /api/me` returns `{ user: { id, email, username, avatarUrl, isAdmin } | null }`.
   `isAdmin` comes from `users_auth.role`.
7. `POST /api/auth/logout` deletes the session row, clears the cookie and
   returns `{ redirectTo }`. That is WorkOS's logout URL, which ends the
   AuthKit session and comes back to `/`.
8. **CSRF.** POST, PUT, PATCH and DELETE are refused (403) when:
   - an `Origin` header is present and isn't this origin; or
   - there is no `Origin` but a session cookie is present.

   Scripts using `ADMIN_API_KEY` send neither, so they pass.
9. **Account deletion** (`DELETE /api/user/delete`) removes:
   - the profile and everything that cascades from it;
   - the R2 files;
   - the WorkOS user (looked up by `external_id` if no WorkOS id is stored).

### Settings

| Where | Name | Value |
|---|---|---|
| Worker secret | `WORKOS_API_KEY` | WorkOS production API key (`sk_live_...`) |
| Worker secret | `WORKOS_CLIENT_ID` | WorkOS production client id (`client_...`) |
| Worker secret | `ADMIN_API_KEY` | Long random string, for admin scripts (unchanged) |
| Worker secret | `BOT_USER_ID` | Profile id (uuid) of the importer bot that owns batch imports. Required for `/api/admin/batch-import` and `/api/admin/importer-circuits` (503 without it); the profile must exist. It is no longer looked up by username. |
| Worker secret (optional) | `GITHUB_DEPLOY_TOKEN` | Fine-grained token, *Actions: Read and write* (unchanged) |
| Worker var (optional) | `WORKOS_REDIRECT_URI` | Only if the callback isn't `<origin>/api/auth/callback` |
| Worker var | `R2_PUBLIC_URL` | Already in `wrangler.jsonc` |
| Worker binding | `SOURCES_BUCKET` | Private R2 bucket `circuitsnips-sources`, already in `wrangler.jsonc` |
| GitHub secret | `CLOUDFLARE_API_TOKEN` | Workers Scripts: Edit, D1: Read, Workers R2 Storage: Read (the snapshot reads sources from the private bucket), Workers Routes: Edit (zone) |
| GitHub secret | `CLOUDFLARE_ACCOUNT_ID` | Unchanged |

Settings to remove: the worker secrets `SUPABASE_ANON_KEY`,
`SUPABASE_SERVICE_ROLE_KEY` and `WORKOS_ISSUER`, and the GitHub
secrets/variables `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
`NEXT_PUBLIC_AUTH_PROVIDER`, `NEXT_PUBLIC_WORKOS_CLIENT_ID` and
`NEXT_PUBLIC_WORKOS_API_HOSTNAME`.

WorkOS dashboard (production environment):

- **Redirect URI:** `https://www.circuitsnips.com/api/auth/callback`. Make it
  the default. Add `http://localhost:8787/api/auth/callback` in the staging
  environment for `wrangler dev`.
- **Sign-out redirect (logout URI):** `https://www.circuitsnips.com/`.
- **Sign-in endpoint (app homepage / "initiate login" URL):**
  `https://www.circuitsnips.com/api/auth/login`.
- **Authentication methods.** Enable email + password, GitHub OAuth and
  Google OAuth. Use the same GitHub OAuth app credentials as Supabase if you
  want GitHub users' consent screens unchanged.
- **Email verification.** Leave it on. Imported users arrive already
  verified, so they aren't asked again.
- **The JWT template, custom claims and custom AuthKit domain from the
  earlier browser-side setup are no longer used.** The worker never reads
  access-token claims except `sid`.

## Data migration

Run these from a machine that has the export. Never commit the export.
Each script's header documents every option.

### 1. Export from Supabase

Export one JSON array per table into a directory:

| File | Notes |
|---|---|
| `profiles.json`, `circuits.json` | Required. `circuits.json` *without* `raw_sexpr`. |
| `circuits.raw_sexpr_kept.json` | `[{id, slug, raw_sexpr}]` for the sources to keep (71). |
| `favorites.json`, `circuit_comments.json`, `comment_likes.json` | |
| `circuit_flags.json`, `thumbnail_history.json`, `import_batches.json` | |
| `auth_users.json` | GoTrue admin user objects. For the WorkOS step they must include `encrypted_password` and `identities`. |

Every file except the first two is optional.

### 2. Generate the SQL

```
npm run migrate:generate -- --in <export dir> --out <out dir>
```

Optional flags:

- `--delist-batch <uuid>` and `--delist-before <ISO>` override the
  delisting rule (default: the batch above, before `2025-11-01T00:00:00Z`).
- `--max-statement-bytes 90000` and `--max-file-bytes 4000000` set the batch
  sizes.

It writes the following to `<out dir>`:

- **`001-profiles.sql` … `009-thumbnail-history.sql`.** Multi-row inserts,
  each statement under 90 KB, each file starting with
  `PRAGMA defer_foreign_keys = true`.
  - Parents come before children.
  - Inserts use `ON CONFLICT DO NOTHING`, so re-applying is a no-op. The
    import assumes an empty database.
- **`010-recompute-counters.sql`.** Rebuilds `favorite_count`,
  `comment_count` and `likes_count`. The insert triggers would otherwise
  count them twice. `view_count` and `copy_count` are kept from the export.
- **`sources/<id>.kicad_sch`.** The kept sources, for non-delisted circuits
  only. `upload-sources.sh` puts them in the private bucket
  `circuitsnips-sources`.
- **`apply.sh` and `upload-sources.sh`.** Run them from the repo root.
  - They default to `--remote`.
  - `--local [--persist-to <dir>]` rehearses against local D1 instead.
- **`report.json`.** Check it before going further:
  - row counts per table;
  - public, private and delisted counts (expect 4,291 delisted);
  - `circuitsWithoutSource`: public or private circuits with no kept source,
    which can't be copied, downloaded or rebuilt;
  - `delistedIds` and `privateIds`: the circuits whose processed schematics
    must leave the public bucket (`delete-delisted-schematics.ts --report`).
    The generator already writes `schematic_r2_url` as NULL for them;
  - warnings (ids only).

What the generator does with each field:

| Supabase | D1 |
|---|---|
| `is_public` | `status` `public` or `private`; the delisting rule wins over it |
| tags | stored as JSON text |
| timestamps | ISO-8601 UTC |
| booleans | `0` or `1` |
| `raw_sexpr`, `file_path`, `search_vector` | dropped |
| `schematic_r2_url` | kept for public circuits, NULL otherwise |
| `users_auth.email_verified` | `email_confirmed_at` is set |
| `users_auth.role` | `app_metadata.role === 'admin'` |
| `paper_size` (circuits with a kept source) | `sheet_size`, else detected from the source |

### 3. Rehearse locally

```
npx wrangler d1 migrations apply circuitsnips --local --persist-to /tmp/rehearsal
<out dir>/apply.sh --local --persist-to /tmp/rehearsal
<out dir>/upload-sources.sh --local --persist-to /tmp/rehearsal
npx tsx scripts/migrate/delete-delisted-schematics.ts --local --persist-to /tmp/rehearsal   # dry run
node scripts/snapshot-d1.mjs --local --persist-to /tmp/rehearsal --sources
npm run build && npx wrangler dev --local --persist-to /tmp/rehearsal
```

### 4. Import users into WorkOS

```
WORKOS_API_KEY=... npm run migrate:workos -- --users <export dir>/auth_users.json            # dry run
WORKOS_API_KEY=... npm run migrate:workos -- --users <export dir>/auth_users.json --execute
```

For each user, it:

- skips the importer bot (`BOT_USER_ID`, any `--skip-id`, the profile named
  `circuitsnips-importer` in `profiles.json` next to the users file or
  `--profiles`, and users with no identities and no password hash);
- skips the user if a WorkOS user already has `external_id` = their Supabase
  id;
- if a WorkOS user has the same email but no `external_id`, sets ours on it,
  but only when the WorkOS user's `email_verified` and the Supabase
  `email_confirmed_at` are both set; otherwise, or if it has a different
  `external_id`, it reports a conflict and leaves it alone;
- otherwise creates the user with the email, `email_verified`,
  first and last name (from `user_metadata.full_name` or `name`) and
  `external_id`;
- adds `password_hash` with `password_hash_type: bcrypt` when the user has a
  `$2a$`, `$2b$` or `$2y$` hash.

GitHub-only users are created without a password. Signing in with GitHub in
AuthKit links them by their verified email. Users without an email are
skipped.

Running it:

- It is resumable: done ids go to `workos-import-state.json` next to the
  users file.
- It retries 429 and 5xx responses, honouring `Retry-After`.
- It only calls `/user_management/users` endpoints, so no invitation or
  verification emails go out.
- Logs show ids and masked emails, never keys or hashes.
- It exits 1 if anything failed. Re-run it until it doesn't.

### Seed catalogue

The curated seed parts are published with:

```
npm run seed:import -- --part <folder>|--all [--execute] [--preview <dir>] [--local [--persist-to <dir>]]
```

It needs the `circuitsnips-importer` profile, or a `SEED_OWNER` profile, to
exist. (Users can't take that name: it is reserved.) Originals go to the
private bucket (`R2_SOURCES_BUCKET_NAME`, default `circuitsnips-sources`);
processed schematics of non-public parts go there too.

I chose the wrangler CLI over an admin API endpoint, for two reasons. It
needs no new endpoint or bulk-upload path in the worker, which also keeps
large files out of the Free plan's CPU budget. And the same command works
against local D1/R2 for testing.

The importer behaves as follows:

- **Fixed ids.** Each folder maps to a fixed id (UUIDv5 in `SEED_NAMESPACE`),
  so re-runs create, update or leave alone.
- **Safe by default.** It is a dry run without `--execute`, and `--preview`
  needs no credentials.
- **Never moves.** The slug is never changed, and `batch_import_id` stays
  NULL.

It needs a logged-in wrangler, or `CLOUDFLARE_API_TOKEN` (D1: Edit, Workers
R2 Storage: Edit) plus `CLOUDFLARE_ACCOUNT_ID`. It uses `sharp`, which is installed with
Next.js.

## Cutover runbook

Before the day:

- [ ] Create the WorkOS production environment settings above, and set the
      worker secrets `WORKOS_API_KEY` and `WORKOS_CLIENT_ID` (they are unused
      until the new worker deploys).
- [ ] Create the private bucket, and do **not** enable r2.dev or a custom
      domain on it:

      ```
      npx wrangler r2 bucket create circuitsnips-sources
      ```

- [ ] Update the `CLOUDFLARE_API_TOKEN` permissions (add **D1: Read** and
      **Workers R2 Storage: Read**).
- [ ] Set the `BOT_USER_ID` worker secret to the importer profile's uuid.
- [ ] For the operator running the import: a token or wrangler login with
      D1: Edit and Workers R2 Storage: Edit (for `upload-sources.sh` and
      `delete-delisted-schematics.ts`).
- [ ] Rehearse the whole import against local D1 with a fresh export.

On the day:

1. **Freeze writes.** Put the old site in read-only mode. The simplest way is
   to revoke the anon role's insert/update grants, or pause the Supabase
   project after the export. Announce a short maintenance window.
2. **Export** the final data from Supabase (JSON files as above, plus
   `auth_users.json` with password hashes). Keep a full `pg_dump` too, for
   rollback.
3. **Generate the SQL** from the export (`generate-d1-import.ts`) and check
   `report.json`.
4. **Create the schema in production D1:**

   ```
   npx wrangler d1 migrations apply circuitsnips --remote
   ```

5. **Import the data:** `<out dir>/apply.sh`, then
   `<out dir>/upload-sources.sh` (into the private bucket). Both use
   `--remote` by default.
5a. **Take non-public schematics out of the public bucket.** Back up the
   bucket's `schematics/` first, then dry-run and execute. Delisted
   circuits' processed schematics are deleted; private circuits' are moved
   to `circuitsnips-sources`; `schematic_r2_url` is cleared on every
   non-public circuit.

   ```
   npx tsx scripts/migrate/delete-delisted-schematics.ts --report <out dir>/report.json --keys-out /tmp/delisted-keys.txt
   npx tsx scripts/migrate/delete-delisted-schematics.ts --report <out dir>/report.json --execute
   ```

   Without `--report` it reads the ids from D1. It exits 1 if anything
   failed; re-run it until it doesn't (a re-run skips what's already done).
   Thumbnails are left alone.
6. **Spot-check D1:**

   ```
   npx wrangler d1 execute circuitsnips --remote --command "SELECT status, count(*) FROM circuits GROUP BY status"
   ```

   You should see 4,291 rows with status `delisted`.
7. **Import users into WorkOS:** `npm run migrate:workos -- --users ... --execute`.
   Then re-run it: a second run must report everything as already done.
   Resolve any reported conflicts by hand in the WorkOS dashboard.
8. **Deploy:** run the Deploy workflow (or `npm run cf:deploy`). It snapshots
   D1, builds and deploys.
9. **Smoke-test production:**
   - [ ] the home page;
   - [ ] search;
   - [ ] a circuit page with copy and download;
   - [ ] sign-in with a migrated password user and a GitHub user;
   - [ ] upload;
   - [ ] a comment;
   - [ ] the admin page;
   - [ ] a delisted slug returns 410, and
         `<R2_PUBLIC_URL>/schematics/<its id>.kicad_sch` returns 404.
10. **Remove the old settings** (listed above). Keep the Supabase project
    paused, not deleted, for at least 30 days.

## Rollback

- **Before WorkOS users sign in.** Redeploy the last pre-migration commit
  (`bad14ed`) with `npx wrangler deploy` from that checkout, and unpause or
  re-enable writes on Supabase. Production D1 is not used by the old code, so
  it can stay as it is.
- **After users have written to D1.** Rolling back loses anything written
  since cutover, unless it is copied back by hand from D1. Export the new
  rows first:

  ```
  wrangler d1 execute ... --json --command "SELECT * FROM circuits WHERE created_at > '<cutover>'"
  ```

  Do the same for comments and the other tables.
- **WorkOS users are harmless to leave in place.** The old Supabase build
  never reads them.
- **Note:** `wrangler d1 export` does not support databases with FTS5
  virtual tables. To back up D1:
  - use D1 Time Travel: `npx wrangler d1 time-travel restore circuitsnips --timestamp <ISO>`, which restores in place to any minute in the
    last 30 days; or
  - export table by table with `wrangler d1 execute --json`.

## Local development

```
npm run db:migrate:local
npx wrangler d1 execute circuitsnips --local --file <your synthetic seed.sql>
node scripts/snapshot-d1.mjs --local      # optional: build circuit pages
npm run cf:preview                        # next build && wrangler dev (localhost:8787)
```

Sign-in needs a WorkOS staging environment with `WORKOS_CLIENT_ID` and
`WORKOS_API_KEY` in `.dev.vars`. Without them `/api/auth/login` answers 503
and the site works signed out.

## Decisions to confirm

Data model:

1. **`status` replaces `is_public`.** The API still returns `is_public`
   (`status === 'public'`) for the browser.
2. **Original uploads (`raw_sexpr`) live in R2 at `sources/<id>.kicad_sch`,
   not in D1.** D1 caps statements at 100 KB and rows are kept small.
   - They are in the private bucket `circuitsnips-sources`, which has no
     public access.
   - The worker only serves them through `/api/circuits/:id/source` after
     an access check.
3. **Only the 71 kept sources are migrated.** Non-delisted circuits without
   a source (listed in `report.json`) can still be viewed from their
   processed schematic in R2, but can't be copied or downloaded from the
   original.
4. **Delisting is keyed on `batch_import_id` plus `created_at < 2025-11-01`.**
   Delisted circuits return 410 rather than 404.
   - Admins can relist through `POST /api/admin/circuits/:id/status`. There
     is no button on the admin page for it yet.
   - Owners can't undo a delisting.
   - Kept sources of delisted circuits are not uploaded.
5. **Search weights follow the old database function (tags > title >
   description).** The brief said "title > tags"; I kept the existing
   behaviour.
6. **`global_stats` is gone.** Stats are computed on read (cheap counts over
   indexes), and "Sync stats" just recomputes.
7. **`circuit_copies` and `circuit_components` are not ported.** Neither
   was read by the app.
8. **Comments are limited to 1–10,000 characters**, as the client said. The
   old database CHECK allowed 5,000. Imported comments outside that range are
   skipped, along with their replies.
9. **Flag reasons and statuses use the union of the old schema's values and
   the code's.** Unknown imported values become `other` and `pending`.
10. **Imported usernames and slugs that break the schema rules are
    repaired**: characters are replaced and `-2` suffixes added. This can
    change a URL, and a warning names each one.

Behaviour:

11. **Editing or deleting a circuit (`PUT`/`DELETE /api/circuits/:id`) stays
    owner-only, as before.** Admins use the admin routes. The edit page still
    opens for admins, but saving someone else's circuit is refused.
12. **Restoring an old thumbnail version doesn't change
    `thumbnail_version`.** The next regeneration still gets a fresh number.
13. **Logout is `POST /api/auth/logout`, which returns
    `{ redirectTo: <WorkOS logout URL> }`**, so the AuthKit session ends too.
14. **Linking by email needs both sides verified.** That is the WorkOS
    user's email and the imported `users_auth` row (from
    `email_confirmed_at`). Unverified imported users get a new profile on
    first sign-in instead of being linked.
15. **The profile website field gets `https://` added to bare domains.**
    Other schemes are refused.
16. **The admin batch-import endpoint still parses schematics in the
    worker.** It is admin-only and rare. User uploads rely on the browser's
    parse (paper size and counts are trusted as display-only metadata).
17. **The deploy workflow doesn't apply D1 migrations.** They're applied by
    hand (`wrangler d1 migrations apply --remote`), so the token only needs
    D1: Read.
18. **The circuit pages' parts lists come from the snapshot's source
    download.** If a source is missing, the browser parses it instead.
19. **Only bcrypt hashes go to WorkOS.** Users with any other hash type must
    reset their password through AuthKit.
20. **WorkOS users are created with `email_verified` from Supabase.**
    `user_metadata` is ignored, apart from first and last name.
21. **The privacy, terms and about pages now name Cloudflare and WorkOS**
    instead of Supabase, Vercel and GitHub-only sign-in. The 2.3 "usage
    data" paragraph was rewritten because Vercel Analytics is gone. Please
    review the wording.
22. **Backups.** `wrangler d1 export` refuses databases with FTS5 tables, so
    use D1 Time Travel or per-table `d1 execute --json` exports.
23. **The rate limiter is still in-memory per isolate.** `GET /api/circuits`
    is exempt (edge-cached), like search.
