import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import {
  SEED_NAMESPACE,
  buildSeedPart,
  changedColumns,
  failedGates,
  listAcceptedFolders,
  uuidV5,
  type Catalog,
} from "../../scripts/lib/seed-parts";
import {
  createD1,
  inlineParams,
  parseD1Json,
  sqlLiteral,
  targetArgs,
  type WranglerRunner,
} from "../../scripts/lib/wrangler-d1";
import {
  recordThumbnailHistoryWith,
  reserveThumbnailVersionWith,
} from "../../src/lib/thumbnail-versions-core";
import { migratedDatabase } from "../migrate/sqlite";

const ROOT = fileURLToPath(new URL("./fixtures/seed-root", import.meta.url));
const FOLDER = "0001-test-ldo-smd";

const CATALOG: Catalog = {
  types: { "LDO Regulator": "Power Supply" },
  parts: {
    [FOLDER]: {
      part: "TST1117",
      type: "LDO Regulator",
      specs: "5V to 3.3V, 1A",
      keywords: ["ldo", "3.3v regulator"],
      footprints: { C_0603: "Capacitor_SMD:C_0603_1608Metric" },
    },
  },
};

describe("seed parts", () => {
  it("lists accepted folders and checks gates", () => {
    expect(listAcceptedFolders(ROOT).map((f) => f.folder)).toEqual([FOLDER]);
    expect(failedGates(ROOT, FOLDER)).toEqual([]);
    expect(failedGates(ROOT, "0002-missing-smd")).toEqual(["no checks/review/report.json"]);
  });

  it("builds the circuit row, source and paper size", () => {
    const { part, warnings } = buildSeedPart(ROOT, listAcceptedFolders(ROOT)[0], CATALOG);
    expect(part.row).toMatchObject({
      id: uuidV5(SEED_NAMESPACE, FOLDER),
      slug: "tst1117-ldo-regulator",
      title: "TST1117 LDO Regulator, 5V to 3.3V, 1A",
      category: "Power Supply",
      tags: ["tst1117", "ldo regulator", "smd", "ldo", "3.3v regulator"],
      license: "CERN-OHL-S-2.0",
      paper_size: "A4",
    });
    expect(part.row).not.toHaveProperty("raw_sexpr");
    expect(part.row.component_count).toBeGreaterThan(0);
    // The stock footprint replaces the pad-identical project one
    expect(part.source).toContain('"Capacitor_SMD:C_0603_1608Metric"');
    expect(part.source).not.toContain(`"${FOLDER}:C_0603"`);
    expect(warnings).toEqual([`custom footprint: Weird_Pad`]);
    expect(part.processed).toContain('(paper "A4")');
    expect(part.schematicVersion).toMatch(/^\d+$/);
    expect(part.row.description).toContain("**Keywords:**");
    expect(part.row.description).toContain("AMS1117-3.3");
    expect(part.row.description).not.toContain("docs/ds.pdf");
  });

  it("compares stored D1 rows with JSON tags", () => {
    const { part } = buildSeedPart(ROOT, listAcceptedFolders(ROOT)[0], CATALOG);
    const stored = { ...part.row, tags: JSON.stringify(part.row.tags), slug: "moved-elsewhere" };
    expect(changedColumns(part.row, stored)).toEqual([]);
    expect(changedColumns(part.row, { ...stored, tags: '["other"]', paper_size: "A3" })).toEqual([
      "tags",
      "paper_size",
    ]);
    expect(changedColumns(part.row, { ...stored, tags: "not json" })).toEqual(["tags"]);
  });
});

describe("wrangler d1 helpers", () => {
  it("inlines positional parameters as literals", () => {
    expect(inlineParams("SELECT * FROM t WHERE a = ? AND b IS ? AND c = '?' -- ?\n AND d = ?", ["it's", null, 3])).toBe(
      "SELECT * FROM t WHERE a = 'it''s' AND b IS NULL AND c = '?' -- ?\n AND d = 3",
    );
    expect(() => inlineParams("SELECT ?", [])).toThrow(/Too few/);
    expect(() => inlineParams("SELECT 1", [1])).toThrow(/Too many/);
    expect(() => inlineParams("SELECT ?1", [1])).toThrow(/Numbered/);
    expect(sqlLiteral("a'b")).toBe("'a''b'");
  });

  it("parses wrangler --json output", () => {
    const out = JSON.stringify([{ results: [{ n: 1 }], success: true, meta: {} }]);
    expect(parseD1Json(out)).toEqual([{ n: 1 }]);
    expect(() => parseD1Json(JSON.stringify({ error: { text: "no such table: x" } }))).toThrow(/no such table/);
    expect(targetArgs({ mode: "remote" })).toEqual(["--remote"]);
    expect(targetArgs({ mode: "local", persistTo: "/tmp/x" })).toEqual(["--local", "--persist-to", "/tmp/x"]);
  });

  it("runs the thumbnail version logic through the adapter", async () => {
    const db = migratedDatabase();
    const commands: string[][] = [];
    // A stand-in for `wrangler d1 execute ... --json --command <sql>`
    const run: WranglerRunner = (args) => {
      commands.push(args);
      const sql = args[args.indexOf("--command") + 1];
      const stmt = db.prepare(sql);
      const results = stmt.reader ? stmt.all() : (stmt.run(), []);
      return JSON.stringify([{ results, success: true, meta: {} }]);
    };
    const d1 = createD1({ database: "circuitsnips", target: { mode: "local", persistTo: "/tmp/p" }, run });
    await d1.query("INSERT INTO profiles (id, username) VALUES (?, ?)", ["p1", "circuitsnips-importer"]);
    await d1.query(
      "INSERT INTO circuits (id, slug, title, user_id, tags, status, thumbnail_version, batch_import_id) VALUES (?, ?, ?, ?, ?, 'public', 0, NULL)",
      ["c1", "c1", "O'Brien's board", "p1", JSON.stringify(["a'b"])],
    );
    expect(commands[0].slice(0, 7)).toEqual(["d1", "execute", "circuitsnips", "--local", "--persist-to", "/tmp/p", "--json"]);

    const deps = { query: d1.query, listCircuitThumbnails: async () => [] };
    const first = await reserveThumbnailVersionWith(deps, "c1", 0);
    expect(first).toEqual({ ok: true, version: 1 });
    expect(await recordThumbnailHistoryWith(d1.query, {
      circuitId: "c1",
      version: 1,
      lightUrl: "l",
      darkUrl: "d",
      regeneratedBy: "p1",
      notes: "seed-parts r1 abc",
    })).toBeNull();
    // A stale caller value still never reuses a version
    expect(await reserveThumbnailVersionWith(deps, "c1", 0)).toEqual({ ok: true, version: 2 });
    expect(db.prepare("SELECT title, tags FROM circuits").get()).toEqual({
      title: "O'Brien's board",
      tags: '["a\'b"]',
    });
  });
});
