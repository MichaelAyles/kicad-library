import { describe, expect, it } from "vitest";
import {
  DELIST_BATCH_ID,
  circuitStatus,
  generateImport,
  insertStatements,
  repairSlug,
  repairUsername,
  type ExportData,
  type GenerateOptions,
} from "../../scripts/migrate/lib/generate";
import { applyScript, uploadSourcesScript } from "../../scripts/migrate/lib/scripts";
import { isoTime, stringArray } from "../../scripts/migrate/lib/values";
import { sqlLiteral } from "../../scripts/lib/sql";
import { migratedDatabase } from "./sqlite";

// Synthetic ids (uppercase on purpose: the generator lowercases)
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const GHOST = "99999999-9999-4999-8999-999999999999";
const OTHER_BATCH = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C_PUBLIC = "c0000000-0000-4000-8000-000000000001";
const C_PRIVATE = "c0000000-0000-4000-8000-000000000002";
const C_DELISTED = "c0000000-0000-4000-8000-000000000003";
const C_LATE_BATCH = "c0000000-0000-4000-8000-000000000004";
const C_OTHER_BATCH = "c0000000-0000-4000-8000-000000000005";
const C_ORPHAN = "c0000000-0000-4000-8000-000000000006";

function fixture(): ExportData {
  return {
    profiles: [
      { id: ALICE.toUpperCase(), username: "alice", bio: "It's me", created_at: "2025-01-01 10:00:00.123456+00" },
      { id: BOB, username: "bob smith!", created_at: "2025-01-02T00:00:00Z" },
    ],
    auth_users: [
      {
        id: ALICE,
        email: "Alice@Example.COM",
        email_confirmed_at: "2025-01-01T00:00:00Z",
        app_metadata: { role: "admin", provider: "email" },
        user_metadata: { full_name: "Alice A" },
        created_at: "2025-01-01T00:00:00Z",
        last_sign_in_at: "2025-06-01T00:00:00Z",
        encrypted_password: "$2a$10$" + "a".repeat(53),
      },
      { id: BOB, email: "bob@example.com", app_metadata: {}, created_at: "2025-01-02T00:00:00Z" },
      { id: GHOST, email: "ghost@example.com" },
    ],
    import_batches: [
      { id: DELIST_BATCH_ID, batch_id: "scrape-1", status: "completed", bot_user_id: BOB, error_log: { n: 1 } },
      { id: OTHER_BATCH, batch_id: "scrape-2", status: "weird" },
    ],
    circuits: [
      {
        id: C_PUBLIC,
        slug: "ldo-regulator",
        title: "LDO regulator with 'quotes'",
        description: "Line one\nline two; DROP TABLE circuits; --",
        user_id: ALICE,
        tags: ["power", "ldo"],
        is_public: true,
        view_count: 7,
        copy_count: 3,
        favorite_count: 99, // stale value from the export: must be recomputed
        comment_count: 42,
        thumbnail_version: 2,
        created_at: "2025-03-01T00:00:00Z",
        search_vector: "'ldo':1",
        file_path: null,
      },
      { id: C_PRIVATE, slug: "secret", title: "Secret", description: null, user_id: BOB, tags: "{a,\"b c\"}", is_public: false, sheet_size: "A3", schematic_r2_url: "https://r2.example/schematics/secret.kicad_sch" },
      {
        id: C_DELISTED,
        slug: "Scraped Thing",
        title: "Scraped regulator",
        description: "",
        user_id: BOB,
        tags: ["regulator"],
        is_public: true,
        batch_import_id: DELIST_BATCH_ID.toUpperCase(),
        created_at: "2025-10-31 23:59:59+00",
      },
      {
        id: C_LATE_BATCH,
        slug: "late",
        title: "Late scrape",
        user_id: BOB,
        tags: [],
        is_public: true,
        batch_import_id: DELIST_BATCH_ID,
        created_at: "2025-11-01T00:00:00Z",
      },
      {
        id: C_OTHER_BATCH,
        slug: "other",
        title: "Other batch",
        user_id: BOB,
        is_public: true,
        batch_import_id: OTHER_BATCH,
        created_at: "2024-01-01T00:00:00Z",
      },
      { id: C_ORPHAN, slug: "orphan", title: "Orphan", user_id: GHOST },
    ],
    rawSexprKept: [
      { id: C_PUBLIC, slug: "ldo-regulator", raw_sexpr: "(kicad_sch (paper \"A4\"))" },
      { id: C_DELISTED, slug: "scraped-thing", raw_sexpr: "(kicad_sch)" },
      { id: GHOST, raw_sexpr: "(kicad_sch)" },
    ],
    favorites: [
      { id: "f1", user_id: BOB, circuit_id: C_PUBLIC },
      { id: "f2", user_id: ALICE, circuit_id: C_PUBLIC },
      { id: "f3", user_id: ALICE, circuit_id: C_PUBLIC }, // duplicate pair
      { id: "f4", user_id: GHOST, circuit_id: C_PUBLIC },
      { id: "f5", user_id: ALICE, circuit_id: C_ORPHAN },
    ],
    circuit_comments: [
      // reply listed before its parent
      { id: "cm2", circuit_id: C_PUBLIC, user_id: ALICE, parent_comment_id: "cm1", content: "Thanks", likes_count: 5 },
      { id: "cm1", circuit_id: C_PUBLIC, user_id: BOB, content: "Nice", is_edited: true, created_at: "2025-03-02T00:00:00Z" },
      { id: "cm3", circuit_id: C_PUBLIC, user_id: GHOST, content: "From a deleted user" },
      { id: "cm4", circuit_id: C_PUBLIC, user_id: ALICE, parent_comment_id: "cm3", content: "Reply to the orphan" },
      { id: "cm5", circuit_id: C_PUBLIC, user_id: ALICE, content: "" },
    ],
    comment_likes: [
      { id: "l1", comment_id: "cm1", user_id: ALICE },
      { id: "l2", comment_id: "cm1", user_id: BOB },
      { id: "l3", comment_id: "cm3", user_id: BOB },
    ],
    circuit_flags: [
      { id: "fl1", circuit_id: C_PUBLIC, flagged_by: GHOST, reason: "spam", status: "pending" },
      { id: "fl2", circuit_id: C_PUBLIC, flagged_by: BOB, reason: "something_new", status: "escalated", reviewed_by: ALICE },
      { id: "fl3", circuit_id: C_ORPHAN, reason: "spam" },
    ],
    thumbnail_history: [
      { id: "h1", circuit_id: C_PUBLIC, version: 1, thumbnail_light_url: "l1", thumbnail_dark_url: "d1", regenerated_by: GHOST, is_current: false },
      { id: "h2", circuit_id: C_PUBLIC, version: 2, thumbnail_light_url: "l2", thumbnail_dark_url: "d2", regenerated_by: ALICE, is_current: true },
      { id: "h3", circuit_id: C_PUBLIC, version: 3, thumbnail_light_url: null, thumbnail_dark_url: "d3" },
    ],
  };
}

const OPTIONS: GenerateOptions = {
  detectPaperSize: () => "A2",
  now: "2026-01-01T00:00:00.000Z",
};

function apply(files: { sql: string }[]) {
  const db = migratedDatabase();
  for (const f of files) db.exec(`BEGIN;\n${f.sql}\nCOMMIT;`);
  return db;
}

describe("generateImport", () => {
  it("imports into the D1 schema with delisting, counters and auth rows", () => {
    const { files, sources, report } = generateImport(fixture(), OPTIONS);
    const db = apply(files);

    const status = Object.fromEntries(
      (db.prepare("SELECT id, status FROM circuits").all() as { id: string; status: string }[]).map((r) => [
        r.id,
        r.status,
      ]),
    );
    expect(status).toEqual({
      [C_PUBLIC]: "public",
      [C_PRIVATE]: "private",
      [C_DELISTED]: "delisted",
      [C_LATE_BATCH]: "public",
      [C_OTHER_BATCH]: "public",
    });
    expect(report.circuits).toEqual({ public: 3, private: 1, delisted: 1 });
    expect(report.delistedIds).toEqual([C_DELISTED]);
    expect(report.privateIds).toEqual([C_PRIVATE]);
    // Non-public circuits never point at the public bucket
    expect(
      db.prepare("SELECT schematic_r2_url AS u FROM circuits WHERE id = ?").get(C_PRIVATE),
    ).toEqual({ u: null });

    // Counters come from the imported rows, not the export, and aren't doubled
    const pub = db.prepare("SELECT * FROM circuits WHERE id = ?").get(C_PUBLIC) as Record<string, unknown>;
    expect(pub).toMatchObject({
      favorite_count: 2,
      comment_count: 2,
      view_count: 7,
      copy_count: 3,
      thumbnail_version: 2,
      tags: '["power","ldo"]',
      title: "LDO regulator with 'quotes'",
      description: "Line one\nline two; DROP TABLE circuits; --",
      paper_size: "A2", // detected (no sheet_size)
      created_at: "2025-03-01T00:00:00.000Z",
    });
    expect(db.prepare("SELECT likes_count FROM circuit_comments WHERE id = 'cm1'").get()).toEqual({ likes_count: 2 });
    expect(db.prepare("SELECT likes_count FROM circuit_comments WHERE id = 'cm2'").get()).toEqual({ likes_count: 0 });
    expect(db.prepare("SELECT tags, paper_size, description FROM circuits WHERE id = ?").get(C_PRIVATE)).toEqual({
      tags: '["a","b c"]',
      paper_size: null, // no kept source
      description: "",
    });

    // Profiles: ids lowercased, usernames repaired, timestamps normalised
    expect(db.prepare("SELECT id, username, created_at FROM profiles ORDER BY username").all()).toEqual([
      { id: ALICE, username: "alice", created_at: "2025-01-01T10:00:00.123Z" },
      { id: BOB, username: "bob_smith_", created_at: "2025-01-02T00:00:00.000Z" },
    ]);
    expect(db.prepare("SELECT user_id, email, email_verified, role, workos_user_id FROM users_auth ORDER BY email").all()).toEqual([
      { user_id: ALICE, email: "alice@example.com", email_verified: 1, role: "admin", workos_user_id: null },
      { user_id: BOB, email: "bob@example.com", email_verified: 0, role: "user", workos_user_id: null },
    ]);

    // Delisted circuits are not searchable; others are
    const fts = (db.prepare("SELECT circuit_id FROM circuits_fts ORDER BY circuit_id").all() as { circuit_id: string }[]).map(
      (r) => r.circuit_id,
    );
    expect(fts).toEqual([C_PUBLIC, C_PRIVATE, C_LATE_BATCH, C_OTHER_BATCH].sort());
    expect(db.prepare("SELECT count(*) AS n FROM circuits_fts WHERE circuits_fts MATCH 'regulator'").get()).toEqual({ n: 1 });

    // Sources: only kept, known, non-delisted circuits
    expect(sources.map((s) => s.id)).toEqual([C_PUBLIC]);
    expect(report.sources).toEqual({ kept: 3, written: 1, skippedDelisted: 1, skippedUnknown: 1 });
    expect(report.circuitsWithoutSource.sort()).toEqual([C_PRIVATE, C_LATE_BATCH, C_OTHER_BATCH].sort());
  });

  it("skips orphans and repairs values the schema would reject", () => {
    const { files, report } = generateImport(fixture(), OPTIONS);
    const db = apply(files);
    const ids = (table: string) =>
      (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map((r) => r.id);

    expect(ids("circuits")).not.toContain(C_ORPHAN);
    expect(ids("favorites")).toEqual(["f1", "f2"]);
    expect(ids("circuit_comments")).toEqual(["cm1", "cm2"]);
    expect(ids("comment_likes")).toEqual(["l1", "l2"]);
    expect(ids("thumbnail_history")).toEqual(["h1", "h2"]);
    expect(db.prepare("SELECT regenerated_by FROM thumbnail_history WHERE id = 'h1'").get()).toEqual({ regenerated_by: null });
    expect(db.prepare("SELECT id, flagged_by, reason, status, reviewed_by FROM circuit_flags ORDER BY id").all()).toEqual([
      { id: "fl1", flagged_by: null, reason: "spam", status: "pending", reviewed_by: null },
      { id: "fl2", flagged_by: BOB, reason: "other", status: "pending", reviewed_by: ALICE },
    ]);
    expect(db.prepare("SELECT slug FROM circuits WHERE id = ?").get(C_DELISTED)).toEqual({ slug: "scraped-thing" });
    expect(db.prepare("SELECT status, error_log FROM import_batches ORDER BY batch_id").all()).toEqual([
      { status: "completed", error_log: '{"n":1}' },
      { status: "partial", error_log: null },
    ]);

    expect(report.tables.circuits).toEqual({ input: 6, written: 5, skipped: 1 });
    expect(report.tables.users_auth).toEqual({ input: 3, written: 2, skipped: 1 });
    // Warnings name ids, never emails
    expect(report.warnings.join("\n")).not.toMatch(/@/);
    expect(report.warnings).toContain(`circuit ${C_ORPHAN}: owner ${GHOST} has no profile, skipped`);
    expect(report.warnings).toContain("comment cm4: parent cm3 skipped or missing, skipped");
  });

  it("can be applied twice without changing anything", () => {
    const { files } = generateImport(fixture(), OPTIONS);
    const db = apply(files);
    const snapshot = () =>
      JSON.stringify([
        db.prepare("SELECT * FROM circuits ORDER BY id").all(),
        db.prepare("SELECT * FROM circuit_comments ORDER BY id").all(),
      ]);
    const before = snapshot();
    for (const f of files) db.exec(`BEGIN;\n${f.sql}\nCOMMIT;`);
    expect(snapshot()).toBe(before);
  });

  it("keeps every statement under the size limit and splits files", () => {
    const data = fixture();
    for (let i = 0; i < 40; i++) {
      data.circuits.push({
        id: `d0000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        slug: `bulk-${i}`,
        title: `Bulk ${i}`,
        description: "x".repeat(300),
        user_id: ALICE,
      });
    }
    const max = 2_000;
    const { files } = generateImport(data, { ...OPTIONS, maxStatementBytes: max, maxFileBytes: 6_000 });
    const statements = files.flatMap((f) => f.sql.split(/;\n/).filter((s) => s.includes("INSERT")));
    expect(statements.length).toBeGreaterThan(5);
    for (const s of statements) expect(Buffer.byteLength(s) + 2).toBeLessThanOrEqual(max);
    expect(files.filter((f) => /-circuits-\d\d\.sql$/.test(f.name)).length).toBeGreaterThan(1);
    expect(files.map((f) => f.name)).toEqual([...files.map((f) => f.name)].sort());
    for (const f of files) expect(f.sql).toContain("PRAGMA defer_foreign_keys = true;");

    const db = apply(files);
    expect(db.prepare("SELECT count(*) AS n FROM circuits").get()).toEqual({ n: 45 });
  });

  it("rejects a single row over the statement limit", () => {
    expect(() => insertStatements("t", ["id", "v"], [["x", "y".repeat(500)]], 200)).toThrow(/id x/);
  });

  it("honours overridden delisting rules", () => {
    const { report } = generateImport(fixture(), {
      ...OPTIONS,
      delistBatchId: OTHER_BATCH,
      delistBefore: "2030-01-01",
    });
    expect(report.circuits).toEqual({ public: 3, private: 1, delisted: 1 });
    expect(report.delisting).toEqual({ batchId: OTHER_BATCH, before: "2030-01-01T00:00:00.000Z" });
  });
});

describe("helpers", () => {
  it("decides status", () => {
    const batch = DELIST_BATCH_ID;
    expect(circuitStatus({ is_public: true, batch_import_id: batch, created_at: "2025-10-31T23:59:59.999Z" })).toBe("delisted");
    expect(circuitStatus({ is_public: false, batch_import_id: batch, created_at: "2025-01-01" })).toBe("delisted");
    expect(circuitStatus({ is_public: true, batch_import_id: batch, created_at: "2025-11-01T00:00:00Z" })).toBe("public");
    expect(circuitStatus({ is_public: true, batch_import_id: batch, created_at: null })).toBe("public");
    expect(circuitStatus({ is_public: false })).toBe("private");
    expect(circuitStatus({})).toBe("public");
  });

  it("escapes SQL literals", () => {
    expect(sqlLiteral("it's")).toBe("'it''s'");
    expect(sqlLiteral("a\\b\n")).toBe("'a\\b\n'");
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(true)).toBe("1");
    expect(sqlLiteral(2.5)).toBe("2.5");
    expect(() => sqlLiteral("a\0b")).toThrow(/NUL/);
    expect(() => sqlLiteral(Number.NaN)).toThrow();
  });

  it("normalises Postgres values", () => {
    expect(isoTime("2025-10-31 23:59:59.1234+00")).toBe("2025-10-31T23:59:59.123Z");
    expect(isoTime("2025-10-31 23:59:59+02")).toBe("2025-10-31T21:59:59.000Z");
    expect(isoTime("2025-10-31T23:59:59.5+0530")).toBe("2025-10-31T18:29:59.500Z");
    expect(isoTime("not a date")).toBeNull();
    expect(stringArray('{a,"b,c","d\\"e"}')).toEqual(["a", "b,c", 'd"e']);
    expect(stringArray('["x"]')).toEqual(["x"]);
    expect(stringArray(42)).toBeNull();
    expect(repairUsername("ab", "abcdef12-0000")).toBe("user_abcdef12");
    expect(repairUsername("héllo wörld", "x")).toBe("h_llo_w_rld");
    expect(repairSlug("Hello  World!", "x")).toBe("hello-world");
  });

  it("writes shell scripts that only reference safe names", () => {
    const apply = applyScript(["001-profiles.sql"]);
    expect(apply).toContain('wrangler d1 execute circuitsnips "${TARGET[@]}" --yes --file "$HERE/001-profiles.sql"');
    const upload = uploadSourcesScript([C_PUBLIC]);
    expect(upload).toContain(`"circuitsnips-sources/sources/${C_PUBLIC}.kicad_sch"`);
    expect(upload).toContain('--cache-control "private, no-store"');
    expect(() => uploadSourcesScript(["$(rm -rf /)"])).toThrow(/Unsafe/);
  });
});
