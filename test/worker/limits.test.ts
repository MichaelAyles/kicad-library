import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../worker/index";
import {
  DEFAULT_MAX_BODY_BYTES,
  MAX_SEARCH_QUERY,
  canonicalUrl,
  readBodyLimited,
} from "../../worker/middleware";
import { ALICE, addCircuit, addUser, req, sessionCookie, testEnv, url, type TestEnv } from "./helpers";

let env: TestEnv;
let alice: string;
let circuit: string;

beforeEach(async () => {
  env = testEnv();
  addUser(env, ALICE, "alice");
  alice = await sessionCookie(env, ALICE);
  circuit = addCircuit(env, { user_id: ALICE, slug: "c" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** A body streamed in chunks, with no (or a false) Content-Length. */
function streamed(bytes: number, chunk = 16 * 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= bytes) return controller.close();
      const n = Math.min(chunk, bytes - sent);
      sent += n;
      controller.enqueue(new Uint8Array(n).fill(0x61));
    },
  });
}

describe("request body limits", () => {
  it("counts the stream, not Content-Length", async () => {
    const big = new Request("https://x/", {
      method: "POST",
      body: streamed(DEFAULT_MAX_BODY_BYTES + 1),
      headers: { "Content-Length": "10" },
      duplex: "half",
    } as RequestInit);
    expect(await readBodyLimited(big, DEFAULT_MAX_BODY_BYTES)).toBeNull();
    const ok = new Request("https://x/", { method: "POST", body: "hello" });
    expect(new TextDecoder().decode((await readBodyLimited(ok, 10))!)).toBe("hello");
    const declared = new Request("https://x/", {
      method: "POST",
      body: "hi",
      headers: { "Content-Length": String(DEFAULT_MAX_BODY_BYTES * 2) },
    });
    expect(await readBodyLimited(declared, DEFAULT_MAX_BODY_BYTES)).toBeNull();
  });

  it("refuses oversized JSON bodies on ordinary routes with 413", async () => {
    const init = req("POST", undefined, { cookie: alice, headers: { "Content-Type": "application/json" } });
    const res = await app.request(
      url(`/api/circuits/${circuit}/comments`),
      { ...init, body: streamed(DEFAULT_MAX_BODY_BYTES + 1), duplex: "half" } as RequestInit,
      env,
    );
    expect(res.status).toBe(413);
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM circuit_comments").get()).toEqual({ n: 0 });
  });

  it("still parses normal bodies after the limit check", async () => {
    const res = await app.request(
      url(`/api/circuits/${circuit}/comments`),
      req("POST", { content: "fine" }, { cookie: alice }),
      env,
    );
    expect(res.status).toBe(201);
  });

  it("allows schematic-sized bodies on the upload route only", async () => {
    const body = { title: "t", raw_sexpr: "x".repeat(200 * 1024) };
    const upload = await app.request(url("/api/circuits"), req("POST", body, { cookie: alice }), env);
    expect(upload.status).not.toBe(413);
    const profile = await app.request(url("/api/me/profile"), req("PUT", { bio: "x".repeat(200 * 1024) }, { cookie: alice }), env);
    expect(profile.status).toBe(413);
  });
});

describe("search", () => {
  it("normalises cache keys so cache-busting parameters share an entry", () => {
    const a = canonicalUrl("https://s/api/search?q=%20ldo%20%20reg&_=123&limit=500&zz=1");
    const b = canonicalUrl("https://s/api/search?limit=100&q=ldo+reg");
    expect(a.toString()).toBe(b.toString());
    expect(a.searchParams.get("limit")).toBe("100");
    const long = canonicalUrl(`https://s/api/search?q=${"a".repeat(5000)}`);
    expect(long.searchParams.get("q")).toHaveLength(MAX_SEARCH_QUERY);
    expect(canonicalUrl("https://s/api/schematic/x.kicad_sch?v=1&y=2").toString()).toBe(
      "https://s/api/schematic/x.kicad_sch",
    );
  });

  it("rate-limits searches that miss the cache, per IP", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.9" };
    let last = 0;
    for (let i = 0; i < 61; i++) {
      last = (await app.request(url(`/api/search?q=q${i}`), req("GET", undefined, { headers: ip }), env)).status;
    }
    expect(last).toBe(429);
    const other = await app.request(url("/api/search?q=x"), req("GET"), env);
    expect(other.status).toBe(200);
  });
});
