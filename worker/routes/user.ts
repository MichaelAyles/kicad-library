import { Hono } from "hono";
import type { AppEnv } from "../env";
import { getRequestUser } from "../auth";
import { deleteUserAccount } from "../account";
import { requestRebuild } from "../rebuild";
import { clearCookie, SESSION_COOKIE } from "../session";

const userRoutes = new Hono<AppEnv>();

/**
 * DELETE /api/user/delete
 * Delete the signed-in user's account and all associated data, including
 * their WorkOS user, R2 files and sessions. Clears the session cookie.
 */
userRoutes.delete("/api/user/delete", async (c) => {
  try {
    const user = await getRequestUser(c);
    if (!user) {
      return c.json({ error: "Unauthorized - Please sign in" }, 401);
    }

    const { circuitCount } = await deleteUserAccount(c.env, user.id);

    // Remove the static pages of the user's circuits
    if (circuitCount > 0) requestRebuild(c, "account deleted");

    return c.json(
      { success: true, message: "Account deleted successfully" },
      200,
      { "Set-Cookie": clearCookie(SESSION_COOKIE) },
    );
  } catch (error) {
    console.error("Error in DELETE /api/user/delete:", error);
    return c.json({ error: "Failed to delete account" }, 500);
  }
});

export default userRoutes;
