/**
 * Bindings, vars and secrets of the API worker (wrangler.jsonc).
 *
 * Vars live in the wrangler config; secrets are set with
 * `wrangler secret put <NAME>` (or `.dev.vars` locally). Code should read
 * them from `c.env`, not `process.env`.
 */
export interface Env {
  /** Static export (`out/`), for pages the asset router didn't match. */
  ASSETS: Fetcher;
  /** D1 database `circuitsnips` (schema: migrations/). */
  DB: D1Database;
  /**
   * Public bucket `circuitsnips`: thumbnails/ and the processed,
   * KiCanvas-ready schematics/ of public circuits.
   */
  SCHEMATICS_BUCKET: R2Bucket;
  /**
   * Private bucket `circuitsnips-sources` (no public access): original
   * uploads (sources/) and the processed schematics/ of non-public circuits.
   */
  SOURCES_BUCKET: R2Bucket;

  /** Public origin of SCHEMATICS_BUCKET, without a trailing slash (var). */
  R2_PUBLIC_URL: string;

  /** Secret. Bearer key accepted by the admin import endpoints (scripts). */
  ADMIN_API_KEY?: string;
  /** Owner of batch-imported circuits (profiles.id of the importer bot). */
  BOT_USER_ID?: string;

  /** WorkOS client id (client_...). Required for sign-in. */
  WORKOS_CLIENT_ID?: string;
  /**
   * Secret. WorkOS API key: exchanges sign-in codes and deletes WorkOS users
   * with their account. Required for sign-in.
   */
  WORKOS_API_KEY?: string;
  /**
   * Optional var. Redirect URI registered in WorkOS; defaults to
   * `<request origin>/api/auth/callback`.
   */
  WORKOS_REDIRECT_URI?: string;

  /**
   * Secret. GitHub token (fine-grained, this repository, "Actions: Read and
   * write") used to start the deploy workflow when a circuit is deleted, made
   * private or edited, so its static page is rebuilt (see rebuild.ts).
   * Unset: pages only refresh on the daily build.
   */
  GITHUB_DEPLOY_TOKEN?: string;
  /** owner/name of the repository with deploy.yml (default MichaelAyles/kicad-library). */
  GITHUB_REPOSITORY?: string;
}

/** The signed-in caller (from the session cookie). */
export interface RequestUser {
  /** profiles.id */
  id: string;
  isAdmin: boolean;
  /** sessions.id_hash of the session the request came with. */
  sessionHash: string;
}

export interface AppEnv {
  Bindings: Env;
  Variables: {
    /** Memoised result of getRequestUser() for this request. */
    requestUser?: Promise<RequestUser | null>;
  };
}
