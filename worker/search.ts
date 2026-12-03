/**
 * Circuit search on D1: port of search_circuits_weighted.
 *
 * Matches a circuit when the FTS5 index (title, tags, description, porter
 * stemming, every word as a prefix) matches all query words, or the raw query
 * appears in the title, a tag or the description (the old ILIKE fallbacks,
 * which catch partial words such as "atsamd" in "atsamd21").
 *
 * Ordered as before:
 *   1. a tag equals the query          4. title contains the query
 *   2. a tag contains the query        5. bm25 rank: tags 1.0, title 0.4,
 *   3. title equals the query             description 0.2 (Postgres ts_rank's
 *                                          default A/B/C weights)
 *                                       6. copy_count
 * Only public circuits are searched; delisted ones aren't even indexed.
 */

import { type CircuitWithUserRow } from "./db";

/** bm25() weights per FTS column: circuit_id, title, tags, description. */
const BM25_WEIGHTS = "0.0, 4.0, 10.0, 2.0";
const MAX_QUERY_TERMS = 12;

/**
 * FTS5 MATCH expression for free text: every word quoted (so FTS syntax in
 * user input is inert) and prefix-matched, all required. Null when the query
 * has no searchable words.
 */
export function ftsMatchExpression(query: string): string | null {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  return words
    .slice(0, MAX_QUERY_TERMS)
    .map((word) => `"${word}"*`)
    .join(" ");
}

/** `%query%` for LIKE ... ESCAPE '\', with the query's wildcards escaped. */
export function likeContains(query: string): string {
  return `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export const SORT_COLUMNS: Record<string, string> = {
  recent: "c.created_at",
  popular: "c.copy_count",
  views: "c.view_count",
  favorites: "c.favorite_count",
};

export interface SearchParams {
  query: string;
  category: string | null;
  tag: string | null;
  license: string | null;
  excludeImported: boolean;
  sort: string;
  limit: number;
  offset: number;
}

type Bind = string | number | null;

function filters(params: SearchParams): { sql: string; binds: Bind[] } {
  const clauses = ["c.status = 'public'"];
  const binds: Bind[] = [];
  if (params.category) {
    clauses.push("c.category = ?");
    binds.push(params.category);
  }
  if (params.tag) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(c.tags) t WHERE t.value = ?)");
    binds.push(params.tag);
  }
  if (params.license) {
    clauses.push("c.license = ?");
    binds.push(params.license);
  }
  if (params.excludeImported) clauses.push("c.batch_import_id IS NULL");
  return { sql: clauses.join(" AND "), binds };
}

/** Public circuits matching the filters, newest/popular first (no query). */
export async function listPublicCircuits(
  db: D1Database,
  params: SearchParams,
): Promise<CircuitWithUserRow[]> {
  const where = filters(params);
  const order = SORT_COLUMNS[params.sort] ?? "c.copy_count";
  const { results } = await db
    .prepare(
      `SELECT c.*, p.username AS user_username, p.avatar_url AS user_avatar_url
       FROM circuits c LEFT JOIN profiles p ON p.id = c.user_id
       WHERE ${where.sql}
       ORDER BY ${order} DESC, c.id
       LIMIT ? OFFSET ?`,
    )
    .bind(...where.binds, params.limit, params.offset)
    .all<CircuitWithUserRow>();
  return results ?? [];
}

/** Weighted text search (see the file comment). */
export async function searchPublicCircuits(
  db: D1Database,
  params: SearchParams,
): Promise<CircuitWithUserRow[]> {
  const query = params.query.trim();
  const match = ftsMatchExpression(query);
  const like = likeContains(query);
  const where = filters(params);

  const ftsCte = match
    ? `SELECT circuit_id, bm25(circuits_fts, ${BM25_WEIGHTS}) AS rank
       FROM circuits_fts WHERE circuits_fts MATCH ?`
    : "SELECT NULL AS circuit_id, NULL AS rank WHERE 0";
  const tagLike =
    "EXISTS (SELECT 1 FROM json_each(c.tags) t WHERE t.value LIKE ? ESCAPE '\\')";

  // Relevance first unless another sort was asked for, then the old order
  const relevance = `
    EXISTS (SELECT 1 FROM json_each(c.tags) t WHERE lower(t.value) = lower(?)) DESC,
    ${tagLike} DESC,
    (lower(c.title) = lower(?)) DESC,
    (c.title LIKE ? ESCAPE '\\') DESC,
    COALESCE(f.rank, 0) ASC,
    c.copy_count DESC`;
  const sortColumn = SORT_COLUMNS[params.sort];
  const orderBy = sortColumn
    ? `${sortColumn} DESC, ${relevance}, c.id`
    : `${relevance}, c.id`;

  const binds: Bind[] = [
    ...(match ? [match] : []),
    // WHERE: title / tag / description contains
    like,
    like,
    like,
    ...where.binds,
    // ORDER BY
    query,
    like,
    query,
    like,
    params.limit,
    params.offset,
  ];

  const { results } = await db
    .prepare(
      `WITH f AS (${ftsCte})
       SELECT c.*, p.username AS user_username, p.avatar_url AS user_avatar_url
       FROM circuits c
       LEFT JOIN profiles p ON p.id = c.user_id
       LEFT JOIN f ON f.circuit_id = c.id
       WHERE (
           f.circuit_id IS NOT NULL
           OR c.title LIKE ? ESCAPE '\\'
           OR ${tagLike}
           OR c.description LIKE ? ESCAPE '\\'
         )
         AND ${where.sql}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
    )
    .bind(...binds)
    .all<CircuitWithUserRow>();
  return results ?? [];
}
