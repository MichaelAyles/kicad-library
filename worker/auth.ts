/**
 * Who is calling, and what they may do.
 *
 * Browsers are identified by our session cookie (session.ts); scripts by the
 * ADMIN_API_KEY bearer token on the endpoints that accept it. These checks
 * replace the Supabase RLS policies: every route calls one of them before it
 * reads private data or writes anything.
 */

import type { Context } from "hono";
import { verifyAdminKey } from "../src/lib/admin-auth";
import type { AppEnv, RequestUser } from "./env";
import { isUuid } from "./db";
import { getSession, readCookie, SESSION_COOKIE } from "./session";

export { isUuid };

type Ctx = Context<AppEnv>;

async function resolveRequestUser(c: Ctx): Promise<RequestUser | null> {
  const token = readCookie(c.req.header("Cookie"), SESSION_COOKIE);
  if (!token) return null;
  const session = await getSession(c.env.DB, token);
  if (!session) return null;
  return {
    id: session.userId,
    isAdmin: session.isAdmin,
    sessionHash: session.idHash,
  };
}

/**
 * The signed-in caller, or null. Memoised per request, so routes and helpers
 * can call it freely.
 */
export function getRequestUser(c: Ctx): Promise<RequestUser | null> {
  let pending = c.get("requestUser");
  if (!pending) {
    pending = resolveRequestUser(c);
    c.set("requestUser", pending);
  }
  return pending;
}

/** The token from an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(header: string | null | undefined): string | null {
  const token = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return token ? token : null;
}

export type CircuitAccess =
  | {
      ok: true;
      user: RequestUser;
      isAdmin: boolean;
      /** The row read for the ownership check, so callers needn't refetch. */
      circuit: {
        user_id: string;
        thumbnail_version: number | null;
        status: string;
        title: string;
        sheet_size: string | null;
        paper_size: string | null;
      };
    }
  | { ok: false; status: 400 | 401 | 403 | 404; error: string };

/** Verify the request comes from the circuit's owner or an admin. */
export async function requireCircuitOwnerOrAdmin(
  c: Ctx,
  circuitId: unknown,
): Promise<CircuitAccess> {
  if (!isUuid(circuitId)) {
    return { ok: false, status: 400, error: "Invalid circuitId" };
  }

  const user = await getRequestUser(c);
  if (!user) {
    return { ok: false, status: 401, error: "Authentication required" };
  }

  const circuit = await c.env.DB.prepare(
    `SELECT user_id, thumbnail_version, status, title, sheet_size, paper_size
     FROM circuits WHERE id = ?`,
  )
    .bind(circuitId.toLowerCase())
    .first<{
      user_id: string;
      thumbnail_version: number | null;
      status: string;
      title: string;
      sheet_size: string | null;
      paper_size: string | null;
    }>();

  if (!circuit) {
    return { ok: false, status: 404, error: "Circuit not found" };
  }

  if (circuit.user_id !== user.id && !user.isAdmin) {
    return { ok: false, status: 403, error: "Forbidden" };
  }

  return { ok: true, user, isAdmin: user.isAdmin, circuit };
}

type AdminDenied = { ok: false; status: 401 | 403; error: string };
type AdminSession = { ok: true; user: RequestUser; via: "session" };
type AdminApiKey = { ok: true; user: null; via: "apiKey" };
export type AdminAccess = AdminSession | AdminApiKey | AdminDenied;

/**
 * Verify the request comes from an admin.
 *
 * Accepts, in order:
 * 1. The `ADMIN_API_KEY` as a Bearer token (timing-safe compare), only when
 *    `allowApiKey` is set. Used by scripts such as the batch importer; there
 *    is no user, so `user` is null.
 * 2. A session whose user has role 'admin' in users_auth.
 */
export async function requireAdmin(c: Ctx): Promise<AdminSession | AdminDenied>;
export async function requireAdmin(
  c: Ctx,
  options: { allowApiKey: boolean },
): Promise<AdminAccess>;
export async function requireAdmin(
  c: Ctx,
  { allowApiKey = false }: { allowApiKey?: boolean } = {},
): Promise<AdminAccess> {
  const authHeader = c.req.header("Authorization") ?? null;

  // Pass "" rather than undefined so an unset key never falls back to
  // process.env inside verifyAdminKey; an empty key never matches.
  if (allowApiKey && verifyAdminKey(authHeader, c.env.ADMIN_API_KEY ?? "")) {
    return { ok: true, user: null, via: "apiKey" };
  }

  const user = await getRequestUser(c);
  if (!user) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  if (!user.isAdmin) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden - Admin access required",
    };
  }

  return { ok: true, user, via: "session" };
}
