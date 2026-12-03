/**
 * CircuitSnips API worker.
 *
 * The site is a static export served as Workers static assets; assets are
 * matched first, so this worker only sees /api/* requests and asset misses.
 * Data lives in D1 (migrations/) and R2; sign-in is WorkOS AuthKit run by
 * the worker, with our own session cookie (routes/auth.ts, session.ts).
 */

import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { serveAssetFallback } from "./assets";
import { bodyLimit, rateLimit, sameOriginWrites } from "./middleware";
import adminRoutes from "./routes/admin";
import authRoutes from "./routes/auth";
import circuitRoutes from "./routes/circuits";
import commentRoutes from "./routes/comments";
import profileRoutes from "./routes/profiles";
import publicRoutes from "./routes/public";
import userRoutes from "./routes/user";

export const app = new Hono<AppEnv>();

app.use("/api/*", sameOriginWrites());
app.use("/api/*", rateLimit());
app.use("/api/*", bodyLimit());

app.route("/", authRoutes);
app.route("/", publicRoutes);
app.route("/", circuitRoutes);
app.route("/", commentRoutes);
app.route("/", profileRoutes);
app.route("/", userRoutes);
app.route("/", adminRoutes);

app.notFound((c) => serveAssetFallback(c));

app.onError((error, c) => {
  console.error(`Unhandled error on ${c.req.method} ${c.req.path}:`, error);
  return c.json({ error: "Internal server error" }, 500);
});

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    app.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;
