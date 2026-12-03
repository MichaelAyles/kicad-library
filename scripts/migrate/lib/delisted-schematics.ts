/**
 * Logic for delete-delisted-schematics.ts: which public-bucket objects
 * belong to delisted (delete) or private (move to the private bucket)
 * circuits, and processing them a few at a time.
 */

import { getSchematicKey } from "@/lib/r2-keys";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function reportIds(report: unknown, field: "delistedIds" | "privateIds"): string[] {
  const ids = (report as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(ids)) {
    throw new Error(`report.json has no ${field} (re-run generate-d1-import.ts)`);
  }
  return ids.map(String);
}

/** Ids from the generator's report.json (`delistedIds`). */
export function delistedIdsFromReport(report: unknown): string[] {
  return reportIds(report, "delistedIds");
}

/** Ids from the generator's report.json (`privateIds`). */
export function privateIdsFromReport(report: unknown): string[] {
  return reportIds(report, "privateIds");
}

/**
 * The bucket keys of these circuits' processed schematics. (Thumbnails stay:
 * they carry no schematic data.) Ids are validated, lowercased and
 * de-duplicated; anything else throws.
 */
export function delistedSchematicKeys(ids: string[]): string[] {
  const keys = new Set<string>();
  for (const raw of ids) {
    const id = raw.trim().toLowerCase();
    if (!UUID_RE.test(id)) throw new Error(`Not a circuit id: ${JSON.stringify(raw)}`);
    keys.add(getSchematicKey(id));
  }
  return [...keys].sort();
}

/**
 * Run `handle` over keys, `concurrency` at a time. Returns the failed keys
 * (handlers must be idempotent, so a re-run can retry them).
 */
export async function deleteKeys(
  keys: string[],
  handle: (key: string) => Promise<void>,
  options: { concurrency?: number; log?: (line: string) => void } = {},
): Promise<string[]> {
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const log = options.log ?? (() => {});
  const failed: string[] = [];
  let done = 0;
  for (let i = 0; i < keys.length; i += concurrency) {
    await Promise.all(
      keys.slice(i, i + concurrency).map(async (key) => {
        try {
          await handle(key);
        } catch (error) {
          failed.push(key);
          log(`  failed ${key}: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
        }
      }),
    );
    done = Math.min(i + concurrency, keys.length);
    if (done % 500 < concurrency || done === keys.length) log(`  ${done}/${keys.length}`);
  }
  return failed;
}

export type R2Ops = {
  /** Download to a file; resolves false if the object doesn't exist. */
  get(bucket: string, key: string, file: string): Promise<boolean>;
  put(bucket: string, key: string, file: string): Promise<void>;
  delete(bucket: string, key: string): Promise<void>;
};

/**
 * Move one object from the public to the private bucket: copy first, delete
 * only once the copy is stored. A missing public object is already done.
 */
export async function moveKey(
  ops: R2Ops,
  key: string,
  buckets: { from: string; to: string },
  file: string,
): Promise<"moved" | "absent"> {
  if (!(await ops.get(buckets.from, key, file))) return "absent";
  await ops.put(buckets.to, key, file);
  await ops.delete(buckets.from, key);
  return "moved";
}
