/**
 * Take the processed schematics of non-public circuits out of the PUBLIC R2
 * bucket, so they can't be fetched through r2.dev any more. Run once at
 * cutover, after the D1 import (keep a backup of the bucket first).
 *
 * - delisted circuits: `schematics/<id>.kicad_sch` is deleted;
 * - private circuits: it is moved to the private bucket (copied, then
 *   deleted from the public one), where the worker serves it to the owner
 *   and publishes it again if the circuit is made public.
 *
 * With --execute it finally sets schematic_r2_url = NULL on every
 * non-public circuit in D1 (the generator already does this for imports).
 *
 * Usage:
 *   npx tsx scripts/migrate/delete-delisted-schematics.ts                  # dry run, ids from D1 (--remote)
 *   npx tsx scripts/migrate/delete-delisted-schematics.ts --execute
 *   options:
 *     --report <out dir>/report.json   take the ids from the generator's report instead of D1
 *     --local [--persist-to <dir>]     local D1/R2 (wrangler dev state) instead of --remote
 *     --bucket <name>                  public bucket (default circuitsnips)
 *     --private-bucket <name>          private bucket (default circuitsnips-sources)
 *     --keys-out <file>                write the key lists (one per line, "delete " or "move " first)
 *     --concurrency <n>                parallel operations (default 8)
 *
 * Without --execute nothing is changed: it prints how many objects it would
 * delete or move (and writes --keys-out if given). R2 calls go through
 * `wrangler r2 object get/put/delete`, one object per call; a re-run is
 * harmless. Thumbnails are left alone.
 *
 * Needs a logged-in wrangler, or CLOUDFLARE_API_TOKEN (D1: Edit, Workers R2
 * Storage: Edit) + CLOUDFLARE_ACCOUNT_ID.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { SCHEMATIC_CONTENT_TYPE } from "@/lib/r2-keys";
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
  moveKey,
  privateIdsFromReport,
  type R2Ops,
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
const privateBucket = option("--private-bucket") ?? "circuitsnips-sources";
const concurrency = Number(option("--concurrency") ?? 8);
const reportPath = option("--report");
const keysOut = option("--keys-out");

const d1 = createD1({ database: "circuitsnips", target, run: wranglerRunner(REPO) });

async function nonPublicIds(): Promise<{ delisted: string[]; private: string[] }> {
  if (reportPath) {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    return { delisted: delistedIdsFromReport(report), private: privateIdsFromReport(report) };
  }
  const rows = await d1.query<{ id: string; status: string }>(
    "SELECT id, status FROM circuits WHERE status IN ('delisted', 'private') ORDER BY id",
  );
  return {
    delisted: rows.filter((r) => r.status === "delisted").map((r) => r.id),
    private: rows.filter((r) => r.status === "private").map((r) => r.id),
  };
}

const execFileAsync = promisify(execFile);

function wrangler(args: string[]) {
  return execFileAsync("npx", ["--no-install", "wrangler", ...args, ...targetArgs(target)], {
    cwd: REPO,
  });
}

const r2: R2Ops = {
  async get(name, key, file) {
    try {
      await wrangler(["r2", "object", "get", `${name}/${key}`, "--file", file]);
      return true;
    } catch (error) {
      const text = String((error as { stderr?: string }).stderr ?? error);
      if (/not found|does not exist|NoSuchKey|\b404\b/i.test(text)) return false;
      throw error;
    }
  },
  async put(name, key, file) {
    await wrangler([
      "r2", "object", "put", `${name}/${key}`, "--file", file,
      "--content-type", SCHEMATIC_CONTENT_TYPE,
    ]);
  },
  async delete(name, key) {
    await wrangler(["r2", "object", "delete", `${name}/${key}`]);
  },
};

async function main() {
  const ids = await nonPublicIds();
  const deleteList = delistedSchematicKeys(ids.delisted);
  const moveList = delistedSchematicKeys(ids.private);
  const from = reportPath ? "the report" : `D1 (${target.mode})`;
  console.log(
    `${ids.delisted.length} delisted and ${ids.private.length} private circuit(s) from ${from}: ` +
      `delete ${deleteList.length} and move ${moveList.length} object(s) out of ${bucket} (${target.mode})`,
  );
  if (keysOut) {
    const lines = [...deleteList.map((k) => `delete ${k}`), ...moveList.map((k) => `move ${k}`)];
    writeFileSync(keysOut, lines.join("\n") + (lines.length ? "\n" : ""));
    console.log(`Key list written to ${keysOut}`);
  }
  if (!EXECUTE) {
    console.log("Dry run: nothing was changed. Re-run with --execute.");
    return;
  }

  const log = (line: string) => console.log(line);
  console.log("Deleting delisted schematics:");
  const failedDeletes = await deleteKeys(deleteList, (key) => r2.delete(bucket, key), {
    concurrency,
    log,
  });

  console.log(`Moving private schematics to ${privateBucket}:`);
  const tmp = mkdtempSync(join(tmpdir(), "cs-move-"));
  let absent = 0;
  let n = 0;
  const failedMoves = await deleteKeys(
    moveList,
    async (key) => {
      const file = join(tmp, `${n++}.kicad_sch`);
      try {
        if ((await moveKey(r2, key, { from: bucket, to: privateBucket }, file)) === "absent") absent++;
      } finally {
        rmSync(file, { force: true });
      }
    },
    { concurrency, log },
  );
  rmSync(tmp, { recursive: true, force: true });
  if (absent) console.log(`  ${absent} private schematic(s) were not in ${bucket} (nothing to move)`);

  await d1.exec("UPDATE circuits SET schematic_r2_url = NULL WHERE status != 'public' AND schematic_r2_url IS NOT NULL");
  console.log("Cleared schematic_r2_url on non-public circuits.");

  const failed = failedDeletes.length + failedMoves.length;
  if (failed) {
    console.error(`${failed} operation(s) failed; re-run to retry.`);
    process.exit(1);
  }
  console.log("Done.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
