/**
 * Comments, likes and flags (were direct Supabase table access from the
 * browser, guarded by RLS).
 */

import { Hono, type Context } from "hono";
import type { AppEnv } from "../env";
import { getRequestUser, isUuid } from "../auth";
import { canEditComment, circuitReadAccess } from "../authz";
import { newId, nowIso } from "../db";

type Ctx = Context<AppEnv>;

export const MAX_COMMENT_LENGTH = 10000;
const MAX_FLAG_DETAILS = 2000;

export const FLAG_REASONS = [
  "inappropriate_content",
  "copyright_violation",
  "spam",
  "inaccurate_data",
  "broken_circuit",
  "duplicate",
  "other",
] as const;

const COMMENT_SELECT = `cc.id, cc.circuit_id, cc.user_id, cc.parent_comment_id,
  cc.content, cc.likes_count, cc.created_at, cc.updated_at, cc.is_edited,
  p.username AS user_username, p.avatar_url AS user_avatar_url
  FROM circuit_comments cc LEFT JOIN profiles p ON p.id = cc.user_id`;

interface CommentRow {
  id: string;
  circuit_id: string;
  user_id: string;
  parent_comment_id: string | null;
  content: string;
  likes_count: number;
  created_at: string;
  updated_at: string;
  is_edited: number;
  user_username: string | null;
  user_avatar_url: string | null;
}

function toApiComment(row: CommentRow, likedIds: Set<string> = new Set()) {
  return {
    id: row.id,
    circuit_id: row.circuit_id,
    user_id: row.user_id,
    parent_comment_id: row.parent_comment_id,
    content: row.content,
    likes_count: row.likes_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
    is_edited: row.is_edited === 1,
    user: row.user_username
      ? {
          id: row.user_id,
          username: row.user_username,
          avatar_url: row.user_avatar_url ?? undefined,
        }
      : undefined,
    is_liked_by_user: likedIds.has(row.id),
  };
}

/** The circuit, if the caller may see it (comments follow its visibility). */
async function visibleCircuit(c: Ctx, circuitId: string) {
  const circuit = await c.env.DB.prepare(
    "SELECT id, user_id, status FROM circuits WHERE id = ?",
  )
    .bind(circuitId.toLowerCase())
    .first<{ id: string; user_id: string; status: string }>();
  if (!circuit) return { ok: false as const, status: 404 as const };
  const access = circuitReadAccess(circuit, await getRequestUser(c));
  if (access === "gone") return { ok: false as const, status: 410 as const };
  if (access === "not_found") return { ok: false as const, status: 404 as const };
  return { ok: true as const, circuit };
}

function validContent(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_COMMENT_LENGTH ? trimmed : null;
}

const commentRoutes = new Hono<AppEnv>();

/** GET: flat list, oldest first; the client builds the thread. */
commentRoutes.get("/api/circuits/:id/comments", async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "Invalid circuit id" }, 400);
  c.header("Cache-Control", "private, no-store");

  const visible = await visibleCircuit(c, id);
  if (!visible.ok) {
    return c.json({ error: "Circuit not found" }, visible.status);
  }

  const { results } = await c.env.DB.prepare(
    `SELECT ${COMMENT_SELECT} WHERE cc.circuit_id = ? ORDER BY cc.created_at ASC`,
  )
    .bind(visible.circuit.id)
    .all<CommentRow>();

  const user = await getRequestUser(c);
  let liked = new Set<string>();
  if (user && results && results.length > 0) {
    const likes = await c.env.DB.prepare(
      `SELECT l.comment_id FROM comment_likes l
       JOIN circuit_comments cc ON cc.id = l.comment_id
       WHERE l.user_id = ? AND cc.circuit_id = ?`,
    )
      .bind(user.id, visible.circuit.id)
      .all<{ comment_id: string }>();
    liked = new Set((likes.results ?? []).map((l) => l.comment_id));
  }

  return c.json({ comments: (results ?? []).map((r) => toApiComment(r, liked)) });
});

commentRoutes.post("/api/circuits/:id/comments", async (c) => {
  const user = await getRequestUser(c);
  if (!user) return c.json({ error: "User must be authenticated to comment" }, 401);
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "Invalid circuit id" }, 400);

  const body = ((await c.req.json().catch(() => null)) ?? {}) as {
    content?: unknown;
    parent_comment_id?: unknown;
  };
  const content = validContent(body.content);
  if (!content) {
    return c.json(
      {
        error: `Comment must be between 1 and ${MAX_COMMENT_LENGTH.toLocaleString()} characters`,
      },
      400,
    );
  }

  const visible = await visibleCircuit(c, id);
  if (!visible.ok) {
    return c.json({ error: "Circuit not found" }, visible.status);
  }

  let parentId: string | null = null;
  if (body.parent_comment_id !== undefined && body.parent_comment_id !== null) {
    if (!isUuid(body.parent_comment_id)) {
      return c.json({ error: "Invalid parent comment" }, 400);
    }
    const parent = await c.env.DB.prepare(
      "SELECT id FROM circuit_comments WHERE id = ? AND circuit_id = ?",
    )
      .bind(body.parent_comment_id.toLowerCase(), visible.circuit.id)
      .first<{ id: string }>();
    if (!parent) return c.json({ error: "Parent comment not found" }, 400);
    parentId = parent.id;
  }

  const commentId = newId();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO circuit_comments (id, circuit_id, user_id, parent_comment_id, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(commentId, visible.circuit.id, user.id, parentId, content, now, now)
    .run();

  const row = await c.env.DB.prepare(`SELECT ${COMMENT_SELECT} WHERE cc.id = ?`)
    .bind(commentId)
    .first<CommentRow>();
  return c.json({ comment: { ...toApiComment(row!), replies: [] } }, 201);
});

async function ownComment(c: Ctx) {
  const user = await getRequestUser(c);
  if (!user) {
    return { ok: false as const, response: c.json({ error: "Unauthorized - Please sign in" }, 401) };
  }
  const id = c.req.param("id") ?? "";
  if (!isUuid(id)) {
    return { ok: false as const, response: c.json({ error: "Comment not found" }, 404) };
  }
  const comment = await c.env.DB.prepare(
    "SELECT id, user_id FROM circuit_comments WHERE id = ?",
  )
    .bind(id.toLowerCase())
    .first<{ id: string; user_id: string }>();
  if (!comment) {
    return { ok: false as const, response: c.json({ error: "Comment not found" }, 404) };
  }
  if (!canEditComment(comment, user)) {
    return {
      ok: false as const,
      response: c.json({ error: "Forbidden - You can only change your own comments" }, 403),
    };
  }
  return { ok: true as const, comment };
}

commentRoutes.put("/api/comments/:id", async (c) => {
  const own = await ownComment(c);
  if (!own.ok) return own.response;
  const body = ((await c.req.json().catch(() => null)) ?? {}) as { content?: unknown };
  const content = validContent(body.content);
  if (!content) {
    return c.json(
      {
        error: `Comment must be between 1 and ${MAX_COMMENT_LENGTH.toLocaleString()} characters`,
      },
      400,
    );
  }
  // updated_at and is_edited are set by trigger when the content changes
  await c.env.DB.prepare("UPDATE circuit_comments SET content = ? WHERE id = ?")
    .bind(content, own.comment.id)
    .run();
  const row = await c.env.DB.prepare(`SELECT ${COMMENT_SELECT} WHERE cc.id = ?`)
    .bind(own.comment.id)
    .first<CommentRow>();
  return c.json({ comment: toApiComment(row!) });
});

commentRoutes.delete("/api/comments/:id", async (c) => {
  const own = await ownComment(c);
  if (!own.ok) return own.response;
  // Replies go with it (ON DELETE CASCADE)
  await c.env.DB.prepare("DELETE FROM circuit_comments WHERE id = ?")
    .bind(own.comment.id)
    .run();
  return c.json({ success: true });
});

/** Toggle the caller's like; returns the new state. */
commentRoutes.post("/api/comments/:id/like", async (c) => {
  const user = await getRequestUser(c);
  if (!user) return c.json({ error: "User must be authenticated to like comments" }, 401);
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "Comment not found" }, 404);

  const comment = await c.env.DB.prepare(
    "SELECT id, circuit_id FROM circuit_comments WHERE id = ?",
  )
    .bind(id.toLowerCase())
    .first<{ id: string; circuit_id: string }>();
  if (!comment) return c.json({ error: "Comment not found" }, 404);
  const visible = await visibleCircuit(c, comment.circuit_id);
  if (!visible.ok) return c.json({ error: "Comment not found" }, 404);

  const removed = await c.env.DB.prepare(
    "DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ? RETURNING id",
  )
    .bind(comment.id, user.id)
    .all();
  if ((removed.results ?? []).length > 0) return c.json({ liked: false });

  await c.env.DB.prepare(
    `INSERT INTO comment_likes (id, comment_id, user_id, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (comment_id, user_id) DO NOTHING`,
  )
    .bind(newId(), comment.id, user.id, nowIso())
    .run();
  return c.json({ liked: true });
});

/**
 * Flag a circuit for review. Anyone may flag; signed-in users are recorded
 * as the reporter (never someone else, as the old RLS policy required).
 */
commentRoutes.post("/api/circuits/:id/flags", async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "Invalid circuit id" }, 400);
  const body = ((await c.req.json().catch(() => null)) ?? {}) as {
    reason?: unknown;
    details?: unknown;
  };
  if (!(FLAG_REASONS as readonly unknown[]).includes(body.reason)) {
    return c.json({ error: "Invalid reason" }, 400);
  }
  if (
    body.details !== undefined &&
    body.details !== null &&
    (typeof body.details !== "string" || body.details.length > MAX_FLAG_DETAILS)
  ) {
    return c.json({ error: "Invalid details" }, 400);
  }

  const visible = await visibleCircuit(c, id);
  if (!visible.ok) return c.json({ error: "Circuit not found" }, visible.status);

  const user = await getRequestUser(c);
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO circuit_flags (id, circuit_id, flagged_by, reason, details, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      newId(),
      visible.circuit.id,
      user?.id ?? null,
      body.reason as string,
      (body.details as string | undefined)?.trim() || null,
      now,
      now,
    )
    .run();
  return c.json({ success: true }, 201);
});

export default commentRoutes;
