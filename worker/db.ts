/**
 * D1 helpers: timestamps, ids and the circuit row shape the API returns.
 */

/** Current time in the schema's timestamp format (ISO 8601, UTC, ms). */
export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export type CircuitStatus = "public" | "private" | "delisted";

/** circuits row as stored (tags still JSON text). */
export interface CircuitRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  user_id: string;
  component_count: number;
  wire_count: number;
  net_count: number;
  category: string | null;
  tags: string;
  license: string;
  view_count: number;
  copy_count: number;
  favorite_count: number;
  comment_count: number;
  status: CircuitStatus;
  sheet_size: string | null;
  paper_size: string | null;
  schematic_r2_url: string | null;
  thumbnail_light_url: string | null;
  thumbnail_dark_url: string | null;
  thumbnail_version: number | null;
  github_owner: string | null;
  github_repo: string | null;
  batch_import_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Row joined with its owner's public profile fields. */
export type CircuitWithUserRow = CircuitRow & {
  user_username: string | null;
  user_avatar_url: string | null;
};

/** Every circuit column plus the owner, for `SELECT ${CIRCUIT_SELECT} ...`. */
export const CIRCUIT_SELECT = `c.*, p.username AS user_username, p.avatar_url AS user_avatar_url
  FROM circuits c LEFT JOIN profiles p ON p.id = c.user_id`;

export function parseTags(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json);
    return Array.isArray(value)
      ? value.filter((t): t is string => typeof t === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * The circuit as the API returns it: tags as an array, `is_public` derived
 * from status (the field the UI has always used), and the owner as `user`.
 */
export function toApiCircuit(row: CircuitWithUserRow | CircuitRow) {
  // batch_import_id is internal provenance
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { user_username, user_avatar_url, batch_import_id, ...rest } =
    row as CircuitWithUserRow;
  return {
    ...rest,
    tags: parseTags(row.tags),
    is_public: row.status === "public",
    user:
      user_username !== undefined && user_username !== null
        ? { id: row.user_id, username: user_username, avatar_url: user_avatar_url }
        : undefined,
  };
}

export type ApiCircuit = ReturnType<typeof toApiCircuit>;

/** Card shape used by search and lists (`profiles` as the old RPC named it). */
export function toSearchCircuit(row: CircuitWithUserRow) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    tags: parseTags(row.tags),
    category: row.category,
    license: row.license,
    thumbnail_light_url: row.thumbnail_light_url,
    thumbnail_dark_url: row.thumbnail_dark_url,
    view_count: row.view_count,
    copy_count: row.copy_count,
    favorite_count: row.favorite_count,
    created_at: row.created_at,
    profiles: {
      username: row.user_username ?? "",
      avatar_url: row.user_avatar_url,
    },
  };
}

/** Run statements atomically (D1 batch = one implicit transaction). */
export async function batch(db: D1Database, statements: D1PreparedStatement[]) {
  if (statements.length === 0) return [];
  return db.batch(statements);
}

/** True for a D1/SQLite UNIQUE or PRIMARY KEY violation. */
export function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/i.test(
    message,
  );
}

/** SqlQuery (src/lib/thumbnail-versions-core.ts) over a D1 binding. */
export function d1Query(db: D1Database) {
  return async <T = Record<string, unknown>>(
    sql: string,
    params: (string | number | null)[],
  ): Promise<T[]> => {
    const { results } = await db.prepare(sql).bind(...params).all<T>();
    return results ?? [];
  };
}
