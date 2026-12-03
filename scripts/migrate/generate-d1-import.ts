/**
 * Turn the Supabase JSON export into SQL files for D1, plus the original
 * schematics (sources) to upload to R2. Writes files only: it never touches
 * D1, R2 or Supabase.
 *
 * Usage:
 *   npx tsx scripts/migrate/generate-d1-import.ts --in <export dir> --out <dir>
 *     [--delist-batch <uuid>] [--delist-before <ISO date>]
 *     [--max-statement-bytes 90000] [--max-file-bytes 4000000]
 *
 * <export dir> holds the export as JSON arrays (missing files count as empty,
 * except profiles.json and circuits.json):
 *   profiles.json, circuits.json (without raw_sexpr),
 *   circuits.raw_sexpr_kept.json ([{ id, slug, raw_sexpr }], the circuits
 *   whose schematic is kept), favorites.json, circuit_comments.json,
 *   comment_likes.json, circuit_flags.json, thumbnail_history.json,
 *   import_batches.json, auth_users.json (GoTrue admin user objects).
 *
 * <dir> gets:
 *   NNN-<table>.sql       apply in order with apply.sh
 *   apply.sh              wrangler d1 execute circuitsnips --remote --file ...
 *   sources/<id>.kicad_sch
 *   upload-sources.sh     wrangler r2 object put circuitsnips/sources/<id>...
 *   report.json           counts, warnings (ids only), circuits without source
 *
 * Delisting: circuits with batch_import_id = DELIST_BATCH_ID created before
 * DELIST_BEFORE (see lib/generate.ts) get status 'delisted'.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectSheetSize, validateSExpression } from "@/lib/kicad-parser";
import {
  DELIST_BATCH_ID,
  DELIST_BEFORE,
  MAX_FILE_BYTES,
  MAX_STATEMENT_BYTES,
  generateImport,
  type ExportData,
  type PaperSize,
} from "./lib/generate";
import { applyScript, uploadSourcesScript } from "./lib/scripts";
import type { Row } from "./lib/values";

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const IN = option("--in") ?? fail("Pass --in <export dir>");
const OUT = option("--out") ?? fail("Pass --out <output dir>");

function readArray<T = Row>(name: string, required = false): T[] {
  const path = join(IN, name);
  if (!existsSync(path)) {
    if (required) fail(`Missing ${path}`);
    console.warn(`  (no ${name}: treated as empty)`);
    return [];
  }
  const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(data)) fail(`${name} is not a JSON array`);
  return data as T[];
}

function detectPaperSize(raw: string): PaperSize {
  const validation = validateSExpression(raw);
  return validation.valid && validation.metadata
    ? selectSheetSize(validation.metadata.boundingBox).size
    : "A4";
}

const data: ExportData = {
  profiles: readArray("profiles.json", true),
  circuits: readArray("circuits.json", true),
  rawSexprKept: readArray("circuits.raw_sexpr_kept.json"),
  favorites: readArray("favorites.json"),
  circuit_comments: readArray("circuit_comments.json"),
  comment_likes: readArray("comment_likes.json"),
  circuit_flags: readArray("circuit_flags.json"),
  thumbnail_history: readArray("thumbnail_history.json"),
  import_batches: readArray("import_batches.json"),
  auth_users: readArray("auth_users.json"),
};

if (data.circuits.some((c) => "raw_sexpr" in c)) {
  console.warn("  circuits.json has raw_sexpr; it is ignored (sources come from circuits.raw_sexpr_kept.json)");
}

const result = generateImport(data, {
  delistBatchId: option("--delist-batch") ?? DELIST_BATCH_ID,
  delistBefore: option("--delist-before") ?? DELIST_BEFORE,
  maxStatementBytes: Number(option("--max-statement-bytes") ?? MAX_STATEMENT_BYTES),
  maxFileBytes: Number(option("--max-file-bytes") ?? MAX_FILE_BYTES),
  detectPaperSize,
});

// Replace earlier output (only the files this script writes)
mkdirSync(OUT, { recursive: true });
for (const name of readdirSync(OUT)) {
  if (/^\d{3}-.*\.sql$/.test(name)) rmSync(join(OUT, name));
}
rmSync(join(OUT, "sources"), { recursive: true, force: true });
mkdirSync(join(OUT, "sources"));

for (const file of result.files) writeFileSync(join(OUT, file.name), file.sql);
for (const source of result.sources) {
  writeFileSync(join(OUT, "sources", `${source.id}.kicad_sch`), source.content);
}
writeFileSync(join(OUT, "apply.sh"), applyScript(result.files.map((f) => f.name)), { mode: 0o755 });
writeFileSync(
  join(OUT, "upload-sources.sh"),
  uploadSourcesScript(result.sources.map((s) => s.id)),
  { mode: 0o755 },
);
writeFileSync(join(OUT, "report.json"), JSON.stringify(result.report, null, 2) + "\n");

const { report } = result;
console.log(`\nD1 import written to ${resolve(OUT)}`);
console.log(
  `  delisting: batch ${report.delisting.batchId}, created before ${report.delisting.before}`,
);
for (const [table, c] of Object.entries(report.tables)) {
  console.log(`  ${table.padEnd(18)} ${String(c.written).padStart(7)} written, ${c.skipped} skipped`);
}
console.log(
  `  circuits: ${report.circuits.public} public, ${report.circuits.private} private, ${report.circuits.delisted} delisted`,
);
console.log(
  `  sources: ${report.sources.written} to upload (${report.sources.kept} kept, ` +
    `${report.sources.skippedDelisted} delisted, ${report.sources.skippedUnknown} unknown)`,
);
console.log(`  non-delisted circuits without a source: ${report.circuitsWithoutSource.length} (ids in report.json)`);
console.log(`  ${result.files.length} SQL files; ${report.warnings.length} warnings (report.json)`);
for (const w of report.warnings.slice(0, 20)) console.log(`    - ${w}`);
if (report.warnings.length > 20) console.log(`    ... ${report.warnings.length - 20} more`);
console.log("\nNext: review report.json, then run apply.sh and upload-sources.sh (see docs/cloudflare-migration.md).");
