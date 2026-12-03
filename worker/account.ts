/**
 * Permanently delete a user account (port of account-deletion-core.ts).
 *
 * The profile is the root of everything a user owns: deleting it cascades
 * (foreign keys) to circuits and, through them, their favourites, comments,
 * likes, flags and thumbnail history, plus the user's own favourites,
 * comments, likes, sign-in link (users_auth) and sessions. Flags they filed
 * and thumbnail history they wrote keep the row with the user set to NULL.
 * R2 objects and the WorkOS user aren't covered by the cascade, so they are
 * removed afterwards on a best-effort basis.
 */

import type { Env } from "./env";
import { createCircuitStorage } from "./r2";
import { createWorkosClient } from "./workos";

export async function deleteUserAccount(
  env: Env,
  userId: string,
): Promise<{ circuitCount: number; slugs: string[] }> {
  const db = env.DB;
  const [circuitsResult, link] = await db.batch([
    db.prepare("SELECT id, slug FROM circuits WHERE user_id = ?").bind(userId),
    db.prepare("SELECT workos_user_id FROM users_auth WHERE user_id = ?").bind(userId),
  ]);
  const circuits = (circuitsResult.results ?? []) as { id: string; slug: string }[];
  const workosUserId =
    (link.results?.[0] as { workos_user_id: string | null } | undefined)
      ?.workos_user_id ?? null;

  await db.prepare("DELETE FROM profiles WHERE id = ?").bind(userId).run();

  if (env.WORKOS_API_KEY) {
    try {
      const workos = createWorkosClient(env.WORKOS_API_KEY);
      const id =
        workosUserId ?? (await workos.getUserByExternalId(userId))?.id ?? null;
      if (id) await workos.deleteUser(id);
    } catch (error) {
      console.error(
        `Account ${userId} deleted, but WorkOS cleanup failed:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  // A few circuits at a time: each one is several R2 list/delete calls, and
  // an account can own thousands of circuits
  const storage = createCircuitStorage(env);
  const CONCURRENCY = 8;
  let failed = 0;
  for (let i = 0; i < circuits.length; i += CONCURRENCY) {
    const results = await Promise.allSettled(
      circuits.slice(i, i + CONCURRENCY).map((c) => storage.deleteCircuitFiles(c.id)),
    );
    failed += results.filter((r) => r.status === "rejected").length;
  }
  if (failed > 0) {
    console.error(
      `Account ${userId} deleted, but R2 cleanup failed for ${failed}/${circuits.length} circuits`,
    );
  }

  return { circuitCount: circuits.length, slugs: circuits.map((c) => c.slug) };
}
