// @vitest-environment node
/**
 * Boundary tests for DefaultDatabaseBoundary against real SQLite files.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Path } from "../../utils/path/path";
import { DefaultDatabaseBoundary, type DatabaseConnection } from "./database";

describe("DefaultDatabaseBoundary", () => {
  const boundary = new DefaultDatabaseBoundary();
  let dir: string;
  let open: DatabaseConnection[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ch-database-"));
    open = [];
  });

  afterEach(async () => {
    for (const db of open) db.close();
    await rm(dir, { recursive: true, force: true });
  });

  function connect(...parts: string[]): DatabaseConnection {
    const db = boundary.open(new Path(join(dir, ...parts)));
    open.push(db);
    return db;
  }

  it("creates the file and its directory, and keeps rows across a reopen", () => {
    const first = boundary.open(new Path(join(dir, "nested", "test.db")));
    first.exec("CREATE TABLE t (name TEXT, size INTEGER, note TEXT)");
    first.run("INSERT INTO t VALUES (?, ?, ?)", "a", 1_800_000_000_000, null);
    first.close();

    const rows = connect("nested", "test.db").all("SELECT * FROM t WHERE name = ?", "a");
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { name: "a", size: 1_800_000_000_000, note: null },
    ]);
  });

  it("commits a transaction, and rolls it back when the work throws", () => {
    const db = connect("test.db");
    db.exec("CREATE TABLE t (n INTEGER)");

    db.transaction(() => db.run("INSERT INTO t VALUES (?)", 1));
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (?)", 2);
        throw new Error("stop");
      })
    ).toThrow("stop");

    expect(db.all("SELECT n FROM t").map((row) => row.n)).toEqual([1]);
  });

  it("throws for a file that is not a database", async () => {
    await writeFile(
      join(dir, "broken.db"),
      "this is not an SQLite file, just some text\n".repeat(40)
    );
    expect(() => boundary.open(new Path(join(dir, "broken.db")))).toThrow();
  });
});
