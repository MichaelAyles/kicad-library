/**
 * Build-time reads of public circuits for the static export: the circuit
 * detail pages and the sitemap.
 *
 * The build has no database. `node scripts/snapshot-d1.mjs` writes the
 * public circuits from D1 to .data/public-circuits.json (and, with
 * --sources, their original uploads to .data/sources/) before `next build`.
 * Only public circuits are in it, so every page is the same for every
 * visitor; private circuits are loaded in the browser (shell page).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cache } from "react";
import { validateSExpression } from "@/lib/kicad-parser";
import {
  summarizeMetadata,
  type CircuitPartsSummary,
} from "@/lib/circuit-summary";
import type { Circuit } from "@/lib/circuits";

/** A circuit as rendered by the detail page. */
export type CircuitView = Omit<Circuit, "is_featured">;

export interface PublicCircuitPage {
  circuit: CircuitView;
  /** Parsed parts list and stats, or null if there's no parsed source. */
  parts: CircuitPartsSummary | null;
}

interface Snapshot {
  generated_at: string;
  circuits: CircuitView[];
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function snapshotPath(): string {
  return (
    process.env.CIRCUITSNIPS_SNAPSHOT ||
    join(process.cwd(), ".data", "public-circuits.json")
  );
}

const skipCircuitPages = () =>
  process.env.CIRCUITSNIPS_SKIP_CIRCUIT_PAGES === "1";

/**
 * The snapshot, read once per build worker. A missing or unreadable
 * snapshot fails the build (rather than shipping a site without circuit
 * pages), unless circuit pages are skipped.
 */
const readSnapshot = cache((): Snapshot => {
  const path = snapshotPath();
  if (!existsSync(path)) {
    if (skipCircuitPages()) return { generated_at: "", circuits: [] };
    throw new Error(
      `No circuit snapshot at ${path}. Run "node scripts/snapshot-d1.mjs" ` +
        "(or set CIRCUITSNIPS_SKIP_CIRCUIT_PAGES=1 to build without circuit pages).",
    );
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  if (!Array.isArray(parsed.circuits)) {
    throw new Error(`Malformed circuit snapshot at ${path}`);
  }
  return parsed;
});

const circuitsBySlug = cache(
  () => new Map(readSnapshot().circuits.map((c) => [c.slug, c])),
);

/** The circuit's original upload, if the snapshot saved it. */
function readSource(id: string): string | null {
  if (!UUID_RE.test(id)) return null;
  const file = join(snapshotPath(), "..", "sources", `${id}.kicad_sch`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/**
 * A public circuit by slug, with its parts list parsed at build time when
 * its source was snapshotted. Null if no public circuit has that slug.
 * Wrapped in React cache() so generateMetadata and the page share one read.
 */
export const getPublicCircuitPage = cache(
  async (slug: string): Promise<PublicCircuitPage | null> => {
    const circuit = circuitsBySlug().get(slug);
    if (!circuit) return null;

    let parts: CircuitPartsSummary | null = null;
    const source = readSource(circuit.id);
    if (source) {
      try {
        const validation = validateSExpression(source);
        if (validation.valid && validation.metadata) {
          parts = summarizeMetadata(validation.metadata);
        }
      } catch (err) {
        console.error(`Failed to parse schematic for "${slug}":`, err);
      }
    }
    return { circuit, parts };
  },
);

/** Every public circuit's slug and last update, oldest first. */
export async function listPublicCircuitSlugs(): Promise<
  Array<{ slug: string; updated_at: string | null }>
> {
  return readSnapshot().circuits.map(({ slug, updated_at }) => ({
    slug,
    updated_at: updated_at ?? null,
  }));
}

/**
 * The circuit slugs to pre-build. CI sets CIRCUITSNIPS_SKIP_CIRCUIT_PAGES=1
 * and builds only the shell page.
 */
export async function listCircuitSlugsForBuild(): Promise<
  Array<{ slug: string; updated_at: string | null }>
> {
  if (skipCircuitPages()) return [];
  const all = await listPublicCircuitSlugs();
  // Local test builds can cap the page count (each page is ~110 KB on disk)
  const max = Number(process.env.CIRCUITSNIPS_MAX_CIRCUIT_PAGES);
  return max > 0 ? all.slice(0, max) : all;
}
