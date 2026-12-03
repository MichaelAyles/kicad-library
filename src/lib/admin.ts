/**
 * Admin checks for the browser (UI only: the API enforces access).
 *
 * AppUser.isAdmin comes from users_auth.role, which only the server sets.
 */

import type { AppUser } from "@/lib/auth";

/** Whether the user is an admin. Async for existing callers. */
export async function isAdmin(user?: AppUser | null): Promise<boolean> {
  return user?.isAdmin === true;
}
