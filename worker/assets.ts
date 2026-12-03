import type { Context } from "hono";
import type { AppEnv } from "./env";

/**
 * Pages for circuits that weren't pre-built.
 *
 * The static export builds /circuit/<slug> for every public circuit, plus a
 * shell page for the placeholder slug "_" (see src/lib/shell-slug.ts) and the
 * edit page only for "_". Requests for any other circuit (one created or
 * made public since the last build, a private one, or any edit page) miss
 * the static assets and land here, and get the shell, which reads the real
 * slug from the URL and loads the circuit in the browser.
 *
 * Delisted circuits get 410 Gone instead (goneResponse).
 *
 * Matches the HTML page and the `.txt` RSC payload Next fetches for
 * client-side navigation:
 *   /circuit/<slug>            -> /circuit/_
 *   /circuit/<slug>.txt        -> /circuit/_.txt
 *   /circuit/<slug>/edit       -> /circuit/_/edit
 *   /circuit/<slug>/edit.txt   -> /circuit/_/edit.txt
 */
const SHELL_SLUG = "_";
const CIRCUIT_PAGE = /^\/circuit\/([^/]+?)(\/edit)?(\.txt)?\/?$/;

export function shellPathFor(pathname: string): string | null {
  const match = CIRCUIT_PAGE.exec(pathname);
  if (!match) return null;
  const [, slug, edit = "", ext = ""] = match;
  if (slug === SHELL_SLUG && !edit && !ext) return null; // already the shell
  return `/circuit/${SHELL_SLUG}${edit}${ext}`;
}

/** The slug of a /circuit/<slug>[/edit][.txt] path, or null. */
export function circuitSlugFor(pathname: string): string | null {
  const match = CIRCUIT_PAGE.exec(pathname);
  if (!match || match[1] === SHELL_SLUG) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** Small standalone page for circuits that were delisted. */
export function goneResponse(method: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Circuit no longer available - CircuitSnips</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5}a{color:#2563eb}</style>
</head><body>
<h1>This circuit is no longer available</h1>
<p>It has been removed from CircuitSnips.</p>
<p><a href="/browse">Browse circuits</a> &middot; <a href="/">Home</a></p>
</body></html>`;
  return new Response(method === "HEAD" ? null : html, {
    status: 410,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Robots-Tag": "noindex",
    },
  });
}

/**
 * Handler for requests no API route matched. Static assets are served before
 * the worker runs, so this only sees misses.
 */
export async function serveAssetFallback(c: Context<AppEnv>): Promise<Response> {
  const url = new URL(c.req.url);

  if (url.pathname.startsWith("/api/")) {
    return c.json({ error: "Not found" }, 404);
  }

  if (c.req.method === "GET" || c.req.method === "HEAD") {
    // Delisted circuits have no pre-built page: answer 410 Gone, not the shell
    const slug = circuitSlugFor(url.pathname);
    if (slug) {
      const row = await c.env.DB.prepare(
        "SELECT status FROM circuits WHERE slug = ?",
      )
        .bind(slug)
        .first<{ status: string }>();
      if (row?.status === "delisted") return goneResponse(c.req.method);
    }

    const shell = shellPathFor(url.pathname);
    if (shell) {
      const shellUrl = new URL(shell, url);
      shellUrl.search = url.search;
      const response = await c.env.ASSETS.fetch(
        new Request(shellUrl, c.req.raw),
      );
      if (response.ok) {
        // Not the canonical page for this URL: keep it out of search indexes
        // until a rebuild gives the circuit its own page
        const headers = new Headers(response.headers);
        headers.set("X-Robots-Tag", "noindex");
        headers.set("Cache-Control", "public, max-age=0, must-revalidate");
        return new Response(response.body, { status: 200, headers });
      }
    }
  }

  // Anything else: the site's 404 page with a 404 status
  const notFound = await c.env.ASSETS.fetch(new Request(new URL("/404", url)));
  if (!notFound.ok) return c.text("Not found", 404);
  return new Response(notFound.body, {
    status: 404,
    headers: notFound.headers,
  });
}
