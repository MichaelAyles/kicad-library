/**
 * Circuit files in R2, through bindings (no access keys):
 *
 * - SCHEMATICS_BUCKET (public, served by R2_PUBLIC_URL): thumbnails/ and the
 *   processed schematics/ of *public* circuits only.
 * - SOURCES_BUCKET (private, only ever read by the worker): every original
 *   upload (sources/) and the processed schematics/ of private and delisted
 *   circuits, so they can go back to the public bucket if made public again.
 *
 * Keys, content types, cache headers and public URLs
 * (`${R2_PUBLIC_URL}/<key>`) are shared with the scripts through
 * src/lib/r2-keys.ts.
 */

import {
  IMMUTABLE_CACHE_CONTROL,
  SCHEMATIC_CONTENT_TYPE,
  THUMBNAIL_CONTENT_TYPE,
  getSchematicKey,
  getSourceKey,
  getThumbnailKey,
  listCircuitThumbnailsWith,
  processSchematicForR2,
  type CircuitThumbnailObject,
  type ProcessSchematicOptions,
  type ThumbnailTheme,
} from "../src/lib/r2-keys";
import type { Env } from "./env";

/** R2's per-call limit for both `delete(keys[])` and `list()`. */
const R2_BATCH = 1000;

export interface CircuitStorage {
  publicUrl(key: string): string;
  uploadSchematic(circuitId: string, processed: string): Promise<string>;
  processAndUploadSchematic(options: ProcessSchematicOptions): Promise<string>;
  /** Store a non-public circuit's processed schematic in the private bucket. */
  uploadPrivateSchematic(circuitId: string, processed: string): Promise<void>;
  /**
   * Take a circuit's processed schematic out of the public bucket, keeping a
   * copy in the private one. Safe to repeat.
   */
  hideSchematic(circuitId: string): Promise<void>;
  /**
   * Move a circuit's processed schematic from the private bucket back to the
   * public one. The public URL, or null when there is no private copy.
   */
  publishSchematic(circuitId: string): Promise<string | null>;
  deleteSchematic(circuitId: string): Promise<void>;
  /** Store the original upload at sources/<id>.kicad_sch (private bucket). */
  uploadSource(circuitId: string, raw: string): Promise<void>;
  getSource(circuitId: string): Promise<R2ObjectBody | null>;
  schematicExists(circuitId: string): Promise<boolean>;
  listKeys(prefix: string): Promise<string[]>;
  listCircuitThumbnails(
    circuitId: string,
    options?: { includeUppercase?: boolean },
  ): Promise<CircuitThumbnailObject[]>;
  uploadThumbnailObject(
    circuitId: string,
    version: number,
    theme: ThumbnailTheme,
    body: ArrayBufferView | ArrayBuffer,
  ): Promise<string>;
  deleteKeys(keys: string[]): Promise<{ deleted: number; failed: number }>;
  deleteCircuitFiles(circuitId: string): Promise<void>;
}

export function createCircuitStorage(
  env: Pick<Env, "SCHEMATICS_BUCKET" | "SOURCES_BUCKET" | "R2_PUBLIC_URL">,
): CircuitStorage {
  const bucket = env.SCHEMATICS_BUCKET;
  const privateBucket = env.SOURCES_BUCKET;
  const schematicMetadata = {
    httpMetadata: {
      contentType: SCHEMATIC_CONTENT_TYPE,
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    },
  };
  const publicUrl = (key: string) => `${env.R2_PUBLIC_URL}/${key}`;

  async function listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({ prefix, cursor, limit: R2_BATCH });
      for (const obj of listed.objects) keys.push(obj.key);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return keys;
  }

  async function deleteKeys(
    keys: string[],
  ): Promise<{ deleted: number; failed: number }> {
    let deleted = 0;
    let failed = 0;
    for (let i = 0; i < keys.length; i += R2_BATCH) {
      const batch = keys.slice(i, i + R2_BATCH);
      try {
        // All-or-nothing per call; deleting a missing key is not an error
        await bucket.delete(batch);
        deleted += batch.length;
      } catch (error) {
        console.error("R2 delete batch failed:", error);
        failed += batch.length;
      }
    }
    return { deleted, failed };
  }

  const listCircuitThumbnails: CircuitStorage["listCircuitThumbnails"] = (
    circuitId,
    options,
  ) => listCircuitThumbnailsWith(listKeys, circuitId, options);

  async function uploadSchematic(
    circuitId: string,
    processed: string,
  ): Promise<string> {
    const key = getSchematicKey(circuitId);
    await bucket.put(key, processed, schematicMetadata);
    return publicUrl(key);
  }

  /** Copy an object between buckets; false when the source key is missing. */
  async function copy(from: R2Bucket, to: R2Bucket, key: string): Promise<boolean> {
    const object = await from.get(key);
    if (!object) return false;
    await to.put(key, await object.arrayBuffer(), schematicMetadata);
    return true;
  }

  return {
    publicUrl,
    listKeys,
    deleteKeys,
    listCircuitThumbnails,
    uploadSchematic,

    processAndUploadSchematic(options) {
      return uploadSchematic(options.circuitId, processSchematicForR2(options));
    },

    async uploadPrivateSchematic(circuitId, processed) {
      await privateBucket.put(getSchematicKey(circuitId), processed, schematicMetadata);
    },

    async hideSchematic(circuitId) {
      const key = getSchematicKey(circuitId);
      // Copy first, so a failure never loses the only copy
      await copy(bucket, privateBucket, key);
      await bucket.delete(key);
    },

    async publishSchematic(circuitId) {
      const key = getSchematicKey(circuitId);
      if (!(await copy(privateBucket, bucket, key))) return null;
      await privateBucket.delete(key);
      return publicUrl(key);
    },

    async deleteSchematic(circuitId) {
      const key = getSchematicKey(circuitId);
      await Promise.all([bucket.delete(key), privateBucket.delete(key)]);
    },

    async uploadSource(circuitId, raw) {
      await privateBucket.put(getSourceKey(circuitId), raw, {
        httpMetadata: {
          contentType: SCHEMATIC_CONTENT_TYPE,
          cacheControl: "private, no-store",
        },
      });
    },

    getSource(circuitId) {
      return privateBucket.get(getSourceKey(circuitId));
    },

    async schematicExists(circuitId) {
      try {
        return (await bucket.head(getSchematicKey(circuitId))) !== null;
      } catch {
        return false;
      }
    },

    async uploadThumbnailObject(circuitId, version, theme, body) {
      const key = getThumbnailKey(circuitId, version, theme);
      await bucket.put(key, body, {
        httpMetadata: {
          contentType: THUMBNAIL_CONTENT_TYPE,
          cacheControl: IMMUTABLE_CACHE_CONTROL,
        },
      });
      return publicUrl(key);
    },

    /**
     * Delete every R2 object belonging to a circuit, in both buckets: its
     * schematic, its original upload and all of its thumbnails (current and
     * legacy key layouts).
     */
    async deleteCircuitFiles(circuitId) {
      const id = circuitId.toLowerCase();
      const thumbnails = await listCircuitThumbnails(id, {
        includeUppercase: true,
      });
      const keys = [getSchematicKey(id), ...thumbnails.map((t) => t.key)];
      const { failed } = await deleteKeys(keys);
      let privateFailed = 0;
      try {
        await privateBucket.delete([getSchematicKey(id), getSourceKey(id)]);
      } catch (error) {
        console.error("R2 private delete failed:", error);
        privateFailed = 2;
      }
      if (failed + privateFailed > 0) {
        throw new Error(
          `Failed to delete ${failed + privateFailed} R2 object(s) for circuit ${circuitId}`,
        );
      }
    },
  };
}
