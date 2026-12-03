/**
 * Circuits: reads (lists, by slug, original source), create/edit/delete by
 * the owner, counters, favourites, schematic and thumbnail uploads, and
 * thumbnail history.
 *
 * Uploads: the browser parses and validates the schematic, then sends the
 * original text with its stats and detected paper size. The worker only runs
 * quickSchematicCheck (one linear scan) and stores the original at
 * sources/<id>.kicad_sch and the KiCanvas-ready file at
 * schematics/<id>.kicad_sch in R2; metadata goes to D1.
 */

import { Hono, type Context } from "hono";
import type { SheetSize } from "../../src/lib/kicad-parser";
import {
  CreateCircuitSchema,
  baseSlugFor,
  type CreateCircuitInput,
} from "../../src/lib/circuit-input";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_RAW_SEXPR_BYTES,
  MAX_TAGS,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
  SHEET_SIZE_VALUES,
} from "../../src/lib/circuit-limits";
import { quickSchematicCheck } from "../../src/lib/schematic-check";
import { processSchematicForR2, type ThumbnailTheme } from "../../src/lib/r2-keys";
import {
  recordThumbnailHistoryWith,
  reserveThumbnailVersionWith,
} from "../../src/lib/thumbnail-versions-core";
import type { AppEnv, Env } from "../env";
import { getRequestUser, isUuid, requireCircuitOwnerOrAdmin } from "../auth";
import { canEditCircuit, circuitReadAccess, statusForVisibility } from "../authz";
import {
  CIRCUIT_SELECT,
  d1Query,
  isUniqueViolation,
  newId,
  nowIso,
  toApiCircuit,
  type CircuitRow,
  type CircuitWithUserRow,
} from "../db";
import { canonicalUrl, edgeCache } from "../middleware";
import { createCircuitStorage } from "../r2";
import { requestRebuild } from "../rebuild";

type Ctx = Context<AppEnv>;

const circuitRoutes = new Hono<AppEnv>();

const GONE = { error: "This circuit is no longer available" } as const;

function isSheetSize(value: unknown): value is SheetSize {
  return (SHEET_SIZE_VALUES as readonly unknown[]).includes(value);
}

type SchematicCircuit = {
  id: string;
  title: string;
  sheet_size: string | null;
  paper_size: string | null;
  status: string;
};

/**
 * Build the KiCanvas-ready file from the original and store it: in the
 * public bucket for public circuits (returning its versioned URL), else in
 * the private bucket (returning null, since nothing public may point at it).
 * The paper size is the owner's choice, else the one the uploader's browser
 * detected. The URL is versioned so caches pick up a rebuilt file.
 */
export async function storeProcessedSchematic(
  env: Pick<Env, "SCHEMATICS_BUCKET" | "SOURCES_BUCKET" | "R2_PUBLIC_URL">,
  circuit: SchematicCircuit,
  raw: string,
): Promise<string | null> {
  const paper = isSheetSize(circuit.sheet_size)
    ? circuit.sheet_size
    : isSheetSize(circuit.paper_size)
      ? circuit.paper_size
      : null;
  const processed = processSchematicForR2({
    circuitId: circuit.id,
    rawSexpr: raw,
    title: circuit.title,
    sheetSizeOverride: paper,
  });
  const storage = createCircuitStorage(env);
  if (circuit.status !== "public") {
    await storage.uploadPrivateSchematic(circuit.id, processed);
    return null;
  }
  const url = await storage.uploadSchematic(circuit.id, processed);
  return `${url}?v=${Date.now()}`;
}

/**
 * Rebuild a circuit's processed schematic from its stored original and save
 * the new URL (NULL for non-public circuits). Null when there is no original.
 */
export async function buildSchematicFromSource(
  env: Env,
  circuit: SchematicCircuit,
): Promise<string | null> {
  const source = await createCircuitStorage(env).getSource(circuit.id);
  if (!source) return null;
  const url = await storeProcessedSchematic(env, circuit, await source.text());
  await env.DB.prepare("UPDATE circuits SET schematic_r2_url = ? WHERE id = ?")
    .bind(url, circuit.id)
    .run();
  return url;
}

/** The edge-cache key of a circuit's /api/schematic redirect. */
export function schematicCacheKey(origin: string, slug: string): string {
  return `${origin}/api/schematic/${slug}.kicad_sch`;
}

/**
 * Drop a cached /api/schematic redirect. The Cache API is per data centre,
 * so other locations may keep a stale redirect until it expires; it points
 * at a public object that no longer exists, so it reveals nothing.
 */
export async function purgeSchematicCache(origin: string, slug: string): Promise<void> {
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!cache) return;
  try {
    await cache.delete(new Request(schematicCacheKey(origin, slug), { method: "GET" }));
  } catch (error) {
    console.warn("Schematic cache purge failed:", error);
  }
}

/**
 * Make R2 match a circuit's status after it changed: a public circuit's
 * processed schematic is in the public bucket, anything else's only in the
 * private one, and schematic_r2_url is NULL unless public. Purges the cached
 * /api/schematic redirect either way.
 */
export async function syncSchematicVisibility(
  env: Env,
  origin: string,
  circuit: SchematicCircuit & { slug: string },
): Promise<void> {
  const storage = createCircuitStorage(env);
  if (circuit.status === "public") {
    // Back from the private bucket, or rebuilt from the original
    const url = await storage.publishSchematic(circuit.id);
    if (url) {
      await env.DB.prepare("UPDATE circuits SET schematic_r2_url = ? WHERE id = ?")
        .bind(`${url}?v=${Date.now()}`, circuit.id)
        .run();
    } else {
      await buildSchematicFromSource(env, circuit);
    }
  } else {
    await storage.hideSchematic(circuit.id);
    await env.DB.prepare("UPDATE circuits SET schematic_r2_url = NULL WHERE id = ?")
      .bind(circuit.id)
      .run();
  }
  await purgeSchematicCache(origin, circuit.slug);
}

/** Read a circuit for the caller, applying the visibility rules. */
async function readableCircuit(
  c: Ctx,
  where: { id?: string; slug?: string },
): Promise<
  | { ok: true; row: CircuitWithUserRow }
  | { ok: false; status: 404 | 410 }
> {
  const row = await c.env.DB.prepare(
    `SELECT ${CIRCUIT_SELECT} WHERE ${where.id ? "c.id = ?" : "c.slug = ?"}`,
  )
    .bind(where.id ? where.id.toLowerCase() : where.slug!)
    .first<CircuitWithUserRow>();
  if (!row) return { ok: false, status: 404 };
  const access = circuitReadAccess(row, await getRequestUser(c));
  if (access === "gone") return { ok: false, status: 410 };
  if (access === "not_found") return { ok: false, status: 404 };
  return { ok: true, row };
}

// ---------------------------------------------------------------------------
// GET /api/circuits (homepage, browse)
// ---------------------------------------------------------------------------

const LIST_SORTS: Record<string, string> = {
  copies: "c.copy_count",
  recent: "c.created_at",
  favorites: "c.favorite_count",
};

circuitRoutes.get("/api/circuits", edgeCache(), async (c) => {
  try {
    // The same normalised parameters the cache key is made of
    const p = canonicalUrl(c.req.url).searchParams;
    const limit = Number(p.get("limit"));
    const offset = Number(p.get("offset"));
    const order = LIST_SORTS[p.get("sort") ?? "copies"] ?? "c.copy_count";
    const excludeImported = p.get("excludeImported") === "true";
    const where = `c.status = 'public'${excludeImported ? " AND c.batch_import_id IS NULL" : ""}`;

    const [rows, total] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT ${CIRCUIT_SELECT} WHERE ${where} ORDER BY ${order} DESC, c.id LIMIT ? OFFSET ?`,
      ).bind(limit, offset),
      c.env.DB.prepare(`SELECT count(*) AS n FROM circuits c WHERE ${where}`),
    ]);

    return c.json(
      {
        circuits: (rows.results as CircuitWithUserRow[]).map(toApiCircuit),
        total: (total.results[0] as { n: number } | undefined)?.n ?? 0,
      },
      200,
      { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=600" },
    );
  } catch (error) {
    console.error("GET /api/circuits failed:", error);
    return c.json({ error: "Failed to load circuits" }, 500, {
      "Cache-Control": "no-store",
    });
  }
});

// ---------------------------------------------------------------------------
// GET /api/circuits/by-slug/:slug
// ---------------------------------------------------------------------------

/**
 * One circuit for the detail and edit pages, with whether the caller has
 * favourited it. Private circuits only for the owner (and admins); delisted
 * ones are gone (410).
 */
circuitRoutes.get("/api/circuits/by-slug/:slug", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const result = await readableCircuit(c, { slug: c.req.param("slug") });
  if (!result.ok) {
    return result.status === 410
      ? c.json(GONE, 410)
      : c.json({ error: "Circuit not found" }, 404);
  }

  const user = await getRequestUser(c);
  const favorited = user
    ? !!(await c.env.DB.prepare(
        "SELECT 1 FROM favorites WHERE user_id = ? AND circuit_id = ?",
      )
        .bind(user.id, result.row.id)
        .first())
    : false;

  return c.json({ circuit: toApiCircuit(result.row), is_favorited: favorited });
});

// ---------------------------------------------------------------------------
// GET /api/circuits/:id/source: the original upload (copy and download)
// ---------------------------------------------------------------------------

circuitRoutes.get("/api/circuits/:id/source", async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "Invalid circuit id" }, 400);

  const circuit = await c.env.DB.prepare(
    "SELECT user_id, status FROM circuits WHERE id = ?",
  )
    .bind(id.toLowerCase())
    .first<{ user_id: string; status: string }>();
  if (!circuit) return c.json({ error: "Circuit not found" }, 404);

  const access = circuitReadAccess(circuit, await getRequestUser(c));
  if (access === "gone") return c.json(GONE, 410);
  if (access === "not_found") return c.json({ error: "Circuit not found" }, 404);

  const source = await createCircuitStorage(c.env).getSource(id);
  if (!source) return c.json({ error: "Schematic not found" }, 404);

  return new Response(source.body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      // Changes when the owner edits it; never shared between users
      "Cache-Control": "private, no-cache",
      ETag: source.httpEtag,
    },
  });
});

// ---------------------------------------------------------------------------
// POST /api/circuits
// ---------------------------------------------------------------------------

// JSON escaping (quotes, newlines) can roughly double the schematic's size on
// the wire, so allow headroom over the raw_sexpr cap before parsing the body.
const MAX_BODY_BYTES = 3 * MAX_RAW_SEXPR_BYTES;
const MAX_SLUG_ATTEMPTS = 5;

/**
 * First free slug among base, base-2, base-3, ... across every circuit
 * (including private and delisted ones).
 */
export async function findAvailableSlug(db: D1Database, base: string): Promise<string> {
  // base only contains [a-z0-9-]; GLOB narrows to base-*, the regex below
  // keeps exactly base and base-<n>
  const { results } = await db
    .prepare("SELECT slug FROM circuits WHERE slug = ? OR slug GLOB ?")
    .bind(base, `${base}-[0-9]*`)
    .all<{ slug: string }>();
  const pattern = new RegExp(`^${base}(-[0-9]+)?$`);
  const taken = new Set(
    (results ?? []).map((row) => row.slug).filter((slug) => pattern.test(slug)),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Read a JSON body with a byte cap; null with a response on failure. */
async function readJson(c: Ctx, maxBytes: number): Promise<
  { ok: true; body: unknown } | { ok: false; response: Response }
> {
  const length = Number(c.req.header("Content-Length") || 0);
  if (length > maxBytes) {
    return { ok: false, response: c.json({ error: "Request body too large" }, 413) };
  }
  try {
    const text = await c.req.text();
    if (text.length > maxBytes) {
      return { ok: false, response: c.json({ error: "Request body too large" }, 413) };
    }
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: c.json({ error: "Request body must be valid JSON" }, 400),
    };
  }
}

/**
 * Create a circuit for the signed-in user. Validates the input, picks a
 * unique slug, inserts the row and stores the schematic in R2; if R2 fails
 * the row is deleted again. Returns { id, slug }.
 */
circuitRoutes.post("/api/circuits", async (c) => {
  const user = await getRequestUser(c);
  if (!user) {
    return c.json({ error: "Unauthorized - Please sign in" }, 401);
  }

  const read = await readJson(c, MAX_BODY_BYTES);
  if (!read.ok) return read.response;

  const parsed = CreateCircuitSchema.safeParse(read.body);
  if (!parsed.success) {
    return c.json(
      {
        error: "Invalid circuit data",
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      400,
    );
  }
  const input: CreateCircuitInput = parsed.data;

  const check = quickSchematicCheck(input.raw_sexpr);
  if (!check.ok) {
    return c.json({ error: "Invalid KiCad schematic", details: [check.error] }, 400);
  }

  const db = c.env.DB;
  const baseSlug = baseSlugFor(input);
  const now = nowIso();
  const id = newId();

  // Insert, retrying with a fresh slug if another insert takes ours first
  let slug: string | null = null;
  try {
    for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS && !slug; attempt++) {
      const candidate = await findAvailableSlug(db, baseSlug);
      try {
        await db
          .prepare(
            `INSERT INTO circuits (
               id, user_id, slug, title, description, category, tags, license,
               status, sheet_size, paper_size, component_count, wire_count,
               net_count, thumbnail_version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          )
          .bind(
            id,
            user.id,
            candidate,
            input.title,
            input.description,
            input.category,
            JSON.stringify(input.tags),
            input.license,
            input.is_public ? "public" : "private",
            input.sheet_size,
            input.sheet_size ?? input.paper_size,
            input.component_count,
            input.wire_count,
            input.net_count,
            now,
            now,
          )
          .run();
        slug = candidate;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
  } catch (error) {
    console.error("POST /api/circuits: insert failed:", error);
    return c.json({ error: "Failed to create circuit" }, 500);
  }

  if (!slug) {
    return c.json(
      { error: "Could not find an available URL slug, please try again" },
      409,
    );
  }

  // Store the original and the processed schematic. Undo the insert on failure.
  const storage = createCircuitStorage(c.env);
  try {
    await storage.uploadSource(id, input.raw_sexpr);
    const url = await storeProcessedSchematic(
      c.env,
      {
        id,
        title: input.title,
        sheet_size: input.sheet_size,
        paper_size: input.sheet_size ?? input.paper_size,
        status: input.is_public ? "public" : "private",
      },
      input.raw_sexpr,
    );
    await db
      .prepare("UPDATE circuits SET schematic_r2_url = ? WHERE id = ?")
      .bind(url, id)
      .run();
  } catch (error) {
    console.error("POST /api/circuits: schematic upload failed:", error);
    await db
      .prepare("DELETE FROM circuits WHERE id = ?")
      .bind(id)
      .run()
      .catch((dbError) =>
        console.error(`POST /api/circuits: failed to roll back ${id}:`, dbError),
      );
    await storage
      .deleteCircuitFiles(id)
      .catch((r2Error) =>
        console.error("POST /api/circuits: R2 cleanup failed:", r2Error),
      );
    return c.json({ error: "Failed to store schematic, please try again" }, 502);
  }

  return c.json({ id, slug }, 201);
});

// ---------------------------------------------------------------------------
// PUT /api/circuits/:id
// ---------------------------------------------------------------------------

/**
 * Update circuit metadata (title, description, tags, category, license,
 * is_public, sheet_size) or thumbnails. Owner only.
 */
circuitRoutes.put("/api/circuits/:id", async (c) => {
  const id = c.req.param("id").toLowerCase();
  try {
    const user = await getRequestUser(c);
    if (!user) {
      return c.json({ error: "Unauthorized - Please sign in" }, 401);
    }
    if (!isUuid(id)) return c.json({ error: "Circuit not found" }, 404);

    const db = c.env.DB;
    const circuit = await db
      .prepare("SELECT * FROM circuits WHERE id = ?")
      .bind(id)
      .first<CircuitRow>();
    if (!circuit) {
      return c.json({ error: "Circuit not found" }, 404);
    }
    if (!canEditCircuit(circuit, user)) {
      // As RLS did: other people's private circuits don't exist
      if (circuitReadAccess(circuit, user) !== "ok") {
        return c.json({ error: "Circuit not found" }, 404);
      }
      return c.json(
        { error: "Forbidden - You can only edit your own circuits" },
        403,
      );
    }

    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, any>;
    const {
      title,
      description,
      tags,
      category,
      license,
      is_public,
      sheet_size,
      paper_size,
      thumbnail_light_url,
      thumbnail_dark_url,
    } = body;
    // thumbnail_version is not accepted here: /api/upload-thumbnail reserves
    // versions so their R2 keys are never reused.

    // Thumbnails must be this circuit's own files in our R2 bucket, so a
    // circuit can't be pointed at arbitrary external images. Compare the
    // parsed origin and normalized path (URL parsing resolves "../").
    const r2Origin = new URL(c.env.R2_PUBLIC_URL).origin;
    const thumbnailDir = `/thumbnails/${id}/`;
    const isOwnThumbnail = (value: unknown) => {
      if (typeof value !== "string") return false;
      try {
        const url = new URL(value);
        return url.origin === r2Origin && url.pathname.startsWith(thumbnailDir);
      } catch {
        return false;
      }
    };
    for (const url of [thumbnail_light_url, thumbnail_dark_url]) {
      if (url !== undefined && url !== null && !isOwnThumbnail(url)) {
        return c.json({ error: "Invalid thumbnail URL" }, 400);
      }
    }

    const isThumbnailOnlyUpdate =
      thumbnail_light_url &&
      thumbnail_dark_url &&
      !title &&
      !description &&
      !tags &&
      !license;

    const updates: Record<string, string | number | null> = {};

    if (isThumbnailOnlyUpdate) {
      updates.thumbnail_light_url = thumbnail_light_url;
      updates.thumbnail_dark_url = thumbnail_dark_url;
    } else {
      if (!title || !description || !tags || !license) {
        return c.json(
          {
            error: "Missing required fields: title, description, tags, license",
          },
          400,
        );
      }
      if (typeof title !== "string" || title.length > MAX_TITLE_LENGTH) {
        return c.json({ error: "Title must be 150 characters or less" }, 400);
      }
      if (
        typeof description !== "string" ||
        description.length > MAX_DESCRIPTION_LENGTH
      ) {
        return c.json(
          { error: "Description must be 10,000 characters or less" },
          400,
        );
      }
      if (!Array.isArray(tags) || tags.length === 0) {
        return c.json({ error: "At least one tag is required" }, 400);
      }
      if (tags.length > MAX_TAGS) {
        return c.json({ error: "Maximum 10 tags allowed" }, 400);
      }
      for (const tag of tags) {
        if (typeof tag !== "string" || tag.length > MAX_TAG_LENGTH) {
          return c.json(
            { error: "Each tag must be a string with maximum 30 characters" },
            400,
          );
        }
      }
      if (typeof license !== "string" || license.length > 100) {
        return c.json({ error: "Invalid license" }, 400);
      }
      if (category !== undefined && category !== null && typeof category !== "string") {
        return c.json({ error: "Invalid category" }, 400);
      }

      updates.title = title.trim();
      updates.description = description.trim();
      updates.tags = JSON.stringify(tags);
      updates.category = category || null;
      updates.license = license;
      updates.status = statusForVisibility(
        circuit.status,
        is_public !== undefined ? Boolean(is_public) : true,
      );

      // sheet_size can be null (auto), A4, A3, or A2
      if (sheet_size !== undefined) {
        if (sheet_size !== null && !isSheetSize(sheet_size)) {
          return c.json(
            { error: "Invalid sheet_size. Must be A4, A3, A2, or null" },
            400,
          );
        }
        updates.sheet_size = sheet_size;
      }
      // The browser sends the detected size along with sheet_size = null
      const nextSheet =
        sheet_size !== undefined ? sheet_size : circuit.sheet_size;
      updates.paper_size =
        nextSheet ?? (isSheetSize(paper_size) ? paper_size : circuit.paper_size);

      if (thumbnail_light_url) updates.thumbnail_light_url = thumbnail_light_url;
      if (thumbnail_dark_url) updates.thumbnail_dark_url = thumbnail_dark_url;
    }

    // Column names come from the fixed keys above, never from the request
    const columns = Object.keys(updates);
    await db
      .prepare(
        `UPDATE circuits SET ${columns.map((col) => `${col} = ?`).join(", ")},
           updated_at = ? WHERE id = ?`,
      )
      .bind(...columns.map((col) => updates[col]), nowIso(), id)
      .run();

    // The R2 schematic bakes in the sheet size and title, so rebuild it after a
    // metadata edit, in the bucket its (new) status calls for. A failure to
    // rebuild doesn't fail the save: the previous schematic keeps working.
    if (!isThumbnailOnlyUpdate) {
      const next = {
        id,
        slug: circuit.slug,
        title: updates.title as string,
        sheet_size: (updates.sheet_size as string | null | undefined) ?? circuit.sheet_size,
        paper_size: updates.paper_size as string | null,
        status: updates.status as string,
      };
      if (next.status !== circuit.status) {
        // Must succeed: a now-private schematic may not stay public
        await syncSchematicVisibility(c.env, new URL(c.req.url).origin, next);
      }
      try {
        await buildSchematicFromSource(c.env, next);
      } catch (regenError) {
        console.error("Failed to regenerate R2 schematic:", regenError);
      }
      // Rebuild the static page: the title, description or visibility changed
      requestRebuild(c, "circuit edited");
    }

    const updated = await db
      .prepare(`SELECT ${CIRCUIT_SELECT} WHERE c.id = ?`)
      .bind(id)
      .first<CircuitWithUserRow>();
    return c.json({ success: true, circuit: updated ? toApiCircuit(updated) : null });
  } catch (error) {
    console.error("Error in PUT /api/circuits/[id]:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/circuits/:id
// ---------------------------------------------------------------------------

/** Delete a circuit. Owner only. */
circuitRoutes.delete("/api/circuits/:id", async (c) => {
  const id = c.req.param("id").toLowerCase();
  try {
    const user = await getRequestUser(c);
    if (!user) {
      return c.json({ error: "Unauthorized - Please sign in" }, 401);
    }
    if (!isUuid(id)) return c.json({ error: "Circuit not found" }, 404);

    const circuit = await c.env.DB.prepare(
      "SELECT user_id, status FROM circuits WHERE id = ?",
    )
      .bind(id)
      .first<{ user_id: string; status: string }>();
    if (!circuit || (!canEditCircuit(circuit, user) && circuitReadAccess(circuit, user) !== "ok")) {
      return c.json({ error: "Circuit not found" }, 404);
    }
    if (!canEditCircuit(circuit, user)) {
      return c.json(
        { error: "Forbidden - You can only delete your own circuits" },
        403,
      );
    }

    // Cascades to favourites, comments, likes, flags and thumbnail history
    await c.env.DB.prepare("DELETE FROM circuits WHERE id = ?").bind(id).run();

    // Remove the circuit's files from R2 (best effort)
    try {
      await createCircuitStorage(c.env).deleteCircuitFiles(id);
    } catch (r2Error) {
      console.error("Circuit deleted but R2 cleanup failed:", r2Error);
    }

    requestRebuild(c, "circuit deleted");

    return c.json({ success: true, message: "Circuit deleted successfully" });
  } catch (error) {
    console.error("Error in DELETE /api/circuits/[id]:", error);
    return c.json({ error: "Internal server error" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Counters (were the increment_circuit_views / _copies RPCs)
// ---------------------------------------------------------------------------

for (const [path, column] of [
  ["view", "view_count"],
  ["copy", "copy_count"],
] as const) {
  circuitRoutes.post(`/api/circuits/:id/${path}`, async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "Invalid circuit id" }, 400);
    const result = await readableCircuit(c, { id });
    if (!result.ok) {
      return c.json(result.status === 410 ? GONE : { error: "Circuit not found" }, result.status);
    }
    await c.env.DB.prepare(
      `UPDATE circuits SET ${column} = ${column} + 1 WHERE id = ?`,
    )
      .bind(result.row.id)
      .run();
    return c.body(null, 204);
  });
}

// ---------------------------------------------------------------------------
// Favourites (the caller's own; counts move by trigger)
// ---------------------------------------------------------------------------

circuitRoutes.on(["PUT", "DELETE"], "/api/circuits/:id/favorite", async (c) => {
  const user = await getRequestUser(c);
  if (!user) return c.json({ error: "Unauthorized - Please sign in" }, 401);
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "Invalid circuit id" }, 400);

  if (c.req.method === "DELETE") {
    await c.env.DB.prepare(
      "DELETE FROM favorites WHERE user_id = ? AND circuit_id = ?",
    )
      .bind(user.id, id.toLowerCase())
      .run();
    return c.json({ favorited: false });
  }

  const result = await readableCircuit(c, { id });
  if (!result.ok) {
    return c.json(result.status === 410 ? GONE : { error: "Circuit not found" }, result.status);
  }
  await c.env.DB.prepare(
    `INSERT INTO favorites (id, user_id, circuit_id, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, circuit_id) DO NOTHING`,
  )
    .bind(newId(), user.id, result.row.id, nowIso())
    .run();
  return c.json({ favorited: true });
});

// ---------------------------------------------------------------------------
// POST /api/upload-schematic
// ---------------------------------------------------------------------------

/**
 * (Re)generate a circuit's processed schematic in R2, always from the stored
 * original, title and sheet size, never from the request body.
 */
circuitRoutes.post("/api/upload-schematic", async (c) => {
  try {
    const { circuitId } =
      ((await c.req.json().catch(() => null)) as { circuitId?: unknown } | null) ??
      {};

    const access = await requireCircuitOwnerOrAdmin(c, circuitId);
    if (!access.ok) {
      return c.json({ error: access.error }, access.status);
    }
    if (access.circuit.status === "delisted") return c.json(GONE, 410);
    const id = (circuitId as string).toLowerCase();

    const url = await buildSchematicFromSource(c.env, { id, ...access.circuit });
    if (!url) {
      return c.json({ error: "Circuit has no schematic data" }, 404);
    }
    return c.json({ success: true, circuitId: id, url });
  } catch (error) {
    console.error("Schematic upload failed:", error);
    return c.json({ error: "Upload failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/upload-thumbnail
// ---------------------------------------------------------------------------

// Max size per thumbnail image
export const MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_HISTORY_NOTE_LENGTH = 200;

/**
 * PNG bytes from an uploaded form file, or an error message if it isn't a
 * reasonably sized PNG.
 */
export async function readPngFile(file: unknown): Promise<Uint8Array | string> {
  if (!file || typeof file === "string" || typeof (file as Blob).arrayBuffer !== "function") {
    return "Thumbnail must be a PNG file";
  }
  const blob = file as Blob;
  if (blob.size > MAX_THUMBNAIL_BYTES) return "Thumbnail too large";
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    return "Thumbnail is not a valid PNG";
  }
  return bytes;
}

/**
 * Reserve a new thumbnail version, store the PNGs at immutable keys, point
 * the circuit at them and (for a light+dark pair) record the version in
 * thumbnail_history as current. Shared with the admin regenerate route.
 */
export async function storeThumbnails(
  env: Env,
  circuit: { id: string; thumbnail_version: number | null },
  images: { theme: ThumbnailTheme; bytes: Uint8Array }[],
  history: { regeneratedBy: string | null; notes: string | null },
): Promise<
  | { ok: true; version: number; urls: { light?: string; dark?: string } }
  | { ok: false; reason: "conflict" | "not_found" | "exhausted" }
> {
  const storage = createCircuitStorage(env);
  const query = d1Query(env.DB);
  const reservation = await reserveThumbnailVersionWith(
    { query, listCircuitThumbnails: (cid) => storage.listCircuitThumbnails(cid) },
    circuit.id,
    circuit.thumbnail_version,
  );
  if (!reservation.ok) return reservation;
  const version = reservation.version;

  const urls: { light?: string; dark?: string } = {};
  for (const { theme, bytes } of images) {
    urls[theme] = await storage.uploadThumbnailObject(circuit.id, version, theme, bytes);
  }

  const sets: string[] = [];
  const binds: string[] = [];
  if (urls.light) {
    sets.push("thumbnail_light_url = ?");
    binds.push(urls.light);
  }
  if (urls.dark) {
    sets.push("thumbnail_dark_url = ?");
    binds.push(urls.dark);
  }
  await env.DB.prepare(`UPDATE circuits SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...binds, circuit.id)
    .run();

  if (urls.light && urls.dark) {
    // History is an audit trail; failures here don't fail the upload
    const historyError = await recordThumbnailHistoryWith(query, {
      circuitId: circuit.id,
      version,
      lightUrl: urls.light,
      darkUrl: urls.dark,
      regeneratedBy: history.regeneratedBy,
      notes: history.notes,
    });
    if (historyError) {
      console.warn("Thumbnail history update failed (non-critical):", historyError);
    }
  }
  return { ok: true, version, urls };
}

/**
 * multipart/form-data: circuitId, light? (PNG), dark? (PNG), historyNote?
 *
 * Response: { success, circuitId, urls: { light?, dark? }, version }
 */
circuitRoutes.post("/api/upload-thumbnail", async (c) => {
  try {
    const form = await c.req.formData().catch(() => null);
    if (!form) {
      return c.json({ error: "Expected multipart/form-data" }, 400);
    }
    const rawId = form.get("circuitId");
    const circuitId = typeof rawId === "string" ? rawId.toLowerCase() : rawId;

    const access = await requireCircuitOwnerOrAdmin(c, circuitId);
    if (!access.ok) {
      return c.json({ error: access.error }, access.status);
    }
    if (access.circuit.status === "delisted") return c.json(GONE, 410);
    const id = circuitId as string;

    const historyNote = form.get("historyNote");
    if (
      historyNote !== null &&
      (typeof historyNote !== "string" ||
        historyNote.length > MAX_HISTORY_NOTE_LENGTH)
    ) {
      return c.json(
        {
          error: `historyNote must be a string of at most ${MAX_HISTORY_NOTE_LENGTH} characters`,
        },
        400,
      );
    }

    const images: { theme: ThumbnailTheme; bytes: Uint8Array }[] = [];
    for (const theme of ["light", "dark"] as const) {
      const file = form.get(theme);
      if (file === null) continue;
      const bytes = await readPngFile(file);
      if (typeof bytes === "string") return c.json({ error: bytes }, 400);
      images.push({ theme, bytes });
    }
    if (images.length === 0) {
      return c.json({ error: "Missing thumbnail data" }, 400);
    }

    const stored = await storeThumbnails(
      c.env,
      { id, thumbnail_version: access.circuit.thumbnail_version },
      images,
      { regeneratedBy: access.user.id, notes: (historyNote as string | null) || null },
    );
    if (!stored.ok) {
      return c.json(
        {
          error:
            stored.reason === "not_found"
              ? "Circuit not found"
              : stored.reason === "exhausted"
                ? "Thumbnail version limit reached"
                : "Another thumbnail upload is in progress; please retry",
        },
        stored.reason === "not_found" ? 404 : 409,
      );
    }

    return c.json({
      success: true,
      circuitId: id,
      urls: stored.urls,
      version: stored.version,
    });
  } catch (error) {
    console.error("Upload failed:", error);
    return c.json({ error: "Upload failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Thumbnail history (edit page): list and restore a version
// ---------------------------------------------------------------------------

circuitRoutes.get("/api/circuits/:id/thumbnails", async (c) => {
  const access = await requireCircuitOwnerOrAdmin(c, c.req.param("id"));
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const { results } = await c.env.DB.prepare(
    `SELECT id, circuit_id, version, thumbnail_light_url, thumbnail_dark_url,
            regenerated_by, regenerated_at, is_current, notes
     FROM thumbnail_history WHERE circuit_id = ? ORDER BY version DESC`,
  )
    .bind(c.req.param("id").toLowerCase())
    .all<Record<string, unknown> & { is_current: number }>();
  return c.json({
    history: (results ?? []).map((row) => ({ ...row, is_current: row.is_current === 1 })),
  });
});

circuitRoutes.post("/api/circuits/:id/thumbnails/activate", async (c) => {
  const access = await requireCircuitOwnerOrAdmin(c, c.req.param("id"));
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const id = c.req.param("id").toLowerCase();
  const { version } = ((await c.req.json().catch(() => null)) ?? {}) as {
    version?: unknown;
  };
  if (typeof version !== "number" || !Number.isInteger(version)) {
    return c.json({ error: "version must be an integer" }, 400);
  }

  const entry = await c.env.DB.prepare(
    `SELECT thumbnail_light_url, thumbnail_dark_url FROM thumbnail_history
     WHERE circuit_id = ? AND version = ?`,
  )
    .bind(id, version)
    .first<{ thumbnail_light_url: string; thumbnail_dark_url: string }>();
  if (!entry) return c.json({ error: "Thumbnail version not found" }, 404);

  // URLs come from our own history rows, never from the request
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE thumbnail_history SET is_current = (version = ?) WHERE circuit_id = ?",
    ).bind(version, id),
    c.env.DB.prepare(
      `UPDATE circuits SET thumbnail_light_url = ?, thumbnail_dark_url = ?
       WHERE id = ?`,
    ).bind(entry.thumbnail_light_url, entry.thumbnail_dark_url, id),
  ]);
  return c.json({ success: true, version });
});

export default circuitRoutes;
