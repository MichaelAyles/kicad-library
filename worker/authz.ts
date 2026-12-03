/**
 * Authorization rules that used to be Row Level Security policies. Pure
 * functions, so they are unit-tested on their own (test/worker/authz.test.ts).
 *
 * Old RLS (supabase/setup.sql)        ->  here
 * circuits SELECT: public or owner    ->  circuitReadAccess
 * circuits UPDATE/DELETE: owner       ->  canEditCircuit
 * favorites / likes: own rows only    ->  routes use the session user id
 * comments UPDATE/DELETE: author      ->  canEditComment
 * flags INSERT: anonymous or as self  ->  routes set flagged_by from session
 * flags SELECT/UPDATE: admins         ->  requireAdmin
 * thumbnail_history INSERT: owner     ->  requireCircuitOwnerOrAdmin
 * guard_circuit_writes trigger        ->  routes only write allowed columns;
 *                                         counters move only via triggers and
 *                                         the increment endpoints
 */

import type { CircuitStatus } from "./db";

export interface Viewer {
  id: string;
  isAdmin: boolean;
}

export type ReadAccess = "ok" | "not_found" | "gone";

/**
 * Who may read a circuit's metadata and schematic:
 * - public: everyone
 * - private: the owner and admins; everyone else gets "not found" (as RLS
 *   hid the row)
 * - delisted: "gone" (HTTP 410) for everyone except admins
 */
export function circuitReadAccess(
  circuit: { user_id: string; status: CircuitStatus | string },
  viewer: Viewer | null,
): ReadAccess {
  if (circuit.status === "public") return "ok";
  if (viewer?.isAdmin) return "ok";
  if (circuit.status === "delisted") return "gone";
  return viewer && viewer.id === circuit.user_id ? "ok" : "not_found";
}

/** Metadata edits and deletion: the owner only (as RLS allowed). */
export function canEditCircuit(
  circuit: { user_id: string },
  viewer: Viewer | null,
): boolean {
  return !!viewer && viewer.id === circuit.user_id;
}

export function canEditComment(
  comment: { user_id: string },
  viewer: Viewer | null,
): boolean {
  return !!viewer && viewer.id === comment.user_id;
}

/**
 * The status an owner's is_public toggle maps to. Owners can't list or
 * relist a delisted circuit.
 */
export function statusForVisibility(
  current: CircuitStatus | string,
  isPublic: boolean,
): CircuitStatus {
  if (current === "delisted") return "delisted";
  return isPublic ? "public" : "private";
}
