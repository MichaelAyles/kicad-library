/**
 * A D1Database backed by better-sqlite3, with migrations/ applied, so worker
 * tests run real SQL (triggers, FTS5, foreign keys) without workerd.
 *
 * Covers what the worker uses: prepare().bind().first/all/run/raw, batch()
 * (one transaction) and exec(). Like D1, binding `undefined` is an error and
 * foreign keys are enforced.
 */

import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

type Value = string | number | null | ArrayBuffer | Uint8Array | boolean;

function toSqlite(value: Value): unknown {
  if (value === undefined) {
    throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return value;
}

class Statement {
  constructor(
    private readonly db: Database.Database,
    readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: Value[]): Statement {
    return new Statement(this.db, this.sql, values.map(toSqlite));
  }

  private statement() {
    return this.db.prepare(this.sql);
  }

  execute(): { results: Record<string, unknown>[]; changes: number; lastRowId: number } {
    const stmt = this.statement();
    if (stmt.reader) {
      const results = stmt.all(...this.params) as Record<string, unknown>[];
      return { results, changes: 0, lastRowId: 0 };
    }
    const info = stmt.run(...this.params);
    return { results: [], changes: info.changes, lastRowId: Number(info.lastInsertRowid) };
  }

  private result() {
    const { results, changes, lastRowId } = this.execute();
    return {
      results,
      success: true,
      meta: {
        changes,
        last_row_id: lastRowId,
        duration: 0,
        rows_read: results.length,
        rows_written: changes,
      },
    };
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.execute().results[0];
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  async all<T = Record<string, unknown>>() {
    return this.result() as unknown as D1Result<T>;
  }

  async run() {
    return this.result() as unknown as D1Result;
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const stmt = this.statement();
    return stmt.raw(true).all(...this.params) as T[];
  }
}

export interface TestD1 extends D1Database {
  /** The underlying better-sqlite3 database (for assertions). */
  sqlite: Database.Database;
}

/** A fresh in-memory database with every migration applied. */
export function createTestD1(): TestD1 {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  const db = {
    sqlite,
    prepare: (sql: string) => new Statement(sqlite, sql),
    async batch(statements: Statement[]) {
      const run = sqlite.transaction(() =>
        statements.map((s) => {
          const { results, changes, lastRowId } = s.execute();
          return {
            results,
            success: true,
            meta: { changes, last_row_id: lastRowId, duration: 0 },
          };
        }),
      );
      return run();
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    dump: async () => {
      throw new Error("not supported");
    },
    withSession: () => {
      throw new Error("not supported");
    },
  };
  return db as unknown as TestD1;
}
