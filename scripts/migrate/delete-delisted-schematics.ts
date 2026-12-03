/**
 * Remove the processed schematics of delisted circuits from the PUBLIC R2
 * bucket, so they can't be fetched through r2.dev any more. Run once at
 * cutover, after the D1 import (keep a backup of the bucket first).
 *
 * Usage:
 *   npx tsx scripts/migrate/delete-delisted-schematics.ts                  # dry run, ids from D1 (--remote)
 *   npx tsx scripts/migrate/delete-delisted-schematics.ts --execute
 *   options:
 *     --report <out dir>/report.json   take the ids from the generator's report instead of D1
 *     --local [--persist-to <dir>]     local D1/R2 (wrangler dev state) instead of --remote
 *     --bucket <name>                  public bucket (default circuitsnips)
 *     --keys-out <file>                write the key list (one per line)
 *     --concurrency <n>                parallel deletes (default 8)
 *
 * Without --execute nothing is deleted: it prints how many objects it would
 * remove (and writes --keys-out if given). Deletes go through
 * `wrangler r2 object delete`, one object per call; a re-run is harmless.
 * Thumbnails are left alone.
 *
 * Needs a logged-in wrangler, or CLOUDFLARE_API_TOKEN (D1: Read, Workers R2
 * Storage: Edit) + CLOUDFLARE_ACCOUNT_ID.
 */

import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  createD1,
  targetArgs,
  wranglerRunner,
  type WranglerTarget,
} from "../lib/wrangler-d1";
import {
  deleteKeys,
  delistedIdsFromReport,
  delistedSchematicKeys,
} from "./lib/delisted-schematics";

const REPO = resolve(__dirname, "../..");
const args = process.argv.slice(2);

function option(name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const EXECUTE = args.includes("--execute");
const target: WranglerTarget = args.includes("--local")
  ? { mode: "local", persistTo: option("--persist-to") }
  : { mode: "remote" };
const bucket = option("--bucket") ?? "circuitsnips";
const concurrency = Number(option("--concurrency") ?? 8);
const reportPath = option("--report");
const keysOut = option("--keys-out");

async function delistedIds(): Promise<string[]> {
  if (reportPath) {
    return delistedIdsFromReport(JSON.parse(readFileSync(reportPath, "utf8")));
  }
  const d1 = createD1({ database: "circuitsnips", target, run: wranglerRunner(REPO) });
  const rows = await d1.query<{ id: string }>(
    "SELECT id FROM circuits WHERE status = 'delisted' ORDER BY id",
  );
  return rows.map((r) => r.id);
}

const execFileAsync = promisify(execFile);

async function main() {
  const ids = await delistedIds();
  const keys = delistedSchematicKeys(ids);
  console.log(
    `${ids.length} delisted circuit(s) from ${reportPath ? "the report" : `D1 (${target.mode})`}; ` +
      `${keys.length} object(s) in ${bucket} (${target.mode})`,
  );
  if (keysOut) {
    writeFileSync(keysOut, keys.join("\n") + (keys.length ? "\n" : ""));
    console.log(`Key list written to ${keysOut}`);
  }
  if (!EXECUTE) {
    console.log("Dry run: nothing was deleted. Re-run with --execute.");
    return;
  }

  const failed = await deleteKeys(
    keys,
    async (key) => {
      await execFileAsync(
        "npx",
        ["--no-install", "wrangler", "r2", "object", "delete", `${bucket}/${key}`, ...targetArgs(target)],
        { cwd: REPO },
      );
    },
    { concurrency, log: (line) => console.log(line) },
  );
  if (failed.length) {
    console.error(`${failed.length} delete(s) failed; re-run to retry.`);
    process.exit(1);
  }
  console.log("Done.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
