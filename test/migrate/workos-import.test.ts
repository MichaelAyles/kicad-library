import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkosClient, type WorkosUser } from "../../worker/workos";
import {
  botUserIds,
  createBody,
  emptyState,
  importWorkosUsers,
  maskEmail,
  namesFor,
  retryingFetch,
  type SupabaseAuthUser,
} from "../../scripts/migrate/lib/workos-import";

const API_KEY = "sk_test_never_print_me";
const HASH = "$2b$10$" + "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0";

const USERS: SupabaseAuthUser[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    email: "Alice@Example.com",
    email_confirmed_at: "2025-01-01T00:00:00Z",
    user_metadata: { full_name: "Alice van Example" },
    encrypted_password: HASH,
    identities: [{ provider: "email" }],
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    email: "gh@example.com",
    email_confirmed_at: "2025-01-01T00:00:00Z",
    user_metadata: { name: "Octo" },
    encrypted_password: "",
    identities: [{ provider: "github" }],
  },
  { id: "33333333-3333-4333-8333-333333333333", email: null },
];

/** A fake WorkOS users API, recording every request. */
function fakeWorkos(existing: WorkosUser[] = []) {
  const users = [...existing];
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  let next = 1;
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${API_KEY}`);
    calls.push({ method, path: url.pathname + url.search, body });
    const ext = /^\/user_management\/users\/external_id\/(.+)$/.exec(url.pathname);
    if (method === "GET" && ext) {
      const u = users.find((x) => x.external_id === decodeURIComponent(ext[1]));
      return u ? json(u) : json({ code: "entity_not_found" }, 404);
    }
    if (method === "GET" && url.pathname === "/user_management/users") {
      const email = url.searchParams.get("email");
      return json({ data: users.filter((x) => x.email === email) });
    }
    if (method === "POST" && url.pathname === "/user_management/users") {
      const user: WorkosUser = {
        id: `user_${next++}`,
        email: String(body!.email),
        email_verified: Boolean(body!.email_verified),
        first_name: (body!.first_name as string) ?? null,
        last_name: (body!.last_name as string) ?? null,
        profile_picture_url: null,
        external_id: (body!.external_id as string) ?? null,
      };
      users.push(user);
      return json(user, 201);
    }
    const put = /^\/user_management\/users\/(user_[^/]+)$/.exec(url.pathname);
    if (method === "PUT" && put) {
      const u = users.find((x) => x.id === put[1])!;
      Object.assign(u, body);
      return json(u);
    }
    return json({ code: "unexpected" }, 500);
  });
  return { users, calls, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function run(fake: ReturnType<typeof fakeWorkos>, execute: boolean, state = emptyState()) {
  vi.stubGlobal("fetch", fake.fetchMock);
  const lines: string[] = [];
  const saved: string[] = [];
  return importWorkosUsers({
    users: USERS,
    client: createWorkosClient(API_KEY),
    execute,
    state,
    saveState: (s) => saved.push(JSON.stringify(s)),
    log: (l) => lines.push(l),
    concurrency: 2,
  }).then((summary) => ({ summary, lines, saved, state }));
}

describe("importWorkosUsers", () => {
  it("dry run only reads", async () => {
    const fake = fakeWorkos();
    const { summary, saved } = await run(fake, false);
    expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
    expect(summary.counts["would-create"]).toBe(2);
    expect(summary.counts.skipped).toBe(1);
    expect(saved).toEqual([]);
  });

  it("dry run without a key plans from the file", async () => {
    const lines: string[] = [];
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const summary = await importWorkosUsers({
      users: USERS,
      client: null,
      execute: false,
      state: emptyState(),
      log: (l) => lines.push(l),
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(summary.counts["would-create"]).toBe(2);
    expect(summary.githubOnly).toBe(1);
    expect(summary.withPassword).toBe(1);
    await expect(
      importWorkosUsers({ users: USERS, client: null, execute: true, state: emptyState() }),
    ).rejects.toThrow();
  });

  it("creates users with external_id and the bcrypt hash, then is idempotent", async () => {
    const fake = fakeWorkos();
    const first = await run(fake, true);
    expect(first.summary.counts.created).toBe(2);
    const posts = fake.calls.filter((c) => c.method === "POST");
    expect(posts.map((p) => p.body)).toEqual(
      expect.arrayContaining([
        {
          email: "alice@example.com",
          email_verified: true,
          external_id: USERS[0].id,
          first_name: "Alice",
          last_name: "van Example",
          password_hash: HASH,
          password_hash_type: "bcrypt",
        },
        {
          email: "gh@example.com",
          email_verified: true,
          external_id: USERS[1].id,
          first_name: "Octo",
        },
      ]),
    );
    // Only the users endpoints: nothing that sends email
    expect(fake.calls.every((c) => c.path.startsWith("/user_management/users"))).toBe(true);
    expect(Object.keys(first.state.users).sort()).toEqual([USERS[0].id, USERS[1].id]);

    // Re-run with the same state: nothing to do, no requests
    fake.calls.length = 0;
    const again = await run(fake, true, first.state);
    expect(again.summary.alreadyDone).toBe(2);
    expect(fake.calls).toEqual([]);

    // Re-run with a lost state file: found by external_id, not re-created
    fake.calls.length = 0;
    const fresh = await run(fake, true);
    expect(fresh.summary.counts.exists).toBe(2);
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false);
    expect(fake.users).toHaveLength(2);
  });

  it("links an existing WorkOS user by email and reports conflicts", async () => {
    const base = { email_verified: true, first_name: null, last_name: null, profile_picture_url: null };
    const fake = fakeWorkos([
      { ...base, id: "user_a", email: "alice@example.com", external_id: null },
      { ...base, id: "user_g", email: "gh@example.com", external_id: "someone-else" },
    ]);
    const { summary, lines } = await run(fake, true);
    expect(summary.counts.linked).toBe(1);
    expect(summary.counts.conflict).toBe(1);
    expect(summary.conflicts).toEqual([USERS[1].id]);
    expect(fake.users.find((u) => u.id === "user_a")!.external_id).toBe(USERS[0].id);
    expect(fake.users.find((u) => u.id === "user_g")!.external_id).toBe("someone-else");
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false);
    expect(lines.join("\n")).toContain("g***@example.com");
  });

  it("links by email only when the address is verified on both sides", async () => {
    const base = { first_name: null, last_name: null, profile_picture_url: null, external_id: null };
    const users: SupabaseAuthUser[] = [
      // WorkOS side unverified (someone registered the address first)
      { id: "44444444-4444-4444-8444-444444444444", email: "w@example.com", email_confirmed_at: "2025-01-01T00:00:00Z", identities: [{ provider: "email" }], encrypted_password: HASH },
      // Supabase side unverified
      { id: "55555555-5555-4555-8555-555555555555", email: "s@example.com", email_confirmed_at: null, identities: [{ provider: "email" }], encrypted_password: HASH },
    ];
    const fake = fakeWorkos([
      { ...base, id: "user_w", email: "w@example.com", email_verified: false },
      { ...base, id: "user_s", email: "s@example.com", email_verified: true },
    ]);
    vi.stubGlobal("fetch", fake.fetchMock);
    const summary = await importWorkosUsers({
      users,
      client: createWorkosClient(API_KEY),
      execute: true,
      state: emptyState(),
    });
    expect(summary.counts.linked).toBe(0);
    expect(summary.conflicts.sort()).toEqual(users.map((u) => u.id).sort());
    expect(fake.calls.some((c) => c.method === "PUT" || c.method === "POST")).toBe(false);
    expect(fake.users.every((u) => u.external_id === null)).toBe(true);
  });

  it("skips the importer bot account", async () => {
    const BOT = "66666666-6666-4666-8666-666666666666";
    const NO_LOGIN = "77777777-7777-4777-8777-777777777777";
    const users: SupabaseAuthUser[] = [
      { id: BOT, email: "bot@circuitsnips.com", email_confirmed_at: "2025-01-01T00:00:00Z", identities: [{ provider: "email" }] },
      { id: NO_LOGIN, email: "x@circuitsnips.com", email_confirmed_at: "2025-01-01T00:00:00Z", identities: [] },
    ];
    const skipIds = botUserIds([{ id: BOT.toUpperCase(), username: "circuitsnips-importer" }, { id: "x", username: "alice" }]);
    expect([...skipIds]).toEqual([BOT]);
    const fake = fakeWorkos();
    vi.stubGlobal("fetch", fake.fetchMock);
    const summary = await importWorkosUsers({
      users,
      client: createWorkosClient(API_KEY),
      execute: true,
      state: emptyState(),
      skipIds,
    });
    expect(summary.skipped.sort()).toEqual([BOT, NO_LOGIN]);
    expect(fake.calls).toEqual([]);
    expect(botUserIds(null, [" ABC ", undefined])).toEqual(new Set(["abc"]));
  });

  it("never logs the API key, password hashes or full emails", async () => {
    const fake = fakeWorkos();
    const { lines } = await run(fake, true);
    const output = lines.join("\n");
    expect(output).not.toContain(API_KEY);
    expect(output).not.toContain(HASH);
    expect(output).not.toMatch(/alice@|gh@/i);
  });
});

describe("helpers", () => {
  it("masks emails and splits names", () => {
    expect(maskEmail("alice@example.com")).toBe("a***@example.com");
    expect(maskEmail("nope")).toBe("***");
    expect(namesFor({ id: "x", user_metadata: { given_name: "A", family_name: "B" } })).toEqual({
      first_name: "A",
      last_name: "B",
    });
    expect(namesFor({ id: "x" })).toEqual({});
  });

  it("only sends bcrypt hashes", () => {
    const body = createBody({ id: "X", email: "a@b.c", encrypted_password: "$argon2id$v=19$..." });
    expect(body).not.toHaveProperty("password_hash");
    expect(body.email_verified).toBe(false);
    expect(body.external_id).toBe("x");
  });

  it("retries 429 (honouring Retry-After) and idempotent 5xx, but not POST 5xx", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const responses = [
      new Response("", { status: 429, headers: { "Retry-After": "2" } }),
      new Response("", { status: 503 }),
      new Response("ok", { status: 200 }),
    ];
    const base = vi.fn(async () => responses.shift()!);
    const f = retryingFetch(base as unknown as typeof fetch, { sleep });
    expect((await f("https://x", { method: "GET" })).status).toBe(200);
    expect(sleeps).toEqual([2000, 1000]);

    const post = vi.fn(async () => new Response("", { status: 500 }));
    const g = retryingFetch(post as unknown as typeof fetch, { sleep });
    expect((await g("https://x", { method: "POST" })).status).toBe(500);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
