/**
 * Loads the self-hosted KiCanvas web component once per page, with retries.
 *
 * The script is only fetched on pages that render a viewer. If it fails to
 * load (a flaky network, a deploy swapping assets), the tag is removed and the
 * next call tries again, so a "Retry" in the viewer can recover without a
 * full page reload.
 */

export const KICANVAS_SRC = "/kicanvas/kicanvas.js";
export const KICANVAS_ELEMENT = "kicanvas-embed";

/** The browser pieces the loader needs; injectable for tests. */
export interface LoaderEnv {
  isDefined(): boolean;
  whenDefined(): Promise<unknown>;
  /** Insert the script; call onError if it fails to load. Returns a remover. */
  insertScript(src: string, onError: () => void): () => void;
  hasScript(src: string): boolean;
  sleep(ms: number): Promise<void>;
}

export interface LoadOptions {
  /** Attempts in total, including the first. */
  attempts?: number;
  /** Delay before the second attempt; doubles each time. */
  backoffMs?: number;
}

let pending: Promise<void> | null = null;

function browserEnv(): LoaderEnv {
  return {
    isDefined: () => Boolean(customElements.get(KICANVAS_ELEMENT)),
    whenDefined: () => customElements.whenDefined(KICANVAS_ELEMENT),
    hasScript: (src) => Boolean(document.querySelector(`script[src="${src}"]`)),
    insertScript(src, onError) {
      const script = document.createElement("script");
      script.type = "module";
      script.src = src;
      script.onerror = onError;
      document.head.appendChild(script);
      return () => script.remove();
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** One attempt: resolves when the element is defined, rejects on a load error. */
function attempt(env: LoaderEnv): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let remove: (() => void) | null = null;
    const fail = () => {
      // Drop the failed tag so the next attempt inserts a fresh one
      remove?.();
      reject(new Error("KiCanvas script failed to load"));
    };
    if (!env.hasScript(KICANVAS_SRC))
      remove = env.insertScript(KICANVAS_SRC, fail);
    env.whenDefined().then(() => resolve(), fail);
  });
}

/**
 * Make sure <kicanvas-embed> is defined. Concurrent callers share one load.
 * Rejects after `attempts` failures; a later call starts over.
 */
export function loadKiCanvas(
  options: LoadOptions = {},
  env: LoaderEnv = browserEnv(),
): Promise<void> {
  if (env.isDefined()) return Promise.resolve();
  if (pending) return pending;
  const attempts = Math.max(1, options.attempts ?? 3);
  const backoffMs = options.backoffMs ?? 1000;

  pending = (async () => {
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await env.sleep(backoffMs * 2 ** (i - 1));
      try {
        await attempt(env);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** Test hook: forget any in-flight load. */
export function resetKiCanvasLoader(): void {
  pending = null;
}
