#!/usr/bin/env node
/**
 * Snapshot the public circuits from D1 for the static build.
 *
 * `next build` has no database: generateStaticParams, the circuit pages and
 * the sitemap read .data/public-circuits.json, which this script writes.
 * With --sources it also saves each circuit's original upload to
 * .data/sources/<id>.kicad_sch so the pages can show a server-rendered parts
 * list (a missing source just means the browser parses it instead).
 *
 * Usage:
 *   node scripts/snapshot-d1.mjs                  # production D1 (--remote)
 *   node scripts/snapshot-d1.mjs --local [--persist-to <dir>]
 *   options: --out <file> (default .data/public-circuits.json)
 *            --sources    also download sources (cached by id; they never change)
 *
 * Remote needs a logged-in wrangler, or CLOUDFLARE_API_TOKEN (Account: D1
 * Read, plus Workers R2 Storage: Read for --sources) and
 * CLOUDFLARE_ACCOUNT_ID. Sources live in the private bucket
 * (circuitsnips-sources) and are read with `wrangler r2 object get`.
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const DATABASE = "circuitsnips";
const SOURCES_BUCKET = "circuitsnips-sources";
const PAGE_SIZE = 500;
const DOWNLOAD_CONCURRENCY = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseArgs(argv) {
  const args = { local: false, persistTo: null, out: ".data/public-circuits.json", sources: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--local") args.local = true;
    else if (arg === "--remote") args.local = false;
    else if (arg === "--sources") args.sources = true;
    else if (arg === "--persist-to") args.persistTo = argv[++i];
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function targetArgs(opts) {
  return opts.local
    ? ["--local", ...(opts.persistTo ? ["--persist-to", opts.persistTo] : [])]
    : ["--remote"];
}

const execFileAsync = promisify(execFile);

function wrangler(args, opts) {
  return execFileSync("npx", ["--no-install", "wrangler", ...args, ...targetArgs(opts)], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

/** Run one SELECT through `wrangler d1 execute --json` and return its rows. */
function d1Select(sql, opts) {
  const out = wrangler(["d1", "execute", DATABASE, "--json", "--command", sql], opts);
  const parsed = JSON.parse(out);
  const result = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!result || result.success === false) {
    throw new Error(`D1 query failed: ${JSON.stringify(result?.error ?? parsed)}`);
  }
  return result.results ?? [];
}

const SELECT = `
  SELECT c.id, c.slug, c.title, c.description, c.user_id, c.schematic_r2_url,
         c.tags, c.category, c.license, c.view_count, c.copy_count,
         c.favorite_count, c.comment_count, c.thumbnail_light_url,
         c.thumbnail_dark_url, c.thumbnail_version, c.sheet_size, c.paper_size,
         c.github_owner, c.github_repo, c.created_at, c.updated_at,
         p.username AS user_username, p.avatar_url AS user_avatar_url
  FROM circuits c LEFT JOIN profiles p ON p.id = c.user_id
  WHERE c.status = 'public'
  ORDER BY c.created_at, c.id`;

/** The same shape as the API's circuits (worker/db.ts toApiCircuit). */
function toCircuit(row) {
  let tags = [];
  try {
    const parsed = JSON.parse(row.tags ?? "[]");
    if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === "string");
  } catch {
    // Leave empty
  }
  const { user_username, user_avatar_url, ...fields } = row;
  return {
    ...fields,
    tags,
    status: "public",
    is_public: true,
    user: user_username
      ? { id: row.user_id, username: user_username, avatar_url: user_avatar_url ?? null }
      : undefined,
  };
}

async function downloadSources(circuits, dir, opts) {
  mkdirSync(dir, { recursive: true });
  const todo = circuits.filter(
    (c) => UUID_RE.test(c.id) && !existsSync(join(dir, `${c.id}.kicad_sch`)),
  );
  let saved = 0;
  let missing = 0;

  const fetchOne = async (circuit) => {
    const file = join(dir, `${circuit.id}.kicad_sch`);
    const key = `sources/${circuit.id}.kicad_sch`;
    try {
      await execFileAsync(
        "npx",
        [
          "--no-install", "wrangler", "r2", "object", "get",
          `${SOURCES_BUCKET}/${key}`, "--file", `${file}.tmp`, ...targetArgs(opts),
        ],
        { maxBuffer: 16 * 1024 * 1024 },
      );
      if (!existsSync(`${file}.tmp`)) throw new Error("not found");
      renameSync(`${file}.tmp`, file);
      saved++;
    } catch (error) {
      missing++;
      console.warn(`  no source for ${circuit.id}: ${String(error.message).split("\n")[0]}`);
    }
  };

  for (let i = 0; i < todo.length; i += DOWNLOAD_CONCURRENCY) {
    await Promise.all(todo.slice(i, i + DOWNLOAD_CONCURRENCY).map(fetchOne));
  }
  console.log(
    `Sources: ${saved} downloaded, ${circuits.length - todo.length} cached, ${missing} missing`,
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = resolve(opts.out);

  const circuits = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const rows = d1Select(`${SELECT} LIMIT ${PAGE_SIZE} OFFSET ${offset}`, opts);
    circuits.push(...rows.map(toCircuit));
    if (rows.length < PAGE_SIZE) break;
  }

  mkdirSync(dirname(out), { recursive: true });
  const snapshot = {
    generated_at: new Date().toISOString(),
    source: opts.local ? "local" : "remote",
    circuits,
  };
  writeFileSync(`${out}.tmp`, JSON.stringify(snapshot));
  renameSync(`${out}.tmp`, out);
  console.log(`Wrote ${circuits.length} public circuits to ${opts.out}`);

  if (opts.sources) {
    await downloadSources(circuits, join(dirname(out), "sources"), opts);
  }
}

main().catch((error) => {
  console.error(`snapshot-d1: ${error.message}`);
  process.exit(1);
});
