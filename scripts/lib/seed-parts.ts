/**
 * Turns an accepted seed-parts folder into the circuit row the site should
 * have. Pure apart from reading the folder: no network, no database, so the
 * same input always gives the same output (the importer relies on that).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  selectSheetSize,
  validateSExpression,
  type SheetSize,
} from "@/lib/kicad-parser";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_RAW_SEXPR_BYTES,
  MAX_SLUG_LENGTH,
  MAX_TAGS,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
} from "@/lib/circuit-limits";
import { processSchematicForR2 } from "@/lib/r2-keys";

/**
 * Circuit ids are UUIDv5(namespace, folder name): the importer can recognise
 * its own rows without a schema change. Changing this orphans every import.
 */
export const SEED_NAMESPACE = "b0f3a1de-6d0c-4d53-9a43-6c1f5b1f7e52";
export const SEED_LICENSE = "CERN-OHL-S-2.0";
/** Bump when renderThumbnails() in the importer changes its output. */
export const THUMBNAIL_RECIPE = 1;

export type Variant = "smd" | "pth" | "mixed";

export interface SeedFolder {
  folder: string; // 0024-tlv62569-buck-2a-smd
  number: string; // 0024
  variant: Variant;
}

/** The columns the importer owns; everything else on the row is left alone. */
export interface SeedRow {
  id: string;
  slug: string;
  title: string;
  description: string;
  category: string;
  tags: string[];
  license: string;
  component_count: number;
  wire_count: number;
  net_count: number;
  /** Paper size of the processed schematic (detected from the source). */
  paper_size: SheetSize;
}

export interface SeedPart {
  row: SeedRow;
  /** The schematic as uploaded (R2 sources/<id>.kicad_sch) */
  source: string;
  /** KiCanvas-ready file for R2, and its version for the URL's ?v= */
  processed: string;
  schematicVersion: string;
  image: string; // path of images/schematic.png
  imageTag: string; // identifies image content + recipe in thumbnail_history
}

/** RFC 4122 name-based UUID, version 5. */
export function uuidV5(namespace: string, name: string): string {
  const hash = createHash("sha1")
    .update(Buffer.from(namespace.replace(/-/g, ""), "hex"))
    .update(name)
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

export function parseFolderName(folder: string): SeedFolder | null {
  const m = /^(\d{4})-[a-z0-9-]+-(smd|pth|mixed)$/.exec(folder);
  return m && { folder, number: m[1], variant: m[2] as Variant };
}

/** Folders whose variant is marked done in progress.json, in number order. */
export function listAcceptedFolders(root: string): SeedFolder[] {
  const progress = JSON.parse(
    readFileSync(join(root, "progress.json"), "utf8"),
  ) as Record<string, Record<string, { done?: string | null }>>;
  return readdirSync(root)
    .map(parseFolderName)
    .filter((f): f is SeedFolder => f !== null)
    .filter((f) => Boolean(progress[f.number]?.[f.variant]?.done))
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

/** Every gate in the reviewer's report must have passed. */
export function failedGates(root: string, folder: string): string[] {
  const path = join(root, folder, "checks/review/report.json");
  if (!existsSync(path)) return ["no checks/review/report.json"];
  const report = JSON.parse(readFileSync(path, "utf8")) as {
    gates?: Record<string, { pass: boolean }>;
  };
  const gates = Object.entries(report.gates ?? {});
  if (gates.length === 0) return ["report.json has no gates"];
  return gates.filter(([, g]) => !g.pass).map(([name]) => name);
}

/** Normalised site metadata for one folder: seed/site-catalog.json. */
export interface CatalogEntry {
  part: string; // "TLV62569"
  type: string; // one of the catalogue's types
  specs: string; // "5V to 3.3V, 2A": no space before units, ASCII only
  keywords: string[]; // synonyms people search for
  /** project footprint name -> pad-identical stock "Library:Name" */
  footprints: Record<string, string>;
}
export interface Catalog {
  types: Record<string, string>; // type -> site category
  parts: Record<string, CatalogEntry>;
}

const VARIANT_SUFFIX: Record<Variant, string> = {
  smd: "",
  pth: " (Through-hole)",
  mixed: " (Mixed)",
};

/** "<part> <type>, <specs>", plus the variant unless it is smd. */
export function titleFor(entry: CatalogEntry, variant: Variant): string {
  return `${entry.part} ${entry.type}, ${entry.specs}${VARIANT_SUFFIX[variant]}`;
}

export function slugFor(entry: CatalogEntry, variant: Variant): string {
  const suffix = variant === "smd" ? "" : `-${variant}`;
  return (
    `${entry.part} ${entry.type}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") + suffix
  );
}

export function tagsFor(entry: CatalogEntry, variant: Variant): string[] {
  return Array.from(
    new Set(
      [entry.part, entry.type, variant, ...entry.keywords].map((t) =>
        t.toLowerCase(),
      ),
    ),
  )
    .filter((t) => t.length <= MAX_TAG_LENGTH)
    .slice(0, MAX_TAGS);
}

/**
 * Point symbols at stock footprints where the catalogue says the project's
 * copy is pad-identical. Others keep their project-only name.
 */
export function withStockFootprints(
  raw: string,
  folder: string,
  footprints: Record<string, string>,
): string {
  return raw.replace(
    /("Footprint"\s+")([^":]+):([^"]+)(")/g,
    (whole, open, lib, name, close) =>
      lib === folder && Object.hasOwn(footprints, name)
        ? `${open}${footprints[name]}${close}`
        : whole,
  );
}

/** Split a README into { heading: body }, the text before any ## under "". */
function sections(readme: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const chunk of readme.split(/^(?=## )/m)) {
    const m = /^## (.+)\n/.exec(chunk);
    out.set(
      m ? m[1].trim() : "",
      (m ? chunk.slice(m[0].length) : chunk).trim(),
    );
  }
  return out;
}

/** README links/images are relative to the folder: useless on the site. */
function stripRelative(markdown: string): string {
  return markdown
    .replace(/^.*!\[[^\]]*\]\((?!https?:)[^)]*\).*\n?/gm, "")
    .replace(/^Files: .*\n?/gm, "")
    .replace(/(?<!!)\[([^\]]*)\]\((?!https?:)[^)]*\)/g, "$1")
    .replace(/, {2,}:/g, ":")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** In display order; `drop` is the order to sacrifice if over the limit. */
const DESCRIPTION_SECTIONS: {
  name: string; // README heading
  heading: string | null; // heading on the site
  drop?: number;
}[] = [
  { name: "What it does", heading: null },
  { name: "Safety", heading: "Safety" },
  { name: "Specs (this build)", heading: "Specs", drop: 4 },
  { name: "Ports", heading: "Ports" },
  { name: "Limits and gotchas", heading: "Limits" },
  { name: "Bill of materials", heading: "Bill of materials", drop: 3 },
  { name: "Design notes", heading: "Design notes", drop: 2 },
  { name: "References", heading: "References", drop: 1 },
];

/** MPNs and LCSC numbers of the active parts and connectors in the BOM. */
function orderCodes(readme: string): string[] {
  const codes: string[] = [];
  for (const line of readme.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 8 || !/^(U|Q|J|K|RT|BZ)\d/.test(cells[2])) continue;
    codes.push(cells[4], /\bC\d+\b/.exec(cells[6])?.[0] ?? "");
  }
  return codes.filter(Boolean);
}

export function buildDescription(
  readme: string,
  entry: CatalogEntry,
  variant: Variant,
): { text: string; dropped: string[] } {
  const parts = sections(readme);
  const dropped: string[] = [];
  const keywords = Array.from(
    new Set([entry.part, entry.type, ...entry.keywords, ...orderCodes(readme)]),
  );
  // The sentence between the README's title and its status line
  const lead =
    /^# .+\n+([\s\S]*?)\n+\*\*Variant:/m.exec(readme)?.[1].trim() ?? "";
  const compose = () =>
    [
      lead,
      ...DESCRIPTION_SECTIONS.filter(
        ({ name }) => parts.has(name) && !dropped.includes(name),
      ).map(({ name, heading }) => {
        const body = stripRelative(parts.get(name)!);
        return heading ? `## ${heading}\n\n${body}` : body;
      }),
      `**Keywords:** ${keywords.join(", ")}, ${variant}`,
      "Checked against its spec for ERC, netlist, footprints and BOM. These " +
        "are checks on the design files, not a hardware test.",
    ].join("\n\n");

  let text = compose();
  const sacrifices = DESCRIPTION_SECTIONS.filter((s) => s.drop).sort(
    (a, b) => a.drop! - b.drop!,
  );
  for (const { name } of sacrifices) {
    if (text.length <= MAX_DESCRIPTION_LENGTH) break;
    if (!parts.has(name)) continue;
    dropped.push(name);
    text = compose();
  }
  return { text, dropped };
}

/**
 * Build the desired circuit for a folder. Throws when the folder can't make a
 * valid circuit.
 */
export function buildSeedPart(
  root: string,
  seed: SeedFolder,
  catalog: Catalog,
): { part: SeedPart; warnings: string[] } {
  const warnings: string[] = [];
  const entry = catalog.parts[seed.folder];
  if (!entry) throw new Error("no entry in seed/site-catalog.json");
  const category = catalog.types[entry.type];
  if (!category) throw new Error(`unknown type ${entry.type} in the catalogue`);

  const dir = join(root, seed.folder);
  const readme = readFileSync(join(dir, "README.md"), "utf8");
  const image = join(dir, "images/schematic.png");
  const raw = withStockFootprints(
    readFileSync(join(dir, `${seed.folder}.kicad_sch`), "utf8"),
    seed.folder,
    entry.footprints,
  );
  const custom = new Set(
    Array.from(raw.matchAll(/"Footprint"\s+"([^":]+):([^"]+)"/g))
      .filter((m) => m[1] === seed.folder)
      .map((m) => m[2]),
  );
  if (custom.size)
    warnings.push(`custom footprint: ${Array.from(custom).join(", ")}`);

  if (Buffer.byteLength(raw) > MAX_RAW_SEXPR_BYTES)
    throw new Error("schematic is over the site's size limit");
  const validation = validateSExpression(raw);
  if (!validation.valid || !validation.metadata)
    throw new Error(`invalid schematic: ${validation.errors?.join("; ")}`);
  const { stats, boundingBox } = validation.metadata;
  const paperSize = selectSheetSize(boundingBox).size;

  const title = titleFor(entry, seed.variant);
  if (title.length > MAX_TITLE_LENGTH) throw new Error("title too long");
  const slug = slugFor(entry, seed.variant);
  if (slug.length > MAX_SLUG_LENGTH) throw new Error("slug too long");

  const description = buildDescription(readme, entry, seed.variant);
  if (description.text.length > MAX_DESCRIPTION_LENGTH)
    throw new Error("description too long even after dropping sections");
  if (description.dropped.length)
    warnings.push(`description: dropped ${description.dropped.join(", ")}`);

  const id = uuidV5(SEED_NAMESPACE, seed.folder);
  const processed = processSchematicForR2({
    circuitId: id,
    rawSexpr: raw,
    title,
    sheetSizeOverride: paperSize,
  });
  const sha = (data: string | Buffer) =>
    createHash("sha256").update(data).digest("hex");

  return {
    warnings,
    part: {
      row: {
        id,
        slug,
        title,
        description: description.text,
        category,
        tags: tagsFor(entry, seed.variant),
        license: SEED_LICENSE,
        component_count: stats.componentCount,
        wire_count: stats.wireCount,
        net_count: stats.netCount,
        paper_size: paperSize,
      },
      source: raw,
      processed,
      // The site only accepts ?v=<digits>; 48 bits stays a safe integer
      schematicVersion: String(parseInt(sha(processed).slice(0, 12), 16)),
      image,
      imageTag: `seed-parts r${THUMBNAIL_RECIPE} ${sha(readFileSync(image))}`,
    },
  };
}

/** D1 stores tags as JSON text; anything unreadable counts as changed. */
function storedValue(key: keyof SeedRow, value: unknown): unknown {
  if (key !== "tags" || typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Names of the owned columns that differ from the stored row. */
export function changedColumns(
  desired: SeedRow,
  stored: Record<string, unknown>,
): (keyof SeedRow)[] {
  return (Object.keys(desired) as (keyof SeedRow)[]).filter(
    // The slug is the public URL: set once, never moved
    (key) =>
      key !== "slug" &&
      JSON.stringify(desired[key]) !==
        JSON.stringify(storedValue(key, stored[key])),
  );
}
