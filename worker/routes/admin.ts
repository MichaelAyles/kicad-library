/**
 * Admin routes. Every handler calls requireAdmin() first; only batch-import
 * also accepts ADMIN_API_KEY.
 */

import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  validateImportBatch,
  type ImportRecord,
} from "../../src/lib/batch-import/validator";
import { transformToCircuit } from "../../src/lib/batch-import/transformer";
import { generateUniqueSlug } from "../../src/lib/batch-import/slug-generator";
import { addGitHubAttribution } from "../../src/lib/kicad-parser";
import { parseThumbnailKey } from "../../src/lib/r2-keys";
import type { AppEnv, Env } from "../env";
import { isUuid, requireAdmin } from "../auth";
import { deleteUserAccount } from "../account";
import { isUniqueViolation, newId, nowIso, type CircuitStatus } from "../db";
import { createCircuitStorage } from "../r2";
import { requestRebuild } from "../rebuild";
import { computeGlobalStats } from "./public";
import {
  readPngFile,
  storeProcessedSchematic,
  storeThumbnails,
  syncSchematicVisibility,
} from "./circuits";

type Ctx = Context<AppEnv>;

const adminRoutes = new Hono<AppEnv>();

// Error categories used by the thumbnail admin routes
enum ErrorCategory {
  VALIDATION = "VALIDATION_ERROR",
  AUTHENTICATION = "AUTHENTICATION_ERROR",
  AUTHORIZATION = "AUTHORIZATION_ERROR",
  NOT_FOUND = "NOT_FOUND",
  CONFLICT = "CONFLICT",
  STORAGE = "STORAGE_ERROR",
  DATABASE = "DATABASE_ERROR",
  TIMEOUT = "TIMEOUT_ERROR",
  INTERNAL = "INTERNAL_ERROR",
}

function errorResponse(
  c: Ctx,
  category: ErrorCategory,
  message: string,
  details?: string,
  suggestion?: string,
  status: ContentfulStatusCode = 500,
) {
  return c.json(
    {
      error: message,
      category,
      details,
      suggestion,
      timestamp: new Date().toISOString(),
    },
    status,
  );
}

function authErrorResponse(c: Ctx, status: 401 | 403, error: string) {
  return errorResponse(
    c,
    status === 401 ? ErrorCategory.AUTHENTICATION : ErrorCategory.AUTHORIZATION,
    error,
    undefined,
    status === 401
      ? "Please log in again to get a fresh authentication token"
      : "Contact an administrator if you believe you should have access",
    status,
  );
}

// ---------------------------------------------------------------------------
// /api/admin/batch-import
// ---------------------------------------------------------------------------

interface ImportResult {
  source_file_id: string;
  status: "success" | "skipped" | "error";
  circuit_id?: string;
  slug?: string;
  reason?: string;
  error?: string;
}

adminRoutes.post("/api/admin/batch-import", async (c) => {
  try {
    // ADMIN_API_KEY or an admin session
    const auth = await requireAdmin(c, { allowApiKey: true });
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const body = await c.req.json();
    const { records } = body;

    if (!records) {
      return c.json({ error: 'Missing "records" array in request body' }, 400);
    }

    let validationResults;
    try {
      validationResults = validateImportBatch(records);
    } catch (error: any) {
      return c.json({ error: error.message }, 400);
    }

    const botUserId = c.env.BOT_USER_ID;
    if (!botUserId) {
      console.error("BOT_USER_ID not configured in environment variables");
      return c.json(
        { error: "Server configuration error - BOT_USER_ID not set" },
        500,
      );
    }

    const db = c.env.DB;
    const storage = createCircuitStorage(c.env);
    const slugExists = async (slug: string) =>
      !!(await db.prepare("SELECT 1 FROM circuits WHERE slug = ?").bind(slug).first());

    const results: ImportResult[] = [];
    let importedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < records.length; i++) {
      const record: ImportRecord = records[i];
      const validation = validationResults[i];

      if (!validation.valid) {
        results.push({
          source_file_id: record.source_file_id || `unknown-${i}`,
          status: "error",
          error: validation.errors.join(", "),
        });
        failedCount++;
        continue;
      }

      try {
        const slug = await generateUniqueSlug(
          slugExists,
          record.subcircuit.name,
          record.repo_name,
        );

        const attributedSexpr = addGitHubAttribution(record.raw_sexpr, {
          repoOwner: record.repo_owner,
          repoName: record.repo_name,
          repoUrl: record.repo_url,
          filePath: record.file_path,
          license: record.repo_license,
          score: record.classification_score,
        });

        const circuitData = transformToCircuit(
          { ...record, raw_sexpr: attributedSexpr },
          slug,
          botUserId,
        );
        const id = newId();
        const now = nowIso();

        try {
          await db
            .prepare(
              `INSERT INTO circuits (
                 id, slug, title, description, user_id, component_count,
                 wire_count, net_count, category, tags, license, status,
                 github_owner, github_repo, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              id,
              circuitData.slug,
              circuitData.title,
              circuitData.description,
              circuitData.user_id,
              circuitData.component_count,
              circuitData.wire_count,
              circuitData.net_count,
              circuitData.category,
              JSON.stringify(circuitData.tags),
              circuitData.license,
              circuitData.is_public ? "public" : "private",
              circuitData.github_owner,
              circuitData.github_repo,
              now,
              now,
            )
            .run();
        } catch (insertError) {
          if (!isUniqueViolation(insertError)) throw insertError;
          results.push({
            source_file_id: record.source_file_id,
            status: "skipped",
            reason: `Duplicate slug: ${slug}`,
          });
          skippedCount++;
          continue;
        }

        try {
          await storage.uploadSource(id, attributedSexpr);
          // No paper size is known here, so this one parses (admin-only path)
          const url = await storeProcessedSchematic(
            c.env,
            {
              id,
              title: circuitData.title,
              sheet_size: null,
              paper_size: null,
              status: circuitData.is_public ? "public" : "private",
            },
            attributedSexpr,
          );
          await db
            .prepare("UPDATE circuits SET schematic_r2_url = ? WHERE id = ?")
            .bind(url, id)
            .run();
        } catch (r2Error) {
          // Not fatal: /api/schematic rebuilds from the source on demand
          console.error(`Failed to upload schematic to R2 for ${id}:`, r2Error);
        }

        const insertedCircuit = { id, slug };
        results.push({
          source_file_id: record.source_file_id,
          status: "success",
          circuit_id: insertedCircuit.id,
          slug: insertedCircuit.slug,
        });
        importedCount++;
      } catch (error: any) {
        console.error(`Error importing record ${record.source_file_id}:`, error);
        results.push({
          source_file_id: record.source_file_id,
          status: "error",
          error: error.message || "Unknown error",
        });
        failedCount++;
      }
    }

    return c.json({
      success: true,
      batch_id: `batch-${Date.now()}`,
      results: {
        total: records.length,
        imported: importedCount,
        skipped: skippedCount,
        failed: failedCount,
      },
      details: results,
    });
  } catch (error: any) {
    console.error("Error in batch import:", error);
    return c.json(
      { error: "Internal server error", message: error.message },
      500,
    );
  }
});

adminRoutes.get("/api/admin/batch-import", (c) =>
  c.json({
    endpoint: "POST /api/admin/batch-import",
    description: "Batch import circuits from external scrapers",
    authentication: "Bearer token in Authorization header",
    request_format: {
      records: [
        {
          source_file_id: "string",
          repo_owner: "string",
          repo_name: "string",
          repo_url: "string",
          repo_license: "string",
          file_path: "string",
          raw_sexpr: "string (KiCad S-expression)",
          component_count: "number",
          classification_score: "number (0-10)",
          subcircuit: {
            name: "string (max 100 chars)",
            description: "string",
            components: "string (optional)",
            useCase: "string (optional)",
            notes: "string (optional)",
            tags: ["array of strings (max 10, each max 30 chars)"],
          },
        },
      ],
    },
    limits: {
      max_records_per_batch: 100,
      title_max_length: 100,
      description_max_length: 1000,
      tag_max_count: 10,
      tag_max_length: 30,
    },
    response_format: {
      success: "boolean",
      batch_id: "string",
      results: {
        total: "number",
        imported: "number",
        skipped: "number",
        failed: "number",
      },
      details: [
        {
          source_file_id: "string",
          status: "success | skipped | error",
          circuit_id: "string (if success)",
          slug: "string (if success)",
          reason: "string (if skipped)",
          error: "string (if error)",
        },
      ],
    },
  }),
);

// ---------------------------------------------------------------------------
// DELETE /api/admin/delete-all-thumbnails
// ---------------------------------------------------------------------------

/**
 * The importer account's profile id, from the BOT_USER_ID secret. Never
 * looked up by username: usernames can be changed by their owners. Null
 * (and the importer tools refuse) when it's unset or not a profile.
 */
async function importerId(env: Env): Promise<string | null> {
  const id = env.BOT_USER_ID?.trim().toLowerCase();
  if (!id || !isUuid(id)) return null;
  const row = await env.DB.prepare("SELECT id FROM profiles WHERE id = ?")
    .bind(id)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * Delete every thumbnail of the circuitsnips-importer's circuits: R2 files,
 * thumbnail_history rows, and the thumbnail URLs on the circuits.
 */
adminRoutes.delete("/api/admin/delete-all-thumbnails", async (c) => {
  try {
    const auth = await requireAdmin(c);
    if (!auth.ok) return authErrorResponse(c, auth.status, auth.error);

    const db = c.env.DB;
    const ownerId = await importerId(c.env);
    if (!ownerId) {
      return errorResponse(
        c,
        ErrorCategory.NOT_FOUND,
        "Importer user not found (set BOT_USER_ID)",
        "The circuitsnips-importer user does not exist in the database",
        "Ensure the importer user account has been created",
        404,
      );
    }

    const { results } = await db
      .prepare("SELECT id FROM circuits WHERE user_id = ?")
      .bind(ownerId)
      .all<{ id: string }>();
    const circuits = results ?? [];

    if (circuits.length === 0) {
      return c.json({
        success: true,
        message: "No circuits found for circuitsnips-importer",
        deletedCount: 0,
      });
    }

    let deletedFiles = 0;
    let failedFiles = 0;
    try {
      const storage = createCircuitStorage(c.env);
      const circuitIdSet = new Set(circuits.map((circuit) => circuit.id.toLowerCase()));

      // parseThumbnailKey matches every layout and returns lowercase ids
      const keysToDelete = (await storage.listKeys("thumbnails/")).filter((key) => {
        const parsed = parseThumbnailKey(key);
        return parsed !== null && circuitIdSet.has(parsed.circuitId);
      });
      const deleteResult = await storage.deleteKeys(keysToDelete);
      deletedFiles = deleteResult.deleted;
      failedFiles = deleteResult.failed;
    } catch (error) {
      console.error("Error processing R2 files:", error);
      // Continue to database update even if file deletion fails
    }

    // thumbnail_version is deliberately kept: versioned keys are cached as
    // immutable, so the next regeneration must not reuse old numbers.
    await db.batch([
      db
        .prepare(
          `DELETE FROM thumbnail_history
           WHERE circuit_id IN (SELECT id FROM circuits WHERE user_id = ?)`,
        )
        .bind(ownerId),
      db
        .prepare(
          `UPDATE circuits SET thumbnail_light_url = NULL, thumbnail_dark_url = NULL
           WHERE user_id = ?`,
        )
        .bind(ownerId),
    ]);

    return c.json({
      success: true,
      message: `Deleted all thumbnails from ${circuits.length} @circuitsnips-importer circuits`,
      circuitsUpdated: circuits.length,
      filesDeleted: deletedFiles,
      filesFailed: failedFiles,
      historyChunksFailed: 0,
    });
  } catch (error: any) {
    console.error("Error in delete-all-thumbnails:", error);
    return errorResponse(
      c,
      ErrorCategory.INTERNAL,
      "Bulk thumbnail deletion failed",
      error.message || "Unknown error",
      "Please try again or contact support if the problem persists",
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// /api/admin/delete-circuit
// ---------------------------------------------------------------------------

adminRoutes.delete("/api/admin/delete-circuit", async (c) => {
  try {
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const { circuitId } = await c.req.json();
    if (!isUuid(circuitId)) {
      return c.json(
        { error: "Missing or invalid circuitId in request body" },
        400,
      );
    }

    // Cascades handle related rows
    await c.env.DB.prepare("DELETE FROM circuits WHERE id = ?")
      .bind(circuitId.toLowerCase())
      .run();

    // Remove the circuit's files from R2 (best effort)
    try {
      await createCircuitStorage(c.env).deleteCircuitFiles(circuitId);
    } catch (r2Error) {
      console.error("Circuit deleted but R2 cleanup failed:", r2Error);
    }

    requestRebuild(c, "circuit deleted by admin");

    return c.json({ success: true, message: "Circuit deleted successfully" });
  } catch (error: any) {
    console.error("Error in delete circuit endpoint:", error);
    return c.json(
      { error: "Internal server error", message: error.message },
      500,
    );
  }
});

adminRoutes.get("/api/admin/delete-circuit", (c) =>
  c.json({
    endpoint: "DELETE /api/admin/delete-circuit",
    description: "Delete a circuit (admin only)",
    authentication: "Admin session",
    request_format: {
      circuitId: "string (UUID)",
    },
  }),
);

// ---------------------------------------------------------------------------
// POST /api/admin/circuits/:id/status: delist, relist, hide
// ---------------------------------------------------------------------------

const STATUSES: CircuitStatus[] = ["public", "private", "delisted"];

adminRoutes.post("/api/admin/circuits/:id/status", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  const id = c.req.param("id");
  const { status } = ((await c.req.json().catch(() => null)) ?? {}) as {
    status?: unknown;
  };
  if (!isUuid(id) || !STATUSES.includes(status as CircuitStatus)) {
    return c.json({ error: "Expected a circuit id and status public|private|delisted" }, 400);
  }
  const updated = await c.env.DB.prepare(
    `UPDATE circuits SET status = ? WHERE id = ?
     RETURNING id, slug, title, sheet_size, paper_size, status`,
  )
    .bind(status as string, id.toLowerCase())
    .first<{
      id: string;
      slug: string;
      title: string;
      sheet_size: string | null;
      paper_size: string | null;
      status: string;
    }>();
  if (!updated) return c.json({ error: "Circuit not found" }, 404);
  // Take the processed schematic out of (or back into) the public bucket
  await syncSchematicVisibility(c.env, new URL(c.req.url).origin, updated);
  requestRebuild(c, "circuit status changed by admin");
  return c.json({ success: true, status });
});

// ---------------------------------------------------------------------------
// /api/admin/delete-user (DELETE deletes, POST searches users)
// ---------------------------------------------------------------------------

adminRoutes.delete("/api/admin/delete-user", async (c) => {
  try {
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const { userId } = await c.req.json();
    if (!userId || !isUuid(userId)) {
      return c.json({ error: "User ID is required" }, 400);
    }
    if (userId.toLowerCase() === auth.user.id) {
      return c.json({ error: "Cannot delete your own admin account" }, 400);
    }

    const userProfile = await c.env.DB.prepare(
      "SELECT id, username FROM profiles WHERE id = ?",
    )
      .bind(userId.toLowerCase())
      .first<{ id: string; username: string }>();
    if (!userProfile) {
      return c.json({ error: "User not found" }, 404);
    }

    const { circuitCount } = await deleteUserAccount(c.env, userProfile.id);
    if (circuitCount > 0) requestRebuild(c, "user deleted by admin");

    return c.json({
      success: true,
      message: `User @${userProfile.username} deleted successfully`,
      deletedUser: {
        id: userProfile.id,
        username: userProfile.username,
        circuitCount,
      },
    });
  } catch (error: any) {
    console.error("Error in delete-user:", error);
    return c.json({ error: error.message || "Failed to delete user" }, 500);
  }
});

adminRoutes.post("/api/admin/delete-user", async (c) => {
  try {
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const { searchQuery, limit = 50 } = await c.req.json();
    const pageLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const search =
      typeof searchQuery === "string" && searchQuery.trim()
        ? `%${searchQuery.trim().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
        : null;

    const { results } = await c.env.DB.prepare(
      `SELECT p.id, p.username, p.avatar_url, p.created_at,
         (SELECT count(*) FROM circuits WHERE user_id = p.id) AS circuitCount,
         (SELECT COALESCE(sum(copy_count), 0) FROM circuits WHERE user_id = p.id) AS totalCopies,
         (SELECT count(*) FROM circuit_comments WHERE user_id = p.id) AS commentCount,
         (SELECT count(*) FROM favorites WHERE user_id = p.id) AS favoriteCount
       FROM profiles p
       WHERE ? IS NULL OR p.username LIKE ? ESCAPE '\'
       ORDER BY p.created_at DESC
       LIMIT ?`,
    )
      .bind(search, search, pageLimit)
      .all();

    return c.json({ users: results ?? [] });
  } catch (error: any) {
    console.error("Error searching users:", error);
    return c.json({ error: error.message || "Failed to search users" }, 500);
  }
});

// ---------------------------------------------------------------------------
// /api/admin/regenerate-thumbnail
// ---------------------------------------------------------------------------

const RegenerateThumbnailSchema = z.object({
  circuitId: z.string().uuid("Invalid circuit ID format"),
  userId: z.string().uuid("Invalid user ID format"),
});

/** multipart/form-data: circuitId, userId (owner), light (PNG), dark (PNG) */
adminRoutes.post("/api/admin/regenerate-thumbnail", async (c) => {
  try {
    const auth = await requireAdmin(c);
    if (!auth.ok) return authErrorResponse(c, auth.status, auth.error);

    const form = await c.req.formData().catch(() => null);
    const validationResult = RegenerateThumbnailSchema.safeParse({
      circuitId: form?.get("circuitId"),
      userId: form?.get("userId"),
    });
    if (!form || !validationResult.success) {
      return errorResponse(
        c,
        ErrorCategory.VALIDATION,
        "Invalid input data",
        validationResult.success
          ? "Expected multipart/form-data"
          : JSON.stringify(
              validationResult.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
              })),
            ),
        "Send circuitId and userId as UUIDs and both thumbnails as PNG files",
        400,
      );
    }

    // Normalise ids: R2 keys are case-sensitive
    const circuitId = validationResult.data.circuitId.toLowerCase();
    const userId = validationResult.data.userId.toLowerCase();

    const images: { theme: "light" | "dark"; bytes: Uint8Array }[] = [];
    for (const theme of ["light", "dark"] as const) {
      const bytes = await readPngFile(form.get(theme));
      if (typeof bytes === "string") {
        return errorResponse(c, ErrorCategory.VALIDATION, `${theme}: ${bytes}`, undefined, undefined, 400);
      }
      images.push({ theme, bytes });
    }

    const circuit = await c.env.DB.prepare(
      "SELECT id, user_id, thumbnail_version FROM circuits WHERE id = ?",
    )
      .bind(circuitId)
      .first<{ id: string; user_id: string; thumbnail_version: number | null }>();
    if (!circuit) {
      return errorResponse(
        c,
        ErrorCategory.NOT_FOUND,
        "Circuit not found",
        `No circuit exists with ID: ${circuitId}`,
        "Verify the circuit ID is correct and the circuit has not been deleted",
        404,
      );
    }

    // Prevent regenerating the wrong user's thumbnails
    if (circuit.user_id !== userId) {
      return errorResponse(
        c,
        ErrorCategory.VALIDATION,
        "Circuit ownership mismatch",
        `Circuit ${circuitId} belongs to user ${circuit.user_id}, not ${userId}`,
        "Ensure the userId matches the circuit owner",
        400,
      );
    }

    const stored = await storeThumbnails(c.env, circuit, images, {
      regeneratedBy: auth.user.id,
      notes: "Admin regeneration",
    });
    if (!stored.ok) {
      return errorResponse(
        c,
        stored.reason === "not_found" ? ErrorCategory.NOT_FOUND : ErrorCategory.CONFLICT,
        stored.reason === "not_found" ? "Circuit not found" : "Version allocation failed",
        stored.reason === "exhausted"
          ? "Thumbnail version limit reached"
          : "Unable to allocate thumbnail version due to concurrent updates",
        "Please try again in a moment",
        stored.reason === "not_found" ? 404 : 409,
      );
    }

    return c.json({
      success: true,
      lightUrl: stored.urls.light,
      darkUrl: stored.urls.dark,
      version: stored.version,
      message: `Thumbnails uploaded successfully (v${stored.version})`,
    });
  } catch (error: any) {
    console.error("Error in regenerate thumbnail endpoint:", error);
    return errorResponse(
      c,
      ErrorCategory.STORAGE,
      "Thumbnail regeneration failed",
      error.message,
      "Check storage quota and permissions, then try again",
      500,
    );
  }
});

adminRoutes.get("/api/admin/regenerate-thumbnail", (c) =>
  c.json({
    endpoint: "POST /api/admin/regenerate-thumbnail",
    description: "Regenerate thumbnails for a circuit (admin only)",
    authentication: "Admin session",
    request_format: "multipart/form-data",
    fields: {
      circuitId: "string (UUID)",
      userId: "string (UUID) - owner of the circuit",
      light: "PNG file",
      dark: "PNG file",
    },
  }),
);

// ---------------------------------------------------------------------------
// GET /api/admin/importer-circuits (thumbnail regenerator)
// ---------------------------------------------------------------------------

/**
 * The importer's circuits that still have a schematic (not delisted), with
 * thumbnail counts. `missing=1` lists only those without both thumbnails.
 */
adminRoutes.get("/api/admin/importer-circuits", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);

  const db = c.env.DB;
  const ownerId = await importerId(c.env);
  if (!ownerId) {
    return c.json({ error: "BOT_USER_ID is not set to the importer's profile id" }, 503);
  }
  const limit = Math.min(Math.max(parseInt(c.req.query("limit") || "100", 10) || 100, 1), 1000);
  const offset = Math.max(parseInt(c.req.query("offset") || "0", 10) || 0, 0);
  const missingOnly = c.req.query("missing") === "1";
  const base = "user_id = ? AND status <> 'delisted'";
  const missing = "(thumbnail_light_url IS NULL OR thumbnail_dark_url IS NULL)";

  const [list, counts] = await db.batch([
    db
      .prepare(
        `SELECT id, slug, title, user_id, thumbnail_light_url, thumbnail_dark_url, thumbnail_version
         FROM circuits WHERE ${base}${missingOnly ? ` AND ${missing}` : ""}
         ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      )
      .bind(ownerId, limit, offset),
    db
      .prepare(
        `SELECT count(*) AS total, sum(CASE WHEN ${missing} THEN 1 ELSE 0 END) AS without
         FROM circuits WHERE ${base}`,
      )
      .bind(ownerId),
  ]);
  const totals = counts.results[0] as { total: number; without: number | null };
  return c.json({
    circuits: list.results,
    total: totals.total,
    withThumbnails: totals.total - (totals.without ?? 0),
    withoutThumbnails: totals.without ?? 0,
  });
});

// ---------------------------------------------------------------------------
// Stats (computed; there is no global_stats table any more)
// ---------------------------------------------------------------------------

adminRoutes.get("/api/admin/stats", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  return c.json({ stats: await computeGlobalStats(c.env.DB) });
});

/** Kept for the admin page's "Sync" button: stats are always current now. */
adminRoutes.post("/api/admin/sync-stats", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  return c.json({
    success: true,
    message: "Global stats synchronized successfully",
    stats: await computeGlobalStats(c.env.DB),
  });
});

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

adminRoutes.get("/api/admin/flags", async (c) => {
  const auth = await requireAdmin(c);
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  const { results } = await c.env.DB.prepare(
    `SELECT f.id, f.circuit_id, f.reason, f.details, f.status, f.created_at,
            c.slug AS circuit_slug, c.title AS circuit_title,
            p.username AS owner_username
     FROM circuit_flags f
     LEFT JOIN circuits c ON c.id = f.circuit_id
     LEFT JOIN profiles p ON p.id = c.user_id
     ORDER BY f.created_at DESC`,
  ).all<{
    id: string;
    circuit_id: string;
    reason: string;
    details: string | null;
    status: string;
    created_at: string;
    circuit_slug: string | null;
    circuit_title: string | null;
    owner_username: string | null;
  }>();
  return c.json({
    flags: (results ?? []).map((f) => ({
      id: f.id,
      circuit_id: f.circuit_id,
      reason: f.reason,
      details: f.details,
      status: f.status,
      created_at: f.created_at,
      circuit: f.circuit_slug
        ? {
            id: f.circuit_id,
            slug: f.circuit_slug,
            title: f.circuit_title,
            user: f.owner_username ? { username: f.owner_username } : null,
          }
        : null,
    })),
  });
});

const FLAG_STATUSES = ["pending", "reviewed", "resolved", "dismissed", "actioned"];

adminRoutes.put("/api/admin/update-flag", async (c) => {
  try {
    const auth = await requireAdmin(c);
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const { flagId, status, adminNotes } = await c.req.json();

    if (!flagId || !status) {
      return c.json({ error: "Missing required fields: flagId, status" }, 400);
    }

    if (!FLAG_STATUSES.includes(status)) {
      return c.json(
        { error: `Invalid status. Must be one of: ${FLAG_STATUSES.join(", ")}` },
        400,
      );
    }

    await c.env.DB.prepare(
      `UPDATE circuit_flags
       SET status = ?, reviewed_by = ?, reviewed_at = ?, admin_notes = ?
       WHERE id = ?`,
    )
      .bind(status, auth.user.id, nowIso(), adminNotes || null, String(flagId))
      .run();

    return c.json({ success: true, message: "Flag updated successfully" });
  } catch (error: any) {
    console.error("Error in update flag endpoint:", error);
    return c.json(
      { error: "Internal server error", message: error.message },
      500,
    );
  }
});

adminRoutes.get("/api/admin/update-flag", (c) =>
  c.json({
    endpoint: "PUT /api/admin/update-flag",
    description: "Update flag status (admin only)",
    authentication: "Admin session",
    request_format: {
      flagId: "string (UUID)",
      status: "string (pending | reviewed | resolved | dismissed | actioned)",
      adminNotes: "string (optional)",
    },
  }),
);

export default adminRoutes;
