/**
 * DatabaseBoundary - the single abstraction over `node:sqlite`.
 *
 * Opens SQLite database files. It knows nothing about any schema: the module
 * that owns a file owns its tables.
 *
 * External System Access: modules MUST go through this boundary rather than
 * constructing `DatabaseSync` directly (see AGENTS.md External System Access
 * Rules).
 *
 * Calls are synchronous, like SQLite itself: a statement that touches a few
 * indexed rows is far cheaper than a thread hop. Keep them that small.
 */

import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Path } from "../../utils/path/path";

export type SqlValue = string | number | null;
export type SqlRow = Readonly<Record<string, SqlValue>>;

/** An open database. Every method throws when SQLite reports an error. */
export interface DatabaseConnection {
  /** Run one or more statements without parameters (schema, pragmas). */
  exec(sql: string): void;
  /** Run one statement that returns no rows; `?` placeholders take `params`. */
  run(sql: string, ...params: readonly SqlValue[]): void;
  /** Run one query and return its rows. */
  all(sql: string, ...params: readonly SqlValue[]): readonly SqlRow[];
  /** Run `work` in a transaction: committed when it returns, rolled back when it throws. */
  transaction(work: () => void): void;
  close(): void;
}

export interface DatabaseBoundary {
  /**
   * Open a database file, creating it (and its directory) when it is missing.
   * Throws when it cannot be opened or is not a database.
   */
  open(path: Path): DatabaseConnection;
}

class SqliteConnection implements DatabaseConnection {
  constructor(private readonly db: DatabaseSync) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  run(sql: string, ...params: readonly SqlValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  all(sql: string, ...params: readonly SqlValue[]): readonly SqlRow[] {
    return this.db.prepare(sql).all(...params) as SqlRow[];
  }

  transaction(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      // SQLite may have rolled back by itself (a full disk).
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

/** Open an SQLite location (a file, or `:memory:`) with the settings every database uses. */
export function connectDatabase(location: string): DatabaseConnection {
  const db = new DatabaseSync(location);
  try {
    // WAL with NORMAL never corrupts the file on a crash; it can lose the last
    // moments before a power cut, and spares a disk flush per write.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  } catch (error) {
    db.close();
    throw error;
  }
  return new SqliteConnection(db);
}

export class DefaultDatabaseBoundary implements DatabaseBoundary {
  open(path: Path): DatabaseConnection {
    mkdirSync(path.dirname.toNative(), { recursive: true });
    return connectDatabase(path.toNative());
  }
}
