/**
 * D1 and R2 through the wrangler CLI, for scripts run on a developer machine
 * (logged-in `wrangler`, or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID).
 *
 * `wrangler d1 execute --command` takes SQL text, not bound parameters, so
 * parameters are inlined as SQL literals (scripts/lib/sql.ts).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlQuery } from "@/lib/thumbnail-versions-core";
import { inlineParams, sqlLiteral, type SqlValue } from "./sql";

export { inlineParams, sqlLiteral };

export type Row = Record<string, unknown>;

/** --remote (production) or --local [--persist-to <dir>] (wrangler dev state). */
export type WranglerTarget =
  | { mode: "remote" }
  | { mode: "local"; persistTo?: string };

export function targetArgs(target: WranglerTarget): string[] {
  if (target.mode === "remote") return ["--remote"];
  return target.persistTo ? ["--local", "--persist-to", target.persistTo] : ["--local"];
}

/** Runs `npx wrangler <args>` and returns stdout. */
export type WranglerRunner = (args: string[]) => string;

export function wranglerRunner(cwd: string): WranglerRunner {
  return (args) =>
    execFileSync("npx", ["--no-install", "wrangler", ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
}

/** D1 rejects statements over 100 KB. */
const MAX_COMMAND_BYTES = 100_000;

interface D1JsonResult {
  results?: Row[];
  success?: boolean;
  error?: unknown;
}

/**
 * The rows of the last statement in `wrangler d1 execute --json` output
 * (an array with one entry per statement). Throws on an error object.
 */
export function parseD1Json(output: string): Row[] {
  const start = output.search(/[[{]/);
  if (start < 0) throw new Error("wrangler printed no JSON");
  const data = JSON.parse(output.slice(start)) as D1JsonResult[] | D1JsonResult;
  if (!Array.isArray(data)) {
    const err = (data as { error?: { text?: string } }).error;
    throw new Error(`D1: ${err?.text ?? JSON.stringify(data).slice(0, 500)}`);
  }
  for (const entry of data) {
    if (entry.success === false) throw new Error(`D1: ${JSON.stringify(entry.error ?? entry).slice(0, 500)}`);
  }
  return data.at(-1)?.results ?? [];
}

/** Text of a failed wrangler call, without the command line. */
function wranglerError(error: unknown): Error {
  const e = error as { stdout?: string; stderr?: string; message?: string };
  const out = `${e.stdout ?? ""}`.trim();
  try {
    parseD1Json(out);
  } catch (parsed) {
    if (parsed instanceof Error && parsed.message.startsWith("D1:")) return parsed;
  }
  const detail = `${e.stderr ?? ""}`.trim().split("\n").slice(-5).join("\n");
  return new Error(`wrangler failed: ${detail || out.slice(0, 500) || "no output"}`);
}

export function createD1(options: {
  database: string;
  target: WranglerTarget;
  run: WranglerRunner;
}) {
  const { database, target, run } = options;

  async function exec(sql: string): Promise<Row[]> {
    if (Buffer.byteLength(sql) > MAX_COMMAND_BYTES) {
      throw new Error("SQL statement over D1's 100 KB limit");
    }
    let output: string;
    try {
      output = run(["d1", "execute", database, ...targetArgs(target), "--json", "--yes", "--command", sql]);
    } catch (error) {
      throw wranglerError(error);
    }
    return parseD1Json(output);
  }

  /** One statement with positional `?` params (inlined as literals). */
  const query = (<T = Row>(sql: string, params: SqlValue[] = []) =>
    exec(inlineParams(sql, params)) as Promise<T[]>) as SqlQuery &
    (<T = Row>(sql: string, params?: SqlValue[]) => Promise<T[]>);

  return { exec, query };
}

export type WranglerD1 = ReturnType<typeof createD1>;

/** R2 through `wrangler r2 object put/get` (it can't list). */
export function createR2(options: {
  bucket: string;
  target: WranglerTarget;
  run: WranglerRunner;
  /**
   * Public bucket URL, used for cheap existence checks against remote R2.
   * Leave unset for a private bucket: checks then use `wrangler r2 object get`.
   */
  publicUrl?: string;
  fetch?: typeof fetch;
}) {
  const { bucket, target, run, publicUrl } = options;
  const doFetch = options.fetch ?? fetch;
  return {
    async exists(key: string): Promise<boolean> {
      if (target.mode === "local" || !publicUrl) {
        const dir = mkdtempSync(join(tmpdir(), "r2-get-"));
        try {
          run(["r2", "object", "get", `${bucket}/${key}`, ...targetArgs(target), "--file", join(dir, "body")]);
          return true;
        } catch {
          return false; // wrangler exits non-zero for a missing key
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      const res = await doFetch(`${publicUrl}/${key}?t=${Date.now()}`, { method: "HEAD" });
      if (res.status === 404) return false;
      if (!res.ok) throw new Error(`R2 HEAD ${key}: HTTP ${res.status}`);
      return true;
    },

    async put(key: string, body: string | Buffer, contentType: string, cacheControl: string) {
      const dir = mkdtempSync(join(tmpdir(), "r2-put-"));
      try {
        writeFileSync(join(dir, "body"), body);
        run([
          "r2", "object", "put", `${bucket}/${key}`, ...targetArgs(target),
          "--file", join(dir, "body"),
          "--content-type", contentType,
          "--cache-control", cacheControl,
        ]);
      } catch (error) {
        throw wranglerError(error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export type WranglerR2 = ReturnType<typeof createR2>;
