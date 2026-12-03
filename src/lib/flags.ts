/**
 * Flagging circuits for review. Anyone may flag; the API records the
 * signed-in user, if any. Admins review flags on /admin.
 */

import { ensureOk } from "@/lib/circuits";
import type { CreateFlagInput } from "@/types/flags";

export async function createCircuitFlag(input: CreateFlagInput): Promise<void> {
  await ensureOk(
    await fetch(`/api/circuits/${encodeURIComponent(input.circuit_id)}/flags`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: input.reason, details: input.details || null }),
    }),
    "Failed to submit flag",
  );
}
