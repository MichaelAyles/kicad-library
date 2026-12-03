/**
 * Publish accepted seed-parts circuits to CircuitSnips (D1 + R2). Idempotent:
 * each folder maps to a fixed circuit id, so a re-run creates what's missing,
 * updates what changed and leaves the rest alone. Nothing is ever deleted.
 *
 * Usage:
 *   npx tsx scripts/import-seed-parts.ts --part 0024-tlv62569-buck-2a-smd
 *   npx tsx scripts/import-seed-parts.ts --part <folder> --execute
 *   npx tsx scripts/import-seed-parts.ts --all [--execute]
 *   npx tsx scripts/import-seed-parts.ts --part <folder> --preview <dir>
 *   npx tsx scripts/import-seed-parts.ts --all --local [--persist-to <dir>] [--execute]
 *
 * Without --execute nothing is written (a dry run still reads D1 to report
 * what it would do). --preview needs no credentials: it writes the row,
 * processed schematic and thumbnails to a directory. --root <dir> overrides
 * the seed-parts checkout. --local targets the local D1/R2 state that
 * `wrangler dev` uses (apply migrations there first with
 * `npx wrangler d1 migrations apply circuitsnips --local [--persist-to <dir>]`);
 * the default is the production database and bucket (--remote).
 *
 * Titles, URLs, tags and keywords come from seed/site-catalog.json (see
 * seed/site-catalog.md; --catalog <file> overrides it); a folder without an
 * entry there fails.
 *
 * A folder is imported only if it is done in progress.json, every gate in
 * checks/review/report.json passed and it has no uncommitted changes.
 *
 * Re-runs overwrite title, description, tags, category, license, paper size,
 * schematic, source and thumbnails (seed-parts is the source of truth).
 * Visibility (status), counters, favorites and comments are kept; the slug
 * is set once and never moved. batch_import_id stays NULL, so these are never
 * treated as scraper imports (or delisted with them).
 *
 * Storage: D1 table circuits (database circuitsnips); the processed file at
 * R2 schematics/<id>.kicad_sch and thumbnails at
 * thumbnails/<id>/v<N>-<theme>.png in the public bucket circuitsnips; the
 * original at sources/<id>.kicad_sch in the private bucket
 * circuitsnips-sources (as is the processed file of a circuit that isn't
 * public).
 *
 * Requirements (not for --preview): the wrangler CLI logged in
 * (`npx wrangler login`), or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID
 * with D1 Edit and R2 write on the account. No .env.local is needed.
 * Optional environment:
 *   SEED_OWNER      username owning the circuits (default circuitsnips-importer;
 *                   the profile must exist)
 *   D1_DATABASE     default circuitsnips
 *   R2_BUCKET_NAME  default circuitsnips
 *   R2_SOURCES_BUCKET_NAME  default circuitsnips-sources
 *   R2_PUBLIC_URL   default: R2_PUBLIC_URL in wrangler.jsonc
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  IMMUTABLE_CACHE_CONTROL,
  SCHEMATIC_CONTENT_TYPE,
  THUMBNAIL_CONTENT_TYPE,
  getSchematicKey,
  getSourceKey,
  getThumbnailKey,
  type ThumbnailTheme,
} from "@/lib/r2-keys";
import {
  recordThumbnailHistoryWith,
  reserveThumbnailVersionWith,
} from "@/lib/thumbnail-versions-core";
import {
  buildSeedPart,
  changedColumns,
  failedGates,
  listAcceptedFolders,
  type Catalog,
  type SeedPart,
} from "./lib/seed-parts";
import {
  createD1,
  createR2,
  wranglerRunner,
  type WranglerTarget,
} from "./lib/wrangler-d1";

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

const REPO = join(__dirname, "..");
const ROOT =
  option("--root") ?? join(homedir(), "Desktop/projects/seed-parts");
const ALL = process.argv.includes("--all");
const EXECUTE = process.argv.includes("--execute");
const PART = option("--part");
const PREVIEW = option("--preview");
const TARGET: WranglerTarget = process.argv.includes("--local")
  ? { mode: "local", persistTo: option("--persist-to") }
  : { mode: "remote" };
/** The original upload is overwritten in place, so never cached. */
const SOURCE_CACHE_CONTROL = "private, no-store";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (ALL === Boolean(PART)) fail("Pass --part <folder> or --all");
if (PREVIEW && EXECUTE) fail("--preview and --execute don't go together");
if (option("--persist-to") && TARGET.mode !== "local")
  fail("--persist-to needs --local");

function uncommitted(folder: string): boolean {
  return (
    execFileSync("git", ["-C", ROOT, "status", "--porcelain", "--", folder], {
      encoding: "utf8",
    }).trim() !== ""
  );
}

/** 800 px wide, as the site's own generator makes them; dark is inverted. */
async function renderThumbnails(
  image: string,
): Promise<Record<ThumbnailTheme, Buffer>> {
  const base = () =>
    sharp(image)
      .flatten({ background: "#ffffff" })
      .resize(800, 566, { fit: "contain", background: "#ffffff" });
  return {
    light: await base().png().toBuffer(),
    // Invert lightness but keep hues, so red symbols stay red
    dark: await base()
      .negate({ alpha: false })
      .modulate({ hue: 180 })
      .png()
      .toBuffer(),
  };
}

function publicUrlFromConfig(): string {
  const config = readFileSync(join(REPO, "wrangler.jsonc"), "utf8");
  const url = /"R2_PUBLIC_URL"\s*:\s*"([^"]+)"/.exec(config)?.[1];
  return url ?? fail("Set R2_PUBLIC_URL (not found in wrangler.jsonc)");
}

function connect() {
  const run = wranglerRunner(REPO);
  const publicUrl = (process.env.R2_PUBLIC_URL || publicUrlFromConfig()).replace(/\/$/, "");
  const d1 = createD1({
    database: process.env.D1_DATABASE || "circuitsnips",
    target: TARGET,
    run,
  });
  const r2 = createR2({
    bucket: process.env.R2_BUCKET_NAME || "circuitsnips",
    target: TARGET,
    run,
    publicUrl,
  });
  // Originals, and processed files of non-public circuits: never public
  const sources = createR2({
    bucket: process.env.R2_SOURCES_BUCKET_NAME || "circuitsnips-sources",
    target: TARGET,
    run,
  });
  return { query: d1.query, publicUrl, sources, ...r2 };
}
type Remote = ReturnType<typeof connect>;

interface StoredCircuit extends Record<string, unknown> {
  user_id: string;
  status: string;
  slug: string;
  schematic_r2_url: string | null;
  thumbnail_light_url: string | null;
  thumbnail_dark_url: string | null;
  thumbnail_version: number | null;
}

/** Bring one circuit in line with `part`; returns what was (or would be) done. */
async function sync(
  remote: Remote,
  ownerId: string,
  part: SeedPart,
): Promise<string[]> {
  const { query } = remote;
  const { row } = part;
  const actions: string[] = [];

  const [stored] = await query<StoredCircuit>(
    "SELECT * FROM circuits WHERE id = ?",
    [row.id],
  );
  if (stored && stored.user_id !== ownerId)
    throw new Error("circuit exists but belongs to another user");

  if (!stored) {
    const [clash] = await query<{ id: string }>(
      "SELECT id FROM circuits WHERE slug = ?",
      [row.slug],
    );
    if (clash) throw new Error(`slug ${row.slug} is taken by ${clash.id}`);
  }

  // R2 first: a row must never point at a missing or older schematic. If a
  // later step fails, the next run picks up where this one stopped.
  //
  // New circuits are public. One an admin has since made private or
  // delisted keeps that status, and its processed file goes to the private
  // bucket (schematic_r2_url NULL), as the worker does: nothing non-public
  // is ever written to the public bucket.
  const key = getSchematicKey(row.id);
  const isPublic = !stored || stored.status === "public";
  const versionedUrl = `${remote.publicUrl}/${key}?v=${part.schematicVersion}`;
  const schematicUrl = isPublic ? versionedUrl : null;
  const schematicChanged = isPublic
    ? stored?.schematic_r2_url !== versionedUrl
    : changedColumns(row, stored!).length > 0;
  const sourceKey = getSourceKey(row.id);
  if (schematicChanged || !(await remote.sources.exists(sourceKey))) {
    actions.push("source");
    if (EXECUTE)
      await remote.sources.put(sourceKey, part.source, SCHEMATIC_CONTENT_TYPE, SOURCE_CACHE_CONTROL);
  }
  const schematicStore = isPublic ? remote : remote.sources;
  if (schematicChanged || !(await schematicStore.exists(key))) {
    actions.push(isPublic ? "schematic" : "schematic (private bucket)");
    if (EXECUTE)
      await schematicStore.put(key, part.processed, SCHEMATIC_CONTENT_TYPE, IMMUTABLE_CACHE_CONTROL);
  }

  const owned = [
    row.title,
    row.description,
    row.category,
    JSON.stringify(row.tags),
    row.license,
    row.component_count,
    row.wire_count,
    row.net_count,
    row.paper_size,
    schematicUrl,
  ];
  if (!stored) {
    actions.unshift("create");
    if (EXECUTE) {
      // status public; thumbnail_version 0 so the first upload reserves v1;
      // batch_import_id NULL (not a scraper import)
      await query(
        `INSERT INTO circuits
           (title, description, category, tags, license, component_count,
            wire_count, net_count, paper_size, schematic_r2_url,
            id, slug, user_id, status, thumbnail_version, batch_import_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'public', 0, NULL)`,
        [...owned, row.id, row.slug, ownerId],
      );
    }
  } else {
    const changed = changedColumns(row, stored);
    if (changed.length) actions.unshift(`update ${changed.join(", ")}`);
    if (EXECUTE && (changed.length || schematicChanged)) {
      await query(
        `UPDATE circuits SET
           title = ?, description = ?, category = ?, tags = ?, license = ?,
           component_count = ?, wire_count = ?, net_count = ?, paper_size = ?,
           schematic_r2_url = ?, updated_at = ?
         WHERE id = ?`,
        [...owned, new Date().toISOString(), row.id],
      );
    }
  }

  // Thumbnails: the history row's notes say which image they were made from
  const [current] = await query<{
    notes: string | null;
    thumbnail_light_url: string;
    thumbnail_dark_url: string;
  }>(
    `SELECT notes, thumbnail_light_url, thumbnail_dark_url
     FROM thumbnail_history WHERE circuit_id = ? AND is_current = 1 LIMIT 1`,
    [row.id],
  );
  const thumbnailsCurrent =
    current?.notes === part.imageTag &&
    stored?.thumbnail_light_url === current.thumbnail_light_url &&
    stored?.thumbnail_dark_url === current.thumbnail_dark_url;
  if (!thumbnailsCurrent) {
    actions.push("thumbnails");
    if (EXECUTE) {
      const thumbs = await renderThumbnails(part.image);
      // wrangler can't list R2, but every version is reserved in D1 before
      // it is uploaded, so the database alone never reuses one
      const reserved = await reserveThumbnailVersionWith(
        { query, listCircuitThumbnails: async () => [] },
        row.id,
        stored ? stored.thumbnail_version : 0,
      );
      if (!reserved.ok) throw new Error(`thumbnails: ${reserved.reason}`);
      const url = {} as Record<ThumbnailTheme, string>;
      for (const theme of ["light", "dark"] as const) {
        const thumbKey = getThumbnailKey(row.id, reserved.version, theme);
        await remote.put(thumbKey, thumbs[theme], THUMBNAIL_CONTENT_TYPE, IMMUTABLE_CACHE_CONTROL);
        url[theme] = `${remote.publicUrl}/${thumbKey}`;
      }
      await query(
        "UPDATE circuits SET thumbnail_light_url = ?, thumbnail_dark_url = ? WHERE id = ?",
        [url.light, url.dark, row.id],
      );
      const recordError = await recordThumbnailHistoryWith(query, {
        circuitId: row.id,
        version: reserved.version,
        lightUrl: url.light,
        darkUrl: url.dark,
        regeneratedBy: ownerId,
        notes: part.imageTag,
      });
      if (recordError) throw new Error(`thumbnail history: ${recordError}`);
    }
  }
  return actions;
}

async function main() {
  const accepted = listAcceptedFolders(ROOT);
  const selected = PART
    ? accepted.filter((f) => f.folder === PART)
    : accepted;
  if (PART && selected.length === 0)
    fail(`${PART} is not an accepted part (not done in progress.json)`);

  const catalog = JSON.parse(
    readFileSync(option("--catalog") ?? join(REPO, "seed/site-catalog.json"), "utf8"),
  ) as Catalog;

  const remote = PREVIEW ? null : connect();
  let ownerId = "";
  if (remote) {
    const owner = process.env.SEED_OWNER || "circuitsnips-importer";
    const [profile] = await remote.query<{ id: string }>(
      "SELECT id FROM profiles WHERE username = ?",
      [owner],
    );
    if (!profile) fail(`Owner ${owner}: no such profile`);
    ownerId = profile.id;
  }

  console.log(
    `${selected.length} part(s) · ${PREVIEW ? "preview" : `${EXECUTE ? "EXECUTE" : "dry run"} (${TARGET.mode})`}`,
  );
  const totals = { changed: 0, unchanged: 0, held: 0, failed: 0 };
  for (const seed of selected) {
    try {
      const gates = failedGates(ROOT, seed.folder);
      const held = gates.length
        ? `failed ${gates.join(", ")}`
        : uncommitted(seed.folder)
          ? "uncommitted changes"
          : null;
      if (held) {
        totals.held++;
        console.log(`  held       ${seed.folder}: ${held}`);
        continue;
      }
      const { part, warnings } = buildSeedPart(ROOT, seed, catalog);
      for (const w of warnings) console.log(`  warning    ${seed.folder}: ${w}`);

      if (!remote) {
        const dir = join(PREVIEW!, seed.folder);
        mkdirSync(dir, { recursive: true });
        const thumbs = await renderThumbnails(part.image);
        writeFileSync(
          join(dir, "row.json"),
          JSON.stringify(
            { ...part.row, source_bytes: Buffer.byteLength(part.source) },
            null,
            2,
          ),
        );
        writeFileSync(join(dir, "description.md"), part.row.description);
        writeFileSync(join(dir, "schematic.kicad_sch"), part.processed);
        writeFileSync(join(dir, "light.png"), thumbs.light);
        writeFileSync(join(dir, "dark.png"), thumbs.dark);
        totals.changed++;
        console.log(`  preview    ${seed.folder} → ${part.row.slug}`);
        continue;
      }
      const actions = await sync(remote, ownerId, part);
      if (actions.length) {
        totals.changed++;
        console.log(
          `  ${EXECUTE ? "done      " : "would do  "} ${seed.folder}: ${actions.join(" + ")}`,
        );
      } else {
        totals.unchanged++;
        if (!ALL) console.log(`  unchanged  ${seed.folder}`);
      }
    } catch (error: any) {
      totals.failed++;
      console.error(`  FAILED     ${seed.folder}: ${error.message}`);
    }
  }
  console.log(totals);
  if (totals.failed) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
