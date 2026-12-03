/**
 * Cross-cutting middleware: per-IP rate limiting (port of src/middleware.ts)
 * and the Workers Cache API edge cache (port of src/lib/edge-cache.ts).
 */

import type { Context, MiddlewareHandler } from "hono";
import {
  checkRateLimit,
  RateLimitPresets,
  type RateLimitConfig,
} from "../src/lib/rate-limit";
import type { AppEnv } from "./env";

/**
 * Public read-only routes served from the edge cache. They were excluded
 * from the Next middleware matcher too, so cached hits never count against
 * a client's limit.
 */
export function isRateLimitExempt(path: string, method = "GET"): boolean {
  return (
    (path === "/api/circuits" && method === "GET") ||
    path === "/api/search" ||
    path === "/api/stats" ||
    path === "/api/tags" ||
    path.startsWith("/api/schematic/")
  );
}

/** Client IP: cf-connecting-ip is set by Cloudflare and can't be spoofed. */
export function clientIp(c: Context): string {
  return (
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-real-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    "127.0.0.1"
  );
}

/**
 * One counter per IP across the API (30 req/min by default). In-memory per
 * isolate, so it is a per-instance limit, not a global one.
 */
export function rateLimit(
  config: RateLimitConfig = RateLimitPresets.MODERATE,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (isRateLimitExempt(c.req.path, c.req.method)) return next();

    const result = checkRateLimit(`api:default:${clientIp(c)}`, config);
    const headers = {
      "X-RateLimit-Limit": result.limit.toString(),
      "X-RateLimit-Remaining": result.remaining.toString(),
      "X-RateLimit-Reset": result.reset.toString(),
    };

    if (!result.success) {
      return c.json(
        {
          error: "Too Many Requests",
          message: "You have exceeded the rate limit. Please try again later.",
          limit: result.limit,
          reset: new Date(result.reset).toISOString(),
        },
        429,
        {
          ...headers,
          "Retry-After": Math.ceil(
            (result.reset - Date.now()) / 1000,
          ).toString(),
        },
      );
    }

    await next();
    setHeaders(c, headers);
  };
}

/**
 * Set headers on the response. Responses from fetch() (the ASSETS binding,
 * the Cache API) have immutable headers, so copy those first.
 */
function setHeaders(c: Context, headers: Record<string, string>) {
  try {
    for (const [name, value] of Object.entries(headers)) {
      c.res.headers.set(name, value);
    }
  } catch {
    const copy = new Response(c.res.body, c.res);
    for (const [name, value] of Object.entries(headers)) {
      copy.headers.set(name, value);
    }
    c.res = copy;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF protection for cookie sessions. Unsafe methods (POST, PUT, PATCH,
 * DELETE) must come from this origin:
 * - an `Origin` header, when present, must equal the request's origin;
 * - without one (browsers always send it on these methods), the request may
 *   not carry a session cookie, and `Sec-Fetch-Site`, when present, must be
 *   same-origin.
 * Scripts using ADMIN_API_KEY send no cookie and no Origin, so they pass.
 * The session cookie is also SameSite=Lax, so cross-site subrequests never
 * carry it in the first place.
 */
export function sameOriginWrites(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();

    const origin = c.req.header("Origin");
    const self = new URL(c.req.url).origin;
    const fetchSite = c.req.header("Sec-Fetch-Site");
    const hasCookie = (c.req.header("Cookie") ?? "").includes("__Host-cs_");

    const allowed = origin
      ? origin === self
      : !hasCookie && (!fetchSite || fetchSite === "same-origin" || fetchSite === "none");

    if (!allowed) {
      return c.json({ error: "Cross-origin request blocked" }, 403);
    }
    return next();
  };
}

// ---------------------------------------------------------------------------
// Request body size limits
// ---------------------------------------------------------------------------

const KB = 1024;
const MB = 1024 * KB;
/** Default cap for request bodies (JSON forms, comments, admin actions). */
export const DEFAULT_MAX_BODY_BYTES = 64 * KB;

/** The body cap for a route: a few upload routes need more than the default. */
export function maxBodyBytes(path: string): number {
  if (path === "/api/circuits") return 3 * MB; // a schematic of up to 1 MB, JSON-escaped
  if (path === "/api/admin/batch-import") return 32 * MB;
  if (path === "/api/upload-thumbnail" || path === "/api/admin/regenerate-thumbnail") {
    return 12 * MB; // two PNGs of up to 5 MB, multipart
  }
  return DEFAULT_MAX_BODY_BYTES;
}

/**
 * The request body, read up to `max` bytes, or null if it is larger. The
 * stream itself is counted, so a missing or false Content-Length doesn't
 * get past the cap.
 */
export async function readBodyLimited(
  request: Request,
  max: number,
): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Cap every POST/PUT/PATCH/DELETE body (maxBodyBytes). The body is read
 * once here and handed on as a buffer, so routes can parse it as usual.
 */
export function bodyLimit(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const body = await readBodyLimited(c.req.raw, maxBodyBytes(c.req.path));
    if (!body) return c.json({ error: "Request body too large" }, 413);
    c.req.raw = new Request(c.req.raw, { body: body.byteLength ? body : null });
    return next();
  };
}

// ---------------------------------------------------------------------------
// Cache keys
// ---------------------------------------------------------------------------

/** Search queries are cut to this many characters. */
export const MAX_SEARCH_QUERY = 200;

const intParam = (value: string | null, fallback: number, min: number, max: number) =>
  Math.min(Math.max(parseInt(value || "", 10) || fallback, min), max);

/**
 * The canonical URL of a request to a cached list route: only the
 * parameters the route reads, normalised and in a fixed order, so extra or
 * reordered parameters (cache-busting) map to the same cache entry. Routes
 * read their parameters from this URL too, so key and response agree.
 */
export function canonicalUrl(raw: string): URL {
  const url = new URL(raw);
  const get = (name: string) => url.searchParams.get(name);
  const out = new URL(url.origin + url.pathname);
  const set = (name: string, value: string | number | null) => {
    if (value !== null && value !== "") out.searchParams.set(name, String(value));
  };
  if (url.pathname === "/api/search") {
    set("q", (get("q") ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_SEARCH_QUERY));
    set("category", get("category"));
    set("tag", get("tag"));
    set("license", get("license"));
    set("excludeImported", get("excludeImported") === "true" ? "true" : null);
    set("sort", get("sort") || "relevance");
    set("limit", intParam(get("limit"), 50, 1, 100));
    set("offset", intParam(get("offset"), 0, 0, 100_000));
  } else if (url.pathname === "/api/circuits") {
    set("limit", intParam(get("limit"), 12, 1, 100));
    set("offset", intParam(get("offset"), 0, 0, 100_000));
    set("sort", get("sort") || "copies");
    set("excludeImported", get("excludeImported") === "true" ? "true" : null);
  } else {
    // stats, tags, schematics: no parameters
  }
  return out;
}

/** Run a promise after the response, or await it outside Workers (tests). */
export function waitUntil(c: Context, promise: Promise<unknown>): Promise<void> {
  try {
    c.executionCtx.waitUntil(promise);
    return Promise.resolve();
  } catch {
    return promise.then(() => undefined);
  }
}

function isCacheable(response: Response): boolean {
  if (response.status !== 200 && response.status !== 302) return false;
  if (response.headers.has("Set-Cookie")) return false;
  const cacheControl = response.headers.get("Cache-Control") ?? "";
  return /\bpublic\b/.test(cacheControl) && /\bs-maxage=\d+/.test(cacheControl);
}

/**
 * Cache public GET responses in Cloudflare's edge cache.
 *
 * Workers responses aren't cached by the CDN, so `s-maxage` alone does
 * nothing. This stores responses in the Workers Cache API, keyed by the full
 * URL (including the query string), for as long as their own Cache-Control
 * allows. Only responses already marked public with an `s-maxage` are stored,
 * so errors (`no-store`) never are. Where `caches.default` doesn't exist
 * (tests) the handler runs as-is. The Cache API is a no-op on *.workers.dev.
 */
export function edgeCache(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const cache = (globalThis as { caches?: { default?: Cache } }).caches
      ?.default;
    if (!cache || c.req.method !== "GET") return next();

    const key = new Request(canonicalUrl(c.req.url).toString(), { method: "GET" });
    const hit = await cache.match(key);
    if (hit) return hit;

    await next();
    if (isCacheable(c.res)) {
      const put = cache.put(key, c.res.clone()).catch((error) => {
        console.warn("edge cache put failed:", error);
      });
      await waitUntil(c, put);
    }
  };
}
