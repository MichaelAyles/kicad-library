/**
 * Supabase export -> D1 import SQL. Pure: takes the parsed export files and
 * returns SQL files, the R2 source objects to upload and a report. The CLI
 * (scripts/migrate/generate-d1-import.ts) does the file I/O.
 *
 * - Ids are lowercased and kept, so URLs, favourites and ownership survive.
 * - is_public becomes status public/private; circuits from the legacy scraper
 *   batch created before the cutoff become 'delisted'.
 * - Rows the schema would reject are repaired where that is lossless enough
 *   (usernames, slugs, unknown flag reasons) and skipped otherwise; rows
 *   whose foreign keys point at skipped or missing rows are skipped. Every
 *   repair and skip is a warning in the report, identified by row id only.
 * - Counters (favorite_count, comment_count, likes_count) are inserted as 0
 *   and maintained by the schema's triggers as the child rows go in; the last
 *   file recomputes them from the rows anyway, so re-applying is harmless.
 *   view_count and copy_count are kept from the export.
 * - Inserts are `ON CONFLICT DO NOTHING`, so a partly applied import can be
 *   re-run from the first file. It never updates rows that already exist.
 */

import { sqlLiteral, type SqlValue } from "../../lib/sql";
import { bool, id, int, isoTime, stringArray, text, type Row } from "./values";

export const DELIST_BATCH_ID = "5c56aee0-154a-454d-a8c1-349a35fe21c4";
export const DELIST_BEFORE = "2025-11-01T00:00:00.000Z";
/** D1 rejects statements over 100 KB; stay well clear. */
export const MAX_STATEMENT_BYTES = 90_000;
/** Split a table's inserts into several files beyond this size. */
export const MAX_FILE_BYTES = 4_000_000;

const FLAG_REASONS = new Set([
  "inappropriate_content",
  "copyright_violation",
  "spam",
  "inaccurate_data",
  "broken_circuit",
  "duplicate",
  "other",
]);
const FLAG_STATUSES = new Set(["pending", "reviewed", "resolved", "dismissed", "actioned"]);
const BATCH_STATUSES = new Set(["in_progress", "completed", "failed", "partial"]);
const SHEET_SIZES = new Set(["A4", "A3", "A2"]);
const MAX_COMMENT_LENGTH = 10_000;

export type PaperSize = "A4" | "A3" | "A2";

export interface KeptSource {
  id: string;
  slug?: string;
  raw_sexpr: string;
}

export interface ExportData {
  profiles: Row[];
  circuits: Row[];
  rawSexprKept: KeptSource[];
  favorites: Row[];
  circuit_comments: Row[];
  comment_likes: Row[];
  circuit_flags: Row[];
  thumbnail_history: Row[];
  import_batches: Row[];
  auth_users: Row[];
}

export interface GenerateOptions {
  delistBatchId?: string;
  /** Circuits of that batch created strictly before this instant are delisted. */
  delistBefore?: string;
  maxStatementBytes?: number;
  maxFileBytes?: number;
  /** Paper size of a source without a sheet_size (see kicad-parser). */
  detectPaperSize: (raw: string) => PaperSize;
  /** Used for NOT NULL timestamps missing from the export. */
  now?: string;
}

export interface SqlFile {
  name: string;
  sql: string;
}

export interface TableCount {
  input: number;
  written: number;
  skipped: number;
}

export interface ImportReport {
  generatedAt: string;
  delisting: { batchId: string; before: string };
  tables: Record<string, TableCount>;
  circuits: { public: number; private: number; delisted: number };
  sources: { kept: number; written: number; skippedDelisted: number; skippedUnknown: number };
  /** Non-delisted circuits with no kept source: no copy/download/rebuild. */
  circuitsWithoutSource: string[];
  /** Ids of the delisted circuits (for delete-delisted-schematics.ts). */
  delistedIds: string[];
  /** Ids of the private circuits (their schematics move to the private bucket). */
  privateIds: string[];
  warnings: string[];
}

export interface GeneratedImport {
  files: SqlFile[];
  sources: { id: string; content: string }[];
  report: ImportReport;
}

/** The status a circuit gets in D1. */
export function circuitStatus(
  circuit: { is_public?: unknown; batch_import_id?: unknown; created_at?: unknown },
  rule: { batchId: string; before: string } = { batchId: DELIST_BATCH_ID, before: DELIST_BEFORE },
): "public" | "private" | "delisted" {
  const created = isoTime(circuit.created_at);
  if (
    id(circuit.batch_import_id) === rule.batchId.toLowerCase() &&
    created !== null &&
    Date.parse(created) < Date.parse(rule.before)
  ) {
    return "delisted";
  }
  return circuit.is_public === false || circuit.is_public === "f" || circuit.is_public === "false"
    ? "private"
    : "public";
}

/** A username the schema accepts: 3-30 of [A-Za-z0-9_-]. */
export function repairUsername(username: unknown, profileId: string): string {
  let name = String(username ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .slice(0, 30);
  if (name.replace(/_/g, "").length === 0 || name.length < 3) {
    name = `user_${profileId.replace(/-/g, "").slice(0, 8)}`;
  }
  return name;
}

/** A slug the schema accepts: [a-z0-9-]+. */
export function repairSlug(slug: unknown, circuitId: string): string {
  const s = String(slug ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
  return s || `circuit-${circuitId.replace(/-/g, "").slice(0, 8)}`;
}

/** Append -2, -3, ... (within `max` characters) until `taken` doesn't have it. */
function unique(name: string, taken: Set<string>, max: number): string {
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = name.slice(0, max - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

type Columns = readonly string[];

/**
 * Multi-row INSERT statements for `rows`, each at most `maxBytes` long.
 */
export function insertStatements(
  table: string,
  columns: Columns,
  rows: SqlValue[][],
  maxBytes: number,
): string[] {
  const head = `INSERT INTO ${table} (${columns.join(", ")}) VALUES\n`;
  const tail = "\nON CONFLICT DO NOTHING;";
  const fixed = Buffer.byteLength(head) + Buffer.byteLength(tail);
  const statements: string[] = [];
  let tuples: string[] = [];
  let size = fixed;
  for (const row of rows) {
    if (row.length !== columns.length) throw new Error(`${table}: row has the wrong number of values`);
    const tuple = `(${row.map(sqlLiteral).join(", ")})`;
    const bytes = Buffer.byteLength(tuple) + 2; // ",\n"
    if (fixed + bytes > maxBytes) {
      throw new Error(
        `${table}: a row (id ${String(row[0])}) is ${bytes} bytes, over the ${maxBytes}-byte statement limit`,
      );
    }
    if (tuples.length && size + bytes > maxBytes) {
      statements.push(head + tuples.join(",\n") + tail);
      tuples = [];
      size = fixed;
    }
    tuples.push(tuple);
    size += bytes;
  }
  if (tuples.length) statements.push(head + tuples.join(",\n") + tail);
  return statements;
}

const FILE_HEADER = (title: string) =>
  `-- CircuitSnips D1 import: ${title}\n` +
  "-- Generated by scripts/migrate/generate-d1-import.ts. Apply in file order.\n" +
  "PRAGMA defer_foreign_keys = true;\n\n";

/** Group statements into numbered files of at most maxFileBytes each. */
function toFiles(
  index: number,
  table: string,
  statements: string[],
  maxFileBytes: number,
): SqlFile[] {
  const prefix = String(index).padStart(3, "0");
  const groups: string[][] = [];
  let group: string[] = [];
  let size = 0;
  for (const s of statements) {
    const bytes = Buffer.byteLength(s) + 2;
    if (group.length && size + bytes > maxFileBytes) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(s);
    size += bytes;
  }
  groups.push(group); // a table with no rows still gets its (empty) file
  return groups.map((g, i) => {
    const part = groups.length > 1 ? `-${String(i + 1).padStart(2, "0")}` : "";
    const name = `${prefix}-${table.replace(/_/g, "-")}${part}.sql`;
    const body = g.length ? g.join("\n\n") + "\n" : `-- no ${table} rows\n`;
    return { name, sql: FILE_HEADER(table + part) + body };
  });
}

export function generateImport(data: ExportData, options: GenerateOptions): GeneratedImport {
  const rule = {
    batchId: (options.delistBatchId ?? DELIST_BATCH_ID).toLowerCase(),
    before: isoTime(options.delistBefore ?? DELIST_BEFORE) ?? DELIST_BEFORE,
  };
  const maxStatement = options.maxStatementBytes ?? MAX_STATEMENT_BYTES;
  const maxFile = options.maxFileBytes ?? MAX_FILE_BYTES;
  const now = isoTime(options.now ?? new Date().toISOString())!;
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  const tables: Record<string, TableCount> = {};
  const count = (table: string, input: number, written: number) => {
    tables[table] = { input, written, skipped: input - written };
  };
  const time = (value: unknown, what: string): string | null => {
    const t = isoTime(value);
    if (t === null && value !== null && value !== undefined && value !== "") {
      warn(`${what}: unreadable timestamp, left NULL/default`);
    }
    return t;
  };

  // --- profiles -----------------------------------------------------------
  const profileIds = new Set<string>();
  const usernames = new Set<string>();
  const profileRows: SqlValue[][] = [];
  for (const p of data.profiles) {
    const pid = id(p.id);
    if (!pid) {
      warn("profile without an id skipped");
      continue;
    }
    if (profileIds.has(pid)) {
      warn(`profile ${pid}: duplicate id skipped`);
      continue;
    }
    let username = repairUsername(p.username, pid);
    const original = String(p.username ?? "");
    username = unique(username, usernames, 30);
    if (username !== original) warn(`profile ${pid}: username repaired to ${username}`);
    usernames.add(username);
    profileIds.add(pid);
    profileRows.push([
      pid,
      username,
      text(p.avatar_url),
      text(p.bio),
      text(p.website),
      text(p.github_url),
      time(p.created_at, `profile ${pid}`) ?? now,
      time(p.updated_at, `profile ${pid}`) ?? now,
    ]);
  }
  count("profiles", data.profiles.length, profileRows.length);

  // --- users_auth (from GoTrue auth.users) ---------------------------------
  const authRows: SqlValue[][] = [];
  const authSeen = new Set<string>();
  for (const u of data.auth_users) {
    const uid = id(u.id);
    if (!uid || !profileIds.has(uid)) {
      warn(`auth user ${uid ?? "?"}: no profile, skipped`);
      continue;
    }
    if (authSeen.has(uid)) continue;
    authSeen.add(uid);
    const appMeta = (u.app_metadata ?? u.raw_app_meta_data ?? {}) as Record<string, unknown>;
    const email = typeof u.email === "string" && u.email.trim() ? u.email.trim().toLowerCase() : null;
    authRows.push([
      uid,
      email,
      email && (u.email_confirmed_at || u.confirmed_at) ? 1 : 0,
      appMeta?.role === "admin" ? "admin" : "user",
      time(u.created_at, `auth user ${uid}`) ?? now,
      time(u.last_sign_in_at, `auth user ${uid}`),
    ]);
  }
  count("users_auth", data.auth_users.length, authRows.length);

  // --- import_batches ------------------------------------------------------
  const batchIds = new Set<string>();
  const batchRows: SqlValue[][] = [];
  const batchKeys = new Set<string>();
  for (const b of data.import_batches) {
    const bid = id(b.id);
    if (!bid || batchIds.has(bid)) {
      warn(`import batch ${bid ?? "?"}: missing or duplicate id, skipped`);
      continue;
    }
    const key = text(b.batch_id) ?? bid;
    if (batchKeys.has(key)) {
      warn(`import batch ${bid}: duplicate batch_id, skipped`);
      continue;
    }
    let status = text(b.status) ?? "completed";
    if (!BATCH_STATUSES.has(status)) {
      warn(`import batch ${bid}: status ${status} -> partial`);
      status = "partial";
    }
    const ref = (value: unknown) => {
      const r = id(value);
      return r && profileIds.has(r) ? r : null;
    };
    batchIds.add(bid);
    batchKeys.add(key);
    batchRows.push([
      bid,
      key,
      text(b.source_type) ?? "github_scraper",
      ref(b.imported_by),
      ref(b.bot_user_id),
      int(b.total_records),
      int(b.successful_imports),
      int(b.failed_imports),
      status,
      text(b.error_log),
      time(b.started_at, `import batch ${bid}`) ?? time(b.created_at, `import batch ${bid}`) ?? now,
      time(b.completed_at, `import batch ${bid}`),
      time(b.created_at, `import batch ${bid}`) ?? now,
    ]);
  }
  count("import_batches", data.import_batches.length, batchRows.length);

  // --- circuits ------------------------------------------------------------
  const kept = new Map<string, string>();
  for (const k of data.rawSexprKept) {
    const kid = id(k.id);
    if (kid && typeof k.raw_sexpr === "string") kept.set(kid, k.raw_sexpr);
  }
  const circuitIds = new Set<string>();
  const slugs = new Set<string>();
  const circuitRows: SqlValue[][] = [];
  const statusCounts = { public: 0, private: 0, delisted: 0 };
  const sources: { id: string; content: string }[] = [];
  const circuitsWithoutSource: string[] = [];
  const delistedIds: string[] = [];
  const privateIds: string[] = [];
  let skippedDelistedSources = 0;
  for (const c of data.circuits) {
    const cid = id(c.id);
    if (!cid || circuitIds.has(cid)) {
      warn(`circuit ${cid ?? "?"}: missing or duplicate id, skipped`);
      continue;
    }
    const owner = id(c.user_id);
    if (!owner || !profileIds.has(owner)) {
      warn(`circuit ${cid}: owner ${owner ?? "?"} has no profile, skipped`);
      continue;
    }
    let slug = repairSlug(c.slug, cid);
    slug = unique(slug, slugs, 200);
    if (slug !== c.slug) warn(`circuit ${cid}: slug repaired to ${slug}`);

    const tags = stringArray(c.tags);
    if (tags === null) warn(`circuit ${cid}: unreadable tags, set to []`);

    const status = circuitStatus(c, rule);
    statusCounts[status]++;
    if (status === "delisted") delistedIds.push(cid);
    if (status === "private") privateIds.push(cid);

    let batch = id(c.batch_import_id);
    if (batch && !batchIds.has(batch)) {
      warn(`circuit ${cid}: import batch ${batch} not exported, batch_import_id set NULL`);
      batch = null;
    }

    let sheet = text(c.sheet_size);
    if (sheet !== null && !SHEET_SIZES.has(sheet)) {
      warn(`circuit ${cid}: sheet_size ${sheet} -> NULL`);
      sheet = null;
    }

    const raw = kept.get(cid);
    let paper: PaperSize | null = null;
    if (raw !== undefined) {
      paper = (sheet as PaperSize | null) ?? options.detectPaperSize(raw);
      if (status === "delisted") {
        skippedDelistedSources++;
        warn(`circuit ${cid}: source kept for a delisted circuit, not uploaded`);
        paper = null;
      } else {
        sources.push({ id: cid, content: raw });
      }
    } else if (status !== "delisted") {
      circuitsWithoutSource.push(cid);
    }

    let title = text(c.title)?.trim() ?? "";
    if (!title) {
      warn(`circuit ${cid}: empty title -> Untitled`);
      title = "Untitled";
    }

    circuitIds.add(cid);
    slugs.add(slug);
    circuitRows.push([
      cid,
      slug,
      title,
      text(c.description) ?? "",
      owner,
      int(c.component_count),
      int(c.wire_count),
      int(c.net_count),
      text(c.category),
      JSON.stringify(tags ?? []),
      text(c.license) ?? "CERN-OHL-S-2.0",
      int(c.view_count),
      int(c.copy_count),
      0, // favorite_count: triggers + recompute
      0, // comment_count: triggers + recompute
      status,
      sheet,
      paper,
      // Only public circuits point at the public bucket; the others' files
      // are moved or deleted by delete-delisted-schematics.ts
      status === "public" ? text(c.schematic_r2_url) : null,
      text(c.thumbnail_light_url),
      text(c.thumbnail_dark_url),
      int(c.thumbnail_version),
      text(c.github_owner),
      text(c.github_repo),
      batch,
      time(c.created_at, `circuit ${cid}`) ?? now,
      time(c.updated_at, `circuit ${cid}`) ?? time(c.created_at, `circuit ${cid}`) ?? now,
    ]);
  }
  count("circuits", data.circuits.length, circuitRows.length);
  let skippedUnknownSources = 0;
  for (const kid of kept.keys()) {
    if (!circuitIds.has(kid)) {
      skippedUnknownSources++;
      warn(`kept source ${kid}: no such circuit, skipped`);
    }
  }

  // --- favorites -----------------------------------------------------------
  const favRows: SqlValue[][] = [];
  const favPairs = new Set<string>();
  for (const f of data.favorites) {
    const fid = id(f.id);
    const user = id(f.user_id);
    const circuit = id(f.circuit_id);
    if (!fid || !user || !circuit || !profileIds.has(user) || !circuitIds.has(circuit)) {
      warn(`favorite ${fid ?? "?"}: user or circuit missing, skipped`);
      continue;
    }
    const pair = `${user}:${circuit}`;
    if (favPairs.has(pair)) continue;
    favPairs.add(pair);
    favRows.push([fid, user, circuit, time(f.created_at, `favorite ${fid}`) ?? now]);
  }
  count("favorites", data.favorites.length, favRows.length);

  // --- circuit_comments (parents before replies) ---------------------------
  const byId = new Map<string, Row>();
  for (const cm of data.circuit_comments) {
    const cmid = id(cm.id);
    if (cmid && !byId.has(cmid)) byId.set(cmid, cm);
  }
  const commentIds = new Set<string>();
  const commentRows: SqlValue[][] = [];
  const rejected = new Set<string>();
  const visiting = new Set<string>();
  const place = (cmid: string): boolean => {
    if (commentIds.has(cmid)) return true;
    if (rejected.has(cmid)) return false;
    const cm = byId.get(cmid);
    const reject = (why: string) => {
      warn(`comment ${cmid}: ${why}, skipped`);
      rejected.add(cmid);
      return false;
    };
    if (!cm) return reject("not exported");
    const circuit = id(cm.circuit_id);
    const user = id(cm.user_id);
    if (!circuit || !circuitIds.has(circuit)) return reject("circuit missing");
    if (!user || !profileIds.has(user)) return reject("author missing");
    const content = text(cm.content) ?? "";
    if (content.length < 1 || content.length > MAX_COMMENT_LENGTH) {
      return reject(`content length ${content.length} outside 1..${MAX_COMMENT_LENGTH}`);
    }
    const parent = id(cm.parent_comment_id);
    if (parent) {
      if (visiting.has(cmid)) return reject("reply cycle");
      visiting.add(cmid);
      const ok = place(parent);
      visiting.delete(cmid);
      if (!ok) return reject(`parent ${parent} skipped or missing`);
    }
    commentIds.add(cmid);
    commentRows.push([
      cmid,
      circuit,
      user,
      parent,
      content,
      0, // likes_count: triggers + recompute
      bool(cm.is_edited),
      time(cm.created_at, `comment ${cmid}`) ?? now,
      time(cm.updated_at, `comment ${cmid}`) ?? time(cm.created_at, `comment ${cmid}`) ?? now,
    ]);
    return true;
  };
  for (const cmid of byId.keys()) place(cmid);
  count("circuit_comments", data.circuit_comments.length, commentRows.length);

  // --- comment_likes -------------------------------------------------------
  const likeRows: SqlValue[][] = [];
  const likePairs = new Set<string>();
  for (const l of data.comment_likes) {
    const lid = id(l.id);
    const comment = id(l.comment_id);
    const user = id(l.user_id);
    if (!lid || !comment || !user || !commentIds.has(comment) || !profileIds.has(user)) {
      warn(`comment like ${lid ?? "?"}: comment or user missing, skipped`);
      continue;
    }
    const pair = `${comment}:${user}`;
    if (likePairs.has(pair)) continue;
    likePairs.add(pair);
    likeRows.push([lid, comment, user, time(l.created_at, `comment like ${lid}`) ?? now]);
  }
  count("comment_likes", data.comment_likes.length, likeRows.length);

  // --- circuit_flags -------------------------------------------------------
  const flagRows: SqlValue[][] = [];
  const flagIds = new Set<string>();
  for (const f of data.circuit_flags) {
    const fid = id(f.id);
    const circuit = id(f.circuit_id);
    if (!fid || flagIds.has(fid) || !circuit || !circuitIds.has(circuit)) {
      warn(`flag ${fid ?? "?"}: missing/duplicate id or circuit missing, skipped`);
      continue;
    }
    const person = (value: unknown, what: string) => {
      const p = id(value);
      if (p && !profileIds.has(p)) {
        warn(`flag ${fid}: ${what} has no profile, set NULL`);
        return null;
      }
      return p;
    };
    let reason = text(f.reason) ?? "other";
    if (!FLAG_REASONS.has(reason)) {
      warn(`flag ${fid}: reason ${reason} -> other`);
      reason = "other";
    }
    let status = text(f.status) ?? "pending";
    if (!FLAG_STATUSES.has(status)) {
      warn(`flag ${fid}: status ${status} -> pending`);
      status = "pending";
    }
    flagIds.add(fid);
    flagRows.push([
      fid,
      circuit,
      person(f.flagged_by, "flagged_by"),
      reason,
      text(f.details),
      status,
      person(f.reviewed_by, "reviewed_by"),
      time(f.reviewed_at, `flag ${fid}`),
      text(f.admin_notes),
      time(f.created_at, `flag ${fid}`) ?? now,
      time(f.updated_at, `flag ${fid}`) ?? time(f.created_at, `flag ${fid}`) ?? now,
    ]);
  }
  count("circuit_flags", data.circuit_flags.length, flagRows.length);

  // --- thumbnail_history ---------------------------------------------------
  const historyRows: SqlValue[][] = [];
  const historyKeys = new Set<string>();
  for (const h of data.thumbnail_history) {
    const hid = id(h.id);
    const circuit = id(h.circuit_id);
    const light = text(h.thumbnail_light_url);
    const dark = text(h.thumbnail_dark_url);
    const version = int(h.version, -1);
    if (!hid || !circuit || !circuitIds.has(circuit) || !light || !dark || version < 0) {
      warn(`thumbnail history ${hid ?? "?"}: circuit missing or incomplete row, skipped`);
      continue;
    }
    const key = `${circuit}:${version}`;
    if (historyKeys.has(key)) {
      warn(`thumbnail history ${hid}: duplicate version ${version}, skipped`);
      continue;
    }
    historyKeys.add(key);
    let by = id(h.regenerated_by);
    if (by && !profileIds.has(by)) {
      warn(`thumbnail history ${hid}: regenerated_by has no profile, set NULL`);
      by = null;
    }
    historyRows.push([
      hid,
      circuit,
      version,
      light,
      dark,
      by,
      time(h.regenerated_at, `thumbnail history ${hid}`) ?? now,
      bool(h.is_current),
      text(h.notes),
    ]);
  }
  count("thumbnail_history", data.thumbnail_history.length, historyRows.length);

  // --- SQL files -----------------------------------------------------------
  const plan: [string, Columns, SqlValue[][]][] = [
    ["profiles", ["id", "username", "avatar_url", "bio", "website", "github_url", "created_at", "updated_at"], profileRows],
    ["users_auth", ["user_id", "email", "email_verified", "role", "created_at", "last_sign_in_at"], authRows],
    [
      "import_batches",
      ["id", "batch_id", "source_type", "imported_by", "bot_user_id", "total_records", "successful_imports", "failed_imports", "status", "error_log", "started_at", "completed_at", "created_at"],
      batchRows,
    ],
    [
      "circuits",
      ["id", "slug", "title", "description", "user_id", "component_count", "wire_count", "net_count", "category", "tags", "license", "view_count", "copy_count", "favorite_count", "comment_count", "status", "sheet_size", "paper_size", "schematic_r2_url", "thumbnail_light_url", "thumbnail_dark_url", "thumbnail_version", "github_owner", "github_repo", "batch_import_id", "created_at", "updated_at"],
      circuitRows,
    ],
    ["favorites", ["id", "user_id", "circuit_id", "created_at"], favRows],
    [
      "circuit_comments",
      ["id", "circuit_id", "user_id", "parent_comment_id", "content", "likes_count", "is_edited", "created_at", "updated_at"],
      commentRows,
    ],
    ["comment_likes", ["id", "comment_id", "user_id", "created_at"], likeRows],
    [
      "circuit_flags",
      ["id", "circuit_id", "flagged_by", "reason", "details", "status", "reviewed_by", "reviewed_at", "admin_notes", "created_at", "updated_at"],
      flagRows,
    ],
    [
      "thumbnail_history",
      ["id", "circuit_id", "version", "thumbnail_light_url", "thumbnail_dark_url", "regenerated_by", "regenerated_at", "is_current", "notes"],
      historyRows,
    ],
  ];

  const files: SqlFile[] = [];
  plan.forEach(([table, columns, rows], i) => {
    files.push(...toFiles(i + 1, table, insertStatements(table, columns, rows, maxStatement), maxFile));
  });
  files.push({
    name: `${String(plan.length + 1).padStart(3, "0")}-recompute-counters.sql`,
    sql:
      FILE_HEADER("recompute counters") +
      "UPDATE circuits SET\n" +
      "  favorite_count = (SELECT count(*) FROM favorites f WHERE f.circuit_id = circuits.id),\n" +
      "  comment_count = (SELECT count(*) FROM circuit_comments cc WHERE cc.circuit_id = circuits.id);\n\n" +
      "UPDATE circuit_comments SET\n" +
      "  likes_count = (SELECT count(*) FROM comment_likes l WHERE l.comment_id = circuit_comments.id);\n\n" +
      "SELECT status, count(*) AS circuits FROM circuits GROUP BY status ORDER BY status;\n",
  });

  return {
    files,
    sources,
    report: {
      generatedAt: now,
      delisting: rule,
      tables,
      circuits: statusCounts,
      sources: {
        kept: kept.size,
        written: sources.length,
        skippedDelisted: skippedDelistedSources,
        skippedUnknown: skippedUnknownSources,
      },
      circuitsWithoutSource,
      delistedIds,
      privateIds,
      warnings,
    },
  };
}
