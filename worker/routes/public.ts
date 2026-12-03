/**
 * Public, read-only, edge-cached routes: search, stats, tags and the
 * schematic redirect.
 */

import { Hono } from "hono";
import type { AppEnv } from "../env";
import { canonicalUrl, clientIp, edgeCache } from "../middleware";
import { checkRateLimit } from "../../src/lib/rate-limit";

/**
 * Searches that miss the edge cache run FTS queries in D1, so they're
 * limited per IP (cache hits are free and unlimited).
 */
const SEARCH_MISS_LIMIT = { maxRequests: 60, windowSeconds: 60 };
import { toSearchCircuit } from "../db";
import { listPublicCircuits, searchPublicCircuits } from "../search";
import { buildSchematicFromSource } from "./circuits";

/** Cache-Control for public GET responses stored by edgeCache(). */
export function publicCacheHeaders(sMaxAge: number, swr = sMaxAge * 10) {
  return {
    "Cache-Control": `public, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`,
  };
}

const publicRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// GET /api/search
// ---------------------------------------------------------------------------

publicRoutes.get("/api/search", edgeCache(), async (c) => {
  try {
    const limited = checkRateLimit(`api:search:${clientIp(c)}`, SEARCH_MISS_LIMIT);
    if (!limited.success) {
      return c.json({ error: "Too Many Requests" }, 429, {
        "Cache-Control": "no-store",
        "Retry-After": Math.ceil((limited.reset - Date.now()) / 1000).toString(),
      });
    }

    // The same normalised parameters the cache key is made of
    const p = canonicalUrl(c.req.url).searchParams;
    const query = p.get("q") ?? "";
    const params = {
      query,
      category: p.get("category"),
      tag: p.get("tag"),
      license: p.get("license"),
      excludeImported: p.get("excludeImported") === "true",
      sort: p.get("sort") ?? "relevance",
      limit: Number(p.get("limit")),
      offset: Number(p.get("offset")),
    };

    // Without a query there's no relevance score; "relevance" means popular
    const rows = query
      ? await searchPublicCircuits(c.env.DB, params)
      : await listPublicCircuits(c.env.DB, params);
    const circuits = rows.map(toSearchCircuit);

    return c.json(
      { circuits, count: circuits.length },
      200,
      publicCacheHeaders(60),
    );
  } catch (error) {
    console.error("Error in search API:", error);
    return c.json({ error: "Failed to search circuits" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

// ---------------------------------------------------------------------------
// GET /api/stats (was the global_stats table; computed on read and cached)
// ---------------------------------------------------------------------------

export async function computeGlobalStats(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT
         (SELECT count(*) FROM circuits WHERE status = 'public') AS total_circuits,
         (SELECT COALESCE(sum(copy_count), 0) FROM circuits WHERE status = 'public') AS total_copies,
         (SELECT count(*) FROM profiles) AS total_users`,
    )
    .first<{ total_circuits: number; total_copies: number; total_users: number }>();
  const now = new Date().toISOString();
  return {
    total_circuits: row?.total_circuits ?? 0,
    total_copies: row?.total_copies ?? 0,
    total_users: row?.total_users ?? 0,
    last_synced_at: now,
    updated_at: now,
  };
}

publicRoutes.get("/api/stats", edgeCache(), async (c) => {
  try {
    const stats = await computeGlobalStats(c.env.DB);
    return c.json(
      {
        circuits: stats.total_circuits,
        copies: stats.total_copies,
        makers: stats.total_users,
        lastSynced: stats.last_synced_at,
      },
      200,
      publicCacheHeaders(300),
    );
  } catch (error) {
    console.error("Error fetching stats:", error);
    return c.json({ error: "Failed to fetch stats" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/tags
// ---------------------------------------------------------------------------

publicRoutes.get("/api/tags", edgeCache(), async (c) => {
  try {
    const { results } = await c.env.DB.prepare(
      `SELECT lower(trim(t.value)) AS tag, count(*) AS count
       FROM circuits c, json_each(c.tags) t
       WHERE c.status = 'public' AND trim(t.value) <> ''
       GROUP BY lower(trim(t.value))
       ORDER BY count DESC, tag
       LIMIT 20`,
    ).all<{ tag: string; count: number }>();

    return c.json({ tags: results ?? [] }, 200, publicCacheHeaders(3600));
  } catch (error) {
    console.error("Error in tags API:", error);
    return c.json({ error: "Failed to fetch popular tags" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/schematic/:filename
// ---------------------------------------------------------------------------

function placeholderSchematic(title: string, comment: string): string {
  return `(kicad_sch (version 20230121) (generator "CircuitSnips")
  (uuid 00000000-0000-0000-0000-000000000000)
  (paper "A4")
  (title_block
    (title "${title}")
    (comment 1 "${comment}")
  )
)`;
}

/** Redirects are cacheable so repeats are served without a DB lookup. */
const REDIRECT_CACHE_CONTROL =
  "public, s-maxage=86400, stale-while-revalidate=604800";

/**
 * Serve a schematic for KiCanvas by slug: redirect to the processed file in
 * R2, (re)building it from the stored source if it's missing. Delisted
 * circuits are gone (410); unknown and private slugs get an empty sheet, so
 * hierarchical sheet references that aren't in the database don't crash
 * KiCanvas.
 */
publicRoutes.get("/api/schematic/:filename", edgeCache(), async (c) => {
  const filename = c.req.param("filename");
  const plainHeaders = (cacheControl: string) => ({
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Disposition": `inline; filename="${filename.replace(/["\\\r\n]/g, "")}"`,
    "Cache-Control": cacheControl,
  });

  try {
    // e.g. "8k2-r.kicad_sch" -> "8k2-r"
    const slug = filename.replace(".kicad_sch", "");

    const circuit = await c.env.DB.prepare(
      `SELECT id, title, status, sheet_size, paper_size, schematic_r2_url
       FROM circuits WHERE slug = ?`,
    )
      .bind(slug)
      .first<{
        id: string;
        title: string;
        status: string;
        sheet_size: string | null;
        paper_size: string | null;
        schematic_r2_url: string | null;
      }>();

    if (circuit?.status === "delisted") {
      return c.text("This circuit is no longer available.", 410, {
        "Cache-Control": "public, max-age=300",
      });
    }

    if (!circuit || circuit.status !== "public") {
      return c.body(
        placeholderSchematic(
          "Sheet Not Found",
          "This hierarchical sheet is not available",
        ),
        200,
        // Short and browser-only (no s-maxage, so never edge-cached): the
        // slug may be a private circuit that's made public later
        plainHeaders("public, max-age=300"),
      );
    }

    // Fast path: redirect to the CDN-cached schematic
    if (circuit.schematic_r2_url) {
      c.header("Cache-Control", REDIRECT_CACHE_CONTROL);
      return c.redirect(circuit.schematic_r2_url, 302);
    }

    // Slow path: build it from the original upload, upload, remember the URL
    const r2Url = await buildSchematicFromSource(c.env, circuit);
    if (!r2Url) {
      return c.json({ error: "Circuit data not found" }, 404);
    }
    c.header("Cache-Control", REDIRECT_CACHE_CONTROL);
    return c.redirect(r2Url, 302);
  } catch (error) {
    console.error("Failed to serve schematic:", error);
    return c.json({ error: "Failed to serve schematic file" }, 500);
  }
});

export default publicRoutes;
