/**
 * Server-only: thumbnail version allocation and history (storage-agnostic).
 *
 * Thumbnails live at immutable R2 keys, `thumbnails/<id>/v<N>-<theme>.png`,
 * cached for a year. A version number must therefore never be reused, even
 * after its files or history rows are deleted or the circuit is rolled back
 * to an older version. circuits.thumbnail_version is the allocation counter:
 * each upload reserves a fresh number with an optimistic lock on it before
 * writing any object.
 *
 * The database is reached through a plain SQL function so the same logic runs
 * in the API worker (D1 binding) and the seed importer (wrangler d1 execute).
 */

/** Runs one statement with positional `?` parameters and returns its rows. */
export type SqlQuery = <T = Record<string, unknown>>(
  sql: string,
  params: (string | number | null)[],
) => Promise<T[]>;

/**
 * Version numbers above this are ignored when computing the next version, so
 * a bad value in the DB, R2 or history can't push allocation towards INT_MAX.
 */
export const MAX_THUMBNAIL_VERSION = 1_000_000;

const MAX_ATTEMPTS = 4;

export interface ThumbnailVersionDeps {
  query: SqlQuery;
  /** Every thumbnail object stored for the circuit, in any layout. */
  listCircuitThumbnails: (circuitId: string) => Promise<{ version: number }[]>;
}

function sane(version: number | null | undefined): number {
  return typeof version === "number" &&
    Number.isInteger(version) &&
    version > 0 &&
    version <= MAX_THUMBNAIL_VERSION
    ? version
    : 0;
}

export type VersionReservation =
  | { ok: true; version: number }
  | { ok: false; reason: "conflict" | "not_found" | "exhausted" };

/**
 * Atomically reserve the next unused thumbnail version for a circuit.
 *
 * next = max(thumbnail_version, highest version in R2, highest version in
 * thumbnail_history) + 1, written with
 * `UPDATE circuits SET thumbnail_version = next
 *  WHERE id = X AND thumbnail_version IS <value read>`
 * and retried when another request got there first.
 *
 * @param circuitId lowercase circuit UUID
 * @param dbVersion circuits.thumbnail_version as already read by the caller
 */
export async function reserveThumbnailVersionWith(
  { query, listCircuitThumbnails }: ThumbnailVersionDeps,
  circuitId: string,
  dbVersion: number | null,
): Promise<VersionReservation> {
  const [stored, history] = await Promise.all([
    listCircuitThumbnails(circuitId),
    query<{ version: number | null }>(
      `SELECT max(version) AS version FROM thumbnail_history
       WHERE circuit_id = ? AND version <= ?`,
      [circuitId, MAX_THUMBNAIL_VERSION],
    ),
  ]);
  const usedFloor = Math.max(
    sane(history[0]?.version),
    ...stored.map((t) => sane(t.version)),
  );

  let current = dbVersion;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const next = Math.max(sane(current), usedFloor) + 1;
    if (next > MAX_THUMBNAIL_VERSION) return { ok: false, reason: "exhausted" };

    // `IS` matches NULL as well as equal values
    const updated = await query(
      `UPDATE circuits SET thumbnail_version = ?
       WHERE id = ? AND thumbnail_version IS ?
       RETURNING thumbnail_version`,
      [next, circuitId, current],
    );
    if (updated.length > 0) return { ok: true, version: next };

    // Someone else changed thumbnail_version; re-read and try again
    const refreshed = await query<{ thumbnail_version: number | null }>(
      "SELECT thumbnail_version FROM circuits WHERE id = ?",
      [circuitId],
    );
    if (refreshed.length === 0) return { ok: false, reason: "not_found" };
    current = refreshed[0].thumbnail_version;
  }
  return { ok: false, reason: "conflict" };
}

export interface ThumbnailHistoryEntry {
  circuitId: string;
  version: number;
  lightUrl: string;
  darkUrl: string;
  regeneratedBy: string | null;
  notes: string | null;
}

/**
 * Record a version in thumbnail_history and make it the only current one.
 * The new row is written (as current) before the others are cleared, so a
 * failure part-way never leaves the circuit without a current row.
 * Returns an error message, or null on success.
 */
export async function recordThumbnailHistoryWith(
  query: SqlQuery,
  entry: ThumbnailHistoryEntry,
  newId: () => string = () => crypto.randomUUID(),
): Promise<string | null> {
  try {
    await query(
      `INSERT INTO thumbnail_history
         (id, circuit_id, version, thumbnail_light_url, thumbnail_dark_url,
          regenerated_by, regenerated_at, is_current, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (circuit_id, version) DO UPDATE SET
         thumbnail_light_url = excluded.thumbnail_light_url,
         thumbnail_dark_url = excluded.thumbnail_dark_url,
         regenerated_by = excluded.regenerated_by,
         regenerated_at = excluded.regenerated_at,
         is_current = 1,
         notes = excluded.notes`,
      [
        newId(),
        entry.circuitId,
        entry.version,
        entry.lightUrl,
        entry.darkUrl,
        entry.regeneratedBy,
        new Date().toISOString(),
        entry.notes,
      ],
    );
    await query(
      `UPDATE thumbnail_history SET is_current = 0
       WHERE circuit_id = ? AND is_current = 1 AND version <> ?`,
      [entry.circuitId, entry.version],
    );
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
