/**
 * Tests for how the statistics are read back, on a real in-memory database.
 */

import { describe, expect, it } from "vitest";
import { connectDatabase } from "../../boundaries/platform/database";
import { makeProjectRef, makeWorkspaceRef } from "../../utils/ref";
import { StatsStore } from "./store";

const project = makeProjectRef("git", "/p/app");

function setup() {
  const db = connectDatabase(":memory:");
  const store = new StatsStore(db);
  const add = (name: string): string => store.addWorkspace(makeWorkspaceRef(project, name), 0, 0);
  const history = (from: number, to: number) =>
    store
      .historyOf(from, to)
      .map(({ instance, time, type, agents }) => ({ instance, time, type, agents }));
  return { db, store, add, history };
}

describe("StatsStore.historyOf", () => {
  it("gives what held at the start, then the range's events, in order per workspace", () => {
    const { store, add, history } = setup();
    const one = add("one");
    const two = add("two");
    store.record("agent.busy", one, 10, false, 1);
    store.record("user.active", one, 15);
    store.record("agent.busy", one, 20, false, 3);
    store.record("user.inactive", two, 25);
    store.record("agent.idle", one, 30);
    store.record("agent.busy", one, 40, false, 2);
    store.record("agent.idle", one, 50);

    const events = history(25, 50);
    expect(events.filter((event) => event.instance === one)).toEqual([
      { instance: one, time: 15, type: "user.active", agents: null },
      // The latest count, not the first.
      { instance: one, time: 20, type: "agent.busy", agents: 3 },
      { instance: one, time: 30, type: "agent.idle", agents: null },
      { instance: one, time: 40, type: "agent.busy", agents: 2 },
    ]);
    // The start is part of the range, its end is not.
    expect(events.filter((event) => event.instance === two)).toHaveLength(1);
  });

  it("keeps events of the same time in the order they were recorded", () => {
    const { store, add, history } = setup();
    const one = add("one");
    store.record("agent.busy", one, 10, false, 4);
    store.record("agent.idle", one, 10);
    store.record("agent.busy", one, 10, false, 2);
    const types = ["agent.busy", "agent.idle", "agent.busy"];
    expect(history(10, 20).map((event) => event.type)).toEqual(types);
    expect(history(11, 20)).toEqual([{ instance: one, time: 10, type: "agent.busy", agents: 2 }]);
  });

  it("tells no agent working from an event without a number", () => {
    const { store, add, history } = setup();
    const one = add("one");
    store.record("agent.busy", one, 10, false, 0);
    store.record("agent.busy", one, 20);
    expect(history(5, 30).map((event) => event.agents)).toEqual([0, null]);
    expect(history(15, 20).map((event) => event.agents)).toEqual([0]);
  });

  it("reads through an index, also in a database of an earlier version", () => {
    const { db } = setup();
    db.exec("DROP INDEX events_history; CREATE INDEX events_type ON events (type, instance)");
    new StatsStore(db);
    const indexes = db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND sql NOT NULL");
    expect(indexes.map((row) => row.name).sort()).toEqual([
      "events_history",
      "events_time",
      "workspaces_ref",
    ]);
  });
});
