/**
 * Public profiles and the signed-in user's own profile.
 */

import { Hono, type Context } from "hono";
import type { AppEnv } from "../env";
import { getRequestUser } from "../auth";
import { isUniqueViolation } from "../db";
import { isReservedUsername } from "../identity";

type Ctx = Context<AppEnv>;

const PROFILE_COLUMNS =
  "id, username, avatar_url, bio, website, github_url, created_at, updated_at";
const USERNAME_RE = /^[A-Za-z0-9_-]{3,30}$/;
const MAX_BIO = 5000;
const MAX_WEBSITE = 300;

interface ProfileRow {
  id: string;
  username: string;
  avatar_url: string | null;
  bio: string | null;
  website: string | null;
  github_url: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Profile page data: the profile, stats over the circuits the viewer may see
 * (public ones, plus private ones on your own profile; never delisted) and
 * the 10 most recent of them.
 */
async function profilePage(c: Ctx, profile: ProfileRow) {
  const viewer = await getRequestUser(c);
  const visible =
    viewer?.id === profile.id
      ? "status IN ('public', 'private')"
      : "status = 'public'";

  const [stats, circuits] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT count(*) AS n, COALESCE(sum(copy_count), 0) AS copies,
              COALESCE(sum(favorite_count), 0) AS favorites
       FROM circuits WHERE user_id = ? AND ${visible}`,
    ).bind(profile.id),
    c.env.DB.prepare(
      `SELECT id, slug, title, description, view_count, copy_count,
              favorite_count, created_at, thumbnail_light_url, thumbnail_dark_url
       FROM circuits WHERE user_id = ? AND ${visible}
       ORDER BY created_at DESC LIMIT 10`,
    ).bind(profile.id),
  ]);
  const s = stats.results[0] as { n: number; copies: number; favorites: number };

  c.header("Cache-Control", "private, no-store");
  return c.json({
    profile,
    stats: {
      circuitsUploaded: s.n,
      totalCopies: s.copies,
      totalFavorites: s.favorites,
    },
    circuits: circuits.results,
  });
}

const profileRoutes = new Hono<AppEnv>();

profileRoutes.get("/api/profiles/:username", async (c) => {
  const profile = await c.env.DB.prepare(
    `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE username = ?`,
  )
    .bind(c.req.param("username"))
    .first<ProfileRow>();
  if (!profile) return c.json({ error: "User not found" }, 404);
  return profilePage(c, profile);
});

profileRoutes.get("/api/me/profile", async (c) => {
  const user = await getRequestUser(c);
  if (!user) return c.json({ error: "Unauthorized - Please sign in" }, 401);
  const profile = await c.env.DB.prepare(
    `SELECT ${PROFILE_COLUMNS} FROM profiles WHERE id = ?`,
  )
    .bind(user.id)
    .first<ProfileRow>();
  if (!profile) return c.json({ error: "Profile not found" }, 404);
  return profilePage(c, profile);
});

/** Update your own username, bio and website. */
profileRoutes.put("/api/me/profile", async (c) => {
  const user = await getRequestUser(c);
  if (!user) return c.json({ error: "Unauthorized - Please sign in" }, 401);

  const body = ((await c.req.json().catch(() => null)) ?? {}) as {
    username?: unknown;
    bio?: unknown;
    website?: unknown;
  };
  const username = typeof body.username === "string" ? body.username.trim() : "";
  if (!USERNAME_RE.test(username)) {
    return c.json(
      {
        error:
          "Username must be 3-30 characters: letters, numbers, underscores and hyphens",
      },
      400,
    );
  }
  if (isReservedUsername(username)) {
    // Keeping a name you already have is fine (e.g. accounts from before)
    const current = await c.env.DB.prepare("SELECT username FROM profiles WHERE id = ?")
      .bind(user.id)
      .first<{ username: string }>();
    if (current?.username !== username) {
      return c.json({ error: "That username is reserved" }, 400);
    }
  }
  const text = (value: unknown, max: number) =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
  const bio = text(body.bio, MAX_BIO);
  let website = text(body.website, MAX_WEBSITE);
  if (website && !/^https?:\/\//i.test(website)) {
    // Bare domains get https://; other schemes (javascript:, data:) are refused
    if (/^[a-z][a-z0-9+.-]*:/i.test(website)) {
      return c.json({ error: "Website must be an http(s) URL" }, 400);
    }
    website = `https://${website}`;
  }

  try {
    await c.env.DB.prepare(
      "UPDATE profiles SET username = ?, bio = ?, website = ? WHERE id = ?",
    )
      .bind(username, bio, website, user.id)
      .run();
  } catch (error) {
    if (isUniqueViolation(error)) {
      return c.json({ error: "Username is already taken" }, 409);
    }
    throw error;
  }
  return c.json({ success: true });
});

export default profileRoutes;
