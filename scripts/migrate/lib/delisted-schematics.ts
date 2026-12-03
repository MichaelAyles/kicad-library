/**
 * Logic for delete-delisted-schematics.ts: which public-bucket objects
 * belong to delisted circuits, and deleting them a few at a time.
 */

import { getSchematicKey } from "@/lib/r2-keys";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Ids from the generator's report.json (`delistedIds`). */
export function delistedIdsFromReport(report: unknown): string[] {
  const ids = (report as { delistedIds?: unknown })?.delistedIds;
  if (!Array.isArray(ids)) {
    throw new Error("report.json has no delistedIds (re-run generate-d1-import.ts)");
  }
  return ids.map(String);
}

/**
 * The public-bucket keys to remove for these circuit ids: the processed
 * schematic. (Thumbnails stay: they carry no schematic data.) Ids are
 * validated, lowercased and de-duplicated; anything else throws.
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
 * Delete keys with `remove`, `concurrency` at a time. Deleting a missing
 * key is not an error in R2, so a re-run is safe. Returns the failed keys.
 */
export async function deleteKeys(
  keys: string[],
  remove: (key: string) => Promise<void>,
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
          await remove(key);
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
