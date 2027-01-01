// @vitest-environment node
/**
 * Integration tests for the stats entries: they pass the filters on to the
 * stats module, and need no workspace.
 */

import { describe, expect, it } from "vitest";
import { createMockDispatcher } from "../../intents/lib/dispatcher.test-utils";
import { SILENT_LOGGER } from "../../boundaries/platform/logging.test-utils";
import { createMockConfig } from "../../boundaries/platform/config.test-utils";
import { createLockModule } from "../../modules/lock-module";
import type { Stats } from "./deps";
import { createRegistry } from "./index";

function setup(stats?: Stats) {
  const registry = createRegistry(
    {
      dispatcher: createMockDispatcher(),
      appLayer: { openPath: async () => undefined, openUrl: async () => undefined },
      awaitDeletion: () => ({ outcome: new Promise(() => {}), release: () => {} }),
      locks: createLockModule({ dispatcher: createMockDispatcher(), logger: SILENT_LOGGER }).locks,
      config: createMockConfig(),
      wakeups: {
        set: async () => {},
        show: async () => null,
        waitUntil: async () => ({ reached: false, waitingFor: "" }),
      },
      processes: { list: async () => null },
      ...(stats !== undefined && { stats }),
      pathExists: async () => false,
      readUserGuide: async () => "",
      plugins: () => {
        throw new Error("this test reaches no plugins");
      },
    },
    SILENT_LOGGER
  );
  return (name: "stats.summary" | "stats.events", input: Record<string, unknown>) =>
    registry.invoke(
      registry.get(name),
      { workspaceRef: null, cwd: null, signal: new AbortController().signal },
      input
    );
}

describe("stats entries", () => {
  it("passes the filters and the unit on, without a workspace", async () => {
    const asked: unknown[] = [];
    const call = setup({
      summary: (filter, by) => {
        asked.push([filter, by]);
        return { agentMinutes: 3 } as never;
      },
      events: (filter) => {
        asked.push([filter]);
        return [];
      },
    });

    expect(await call("stats.summary", { range: "7d", project: "app", by: "week" })).toEqual({
      agentMinutes: 3,
    });
    expect(await call("stats.events", { from: "2026-12-01" })).toEqual([]);
    expect(asked).toEqual([[{ range: "7d", project: "app" }, "week"], [{ from: "2026-12-01" }]]);
  });

  it("refuses a range or a day it does not know", async () => {
    const call = setup({ summary: () => ({}) as never, events: () => [] });
    await expect(call("stats.summary", { range: "2d" })).rejects.toMatchObject({
      category: "usage",
    });
    await expect(call("stats.events", { from: "yesterday" })).rejects.toMatchObject({
      category: "usage",
    });
  });

  it("fails where nothing records statistics", async () => {
    await expect(setup()("stats.summary", {})).rejects.toMatchObject({ category: "failed" });
  });
});
