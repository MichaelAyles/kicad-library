/**
 * SQL text helpers for scripts that build SQL for `wrangler d1 execute`
 * (which takes SQL text, not bound parameters).
 */

export type SqlValue = string | number | boolean | null | undefined;

/**
 * A SQLite literal for a value: strings are single-quoted with quotes
 * doubled, numbers must be finite, booleans become 0/1, null/undefined NULL.
 * NUL characters are rejected (SQLite text can't round-trip them through
 * wrangler).
 */
export function sqlLiteral(value: SqlValue): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Not a finite number: ${value}`);
    return String(value);
  }
  if (typeof value !== "string") {
    throw new Error(`Unsupported SQL value of type ${typeof value}`);
  }
  if (value.includes("\0")) throw new Error("String contains a NUL character");
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Replace each positional `?` in `sql` with the literal for the matching
 * parameter. `?` inside quoted strings, quoted identifiers and comments is
 * left alone. Throws when the counts differ, or on numbered (`?1`) params.
 */
export function inlineParams(sql: string, params: readonly SqlValue[]): string {
  let out = "";
  let next = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = closingQuote(sql, i, ch);
      out += sql.slice(i, end);
      i = end;
    } else if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end < 0 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop;
    } else if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end < 0 ? sql.length : end + 2;
      out += sql.slice(i, stop);
      i = stop;
    } else if (ch === "?") {
      if (/[0-9]/.test(sql[i + 1] ?? "")) {
        throw new Error("Numbered parameters (?N) are not supported");
      }
      if (next >= params.length) throw new Error("Too few SQL parameters");
      out += sqlLiteral(params[next++]);
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  if (next !== params.length) throw new Error("Too many SQL parameters");
  return out;
}

/** Index just past the closing quote (a doubled quote is an escaped one). */
function closingQuote(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new Error("Unterminated quoted string in SQL");
}
