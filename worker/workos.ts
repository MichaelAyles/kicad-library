/**
 * Minimal WorkOS User Management client over fetch (no SDK).
 *
 * Sign-in is the AuthKit authorization-code flow, run entirely by the
 * worker: /api/auth/login redirects to authorizeUrl(), WorkOS redirects back
 * to /api/auth/callback with a code, and authenticateWithCode() exchanges it
 * using the API key (a confidential client, so no PKCE). The WorkOS tokens are
 * not kept: we create our own session (session.ts) and only remember the
 * WorkOS session id to end it on logout.
 *
 * Also used by scripts/migrate/import-workos-users.ts (users endpoints).
 */

export const WORKOS_API = "https://api.workos.com";

export interface WorkosUser {
  id: string;
  email: string;
  email_verified: boolean;
  first_name: string | null;
  last_name: string | null;
  profile_picture_url: string | null;
  external_id: string | null;
  created_at?: string;
}

export interface WorkosAuthentication {
  user: WorkosUser;
  /** WorkOS session id (`sid` claim of the access token), if any. */
  sessionId: string | null;
  authenticationMethod: string | null;
}

export class WorkosApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** WorkOS error code (e.g. "email_verification_required"), if given. */
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

/** Path without ids, for error messages (never include tokens or emails). */
function safePath(path: string): string {
  return path.split("?")[0].split("/").slice(0, 3).join("/");
}

async function call<T>(
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T | null> {
  const response = await fetch(`${WORKOS_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    let code: string | null = null;
    try {
      const data = (await response.json()) as { code?: unknown; error?: unknown };
      code =
        typeof data.code === "string"
          ? data.code
          : typeof data.error === "string"
            ? data.error
            : null;
    } catch {
      // not JSON
    }
    throw new WorkosApiError(
      response.status,
      `WorkOS ${method} ${safePath(path)} failed: ${response.status}${code ? ` (${code})` : ""}`,
      code,
    );
  }
  if (response.status === 202 || response.status === 204) return null;
  const text = await response.text();
  return text ? (JSON.parse(text) as T) : null;
}

/** The AuthKit sign-in (or sign-up) page for this client. */
export function authorizeUrl(options: {
  clientId: string;
  redirectUri: string;
  state: string;
  screenHint?: "sign-in" | "sign-up";
}): string {
  const url = new URL("/user_management/authorize", WORKOS_API);
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("provider", "authkit");
  url.searchParams.set("state", options.state);
  if (options.screenHint) url.searchParams.set("screen_hint", options.screenHint);
  return url.toString();
}

/** End the WorkOS session too, then return to `returnTo`. */
export function logoutUrl(sessionId: string, returnTo: string): string {
  const url = new URL("/user_management/sessions/logout", WORKOS_API);
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("return_to", returnTo);
  return url.toString();
}

/** The `sid` claim of a JWT, without verifying it (it came from WorkOS over TLS). */
export function sessionIdFromAccessToken(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const sid = (JSON.parse(json) as { sid?: unknown }).sid;
    return typeof sid === "string" ? sid : null;
  } catch {
    return null;
  }
}

export function createWorkosClient(apiKey: string, clientId = "") {
  return {
    /** Exchange an authorization code for the signed-in user. */
    async authenticateWithCode(
      code: string,
      context: { ipAddress?: string; userAgent?: string } = {},
    ): Promise<WorkosAuthentication> {
      const data = await call<{
        user: WorkosUser;
        access_token?: string;
        authentication_method?: string;
      }>(apiKey, "POST", "/user_management/authenticate", {
        client_id: clientId,
        client_secret: apiKey,
        grant_type: "authorization_code",
        code,
        ...(context.ipAddress ? { ip_address: context.ipAddress } : {}),
        ...(context.userAgent ? { user_agent: context.userAgent } : {}),
      });
      if (!data?.user) {
        throw new WorkosApiError(502, "WorkOS authenticate returned no user");
      }
      return {
        user: data.user,
        sessionId: sessionIdFromAccessToken(data.access_token),
        authenticationMethod: data.authentication_method ?? null,
      };
    },

    getUser: (id: string) =>
      call<WorkosUser>(
        apiKey,
        "GET",
        `/user_management/users/${encodeURIComponent(id)}`,
      ),

    getUserByExternalId: (externalId: string) =>
      call<WorkosUser>(
        apiKey,
        "GET",
        `/user_management/users/external_id/${encodeURIComponent(externalId)}`,
      ),

    async findUserByEmail(email: string): Promise<WorkosUser | null> {
      const data = await call<{ data: WorkosUser[] }>(
        apiKey,
        "GET",
        `/user_management/users?email=${encodeURIComponent(email)}&limit=1`,
      );
      return data?.data?.[0] ?? null;
    },

    /**
     * Create a user. Doesn't send any email: WorkOS only emails on sign-up
     * through AuthKit or on explicit invitation/verification calls.
     */
    createUser: (body: {
      email: string;
      email_verified?: boolean;
      first_name?: string;
      last_name?: string;
      external_id?: string;
      password_hash?: string;
      password_hash_type?: "bcrypt";
      metadata?: Record<string, string>;
    }) => call<WorkosUser>(apiKey, "POST", "/user_management/users", body),

    updateUser: (
      id: string,
      body: { external_id?: string; email_verified?: boolean },
    ) =>
      call<WorkosUser>(
        apiKey,
        "PUT",
        `/user_management/users/${encodeURIComponent(id)}`,
        body,
      ),

    deleteUser: (id: string) =>
      call<null>(
        apiKey,
        "DELETE",
        `/user_management/users/${encodeURIComponent(id)}`,
      ),
  };
}

export type WorkosClient = ReturnType<typeof createWorkosClient>;

/**
 * The profile id for a WorkOS user who has none yet, derived from their
 * WorkOS id (a name-based UUID: SHA-256, version 5 layout). Deterministic, so
 * a retried first sign-in always lands on the same profile.
 */
export async function profileIdForWorkosUser(workosUserId: string): Promise<string> {
  const data = new TextEncoder().encode(`circuitsnips:workos:${workosUserId}`);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data)).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
