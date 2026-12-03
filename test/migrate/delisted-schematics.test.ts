import { describe, expect, it } from "vitest";
import {
  deleteKeys,
  delistedIdsFromReport,
  delistedSchematicKeys,
  moveKey,
  privateIdsFromReport,
  type R2Ops,
} from "../../scripts/migrate/lib/delisted-schematics";

const A = "c0000000-0000-4000-8000-000000000003";
const B = "c0000000-0000-4000-8000-000000000004";

describe("delete-delisted-schematics", () => {
  it("maps delisted ids to their public schematic keys", () => {
    expect(delistedSchematicKeys([B, A.toUpperCase(), ` ${A} `])).toEqual([
      `schematics/${A}.kicad_sch`,
      `schematics/${B}.kicad_sch`,
    ]);
    expect(() => delistedSchematicKeys(["../thumbnails/x"])).toThrow(/Not a circuit id/);
  });

  it("reads ids from the generator report", () => {
    expect(delistedIdsFromReport({ delistedIds: [A] })).toEqual([A]);
    expect(() => delistedIdsFromReport({ circuits: {} })).toThrow(/delistedIds/);
    expect(privateIdsFromReport({ privateIds: [B] })).toEqual([B]);
    expect(() => privateIdsFromReport({ delistedIds: [] })).toThrow(/privateIds/);
  });

  it("deletes every key, reporting failures so a re-run can retry them", async () => {
    const deleted: string[] = [];
    const keys = delistedSchematicKeys([A, B]);
    const failed = await deleteKeys(
      keys,
      async (key) => {
        if (key.includes(B)) throw new Error("HTTP 500");
        deleted.push(key);
      },
      { concurrency: 2 },
    );
    expect(deleted).toEqual([`schematics/${A}.kicad_sch`]);
    expect(failed).toEqual([`schematics/${B}.kicad_sch`]);
  });

  it("moves private schematics by copying before deleting", async () => {
    const store: Record<string, Map<string, string>> = {
      pub: new Map([["k", "data"]]),
      priv: new Map(),
    };
    const files = new Map<string, string>();
    const calls: string[] = [];
    let failPut = true;
    const ops: R2Ops = {
      async get(bucket, key, file) {
        calls.push(`get ${bucket}`);
        const v = store[bucket].get(key);
        if (v === undefined) return false;
        files.set(file, v);
        return true;
      },
      async put(bucket, key, file) {
        calls.push(`put ${bucket}`);
        if (failPut) throw new Error("HTTP 500");
        store[bucket].set(key, files.get(file)!);
      },
      async delete(bucket, key) {
        calls.push(`delete ${bucket}`);
        store[bucket].delete(key);
      },
    };
    const buckets = { from: "pub", to: "priv" };

    // A failed copy leaves the public object where it is
    await expect(moveKey(ops, "k", buckets, "/tmp/f")).rejects.toThrow("HTTP 500");
    expect(store.pub.get("k")).toBe("data");

    failPut = false;
    expect(await moveKey(ops, "k", buckets, "/tmp/f")).toBe("moved");
    expect(store.pub.has("k")).toBe(false);
    expect(store.priv.get("k")).toBe("data");
    expect(calls.slice(-3)).toEqual(["get pub", "put priv", "delete pub"]);

    // Re-run: nothing left to move
    expect(await moveKey(ops, "k", buckets, "/tmp/f")).toBe("absent");
  });
});
