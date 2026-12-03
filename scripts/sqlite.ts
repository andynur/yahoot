import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { existsSync } from "node:fs";

// The scripts use plain objects so SQLite rows compare directly with fixtures.
export class Database extends DatabaseSync {
  constructor(
    path: string,
    options: { readonly?: boolean; create?: boolean } = {},
  ) {
    if (options.create === false && !existsSync(path))
      throw new Error(`Missing database: ${path}`);
    super(path, { readOnly: options.readonly, timeout: 5000 });
  }

  query<
    Row extends object = Record<string, unknown>,
    Params extends SQLInputValue[] = SQLInputValue[],
  >(sql: string) {
    const statement = this.prepare(sql);
    const all = (...values: Params) =>
      statement.all(...values).map((row) => ({ ...row }) as Row);
    return {
      get: (...values: Params) => {
        const row = statement.get(...values);
        return row ? ({ ...row } as Row) : null;
      },
      all,
      values: (...values: Params) =>
        all(...values).map((row) => Object.values(row)),
    };
  }

  run(sql: string, values: SQLInputValue[] = []) {
    return this.prepare(sql).run(...values);
  }

  transaction<T>(body: () => T): T {
    this.exec("BEGIN IMMEDIATE");
    try {
      const value = body();
      this.exec("COMMIT");
      return value;
    } catch (error) {
      this.exec("ROLLBACK");
      throw error;
    }
  }
}
