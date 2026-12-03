import { describe, expect, it } from "vitest";
import {
  deleteKeys,
  delistedIdsFromReport,
  delistedSchematicKeys,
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
});
