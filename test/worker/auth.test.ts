import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../worker/index";
import { STATE_COOKIE, safeReturnPath } from "../../worker/routes/auth";
import {
  SESSION_COOKIE,
  SESSION_REFRESH_MS,
  SESSION_TTL_MS,
  createSession,
  getSession,
  readCookie,
  sha256Hex,
  touchSession,
} from "../../worker/session";
import {
  baseUsername,
  isReservedUsername,
  linkWorkosUser,
  usernameCandidate,
} from "../../worker/identity";
import type { WorkosUser } from "../../worker/workos";
import {
  ADMIN,
  ALICE,
  addUser,
  req,
  sessionCookie,
  testEnv,
  url,
  type TestEnv,
} from "./helpers";

let env: TestEnv;
beforeEach(() => {
  env = testEnv();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function workosUser(overrides: Partial<WorkosUser> = {}): WorkosUser {
  return {
    id: "user_01ABC",
    email: "Alice@Example.com",
    email_verified: true,
    first_name: null,
    last_name: null,
    profile_picture_url: null,
    external_id: null,
    ...overrides,
  };
}

/** A fake access token whose payload carries `sid`. */
function accessToken(sid: string) {
  const payload = btoa(JSON.stringify({ sid })).replace(/=+$/, "");
  return `e30.${payload}.sig`;
}

/** Stub fetch to answer WorkOS authenticate with `user`. */
function stubWorkos(user: WorkosUser, status = 200) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = String(input);
    if (target === "https://api.workos.com/user_management/authenticate") {
      if (status !== 200) return new Response(JSON.stringify({ code: "invalid_grant" }), { status });
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({
        client_id: "client_test",
        client_secret: "sk_test",
        grant_type: "authorization_code",
        code: "the-code",
      });
      return Response.json({ user, access_token: accessToken("session_01XYZ") });
    }
    throw new Error(`unexpected fetch ${target}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Run /api/auth/login, then the callback with the state it set. */
async function signInThroughCallback(returnTo = "/upload", extraCookie?: string) {
  const login = await app.request(
    url(`/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`),
    req("GET"),
    env,
  );
  expect(login.status).toBe(302);
  const location = new URL(login.headers.get("Location")!);
  const state = location.searchParams.get("state")!;
  const stateCookie = login.headers.get("Set-Cookie")!.split(";")[0];

  return app.request(
    url(`/api/auth/callback?code=the-code&state=${state}`),
    req("GET", undefined, { cookie: extraCookie ? `${stateCookie}; ${extraCookie}` : stateCookie }),
    env,
  );
}

function sessionTokenFrom(res: Response): string | null {
  for (const cookie of res.headers.getSetCookie()) {
    const value = readCookie(cookie.split(";")[0], SESSION_COOKIE);
    if (value) return value;
  }
  return null;
}

describe("session revocation", () => {
  it("signs a user out everywhere when their role changes", async () => {
    addUser(env, ALICE, "alice", { email: "alice@example.com" });
    addUser(env, ADMIN, "owner", { role: "admin", email: "owner@example.com" });
    const a1 = await createSession(env.DB, ALICE, null);
    const a2 = await createSession(env.DB, ALICE, null);
    const o = await createSession(env.DB, ADMIN, null);

    // Unrelated column changes keep sessions
    env.DB.sqlite.prepare("UPDATE users_auth SET last_sign_in_at = datetime('now') WHERE user_id = ?").run(ALICE);
    env.DB.sqlite.prepare("UPDATE users_auth SET role = 'user' WHERE user_id = ?").run(ALICE);
    expect(await getSession(env.DB, a1.token)).not.toBeNull();

    env.DB.sqlite.prepare("UPDATE users_auth SET role = 'admin' WHERE user_id = ?").run(ALICE);
    expect(await getSession(env.DB, a1.token)).toBeNull();
    expect(await getSession(env.DB, a2.token)).toBeNull();
    expect(await getSession(env.DB, o.token)).not.toBeNull();

    env.DB.sqlite.prepare("UPDATE users_auth SET role = 'user' WHERE user_id = ?").run(ADMIN);
    expect(await getSession(env.DB, o.token)).toBeNull();
  });

  it("signs a user out when their account or sign-in link is deleted", async () => {
    addUser(env, ALICE, "alice", { email: "alice@example.com" });
    addUser(env, ADMIN, "owner", { role: "admin", email: "owner@example.com" });
    const a = await createSession(env.DB, ALICE, null);
    const o = await createSession(env.DB, ADMIN, null);
    env.DB.sqlite.prepare("DELETE FROM users_auth WHERE user_id = ?").run(ALICE);
    expect(await getSession(env.DB, a.token)).toBeNull();
    env.DB.sqlite.prepare("DELETE FROM profiles WHERE id = ?").run(ADMIN);
    expect(await getSession(env.DB, o.token)).toBeNull();
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });
});

describe("sessions", () => {
  it("stores only a hash and expires after 30 days", async () => {
    addUser(env, ALICE, "alice");
    const now = Date.UTC(2026, 0, 1);
    const { token, expiresAt } = await createSession(env.DB, ALICE, "session_1", now);

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = env.DB.sqlite.prepare("SELECT id_hash FROM sessions").get() as { id_hash: string };
    expect(stored.id_hash).toBe(await sha256Hex(token));
    expect(stored.id_hash).not.toContain(token);
    expect(Date.parse(expiresAt) - now).toBe(SESSION_TTL_MS);

    expect(await getSession(env.DB, token, now)).toMatchObject({ userId: ALICE, isAdmin: false });
    expect(await getSession(env.DB, token, now + SESSION_TTL_MS + 1)).toBeNull();
    expect(await getSession(env.DB, "not-a-token", now)).toBeNull();
  });

  it("slides the expiry at most once a day", async () => {
    addUser(env, ALICE, "alice");
    const now = Date.UTC(2026, 0, 1);
    const { token } = await createSession(env.DB, ALICE, null, now);
    const session = (await getSession(env.DB, token, now))!;

    expect(await touchSession(env.DB, session, now + 1000)).toBeNull();
    const later = now + SESSION_REFRESH_MS + 1;
    const newExpiry = await touchSession(env.DB, session, later);
    expect(Date.parse(newExpiry!)).toBe(later + SESSION_TTL_MS);
    expect(await getSession(env.DB, token, now + SESSION_TTL_MS + 10)).not.toBeNull();
  });

  it("reads admin from users_auth.role on every request", async () => {
    addUser(env, ADMIN, "admin", { role: "admin" });
    const { token } = await createSession(env.DB, ADMIN, null);
    expect((await getSession(env.DB, token))!.isAdmin).toBe(true);
    // A demotion ends the session outright (see "session revocation")
    env.DB.sqlite.prepare("UPDATE users_auth SET role = 'user'").run();
    expect(await getSession(env.DB, token)).toBeNull();
  });
});

describe("GET /api/auth/login", () => {
  it("redirects to AuthKit with a state cookie", async () => {
    const res = await app.request(
      url("/api/auth/login?returnTo=/circuit/foo&screen=sign-up"),
      req("GET"),
      env,
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(
      "https://api.workos.com/user_management/authorize",
    );
    expect(location.searchParams.get("client_id")).toBe("client_test");
    expect(location.searchParams.get("provider")).toBe("authkit");
    expect(location.searchParams.get("screen_hint")).toBe("sign-up");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "https://www.circuitsnips.com/api/auth/callback",
    );

    const cookie = res.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(new RegExp(`^${STATE_COOKIE}=`));
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain(location.searchParams.get("state")!);
  });

  it("fails closed without WorkOS configuration", async () => {
    env = testEnv({ WORKOS_API_KEY: undefined });
    const res = await app.request(url("/api/auth/login"), req("GET"), env);
    expect(res.status).toBe(503);
  });

  it("only returns to same-origin paths", () => {
    expect(safeReturnPath("/circuit/x?y=1")).toBe("/circuit/x?y=1");
    expect(safeReturnPath("//evil.example")).toBe("/");
    expect(safeReturnPath("/\\evil.example")).toBe("/");
    expect(safeReturnPath("https://evil.example")).toBe("/");
    expect(safeReturnPath("/a\nb")).toBe("/");
    expect(safeReturnPath("/api/auth/login")).toBe("/");
    expect(safeReturnPath(undefined)).toBe("/");
  });
});

describe("GET /api/auth/callback", () => {
  it("creates a profile and session for a new user and returns to the page", async () => {
    stubWorkos(workosUser());
    const res = await signInThroughCallback("/upload");

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/upload");
    const token = sessionTokenFrom(res);
    expect(token).toBeTruthy();
    const cookies = res.headers.getSetCookie().join("\n");
    expect(cookies).toContain(`${STATE_COOKIE}=;`);
    expect(cookies).toMatch(/__Host-cs_session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax/);

    const auth = env.DB.sqlite.prepare("SELECT * FROM users_auth").get() as Record<string, unknown>;
    expect(auth).toMatchObject({
      workos_user_id: "user_01ABC",
      email: "alice@example.com",
      email_verified: 1,
      role: "user",
    });
    const profile = env.DB.sqlite.prepare("SELECT username FROM profiles WHERE id = ?").get(auth.user_id);
    expect(profile).toEqual({ username: "alice" });

    const session = env.DB.sqlite.prepare("SELECT workos_session_id FROM sessions").get();
    expect(session).toEqual({ workos_session_id: "session_01XYZ" });

    const me = await app.request(
      url("/api/me"),
      req("GET", undefined, { cookie: `${SESSION_COOKIE}=${token}` }),
      env,
    );
    expect(await me.json()).toMatchObject({
      user: { id: auth.user_id, username: "alice", email: "alice@example.com", isAdmin: false },
    });
  });

  it("links an imported user by external_id and keeps their admin role", async () => {
    addUser(env, ADMIN, "owner", { role: "admin", email: "owner@example.com" });
    stubWorkos(workosUser({ external_id: ADMIN, email: "owner@example.com" }));
    const res = await signInThroughCallback("/");
    const token = sessionTokenFrom(res)!;
    expect((await getSession(env.DB, token))!).toMatchObject({ userId: ADMIN, isAdmin: true });
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM profiles").get()).toEqual({ n: 1 });
  });

  it("ends the session the browser already had before opening a new one", async () => {
    addUser(env, ALICE, "alice");
    const old = await sessionCookie(env, ALICE);
    const oldToken = old.split("=")[1];
    stubWorkos(workosUser({ email: "bob@example.com" }));
    const res = await signInThroughCallback("/", old);
    expect(res.status).toBe(302);
    expect(await getSession(env.DB, oldToken)).toBeNull();
    const fresh = sessionTokenFrom(res)!;
    expect(fresh).not.toBe(oldToken);
    expect(await getSession(env.DB, fresh)).not.toBeNull();
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  it("rejects a state mismatch without calling WorkOS", async () => {
    const fetchMock = stubWorkos(workosUser());
    const res = await app.request(
      url("/api/auth/callback?code=the-code&state=wrong"),
      req("GET", undefined, { cookie: `${STATE_COOKIE}=right.Lw` }),
      env,
    );
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessionTokenFrom(res)).toBeNull();
  });

  it("shows an error page when WorkOS refuses the code", async () => {
    stubWorkos(workosUser(), 400);
    const res = await signInThroughCallback();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Sign-in failed");
    expect(sessionTokenFrom(res)).toBeNull();
  });
});

describe("linkWorkosUser", () => {
  it("links by verified email only when both sides verified it", async () => {
    addUser(env, ALICE, "alice", { email: "alice@example.com", verified: true });
    addUser(env, ADMIN, "bob", { email: "bob@example.com", verified: false });

    const linked = await linkWorkosUser(env.DB, workosUser());
    expect(linked).toMatchObject({ profileId: ALICE, via: "email" });

    // Unverified on our side: a new profile instead
    const other = await linkWorkosUser(
      env.DB,
      workosUser({ id: "user_02", email: "bob@example.com" }),
    );
    expect(other.via).toBe("created");
    expect(other.profileId).not.toBe(ADMIN);

    // Unverified on the WorkOS side: no email link either
    addUser(env, "44444444-4444-4444-8444-444444444444", "carol", {
      email: "carol@example.com",
    });
    const unverified = await linkWorkosUser(
      env.DB,
      workosUser({ id: "user_03", email: "carol@example.com", email_verified: false }),
    );
    expect(unverified.via).toBe("created");
  });

  it("finds a returning user by WorkOS id and creates deterministic profiles", async () => {
    const first = await linkWorkosUser(env.DB, workosUser({ email: "x@example.com" }));
    const again = await linkWorkosUser(env.DB, workosUser({ email: "x@example.com" }));
    expect(again).toMatchObject({ profileId: first.profileId, via: "workos_user_id" });
  });

  it("picks free usernames like ensure_profile", () => {
    expect(baseUsername("a.b", "abcdef01-0000-4000-8000-000000000000")).toBe(
      "user_abcdef01",
    );
    expect(baseUsername("john.smith", "x")).toBe("johnsmith");
    expect(usernameCandidate("x".repeat(30), 3)).toBe(`${"x".repeat(28)}_3`);
    expect(usernameCandidate("alice", 12)).toMatch(/^alice_[0-9a-f]{8}$/);
  });

  it("never gives a new user a reserved username", async () => {
    const bot = await linkWorkosUser(env.DB, workosUser({ email: "circuitsnips-importer@example.com" }));
    const admin = await linkWorkosUser(env.DB, workosUser({ id: "user_02", email: "admin@example.com" }));
    const name = (id: string) =>
      (env.DB.sqlite.prepare("SELECT username FROM profiles WHERE id = ?").get(id) as { username: string }).username;
    expect(name(bot.profileId)).toMatch(/^user_[0-9a-f]{8}$/);
    expect(name(admin.profileId)).toBe("admin_1");
    expect(isReservedUsername("CircuitSnips-Importer")).toBe(true);
    expect(isReservedUsername("alice")).toBe(false);
  });

  it("adds a suffix when the username is taken", async () => {
    addUser(env, ALICE, "alice");
    const linked = await linkWorkosUser(env.DB, workosUser({ email: "alice@other.com" }));
    const row = env.DB.sqlite
      .prepare("SELECT username FROM profiles WHERE id = ?")
      .get(linked.profileId);
    expect(row).toEqual({ username: "alice_1" });
  });
});

describe("POST /api/auth/logout and /api/me", () => {
  it("deletes the session and sends the browser to WorkOS logout", async () => {
    addUser(env, ALICE, "alice");
    const { token } = await createSession(env.DB, ALICE, "session_01XYZ");
    const cookie = `${SESSION_COOKIE}=${token}`;

    const res = await app.request(url("/api/auth/logout"), req("POST", undefined, { cookie }), env);
    expect(res.status).toBe(200);
    const { redirectTo } = (await res.json()) as { redirectTo: string };
    const logout = new URL(redirectTo);
    expect(logout.pathname).toBe("/user_management/sessions/logout");
    expect(logout.searchParams.get("session_id")).toBe("session_01XYZ");
    expect(logout.searchParams.get("return_to")).toBe("https://www.circuitsnips.com/");
    expect(res.headers.get("Set-Cookie")).toContain(`${SESSION_COOKIE}=;`);

    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
    const me = await app.request(url("/api/me"), req("GET", undefined, { cookie }), env);
    expect(await me.json()).toEqual({ user: null });
  });

  it("returns null without a session", async () => {
    const me = await app.request(url("/api/me"), req("GET"), env);
    expect(me.status).toBe(200);
    expect(me.headers.get("Cache-Control")).toBe("no-store");
    expect(await me.json()).toEqual({ user: null });
  });
});

describe("CSRF: same-origin writes", () => {
  it("blocks cross-origin writes that carry a session", async () => {
    addUser(env, ALICE, "alice");
    const cookie = await sessionCookie(env, ALICE);
    const res = await app.request(
      url("/api/user/delete"),
      req("DELETE", undefined, { cookie, origin: "https://evil.example" }),
      env,
    );
    expect(res.status).toBe(403);
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM profiles").get()).toEqual({ n: 1 });
  });

  it("blocks cookie writes with no Origin, allows script writes without cookies", async () => {
    addUser(env, ALICE, "alice");
    const cookie = await sessionCookie(env, ALICE);
    const noOrigin = await app.request(
      url("/api/user/delete"),
      req("DELETE", undefined, { cookie, origin: null }),
      env,
    );
    expect(noOrigin.status).toBe(403);

    const script = await app.request(
      url("/api/admin/sync-stats"),
      req("POST", undefined, { origin: null }),
      env,
    );
    expect(script.status).toBe(401); // reached the route; no admin
  });

  it("lets same-origin writes and all reads through", async () => {
    addUser(env, ALICE, "alice");
    const cookie = await sessionCookie(env, ALICE);
    const res = await app.request(url("/api/user/delete"), req("DELETE", undefined, { cookie }), env);
    expect(res.status).toBe(200);
    expect(env.DB.sqlite.prepare("SELECT count(*) AS n FROM profiles").get()).toEqual({ n: 0 });
  });
});
