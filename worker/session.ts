/**
 * Our own sessions, created after a WorkOS sign-in (routes/auth.ts).
 *
 * The browser holds a random 256-bit token in an HttpOnly cookie; D1 stores
 * only its SHA-256, so a database leak doesn't leak live sessions. Sessions
 * last 30 days and slide: a request more than a day after the last refresh
 * extends them (at most one write per session per day).
 */

export const SESSION_COOKIE = "__Host-cs_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Refresh expiry at most this often. */
export const SESSION_REFRESH_MS = 24 * 60 * 60 * 1000;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random URL-safe token (`bytes` of entropy). */
export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return toHex(new Uint8Array(digest));
}

/** Tokens we issue are 43 base64url chars; reject anything else early. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Read one cookie from a Cookie header. */
export function readCookie(
  header: string | null | undefined,
  name: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

/**
 * Set-Cookie value for a `__Host-` cookie: Secure, Path=/, no Domain (so it
 * is bound to this exact host), HttpOnly and SameSite=Lax.
 */
export function hostCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
): string {
  return [
    `${name}=${value}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export function clearCookie(name: string): string {
  return hostCookie(name, "", 0);
}

export interface SessionRecord {
  userId: string;
  isAdmin: boolean;
  workosSessionId: string | null;
  expiresAt: string;
  lastSeenAt: string;
}

/** Create a session; returns the cookie token (never stored). */
export async function createSession(
  db: D1Database,
  userId: string,
  workosSessionId: string | null,
  now = Date.now(),
): Promise<{ token: string; expiresAt: string }> {
  const token = randomToken();
  const idHash = await sha256Hex(token);
  const created = new Date(now).toISOString();
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  await db.batch([
    // Opportunistic cleanup of expired sessions (indexed)
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(created),
    db
      .prepare(
        `INSERT INTO sessions (id_hash, user_id, workos_session_id, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(idHash, userId, workosSessionId, created, created, expiresAt),
  ]);
  return { token, expiresAt };
}

/**
 * Look a cookie token up. Returns null for unknown, malformed or expired
 * tokens. Admin comes from users_auth.role, read on every request, so a role
 * change applies immediately.
 */
export async function getSession(
  db: D1Database,
  token: string | null,
  now = Date.now(),
): Promise<(SessionRecord & { idHash: string }) | null> {
  if (!token || !TOKEN_RE.test(token)) return null;
  const idHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.user_id, s.workos_session_id, s.expires_at, s.last_seen_at,
              COALESCE(a.role, 'user') AS role
       FROM sessions s LEFT JOIN users_auth a ON a.user_id = s.user_id
       WHERE s.id_hash = ?`,
    )
    .bind(idHash)
    .first<{
      user_id: string;
      workos_session_id: string | null;
      expires_at: string;
      last_seen_at: string;
      role: string;
    }>();
  if (!row || Date.parse(row.expires_at) <= now) return null;
  return {
    idHash,
    userId: row.user_id,
    isAdmin: row.role === "admin",
    workosSessionId: row.workos_session_id,
    expiresAt: row.expires_at,
    lastSeenAt: row.last_seen_at,
  };
}

/**
 * Slide the session's expiry if it was last refreshed over a day ago.
 * Returns the new expiry when it changed (the cookie must be re-sent).
 */
export async function touchSession(
  db: D1Database,
  session: { idHash: string; lastSeenAt: string },
  now = Date.now(),
): Promise<string | null> {
  if (now - Date.parse(session.lastSeenAt) < SESSION_REFRESH_MS) return null;
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  await db
    .prepare(
      "UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?",
    )
    .bind(new Date(now).toISOString(), expiresAt, session.idHash)
    .run();
  return expiresAt;
}

export async function deleteSession(db: D1Database, idHash: string) {
  await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(idHash).run();
}

/** Delete the session a cookie token names, if it looks like one of ours. */
export async function deleteSessionByToken(db: D1Database, token: string | null) {
  if (!token || !TOKEN_RE.test(token)) return;
  await deleteSession(db, await sha256Hex(token));
}

/** Seconds until an ISO timestamp (for Max-Age). */
export function secondsUntil(iso: string, now = Date.now()): number {
  return Math.floor((Date.parse(iso) - now) / 1000);
}

