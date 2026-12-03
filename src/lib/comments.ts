/**
 * Comments, through the API worker (which checks the session cookie and
 * that the circuit is visible to the caller).
 */

import { ensureOk } from "@/lib/circuits";
import type {
  Comment,
  CreateCommentInput,
  UpdateCommentInput,
} from "@/types/comments";

// Matches the API and the database CHECK
const MAX_COMMENT_LENGTH = 10000;

function checkedContent(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) throw new Error("Comment cannot be empty");
  if (trimmed.length > MAX_COMMENT_LENGTH) {
    throw new Error(
      `Comment must be ${MAX_COMMENT_LENGTH.toLocaleString()} characters or less`,
    );
  }
  return trimmed;
}

async function send<T>(path: string, method: string, body: unknown, fallback: string): Promise<T> {
  const res = await ensureOk(
    await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    fallback,
  );
  return (await res.json()) as T;
}

/** Build the reply tree from a flat, oldest-first list. */
export function threadComments(comments: Comment[]): Comment[] {
  const topLevel: Comment[] = [];
  const replies = new Map<string, Comment[]>();
  for (const comment of comments) {
    const node = { ...comment, replies: [] };
    if (!comment.parent_comment_id) {
      topLevel.push(node);
    } else {
      const siblings = replies.get(comment.parent_comment_id) ?? [];
      siblings.push(node);
      replies.set(comment.parent_comment_id, siblings);
    }
  }
  const attach = (comment: Comment): Comment => ({
    ...comment,
    replies: (replies.get(comment.id) ?? []).map(attach),
  });
  return topLevel.map(attach);
}

/** All comments for a circuit, threaded, with the caller's likes marked. */
export async function getCircuitComments(circuitId: string): Promise<Comment[]> {
  const res = await ensureOk(
    await fetch(`/api/circuits/${encodeURIComponent(circuitId)}/comments`, {
      credentials: "same-origin",
      cache: "no-store",
    }),
    "Failed to load comments",
  );
  const body = (await res.json()) as { comments: Comment[] };
  return threadComments(body.comments ?? []);
}

/** Create a new comment or reply. */
export async function createComment(input: CreateCommentInput): Promise<Comment> {
  const { comment } = await send<{ comment: Comment }>(
    `/api/circuits/${encodeURIComponent(input.circuit_id)}/comments`,
    "POST",
    {
      content: checkedContent(input.content),
      parent_comment_id: input.parent_comment_id || null,
    },
    "Failed to post comment",
  );
  return { ...comment, is_liked_by_user: false, replies: [] };
}

/** Edit a comment (author only). */
export async function updateComment(
  commentId: string,
  input: UpdateCommentInput,
): Promise<Comment> {
  const { comment } = await send<{ comment: Comment }>(
    `/api/comments/${encodeURIComponent(commentId)}`,
    "PUT",
    { content: checkedContent(input.content) },
    "Failed to update comment",
  );
  return comment;
}

/** Delete a comment (author only); its replies go with it. */
export async function deleteComment(commentId: string): Promise<void> {
  await send(`/api/comments/${encodeURIComponent(commentId)}`, "DELETE", undefined, "Failed to delete comment");
}

/** Like or unlike a comment; returns whether it is now liked. */
export async function toggleCommentLike(commentId: string): Promise<boolean> {
  const { liked } = await send<{ liked: boolean }>(
    `/api/comments/${encodeURIComponent(commentId)}/like`,
    "POST",
    undefined,
    "Failed to update like",
  );
  return liked;
}
