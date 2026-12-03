/**
 * Test doubles for the API worker: a real SQLite D1 (d1.ts), an in-memory
 * R2 bucket and helpers to seed users, sessions and circuits. No network.
 */

import { vi } from "vitest";
import type { Env } from "../../worker/env";
import { createSession, SESSION_COOKIE } from "../../worker/session";
import { createTestD1, type TestD1 } from "./d1";

export const ORIGIN = "https://www.circuitsnips.com";

interface StoredObject {
  body: string | Uint8Array;
  httpMetadata?: R2HTTPMetadata;
}

/** An R2Bucket over a Map (put/get/head/delete/list). */
export function memoryBucket() {
  const objects = new Map<string, StoredObject>();
  const toObject = (key: string, obj: StoredObject) => {
    const text =
      typeof obj.body === "string" ? obj.body : new TextDecoder().decode(obj.body);
    return {
      key,
      size: typeof obj.body === "string" ? obj.body.length : obj.body.byteLength,
      httpEtag: `"${key.length}-${text.length}"`,
      httpMetadata: obj.httpMetadata,
      body: new Response(obj.body as BodyInit).body,
      text: async () => text,
      arrayBuffer: async () =>
        typeof obj.body === "string"
          ? new TextEncoder().encode(obj.body).buffer
          : obj.body.buffer,
    };
  };
  return {
    objects,
    put: vi.fn(async (key: string, body: unknown, options?: R2PutOptions) => {
      let stored: string | Uint8Array;
      if (typeof body === "string") stored = body;
      else if (body instanceof Uint8Array) stored = body;
      else if (body instanceof ArrayBuffer) stored = new Uint8Array(body);
      else stored = String(body);
      objects.set(key, {
        body: stored,
        httpMetadata: options?.httpMetadata as R2HTTPMetadata | undefined,
      });
      return { key };
    }),
    get: vi.fn(async (key: string) => {
      const obj = objects.get(key);
      return obj ? toObject(key, obj) : null;
    }),
    head: vi.fn(async (key: string) => {
      const obj = objects.get(key);
      return obj ? toObject(key, obj) : null;
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    }),
    list: vi.fn(async ({ prefix = "" }: { prefix?: string } = {}) => ({
      objects: [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key })),
      truncated: false,
    })),
  };
}

export type MemoryBucket = ReturnType<typeof memoryBucket>;

export interface TestEnv extends Env {
  DB: TestD1;
  /** The public bucket (SCHEMATICS_BUCKET). */
  bucket: MemoryBucket;
  /** The private bucket (SOURCES_BUCKET). */
  privateBucket: MemoryBucket;
}

export function testEnv(overrides: Partial<Env> = {}): TestEnv {
  const bucket = memoryBucket();
  const privateBucket = memoryBucket();
  return {
    ASSETS: {
      fetch: vi.fn(async () => new Response("asset fallback", { status: 404 })),
    } as unknown as Fetcher,
    DB: createTestD1(),
    SCHEMATICS_BUCKET: bucket as unknown as R2Bucket,
    bucket,
    SOURCES_BUCKET: privateBucket as unknown as R2Bucket,
    privateBucket,
    R2_PUBLIC_URL: "https://pub.example.r2.dev",
    WORKOS_CLIENT_ID: "client_test",
    WORKOS_API_KEY: "sk_test",
    ...overrides,
  } as TestEnv;
}

let ipCounter = 0;
/** A fresh client IP per call, so tests don't share rate-limit counters. */
export function freshIp(): string {
  ipCounter++;
  return `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

export const ALICE = "11111111-1111-4111-8111-111111111111";
export const BOB = "22222222-2222-4222-8222-222222222222";
export const ADMIN = "99999999-9999-4999-8999-999999999999";

/** Insert a profile (and optionally its sign-in row). */
export function addUser(
  env: TestEnv,
  id: string,
  username: string,
  auth: { role?: "user" | "admin"; email?: string; verified?: boolean; workosId?: string } = {},
) {
  env.DB.sqlite
    .prepare("INSERT INTO profiles (id, username) VALUES (?, ?)")
    .run(id, username);
  if (auth.role || auth.email || auth.workosId) {
    env.DB.sqlite
      .prepare(
        "INSERT INTO users_auth (user_id, workos_user_id, email, email_verified, role) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        id,
        auth.workosId ?? null,
        auth.email ?? null,
        auth.verified === false ? 0 : 1,
        auth.role ?? "user",
      );
  }
}

let circuitCounter = 0;
/** Insert a circuit; returns its id. */
export function addCircuit(
  env: TestEnv,
  fields: {
    id?: string;
    slug?: string;
    user_id: string;
    title?: string;
    description?: string;
    tags?: string[];
    status?: "public" | "private" | "delisted";
    copy_count?: number;
    batch_import_id?: string | null;
    category?: string | null;
  },
): string {
  circuitCounter++;
  const id =
    fields.id ??
    `33333333-3333-4333-8333-${String(circuitCounter).padStart(12, "0")}`;
  env.DB.sqlite
    .prepare(
      `INSERT INTO circuits (id, slug, title, description, user_id, tags, status, copy_count, batch_import_id, category, paper_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'A4')`,
    )
    .run(
      id,
      fields.slug ?? `circuit-${circuitCounter}`,
      fields.title ?? `Circuit ${circuitCounter}`,
      fields.description ?? "A circuit",
      fields.user_id,
      JSON.stringify(fields.tags ?? ["test"]),
      fields.status ?? "public",
      fields.copy_count ?? 0,
      fields.batch_import_id ?? null,
      fields.category ?? null,
    );
  return id;
}

/** A session cookie header for `userId`. */
export async function sessionCookie(env: TestEnv, userId: string): Promise<string> {
  const { token } = await createSession(env.DB, userId, null);
  return `${SESSION_COOKIE}=${token}`;
}

/** RequestInit for app.request(): same-origin, JSON body, optional cookie. */
export function req(
  method: string,
  body?: unknown,
  { cookie, origin = ORIGIN, headers = {} }: {
    cookie?: string;
    origin?: string | null;
    headers?: Record<string, string>;
  } = {},
): RequestInit {
  const h: Record<string, string> = { "cf-connecting-ip": freshIp(), ...headers };
  if (body !== undefined && !(body instanceof FormData)) {
    h["Content-Type"] = "application/json";
  }
  if (cookie) h.Cookie = cookie;
  if (origin && method !== "GET" && method !== "HEAD") h.Origin = origin;
  return {
    method,
    headers: h,
    body:
      body === undefined
        ? undefined
        : body instanceof FormData
          ? body
          : typeof body === "string"
            ? body
            : JSON.stringify(body),
  };
}

/** Absolute URL on the site origin (so Origin checks see the same origin). */
export const url = (path: string) => `${ORIGIN}${path}`;
