<div align="center">
  <img src="assets/logo_transparent.png" alt="CircuitSnips Logo" width="200"/>
</div>

# CircuitSnips

**Thingiverse, but for KiCad subcircuits.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Live Site](https://img.shields.io/badge/Live-circuitsnips.com-blue)](https://circuitsnips.com)

## What is this?

CircuitSnips is a community-driven platform for sharing and discovering KiCad subcircuits. A place where engineers can share their proven circuit designs and help others avoid reinventing the wheel.

The comparison to Thingiverse is deliberate: this is for side projects and quick prototypes, not production designs. If you want to throw an ESP on a board with an AMS1117 and an MCP2515 for a weekend project, these circuits are a reasonable starting point. You should always check everything yourself, but if you're repeatedly throwing boards together with the same jellybean parts, why not have a library to pull from?

**Copy circuit in KiCad → Paste on CircuitSnips → Someone else searches → Copies to their project. That's it.**

### Copy Flow
![Copy Process Demo](docs/assets/copy.gif)

### Upload Flow
![Upload Process Demo](docs/assets/upload.gif)

## The Problem

As an electronics engineer, I found myself repeatedly designing the same common circuits - voltage regulators, protection circuits, signal conditioning stages, etc. While these patterns exist across thousands of projects, there wasn't a standardized way to share and reuse them within KiCad.

## Features

**Core Functionality**
- Interactive schematic preview using KiCanvas (WebGL viewer)
- Copy to clipboard with embedded attribution (author, source, license)
- Download as .kicad_sch file
- Sign in with email/password, GitHub or Google (WorkOS AuthKit)
- 8 open hardware licenses (CERN-OHL-S-2.0, MIT, Apache-2.0, GPL-3.0, etc.)

**Discovery & Search**
- Weighted full-text search (prioritizes tags > title > description)
- Search autocomplete with live preview and thumbnails
- Browse by popular tags/categories
- Filter by license, category, and source type
- Sort by relevance, most copied, recent, or favorites
- Toggle to hide bulk-imported circuits

**Community Features**
- Threaded comments with up to 3 levels of replies
- Markdown support in comments and bios (with sanitization)
- Like/unlike comments
- Edit and delete your own comments
- Favorite circuits to save for later
- User profiles with bio, website, and avatar
- View count and copy count tracking
- Flag/report inappropriate circuits (no login required)

**Circuit Management**
- Multi-step upload wizard with live KiCanvas preview
- Edit circuit metadata (title, description, tags, license, visibility)
- Delete your own circuits
- Private/public visibility toggle
- Automatic thumbnail generation in light and dark themes
- Automatic paper size detection from bounding box

**Admin Tools**
- Batch import API for bootstrapping content from GitHub
- Thumbnail regeneration with versioning and optimistic locking
- Global stats sync
- User search and management
- Flag review and moderation

## Architecture

```
Cloudflare Workers
├── Frontend: Next.js 15 static export (React 19, TypeScript, Tailwind CSS), served as assets
├── API: Hono worker (worker/) for /api/* and page misses
├── Database: Cloudflare D1 (SQLite, FTS5 search; schema in migrations/)
├── Storage: Cloudflare R2 (original uploads, processed schematics, thumbnails)
├── Viewer: KiCanvas (WebGL, loaded as custom element)
└── Auth: WorkOS AuthKit, run server-side by the worker (HttpOnly session cookie)
```

See [docs/cloudflare-migration.md](docs/cloudflare-migration.md) for the schema, the auth flow and how the data moved from Supabase.

**Key Technical Details**

*S-Expression Processing*: KiCad uses S-expressions for both file storage and clipboard data. The parser handles snippet detection, wrapping snippets into valid .kicad_sch files, metadata extraction (components, nets, bounding box), paper size selection, and hierarchical sheet removal.

*Lazy R2 Cache*: The schematic API route acts as a write-through cache. If a circuit already has a processed schematic in R2, the route 302-redirects to the CDN URL (zero compute). On cache miss, it processes once, uploads to R2, updates the DB, and redirects. The original upload lives in a separate, private R2 bucket (`circuitsnips-sources`, `sources/<id>.kicad_sch`), since D1 rows are kept small; it is only served through the worker after an access check. Processed schematics of private and delisted circuits live there too, never in the public bucket.

*Search*: SQLite FTS5 with bm25 weights (tags > title > description), plus substring matching, so partial part numbers still match. Only public circuits are indexed for results.

*Thumbnails*: Client-side capture from KiCanvas via native canvas export (with html2canvas fallback), uploaded to R2 with versioning and optimistic locking to prevent race conditions.

## Initial Data: The Bootstrapping Problem

A platform like this is useless without content, but nobody will contribute to an empty site. To break this chicken-and-egg problem, GitHub was scraped for kicad_sch files, classified by version and license, with attribution determined.

The kicad_sch S-expressions were flattened using a tokenizer, then fed into Gemini Flash 2.5 to extract and rank subcircuits. This gave us **4,300+ schematic files** with correct licenses and attribution, at an API cost of under £10.

The scraped collection includes circuits from automotive projects, medical devices, and hardware that's been to space. The classifier grades circuits on quality, which affects search ranking. There's a toggle to hide bulk uploads entirely from browse and search for users who prefer curated content only. With the move to Cloudflare, that original scraped batch was delisted (hidden everywhere, and its pages return 410 Gone) in favour of a smaller curated seed catalogue (`seed/`).

If users don't wish for their schematics to be included, there's a one-click report that doesn't require login.

## Running Locally

```bash
git clone https://github.com/MichaelAyles/kicad-library.git
cd kicad-library
npm install
npm run db:migrate:local                       # create the local D1 database
CIRCUITSNIPS_SKIP_CIRCUIT_PAGES=1 npm run cf:preview   # build and serve on localhost:8787
```

The site needs the worker for `/api/*`, so use `cf:preview` (`wrangler dev`, with local D1 and R2) rather than `next dev` alone. Signing in locally needs a WorkOS staging environment: put `WORKOS_CLIENT_ID` and `WORKOS_API_KEY` in `.dev.vars` and add `http://localhost:8787/api/auth/callback` as a redirect URI. `.env.example` lists every setting.

To build circuit pages locally, snapshot a database first: `node scripts/snapshot-d1.mjs --local` (or `--remote`).

## Development

```bash
npm run cf:preview   # Build and run site + API locally (localhost:8787)
npm run build        # Static export to out/ (needs .data/ snapshot or CIRCUITSNIPS_SKIP_CIRCUIT_PAGES=1)
npm run snapshot     # Snapshot public circuits from D1 (--local or --remote)
npm run typecheck:worker
npm run lint         # ESLint
npm test             # Vitest unit tests (test/)
npm run import       # Run batch import script
npm run import:test  # Test import (10 circuits, dry-run)
```

Before committing:
- `npm run build`, `npm run lint` and `npm test` must pass
- Use conventional commits (`feat:`, `fix:`, `docs:`, `refactor:`, etc.)

GitHub Actions (`.github/workflows/ci.yml`) runs lint, `tsc --noEmit`, tests and the Workers build on every pull request and push to `main`.

## Deploying (Cloudflare Workers)

The site is a static export (`out/`) served as Cloudflare Workers static assets. A small [Hono](https://hono.dev) worker (`worker/`) handles `/api/*` and page misses. Wrangler needs Node 22.12+ (see `.nvmrc`).

```bash
npm run cf:preview      # Build and run the worker locally (localhost:8787; secrets in .dev.vars)
npm run cf:deploy       # Snapshot D1, build and deploy to Cloudflare
```

- `.github/workflows/deploy.yml` rebuilds and deploys `main` daily (and on demand) once the `CLOUDFLARE_API_TOKEN` secret is set, so merged changes reach production within a day.
- If the worker has a `GITHUB_DEPLOY_TOKEN` secret (a fine-grained token for this repository with *Actions: Read and write*), deleting a circuit, making it private, editing it or deleting an account starts that workflow at once, so stale static pages are replaced within minutes rather than at the next daily build.
- The bare domain `circuitsnips.com` redirects to www through a zone Redirect Rule (Cloudflare dashboard: Rules > Redirect Rules), which runs before the worker.
- Static asset requests don't invoke the worker and are free; only `/api/*` and page misses count against the Workers request and CPU limits.
- `wrangler.jsonc` defines the worker, its D1 and R2 bindings and its vars. Secrets are set with `npx wrangler secret put <NAME>` (the list is in the file). Schema changes are D1 migrations in `migrations/`, applied with `npx wrangler d1 migrations apply circuitsnips --remote` before deploying code that needs them.
- Every public circuit gets its own page at build time. Circuits added since the last build are served by a shell page (`/circuit/_`) that loads them in the browser, with `noindex`, until the next build. `CIRCUITSNIPS_MAX_CIRCUIT_PAGES` and `CIRCUITSNIPS_SKIP_CIRCUIT_PAGES=1` limit the build for testing.
- The build needs no secrets: circuit pages come from the D1 snapshot (`.data/`), and auth runs in the worker.
- The public R2 bucket's CORS policy must allow the site's origin, or KiCanvas can't load schematics.

## Roadmap

- KiCad plugin integration
- End-to-end tests
- Support for other EDA tools
- Email notifications for comments and replies
- Circuit versioning and revision history
- "I Built This" section for user-submitted build photos
- Collections/playlists for organizing circuits
- Public API for third-party integrations

## Contributing

Fork it, make your changes, send a PR. Use conventional commits if you can.

## Licenses

**Platform code**: MIT

**Uploaded circuits**: Users pick from CERN-OHL-S-2.0, MIT, CC-BY-4.0, CC-BY-SA-4.0, GPL-3.0, Apache-2.0, TAPR-OHL-1.0, or BSD-2-Clause

## Credits

- [KiCad](https://www.kicad.org/) for existing
- [KiCanvas](https://github.com/theacodes/kicanvas) for the WebGL viewer
- Everyone who shares their circuits

## Links

- **Live site**: https://circuitsnips.com
- **Blog post**: [Building CircuitSnips](https://www.mikeayles.com/#circuitsnips-com)
- **Report bugs**: [GitHub Issues](https://github.com/MichaelAyles/kicad-library/issues)

## Contact

Questions or feedback? Open an issue or reach out at info@circuitsnips.com
