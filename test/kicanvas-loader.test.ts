import { beforeEach, describe, expect, it } from "vitest";
import {
  KICANVAS_SRC,
  loadKiCanvas,
  resetKiCanvasLoader,
  type LoaderEnv,
} from "@/lib/kicanvas-loader";

/** A fake browser: `outcomes` says whether each inserted script loads or fails. */
function fakeEnv(outcomes: ("ok" | "fail")[]) {
  let defined = false;
  let present = false;
  let resolveDefined: () => void = () => {};
  const definedPromise = new Promise<void>((r) => (resolveDefined = r));
  const log = { inserts: 0, removes: 0, sleeps: [] as number[] };

  const env: LoaderEnv = {
    isDefined: () => defined,
    whenDefined: () => definedPromise,
    hasScript: (src) => src === KICANVAS_SRC && present,
    insertScript(_src, onError) {
      log.inserts++;
      present = true;
      const outcome = outcomes.shift() ?? "fail";
      queueMicrotask(() => {
        if (outcome === "ok") {
          defined = true;
          resolveDefined();
        } else onError();
      });
      return () => {
        log.removes++;
        present = false;
      };
    },
    sleep: async (ms) => {
      log.sleeps.push(ms);
    },
  };
  return { env, log };
}

describe("loadKiCanvas", () => {
  beforeEach(() => resetKiCanvasLoader());

  it("resolves at once when the element is already defined", async () => {
    const { env, log } = fakeEnv([]);
    env.isDefined = () => true;
    await loadKiCanvas({}, env);
    expect(log.inserts).toBe(0);
  });

  it("loads the script once", async () => {
    const { env, log } = fakeEnv(["ok"]);
    await loadKiCanvas({}, env);
    expect(log.inserts).toBe(1);
    expect(log.sleeps).toEqual([]);
  });

  it("retries a failed load with backoff, removing the failed tag", async () => {
    const { env, log } = fakeEnv(["fail", "fail", "ok"]);
    await loadKiCanvas({ attempts: 3, backoffMs: 500 }, env);
    expect(log.inserts).toBe(3);
    expect(log.removes).toBe(2);
    expect(log.sleeps).toEqual([500, 1000]);
  });

  it("rejects after the last attempt, and a later call starts over", async () => {
    const { env, log } = fakeEnv(["fail", "fail", "ok"]);
    await expect(loadKiCanvas({ attempts: 2 }, env)).rejects.toThrow(
      /failed to load/,
    );
    expect(log.inserts).toBe(2);
    await loadKiCanvas({ attempts: 2 }, env);
    expect(log.inserts).toBe(3);
  });

  it("shares one load between concurrent callers", async () => {
    const { env, log } = fakeEnv(["ok"]);
    await Promise.all([loadKiCanvas({}, env), loadKiCanvas({}, env)]);
    expect(log.inserts).toBe(1);
  });
});
