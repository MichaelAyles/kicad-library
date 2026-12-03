/** Value normalisers for rows exported from Supabase (JSON via supabase-js or psql). */

export type Row = Record<string, unknown>;

/** Lowercase id string, or null when absent. */
export function id(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value).trim().toLowerCase();
}

const PG_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/**
 * ISO 8601 UTC with milliseconds (what the schema's defaults produce), from
 * an ISO string or a Postgres text timestamp ("2025-10-01 12:00:00.123456+00").
 * Returns null for null/empty and for values that don't parse.
 */
export function isoTime(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const text = String(value).trim();
  const m = PG_TIMESTAMP.exec(text);
  let normalised = text;
  if (m) {
    const [, date, time, frac = "", zone] = m;
    const ms = frac ? `.${frac.slice(1, 4).padEnd(3, "0")}` : "";
    let tz = zone ?? "Z";
    if (/^[+-]\d{2}$/.test(tz)) tz += ":00";
    else if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
    normalised = `${date}T${time.length === 5 ? `${time}:00` : time}${ms}${tz.toUpperCase()}`;
  }
  const d = new Date(normalised);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Non-negative integer, or `fallback`. */
export function int(value: unknown, fallback = 0): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** 1/0 from a boolean-ish value ("t"/"true"/1 from psql or JSON). */
export function bool(value: unknown): 0 | 1 {
  return value === true || value === 1 || value === "t" || value === "true" ? 1 : 0;
}

/** Text or null (objects, e.g. JSONB columns, are serialised). */
export function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * A Postgres text[] as exported: a JSON array, or the "{a,b}" literal psql
 * prints. Non-strings are dropped. Returns null when it can't be read.
 */
export function stringArray(value: unknown): string[] | null {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") {
    const t = value.trim();
    if (t.startsWith("[")) {
      try {
        return stringArray(JSON.parse(t));
      } catch {
        return null;
      }
    }
    if (t.startsWith("{") && t.endsWith("}")) {
      const inner = t.slice(1, -1);
      if (!inner) return [];
      const out: string[] = [];
      const re = /"((?:[^"\\]|\\.)*)"|([^,]+)/g;
      for (const m of inner.matchAll(re)) {
        out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2].trim());
      }
      return out;
    }
  }
  return null;
}
