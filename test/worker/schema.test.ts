import { describe, expect, it } from "vitest";
import {
  ftsMatchExpression,
  likeContains,
  searchPublicCircuits,
} from "../../worker/search";
import { ALICE, BOB, addCircuit, addUser, testEnv } from "./helpers";

const count = (env: ReturnType<typeof testEnv>, sql: string, ...params: unknown[]) =>
  (env.DB.sqlite.prepare(sql).get(...params) as Record<string, number>).n;

function setup() {
  const env = testEnv();
  addUser(env, ALICE, "alice");
  addUser(env, BOB, "bob");
  return env;
}

describe("D1 schema triggers", () => {
  it("keeps favorite, comment and like counters in step", () => {
    const env = setup();
    const id = addCircuit(env, { user_id: ALICE });
    const db = env.DB.sqlite;
    db.prepare("INSERT INTO favorites (id, user_id, circuit_id) VALUES ('f1', ?, ?)").run(BOB, id);
    db.prepare("INSERT INTO favorites (id, user_id, circuit_id) VALUES ('f2', ?, ?)").run(ALICE, id);
    db.prepare(
      "INSERT INTO circuit_comments (id, circuit_id, user_id, content) VALUES ('c1', ?, ?, 'hi')",
    ).run(id, BOB);
    db.prepare(
      "INSERT INTO circuit_comments (id, circuit_id, user_id, parent_comment_id, content) VALUES ('c2', ?, ?, 'c1', 'reply')",
    ).run(id, ALICE);
    db.prepare("INSERT INTO comment_likes (id, comment_id, user_id) VALUES ('l1', 'c1', ?)").run(ALICE);

    const row = () =>
      db.prepare("SELECT favorite_count, comment_count FROM circuits WHERE id = ?").get(id) as {
        favorite_count: number;
        comment_count: number;
      };
    expect(row()).toEqual({ favorite_count: 2, comment_count: 2 });
    expect(count(env, "SELECT likes_count AS n FROM circuit_comments WHERE id = 'c1'")).toBe(1);

    // Deleting the parent comment cascades to the reply; both counts drop
    db.prepare("DELETE FROM circuit_comments WHERE id = 'c1'").run();
    expect(row().comment_count).toBe(0);

    // Deleting Bob cascades to his favourite on Alice's circuit
    db.prepare("DELETE FROM profiles WHERE id = ?").run(BOB);
    expect(row().favorite_count).toBe(1);
  });

  it("marks edited comments and bumps updated_at on content changes", () => {
    const env = setup();
    const id = addCircuit(env, { user_id: ALICE });
    const db = env.DB.sqlite;
    db.prepare(
      "INSERT INTO circuit_comments (id, circuit_id, user_id, content, updated_at) VALUES ('c1', ?, ?, 'hi', '2020-01-01T00:00:00.000Z')",
    ).run(id, BOB);
    db.prepare("UPDATE circuit_comments SET likes_count = 3 WHERE id = 'c1'").run();
    expect(db.prepare("SELECT is_edited FROM circuit_comments").get()).toEqual({ is_edited: 0 });
    db.prepare("UPDATE circuit_comments SET content = 'hello' WHERE id = 'c1'").run();
    const after = db.prepare("SELECT is_edited, updated_at FROM circuit_comments").get() as {
      is_edited: number;
      updated_at: string;
    };
    expect(after.is_edited).toBe(1);
    expect(after.updated_at > "2020-01-01T00:00:00.000Z").toBe(true);
  });

  it("bumps circuits.updated_at for content edits, not counters", () => {
    const env = setup();
    const id = addCircuit(env, { user_id: ALICE });
    const db = env.DB.sqlite;
    db.prepare("UPDATE circuits SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    db.prepare("UPDATE circuits SET view_count = view_count + 1 WHERE id = ?").run(id);
    expect(db.prepare("SELECT updated_at FROM circuits").get()).toEqual({
      updated_at: "2020-01-01T00:00:00.000Z",
    });
    db.prepare("UPDATE circuits SET title = 'New' WHERE id = ?").run(id);
    expect(
      (db.prepare("SELECT updated_at FROM circuits").get() as { updated_at: string }).updated_at >
        "2020-01-01T00:00:00.000Z",
    ).toBe(true);
  });

  it("enforces slug, tags and status constraints", () => {
    const env = setup();
    expect(() => addCircuit(env, { user_id: ALICE, slug: "Bad Slug" })).toThrow(/slug_format/);
    expect(() =>
      env.DB.sqlite
        .prepare("INSERT INTO circuits (id, slug, title, user_id, tags) VALUES ('x', 'x', 't', ?, '{}')")
        .run(ALICE),
    ).toThrow(/tags_array/);
    expect(() =>
      addCircuit(env, { user_id: ALICE, status: "hidden" as "public" }),
    ).toThrow(/CHECK/);
  });

  it("indexes non-delisted circuits for search and follows status changes", () => {
    const env = setup();
    const id = addCircuit(env, { user_id: ALICE, title: "Buck regulator", tags: ["power"] });
    const del = addCircuit(env, { user_id: ALICE, title: "Buck delisted", status: "delisted" });
    const indexed = () =>
      (env.DB.sqlite.prepare("SELECT circuit_id FROM circuits_fts").all() as { circuit_id: string }[])
        .map((r) => r.circuit_id)
        .sort();
    expect(indexed()).toEqual([id]);

    env.DB.sqlite.prepare("UPDATE circuits SET status = 'delisted' WHERE id = ?").run(id);
    expect(indexed()).toEqual([]);
    env.DB.sqlite.prepare("UPDATE circuits SET status = 'public' WHERE id = ?").run(del);
    expect(indexed()).toEqual([del]);
    env.DB.sqlite.prepare("DELETE FROM circuits WHERE id = ?").run(del);
    expect(indexed()).toEqual([]);
  });
});

describe("search", () => {
  it("quotes every word so FTS syntax in queries is inert", () => {
    expect(ftsMatchExpression('LDO "3.3V" OR NEAR(x)')).toBe(
      '"ldo"* "3"* "3v"* "or"* "near"* "x"*',
    );
    expect(ftsMatchExpression("  --  ")).toBeNull();
    expect(likeContains("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });

  const params = {
    category: null,
    tag: null,
    license: null,
    excludeImported: false,
    sort: "relevance",
    limit: 50,
    offset: 0,
  };

  it("ranks tag matches over title matches over description matches", async () => {
    const env = setup();
    const desc = addCircuit(env, {
      user_id: ALICE,
      slug: "desc",
      title: "Power board",
      description: "Uses an ldo for the rail",
      copy_count: 100,
    });
    const title = addCircuit(env, { user_id: ALICE, slug: "title", title: "LDO regulator" });
    const tag = addCircuit(env, { user_id: BOB, slug: "tag", title: "Supply", tags: ["ldo"] });
    addCircuit(env, { user_id: BOB, slug: "other", title: "Op amp", description: "buffer" });

    const rows = await searchPublicCircuits(env.DB, { ...params, query: "ldo" });
    expect(rows.map((r) => r.id)).toEqual([tag, title, desc]);
    expect(rows[0].user_username).toBe("bob");
  });

  it("matches stems and partial words, and only public circuits", async () => {
    const env = setup();
    const stem = addCircuit(env, { user_id: ALICE, slug: "a", title: "Voltage regulators" });
    const partial = addCircuit(env, { user_id: ALICE, slug: "b", title: "Board", tags: ["atsamd21"] });
    addCircuit(env, { user_id: ALICE, slug: "c", title: "Private regulator", status: "private" });
    addCircuit(env, { user_id: ALICE, slug: "d", title: "Old regulator", status: "delisted" });

    expect((await searchPublicCircuits(env.DB, { ...params, query: "regulator" })).map((r) => r.id)).toEqual([stem]);
    expect((await searchPublicCircuits(env.DB, { ...params, query: "atsamd" })).map((r) => r.id)).toEqual([partial]);
  });

  it("applies filters and the imported filter", async () => {
    const env = setup();
    env.DB.sqlite.prepare("INSERT INTO import_batches (id, batch_id) VALUES ('b1', 'b1')").run();
    const mine = addCircuit(env, { user_id: ALICE, slug: "a", title: "Sensor A", category: "Sensors", tags: ["i2c"] });
    addCircuit(env, { user_id: ALICE, slug: "b", title: "Sensor B", category: "Power", tags: ["i2c"] });
    addCircuit(env, { user_id: ALICE, slug: "c", title: "Sensor C", category: "Sensors", batch_import_id: "b1" });

    const rows = await searchPublicCircuits(env.DB, {
      ...params,
      query: "sensor",
      category: "Sensors",
      excludeImported: true,
    });
    expect(rows.map((r) => r.id)).toEqual([mine]);
    const tagged = await searchPublicCircuits(env.DB, { ...params, query: "sensor", tag: "i2c" });
    expect(tagged).toHaveLength(2);
  });
});
