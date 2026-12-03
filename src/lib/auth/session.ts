/**
 * The session lives in an HttpOnly cookie set by the API worker
 * (/api/auth/*), so the browser never sees a token: it asks /api/me who is
 * signed in, and every same-origin fetch carries the cookie.
 */
import type { AppUser, SignInOptions } from "./types";

let current: Promise<AppUser | null> | null = null;

async function fetchMe(): Promise<AppUser | null> {
  const res = await fetch("/api/me", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Couldn't check your session (${res.status})`);
  const body = (await res.json()) as { user: AppUser | null };
  return body.user ?? null;
}

/** The signed-in user, or null. One /api/me request per page load. */
export function getCurrentUser(opts: { refresh?: boolean } = {}): Promise<AppUser | null> {
  if (!current || opts.refresh) {
    const request = fetchMe();
    current = request;
    // Let a failed check be retried
    request.catch(() => {
      if (current === request) current = null;
    });
  }
  return current;
}

function currentPath(): string {
  const { pathname, search, hash } = window.location;
  return `${pathname}${search}${hash}`;
}

/** URL of the worker's sign-in redirect (the server validates returnTo). */
export function signInUrl(mode: "sign-in" | "sign-up", opts: SignInOptions = {}): string {
  const params = new URLSearchParams({ returnTo: opts.returnTo ?? currentPath() });
  if (mode === "sign-up") params.set("screen", "sign-up");
  return `/api/auth/login?${params}`;
}

/** Ends the session here and at WorkOS, then leaves the page. */
export async function signOutAndLeave(): Promise<void> {
  const res = await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
  });
  current = Promise.resolve(null);
  let target = "/";
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { redirectTo?: string };
    if (typeof body.redirectTo === "string") target = body.redirectTo;
  }
  window.location.assign(target);
}

/** /login, returning to this page after signing in. */
export function loginPath(): string {
  return `/login?${new URLSearchParams({ returnTo: currentPath() })}`;
}
