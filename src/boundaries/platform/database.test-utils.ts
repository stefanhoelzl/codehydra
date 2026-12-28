/**
 * An in-memory stand-in for DatabaseBoundary, for module tests.
 *
 * It runs real SQLite on `:memory:` databases rather than imitating SQL, so a
 * test covers the module's statements too. A path keeps its data for as long
 * as the boundary lives: closing and opening it again is a restart of the app.
 */

import {
  connectDatabase,
  type DatabaseBoundary,
  type DatabaseConnection,
  type SqlValue,
} from "./database";
import type { Path } from "../../utils/path/path";

export interface MockDatabaseBoundary extends DatabaseBoundary {
  /** Make every `open` throw, or work again. */
  setBroken(broken: boolean): void;
  /** The paths currently open. */
  readonly openPaths: readonly string[];
}

export function createMockDatabaseBoundary(): MockDatabaseBoundary {
  const databases = new Map<string, DatabaseConnection>();
  const openPaths = new Set<string>();
  let broken = false;

  return {
    open(path: Path): DatabaseConnection {
      if (broken) throw new Error("file is not a database");
      const key = path.toString();
      const db = databases.get(key) ?? connectDatabase(":memory:");
      databases.set(key, db);
      openPaths.add(key);
      const guard = (): DatabaseConnection => {
        if (!openPaths.has(key)) throw new Error("database is not open");
        return db;
      };
      return {
        exec: (sql) => guard().exec(sql),
        run: (sql, ...params: readonly SqlValue[]) => guard().run(sql, ...params),
        all: (sql, ...params: readonly SqlValue[]) => guard().all(sql, ...params),
        transaction: (work) => guard().transaction(work),
        close: () => {
          guard();
          openPaths.delete(key);
        },
      };
    },
    setBroken: (value) => {
      broken = value;
    },
    get openPaths() {
      return [...openPaths];
    },
  };
}
