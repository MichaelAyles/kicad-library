/**
 * Sign-in with WorkOS AuthKit, run by the worker (no client-side SDK):
 *
 *   GET  /api/auth/login     -> 302 to the AuthKit hosted page (state cookie)
 *   GET  /api/auth/callback  -> exchange the code, link the profile, create
 *                               our session cookie, 302 back to the site
 *   POST /api/auth/logout    -> delete the session; returns where to go next
 *                               (WorkOS logout, which returns to the site)
 *   GET  /api/me             -> the signed-in user, or { user: null }
 *
 * Sign-up, passwords, email verification, password resets and GitHub/Google
 * sign-in all happen on the AuthKit hosted pages.
 */

import { Hono, type Context } from "hono";
import type { AppEnv } from "../env";
import { getRequestUser } from "../auth";
import { clientIp } from "../middleware";
import { linkWorkosUser } from "../identity";
import {
  clearCookie,
  createSession,
  deleteSession,
  deleteSessionByToken,
  getSession,
  hostCookie,
  randomToken,
  readCookie,
  secondsUntil,
  SESSION_COOKIE,
  touchSession,
} from "../session";
import {
  authorizeUrl,
  createWorkosClient,
  logoutUrl,
  WorkosApiError,
} from "../workos";

type Ctx = Context<AppEnv>;

export const STATE_COOKIE = "__Host-cs_auth_state";
const STATE_TTL_SECONDS = 10 * 60;

/**
 * Same-origin path to return to after signing in, or "/". Only absolute
 * paths: "//host" and "/\host" are protocol-relative URLs in browsers.
 */
export function safeReturnPath(value: string | null | undefined): string {
  if (!value || value.length > 1024) return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
    return "/";
  }
  // No control characters or backslashes anywhere
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return "/";
  // Don't bounce straight back into the auth endpoints
  if (value.startsWith("/api/auth/")) return "/";
  return value;
}

function encodeReturnTo(path: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(path)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeReturnTo(value: string): string {
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
  } catch {
    return "/";
  }
}

function redirectUri(c: Ctx): string {
  return (
    c.env.WORKOS_REDIRECT_URI ||
    `${new URL(c.req.url).origin}/api/auth/callback`
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** A tiny standalone page for sign-in failures (no redirect loops). */
function authErrorPage(c: Ctx, message: string, status: 400 | 403 | 500 | 502 | 503) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Sign-in failed - CircuitSnips</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5}a{color:#2563eb}</style>
</head><body>
<h1>Sign-in failed</h1>
<p>${escapeHtml(message)}</p>
<p><a href="/api/auth/login">Try again</a> &middot; <a href="/">Back to CircuitSnips</a></p>
</body></html>`;
  return c.html(html, status, {
    "Cache-Control": "no-store",
    "Set-Cookie": clearCookie(STATE_COOKIE),
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const authRoutes = new Hono<AppEnv>();

authRoutes.get("/api/auth/login", (c) => {
  const clientId = c.env.WORKOS_CLIENT_ID;
  if (!clientId || !c.env.WORKOS_API_KEY) {
    console.error("/api/auth/login: WORKOS_CLIENT_ID or WORKOS_API_KEY is not set");
    return authErrorPage(c, "Sign-in is not available right now.", 503);
  }

  const returnTo = safeReturnPath(c.req.query("returnTo"));
  const state = randomToken();
  const screen = c.req.query("screen");

  c.header(
    "Set-Cookie",
    hostCookie(STATE_COOKIE, `${state}.${encodeReturnTo(returnTo)}`, STATE_TTL_SECONDS),
  );
  c.header("Cache-Control", "no-store");
  return c.redirect(
    authorizeUrl({
      clientId,
      redirectUri: redirectUri(c),
      state,
      screenHint: screen === "sign-up" ? "sign-up" : undefined,
    }),
    302,
  );
});

authRoutes.get("/api/auth/callback", async (c) => {
  const clientId = c.env.WORKOS_CLIENT_ID;
  const apiKey = c.env.WORKOS_API_KEY;
  if (!clientId || !apiKey) {
    return authErrorPage(c, "Sign-in is not available right now.", 503);
  }

  const stateCookie = readCookie(c.req.header("Cookie"), STATE_COOKIE);
  const [expectedState, encodedReturnTo = ""] = (stateCookie ?? "").split(".");
  const state = c.req.query("state") ?? "";
  if (!expectedState || !state || !timingSafeEqual(state, expectedState)) {
    return authErrorPage(
      c,
      "Your sign-in link expired or was opened in a different browser. Please try again.",
      400,
    );
  }

  if (c.req.query("error")) {
    // e.g. the user cancelled on the AuthKit page
    return authErrorPage(c, "Sign-in was cancelled or refused.", 400);
  }

  const code = c.req.query("code");
  if (!code) return authErrorPage(c, "Missing sign-in code.", 400);

  try {
    const workos = createWorkosClient(apiKey, clientId);
    const auth = await workos.authenticateWithCode(code, {
      ipAddress: clientIp(c),
      userAgent: c.req.header("User-Agent") ?? undefined,
    });
    const linked = await linkWorkosUser(c.env.DB, auth.user);
    // Replace, don't pile up: end the session this browser already had (it
    // may even be someone else's on a shared machine)
    await deleteSessionByToken(c.env.DB, readCookie(c.req.header("Cookie"), SESSION_COOKIE));
    const session = await createSession(c.env.DB, linked.profileId, auth.sessionId);

    const headers = new Headers({
      Location: safeReturnPath(decodeReturnTo(encodedReturnTo)),
      "Cache-Control": "no-store",
    });
    headers.append(
      "Set-Cookie",
      hostCookie(SESSION_COOKIE, session.token, secondsUntil(session.expiresAt)),
    );
    headers.append("Set-Cookie", clearCookie(STATE_COOKIE));
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error instanceof WorkosApiError && error.status < 500) {
      console.warn("/api/auth/callback: code exchange refused:", error.message);
      return authErrorPage(c, "Sign-in could not be completed. Please try again.", 400);
    }
    console.error(
      "/api/auth/callback failed:",
      error instanceof Error ? error.message : error,
    );
    return authErrorPage(c, "Sign-in could not be completed. Please try again.", 502);
  }
});

authRoutes.post("/api/auth/logout", async (c) => {
  const token = readCookie(c.req.header("Cookie"), SESSION_COOKIE);
  const session = token ? await getSession(c.env.DB, token) : null;
  if (session) await deleteSession(c.env.DB, session.idHash);

  const home = `${new URL(c.req.url).origin}/`;
  const redirectTo = session?.workosSessionId
    ? logoutUrl(session.workosSessionId, home)
    : "/";
  return c.json({ success: true, redirectTo }, 200, {
    "Set-Cookie": clearCookie(SESSION_COOKIE),
    "Cache-Control": "no-store",
  });
});

/** The signed-in user (AppUser shape), refreshing the sliding session. */
authRoutes.get("/api/me", async (c) => {
  c.header("Cache-Control", "no-store");
  const user = await getRequestUser(c);
  if (!user) return c.json({ user: null });

  const row = await c.env.DB.prepare(
    `SELECT p.id, p.username, p.avatar_url, a.email, s.last_seen_at
     FROM profiles p
     LEFT JOIN users_auth a ON a.user_id = p.id
     JOIN sessions s ON s.id_hash = ?
     WHERE p.id = ?`,
  )
    .bind(user.sessionHash, user.id)
    .first<{
      id: string;
      username: string;
      avatar_url: string | null;
      email: string | null;
      last_seen_at: string;
    }>();
  if (!row) return c.json({ user: null });

  const newExpiry = await touchSession(c.env.DB, {
    idHash: user.sessionHash,
    lastSeenAt: row.last_seen_at,
  });
  if (newExpiry) {
    const token = readCookie(c.req.header("Cookie"), SESSION_COOKIE)!;
    c.header("Set-Cookie", hostCookie(SESSION_COOKIE, token, secondsUntil(newExpiry)));
  }

  return c.json({
    user: {
      id: row.id,
      email: row.email,
      name: null,
      username: row.username,
      avatarUrl: row.avatar_url,
      isAdmin: user.isAdmin,
    },
  });
});

export default authRoutes;
