/**
 * Cheap server-side sanity check for an uploaded schematic.
 *
 * The browser parses and validates the schematic fully before uploading
 * (validateSExpression). The API worker runs on a small CPU budget, so it
 * only checks what matters for storing and serving the file: size, that it is
 * an S-expression (not HTML or other text), that parentheses balance outside
 * strings, and that it is a KiCad schematic or a pasteable snippet. One
 * linear scan, no tree building.
 */

import { isClipboardSnippet } from "@/lib/kicad-parser";
import { MAX_RAW_SEXPR_BYTES } from "@/lib/circuit-limits";

export type SchematicCheck = { ok: true } | { ok: false; error: string };

export function quickSchematicCheck(raw: string): SchematicCheck {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, error: "Schematic is empty" };
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_RAW_SEXPR_BYTES) {
    return {
      ok: false,
      error: `Schematic must be at most ${MAX_RAW_SEXPR_BYTES / 1024 / 1024}MB`,
    };
  }

  const text = raw.trim();
  if (!text.startsWith("(")) {
    return { ok: false, error: "Schematic is not a KiCad S-expression" };
  }

  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth < 0) {
        return { ok: false, error: "Unbalanced parentheses in schematic" };
      }
    } else if (ch === "\u0000") {
      return { ok: false, error: "Schematic contains binary data" };
    }
  }
  if (inString) return { ok: false, error: "Unterminated string in schematic" };
  if (depth !== 0) {
    return { ok: false, error: "Unbalanced parentheses in schematic" };
  }

  if (!text.startsWith("(kicad_sch") && !isClipboardSnippet(text)) {
    return {
      ok: false,
      error: "Not a KiCad schematic or a copied schematic snippet",
    };
  }
  return { ok: true };
}
