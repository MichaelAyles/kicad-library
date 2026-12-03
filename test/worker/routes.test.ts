import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../worker/index";
import { circuitReadAccess, statusForVisibility } from "../../worker/authz";
import { quickSchematicCheck } from "../../src/lib/schematic-check";
import {
  ADMIN,
  ALICE,
  BOB,
  addCircuit,
  addUser,
  req,
  sessionCookie,
  testEnv,
  url,
  type TestEnv,
} from "./helpers";

const SNIPPET = `(lib_symbols (symbol "Device:R" (property "Reference" "R")))
(symbol (lib_id "Device:R") (at 100 100 0) (uuid "aaaa"))
(wire (pts (xy 0 0) (xy 10 0)))`;

let env: TestEnv;
let alice: string;
let bob: string;
let admin: string;

beforeEach(async () => {
  env = testEnv({ ADMIN_API_KEY: "admin-key" });
  addUser(env, ALICE, "alice");
  addUser(env, BOB, "bob");
  addUser(env, ADMIN, "admin", { role: "admin" });
  alice = await sessionCookie(env, ALICE);
  bob = await sessionCookie(env, BOB);
  admin = await sessionCookie(env, ADMIN);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const json = async (res: Response) => (await res.json()) as any;

function createBody(overrides: Record<string, unknown> = {}) {
  return {
    title: "My Divider",
    description: "A resistor",
    tags: ["Passive", "passive"],
    license: "MIT",
    category: "Analog",
    is_public: true,
    sheet_size: null,
    paper_size: "A3",
    component_count: 1,
    wire_count: 1,
    net_count: 0,
    raw_sexpr: SNIPPET,
    ...overrides,
  };
}

describe("authorization rules", () => {
  const viewer = (id: string, isAdmin = false) => ({ id, isAdmin });
  it("maps statuses to read access like the old RLS", () => {
    const own = { user_id: ALICE };
    expect(circuitReadAccess({ ...own, status: "public" }, null)).toBe("ok");
    expect(circuitReadAccess({ ...own, status: "private" }, null)).toBe("not_found");
    expect(circuitReadAccess({ ...own, status: "private" }, viewer(BOB))).toBe("not_found");
    expect(circuitReadAccess({ ...own, status: "private" }, viewer(ALICE))).toBe("ok");
    expect(circuitReadAccess({ ...own, status: "private" }, viewer(BOB, true))).toBe("ok");
    expect(circuitReadAccess({ ...own, status: "delisted" }, viewer(ALICE))).toBe("gone");
    expect(circuitReadAccess({ ...own, status: "delisted" }, viewer(BOB, true))).toBe("ok");
  });

  it("never lets an owner relist a delisted circuit", () => {
    expect(statusForVisibility("delisted", true)).toBe("delisted");
    expect(statusForVisibility("private", true)).toBe("public");
    expect(statusForVisibility("public", false)).toBe("private");
  });
});

describe("quickSchematicCheck", () => {
  it("accepts snippets and full files, rejects junk", () => {
    expect(quickSchematicCheck(SNIPPET).ok).toBe(true);
    expect(quickSchematicCheck('(kicad_sch (version 1) (title "a)b"))').ok).toBe(true);
    expect(quickSchematicCheck("<!DOCTYPE html>").ok).toBe(false);
    expect(quickSchematicCheck("(wire (pts)").ok).toBe(false);
    expect(quickSchematicCheck("(wire))(").ok).toBe(false);
    expect(quickSchematicCheck('(kicad_pcb (version 1))').ok).toBe(false);
    expect(quickSchematicCheck("x".repeat(1024 * 1024 + 1)).ok).toBe(false);
  });
});

describe("POST /api/circuits", () => {
  it("requires a session", async () => {
    const res = await app.request(url("/api/circuits"), req("POST", createBody()), env);
    expect(res.status).toBe(401);
  });

  it("stores metadata in D1 and the source + processed file in R2", async () => {
    const res = await app.request(
      url("/api/circuits"),
      req("POST", createBody(), { cookie: alice }),
      env,
    );
    expect(res.status).toBe(201);
    const { id, slug } = await json(res);
    expect(slug).toBe("my-divider");

    const row = env.DB.sqlite.prepare("SELECT * FROM circuits WHERE id = ?").get(id) as any;
    expect(row).toMatchObject({
      user_id: ALICE,
      status: "public",
      tags: '["passive"]',
      paper_size: "A3",
      sheet_size: null,
      component_count: 1,
      view_count: 0,
      thumbnail_version: 0,
    });
    expect(row.schematic_r2_url).toMatch(
      new RegExp(`^https://pub.example.r2.dev/schematics/${id}.kicad_sch\\?v=\\d+$`),
    );
    expect(env.privateBucket.objects.get(`sources/${id}.kicad_sch`)?.body).toBe(SNIPPET);
    const processed = env.bucket.objects.get(`schematics/${id}.kicad_sch`)?.body as string;
    expect(processed).toContain('(paper "A3")');
    expect(processed).toContain("(kicad_sch");

    // Same title again: next free slug
    const again = await app.request(
      url("/api/circuits"),
      req("POST", createBody(), { cookie: bob }),
      env,
    );
    expect((await json(again)).slug).toBe("my-divider-2");
  });

  it("rejects extra fields and invalid schematics", async () => {
    const extra = await app.request(
      url("/api/circuits"),
      req("POST", createBody({ view_count: 1000 }), { cookie: alice }),
      env,
    );
    expect(extra.status).toBe(400);
    const junk = await app.request(
      url("/api/circuits"),
      req("POST", createBody({ raw_sexpr: "<html></html>" }), { cookie: alice }),
      env,
    );
    expect(junk.status).toBe(400);
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM circuits").get()).toEqual({ n: 0 });
  });

  it("rolls back the row when R2 fails", async () => {
    env.bucket.put.mockRejectedValueOnce(new Error("R2 down"));
    const res = await app.request(
      url("/api/circuits"),
      req("POST", createBody(), { cookie: alice }),
      env,
    );
    expect(res.status).toBe(502);
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM circuits").get()).toEqual({ n: 0 });
  });
});

describe("reading circuits", () => {
  it("hides private circuits from everyone but the owner and admins", async () => {
    addCircuit(env, { user_id: ALICE, slug: "secret", status: "private" });
    const get = (cookie?: string) =>
      app.request(url("/api/circuits/by-slug/secret"), req("GET", undefined, { cookie }), env);
    expect((await get()).status).toBe(404);
    expect((await get(bob)).status).toBe(404);
    expect((await get(alice)).status).toBe(200);
    expect((await get(admin)).status).toBe(200);
  });

  it("returns the circuit with its owner and the caller's favourite", async () => {
    const id = addCircuit(env, { user_id: ALICE, slug: "pub", tags: ["a", "b"] });
    env.DB.sqlite
      .prepare("INSERT INTO favorites (id, user_id, circuit_id) VALUES ('f', ?, ?)")
      .run(BOB, id);
    const res = await app.request(
      url("/api/circuits/by-slug/pub"),
      req("GET", undefined, { cookie: bob }),
      env,
    );
    const body = await json(res);
    expect(body.is_favorited).toBe(true);
    expect(body.circuit).toMatchObject({
      id,
      tags: ["a", "b"],
      is_public: true,
      user: { id: ALICE, username: "alice" },
    });
    expect(body.circuit).not.toHaveProperty("batch_import_id");
  });

  it("serves the original source only to those who may read it", async () => {
    const id = addCircuit(env, { user_id: ALICE, slug: "p", status: "private" });
    env.privateBucket.objects.set(`sources/${id}.kicad_sch`, { body: SNIPPET });
    const get = (cookie?: string) =>
      app.request(url(`/api/circuits/${id}/source`), req("GET", undefined, { cookie }), env);
    expect((await get(bob)).status).toBe(404);
    const own = await get(alice);
    expect(own.status).toBe(200);
    expect(await own.text()).toBe(SNIPPET);
  });

  it("lists public circuits with a total", async () => {
    addCircuit(env, { user_id: ALICE, copy_count: 5 });
    addCircuit(env, { user_id: ALICE, copy_count: 9 });
    addCircuit(env, { user_id: ALICE, status: "private" });
    addCircuit(env, { user_id: ALICE, status: "delisted" });
    const res = await app.request(url("/api/circuits?sort=copies&limit=10"), req("GET"), env);
    const body = await json(res);
    expect(body.total).toBe(2);
    expect(body.circuits.map((c: any) => c.copy_count)).toEqual([9, 5]);
  });
});

describe("delisted circuits", () => {
  let id: string;
  beforeEach(() => {
    id = addCircuit(env, { user_id: ALICE, slug: "old-scrape", status: "delisted" });
    env.privateBucket.objects.set(`sources/${id}.kicad_sch`, { body: SNIPPET });
  });

  it("answer 410 on the page, the API, the source and the schematic route", async () => {
    const page = await app.request(url("/circuit/old-scrape"), req("GET"), env);
    expect(page.status).toBe(410);
    expect(await page.text()).toContain("no longer available");
    expect((await app.request(url("/circuit/old-scrape.txt"), req("GET"), env)).status).toBe(410);
    expect((await app.request(url("/circuit/old-scrape/edit"), req("GET"), env)).status).toBe(410);

    const api = await app.request(url("/api/circuits/by-slug/old-scrape"), req("GET", undefined, { cookie: alice }), env);
    expect(api.status).toBe(410);
    expect((await app.request(url(`/api/circuits/${id}/source`), req("GET"), env)).status).toBe(410);
    expect(
      (await app.request(url("/api/schematic/old-scrape.kicad_sch"), req("GET"), env)).status,
    ).toBe(410);
  });

  it("are left out of search, tags and stats", async () => {
    addCircuit(env, { user_id: ALICE, slug: "live", tags: ["scrape"], title: "Live scrape" });
    const search = await json(await app.request(url("/api/search?q=scrape"), req("GET"), env));
    expect(search.circuits.map((c: any) => c.slug)).toEqual(["live"]);
    const stats = await json(await app.request(url("/api/stats"), req("GET"), env));
    expect(stats.circuits).toBe(1);
  });

  it("can't be relisted by their owner", async () => {
    const res = await app.request(
      url(`/api/circuits/${id}`),
      req(
        "PUT",
        { title: "t", description: "d", tags: ["x"], license: "MIT", is_public: true },
        { cookie: alice },
      ),
      env,
    );
    expect(res.status).toBe(200);
    expect(env.DB.sqlite.prepare("SELECT status FROM circuits WHERE id = ?").get(id)).toEqual({
      status: "delisted",
    });
  });

  it("other slugs still get the shell page", async () => {
    (env.ASSETS.fetch as any).mockResolvedValueOnce(new Response("shell", { status: 200 }));
    const res = await app.request(url("/circuit/brand-new"), req("GET"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
  });
});

describe("editing and deleting", () => {
  const edit = {
    title: "Renamed",
    description: "New text",
    tags: ["x"],
    license: "MIT",
    is_public: false,
    sheet_size: "A2",
  };

  it("lets only the owner edit, and rebuilds the R2 schematic", async () => {
    const id = addCircuit(env, { user_id: ALICE, slug: "mine" });
    env.privateBucket.objects.set(`sources/${id}.kicad_sch`, { body: SNIPPET });

    const other = await app.request(url(`/api/circuits/${id}`), req("PUT", edit, { cookie: bob }), env);
    expect(other.status).toBe(403);

    const res = await app.request(url(`/api/circuits/${id}`), req("PUT", edit, { cookie: alice }), env);
    expect(res.status).toBe(200);
    const row = env.DB.sqlite.prepare("SELECT * FROM circuits WHERE id = ?").get(id) as any;
    expect(row).toMatchObject({ title: "Renamed", status: "private", sheet_size: "A2", paper_size: "A2" });
    // Now private: the rebuilt file is only in the private bucket
    expect(env.bucket.objects.has(`schematics/${id}.kicad_sch`)).toBe(false);
    expect(env.privateBucket.objects.get(`schematics/${id}.kicad_sch`)?.body).toContain('(paper "A2")');
    expect(env.privateBucket.objects.get(`schematics/${id}.kicad_sch`)?.body).toContain('"Renamed"');
    expect(row.schematic_r2_url).toBeNull();
  });

  it("refuses thumbnails outside the circuit's own R2 folder", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    const res = await app.request(
      url(`/api/circuits/${id}`),
      req(
        "PUT",
        {
          thumbnail_light_url: "https://evil.example/x.png",
          thumbnail_dark_url: `https://pub.example.r2.dev/thumbnails/${id}/v1-dark.png`,
        },
        { cookie: alice },
      ),
      env,
    );
    expect(res.status).toBe(400);
  });

  it("deletes with R2 cleanup, owner only", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    env.privateBucket.objects.set(`sources/${id}.kicad_sch`, { body: SNIPPET });
    env.bucket.objects.set(`thumbnails/${id}/v1-light.png`, { body: "png" });

    expect(
      (await app.request(url(`/api/circuits/${id}`), req("DELETE", undefined, { cookie: bob }), env)).status,
    ).toBe(403);
    const res = await app.request(url(`/api/circuits/${id}`), req("DELETE", undefined, { cookie: alice }), env);
    expect(res.status).toBe(200);
    expect(env.bucket.objects.size).toBe(0);
    expect(env.privateBucket.objects.size).toBe(0);
  });
});

describe("counters and favourites", () => {
  it("increments views and copies; nobody can write counters directly", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    await app.request(url(`/api/circuits/${id}/view`), req("POST"), env);
    await app.request(url(`/api/circuits/${id}/copy`), req("POST"), env);
    await app.request(url(`/api/circuits/${id}/copy`), req("POST"), env);
    expect(
      env.DB.sqlite.prepare("SELECT view_count, copy_count FROM circuits").get(),
    ).toEqual({ view_count: 1, copy_count: 2 });
  });

  it("favourites are per user and idempotent", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    const fav = (method: string, cookie?: string) =>
      app.request(url(`/api/circuits/${id}/favorite`), req(method, undefined, { cookie }), env);
    expect((await fav("PUT")).status).toBe(401);
    await fav("PUT", bob);
    await fav("PUT", bob);
    await fav("PUT", alice);
    expect(env.DB.sqlite.prepare("SELECT favorite_count AS n FROM circuits").get()).toEqual({ n: 2 });
    await fav("DELETE", bob);
    expect(env.DB.sqlite.prepare("SELECT favorite_count AS n FROM circuits").get()).toEqual({ n: 1 });
  });
});

describe("comments and flags", () => {
  it("only the author edits or deletes a comment", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    const created = await app.request(
      url(`/api/circuits/${id}/comments`),
      req("POST", { content: "  Nice!  " }, { cookie: bob }),
      env,
    );
    expect(created.status).toBe(201);
    const { comment } = await json(created);
    expect(comment).toMatchObject({ content: "Nice!", user: { username: "bob" } });

    const byAlice = await app.request(
      url(`/api/comments/${comment.id}`),
      req("PUT", { content: "hacked" }, { cookie: alice }),
      env,
    );
    expect(byAlice.status).toBe(403);
    const byBob = await app.request(
      url(`/api/comments/${comment.id}`),
      req("PUT", { content: "Nicer" }, { cookie: bob }),
      env,
    );
    expect((await json(byBob)).comment).toMatchObject({ content: "Nicer", is_edited: true });

    const like = await app.request(url(`/api/comments/${comment.id}/like`), req("POST", undefined, { cookie: alice }), env);
    expect(await json(like)).toEqual({ liked: true });
    const list = await json(
      await app.request(url(`/api/circuits/${id}/comments`), req("GET", undefined, { cookie: alice }), env),
    );
    expect(list.comments[0]).toMatchObject({ likes_count: 1, is_liked_by_user: true });

    expect(
      (await app.request(url(`/api/comments/${comment.id}`), req("DELETE", undefined, { cookie: alice }), env)).status,
    ).toBe(403);
    expect(
      (await app.request(url(`/api/comments/${comment.id}`), req("DELETE", undefined, { cookie: bob }), env)).status,
    ).toBe(200);
  });

  it("can't comment on circuits you can't see", async () => {
    const id = addCircuit(env, { user_id: ALICE, status: "private" });
    const res = await app.request(
      url(`/api/circuits/${id}/comments`),
      req("POST", { content: "hi" }, { cookie: bob }),
      env,
    );
    expect(res.status).toBe(404);
  });

  it("records flags as the signed-in user or anonymously; admins see them", async () => {
    const id = addCircuit(env, { user_id: ALICE, slug: "flagged" });
    await app.request(url(`/api/circuits/${id}/flags`), req("POST", { reason: "spam" }), env);
    await app.request(
      url(`/api/circuits/${id}/flags`),
      req("POST", { reason: "other", details: "x" }, { cookie: bob }),
      env,
    );
    const bad = await app.request(url(`/api/circuits/${id}/flags`), req("POST", { reason: "nope" }), env);
    expect(bad.status).toBe(400);
    expect(
      env.DB.sqlite.prepare("SELECT flagged_by FROM circuit_flags ORDER BY reason DESC").all(),
    ).toEqual([{ flagged_by: null }, { flagged_by: BOB }]);

    expect((await app.request(url("/api/admin/flags"), req("GET", undefined, { cookie: bob }), env)).status).toBe(403);
    const flags = await json(
      await app.request(url("/api/admin/flags"), req("GET", undefined, { cookie: admin }), env),
    );
    expect(flags.flags[0].circuit).toMatchObject({ slug: "flagged", user: { username: "alice" } });
  });
});

describe("thumbnails", () => {
  const png = () =>
    new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], {
      type: "image/png",
    });

  it("uploads binary PNGs, reserves versions and records history", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    const upload = async (cookie: string) => {
      const form = new FormData();
      form.set("circuitId", id);
      form.set("light", png(), "light.png");
      form.set("dark", png(), "dark.png");
      form.set("historyNote", "Initial upload");
      return app.request(url("/api/upload-thumbnail"), req("POST", form, { cookie }), env);
    };

    expect((await upload(bob)).status).toBe(403);
    const first = await json(await upload(alice));
    expect(first.version).toBe(1);
    expect(first.urls.light).toBe(`https://pub.example.r2.dev/thumbnails/${id}/v1-light.png`);
    const second = await json(await upload(alice));
    expect(second.version).toBe(2);

    const history = await json(
      await app.request(url(`/api/circuits/${id}/thumbnails`), req("GET", undefined, { cookie: alice }), env),
    );
    expect(history.history.map((h: any) => [h.version, h.is_current])).toEqual([
      [2, true],
      [1, false],
    ]);

    const activate = await app.request(
      url(`/api/circuits/${id}/thumbnails/activate`),
      req("POST", { version: 1 }, { cookie: alice }),
      env,
    );
    expect(activate.status).toBe(200);
    expect(env.DB.sqlite.prepare("SELECT thumbnail_light_url AS u FROM circuits").get()).toEqual({
      u: first.urls.light,
    });
  });

  it("rejects non-PNG data", async () => {
    const id = addCircuit(env, { user_id: ALICE });
    const form = new FormData();
    form.set("circuitId", id);
    form.set("light", new Blob(["<svg/>"]), "x.png");
    const res = await app.request(url("/api/upload-thumbnail"), req("POST", form, { cookie: alice }), env);
    expect(res.status).toBe(400);
  });
});

describe("profiles", () => {
  it("shows public circuits to others and private ones to the owner", async () => {
    addCircuit(env, { user_id: ALICE, copy_count: 3 });
    addCircuit(env, { user_id: ALICE, status: "private", copy_count: 4 });
    addCircuit(env, { user_id: ALICE, status: "delisted", copy_count: 100 });

    const asBob = await json(
      await app.request(url("/api/profiles/alice"), req("GET", undefined, { cookie: bob }), env),
    );
    expect(asBob.stats).toEqual({ circuitsUploaded: 1, totalCopies: 3, totalFavorites: 0 });
    expect(asBob.profile).not.toHaveProperty("email");

    const own = await json(await app.request(url("/api/me/profile"), req("GET", undefined, { cookie: alice }), env));
    expect(own.stats.circuitsUploaded).toBe(2);
  });

  it("updates your own profile with unique usernames", async () => {
    const taken = await app.request(
      url("/api/me/profile"),
      req("PUT", { username: "bob" }, { cookie: alice }),
      env,
    );
    expect(taken.status).toBe(409);
    const ok = await app.request(
      url("/api/me/profile"),
      req("PUT", { username: "alice2", website: "example.com", bio: "hi" }, { cookie: alice }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(env.DB.sqlite.prepare("SELECT username, website FROM profiles WHERE id = ?").get(ALICE)).toEqual({
      username: "alice2",
      website: "https://example.com",
    });
    const js = await app.request(
      url("/api/me/profile"),
      req("PUT", { username: "alice2", website: "javascript:alert(1)" }, { cookie: alice }),
      env,
    );
    expect(js.status).toBe(400);
  });
});

describe("admin", () => {
  it("requires an admin session (or the API key where allowed)", async () => {
    expect((await app.request(url("/api/admin/stats"), req("GET", undefined, { cookie: alice }), env)).status).toBe(403);
    expect((await app.request(url("/api/admin/stats"), req("GET"), env)).status).toBe(401);
    expect((await app.request(url("/api/admin/stats"), req("GET", undefined, { cookie: admin }), env)).status).toBe(200);

    const withKey = await app.request(
      url("/api/admin/batch-import"),
      req("POST", { records: [] }, { origin: null, headers: { Authorization: "Bearer admin-key" } }),
      env,
    );
    expect(withKey.status).not.toBe(401);
    const keyOnStats = await app.request(
      url("/api/admin/stats"),
      req("GET", undefined, { headers: { Authorization: "Bearer admin-key" } }),
      env,
    );
    expect(keyOnStats.status).toBe(401);
  });

  it("delists and relists circuits", async () => {
    const id = addCircuit(env, { user_id: ALICE, slug: "x" });
    const res = await app.request(
      url(`/api/admin/circuits/${id}/status`),
      req("POST", { status: "delisted" }, { cookie: admin }),
      env,
    );
    expect(res.status).toBe(200);
    expect((await app.request(url("/circuit/x"), req("GET"), env)).status).toBe(410);
  });

  it("finds the importer by BOT_USER_ID, never by username", async () => {
    const BOT = "88888888-8888-4888-8888-888888888888";
    addUser(env, BOT, "circuitsnips-importer");
    addCircuit(env, { user_id: BOT, slug: "imported" });
    addCircuit(env, { user_id: ALICE, slug: "alices" });
    // Alice can't take over the importer's name
    const rename = await app.request(
      url("/api/me/profile"),
      req("PUT", { username: "Circuitsnips-Importer" }, { cookie: alice }),
      env,
    );
    expect(rename.status).toBe(400);
    expect((await app.request(url("/api/me/profile"), req("PUT", { username: "admin" }, { cookie: alice }), env)).status).toBe(400);
    expect((await app.request(url("/api/me/profile"), req("PUT", { username: "alice2" }, { cookie: alice }), env)).status).toBe(200);

    // Without BOT_USER_ID the importer tools refuse
    const none = await app.request(url("/api/admin/importer-circuits"), req("GET", undefined, { cookie: admin }), env);
    expect(none.status).toBe(503);

    env.BOT_USER_ID = BOT;
    const list = await json(
      await app.request(url("/api/admin/importer-circuits"), req("GET", undefined, { cookie: admin }), env),
    );
    expect(list.circuits.map((c: any) => c.slug)).toEqual(["imported"]);
  });

  it("deletes users with everything they own, but not themselves", async () => {
    addCircuit(env, { user_id: BOB });
    const self = await app.request(
      url("/api/admin/delete-user"),
      req("DELETE", { userId: ADMIN }, { cookie: admin }),
      env,
    );
    expect(self.status).toBe(400);
    const res = await app.request(
      url("/api/admin/delete-user"),
      req("DELETE", { userId: BOB }, { cookie: admin }),
      env,
    );
    expect(await json(res)).toMatchObject({ deletedUser: { username: "bob", circuitCount: 1 } });
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM circuits").get()).toEqual({ n: 0 });
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(BOB)).toEqual({ n: 0 });
  });
});

describe("schematic visibility", () => {
  /** A Workers-style Cache over a Map, installed as caches.default. */
  function installCache() {
    const store = new Map<string, Response>();
    const cache = {
      match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
      put: vi.fn(async (req: Request, res: Response) => void store.set(req.url, res)),
      delete: vi.fn(async (req: Request) => store.delete(req.url)),
    };
    vi.stubGlobal("caches", { default: cache });
    return { store, cache };
  }
  afterEach(() => vi.unstubAllGlobals());

  const schematicKey = (id: string) => `schematics/${id}.kicad_sch`;
  const text = (body: string | Uint8Array | undefined) =>
    typeof body === "string" || body === undefined ? body : new TextDecoder().decode(body);
  const row = (id: string) =>
    env.DB.sqlite
      .prepare("SELECT status, schematic_r2_url FROM circuits WHERE id = ?")
      .get(id) as { status: string; schematic_r2_url: string | null };

  function publicCircuit(slug: string) {
    const id = addCircuit(env, { user_id: ALICE, slug });
    env.bucket.objects.set(schematicKey(id), { body: "processed" });
    env.privateBucket.objects.set(`sources/${id}.kicad_sch`, { body: SNIPPET });
    env.DB.sqlite
      .prepare("UPDATE circuits SET schematic_r2_url = ? WHERE id = ?")
      .run(`https://pub.example.r2.dev/${schematicKey(id)}?v=1`, id);
    return id;
  }

  it("delisting takes the schematic out of the public bucket and the edge cache", async () => {
    const { store } = installCache();
    const id = publicCircuit("pub");

    // A cached redirect, as a visitor's request would have left it
    const first = await app.request(url("/api/schematic/pub.kicad_sch"), req("GET"), env);
    expect(first.status).toBe(302);
    expect(store.has(`${url("/api/schematic/pub.kicad_sch")}`)).toBe(true);

    const res = await app.request(
      url(`/api/admin/circuits/${id}/status`),
      req("POST", { status: "delisted" }, { cookie: admin }),
      env,
    );
    expect(res.status).toBe(200);
    expect(env.bucket.objects.has(schematicKey(id))).toBe(false);
    expect(text(env.privateBucket.objects.get(schematicKey(id))?.body)).toBe("processed");
    expect(row(id).schematic_r2_url).toBeNull();
    expect(store.has(url("/api/schematic/pub.kicad_sch"))).toBe(false);
    expect((await app.request(url("/api/schematic/pub.kicad_sch"), req("GET"), env)).status).toBe(410);

    // Relisting puts it back
    await app.request(
      url(`/api/admin/circuits/${id}/status`),
      req("POST", { status: "public" }, { cookie: admin }),
      env,
    );
    expect(text(env.bucket.objects.get(schematicKey(id))?.body)).toBe("processed");
    expect(env.privateBucket.objects.has(schematicKey(id))).toBe(false);
    expect(row(id).schematic_r2_url).toMatch(/^https:\/\/pub\.example\.r2\.dev\/schematics\//);
  });

  it("an owner making a circuit private hides its schematic; public again restores it", async () => {
    const id = publicCircuit("mine");
    const body = { title: "Mine", description: "d", tags: ["x"], license: "MIT" };
    await app.request(url(`/api/circuits/${id}`), req("PUT", { ...body, is_public: false }, { cookie: alice }), env);
    expect(row(id)).toEqual({ status: "private", schematic_r2_url: null });
    expect(env.bucket.objects.has(schematicKey(id))).toBe(false);
    expect(text(env.privateBucket.objects.get(schematicKey(id))?.body)).toContain('"Mine"');

    await app.request(url(`/api/circuits/${id}`), req("PUT", { ...body, is_public: true }, { cookie: alice }), env);
    expect(row(id).status).toBe("public");
    expect(row(id).schematic_r2_url).not.toBeNull();
    expect(text(env.bucket.objects.get(schematicKey(id))?.body)).toContain('"Mine"');
    expect(env.privateBucket.objects.has(schematicKey(id))).toBe(false);
  });

  it("private uploads never touch the public bucket, and their responses aren't edge-cached", async () => {
    const { store } = installCache();
    const res = await app.request(
      url("/api/circuits"),
      req("POST", createBody({ is_public: false }), { cookie: alice }),
      env,
    );
    const { id, slug } = await json(res);
    expect(env.bucket.put).not.toHaveBeenCalled();
    expect(env.privateBucket.objects.has(`sources/${id}.kicad_sch`)).toBe(true);
    expect(env.privateBucket.objects.has(schematicKey(id))).toBe(true);
    expect(row(id).schematic_r2_url).toBeNull();

    const sheet = await app.request(url(`/api/schematic/${slug}.kicad_sch`), req("GET"), env);
    expect(sheet.status).toBe(200);
    expect(sheet.headers.get("Cache-Control")).not.toMatch(/s-maxage/);
    expect(store.size).toBe(0);
  });

  it("serves sources from the private bucket only", async () => {
    const id = publicCircuit("src");
    env.bucket.objects.set(`sources/${id}.kicad_sch`, { body: "stale public copy" });
    const res = await app.request(url(`/api/circuits/${id}/source`), req("GET"), env);
    expect(await res.text()).toBe(SNIPPET);
  });
});
