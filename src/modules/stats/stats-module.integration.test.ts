// @vitest-environment node
/**
 * Integration tests for StatsModule: domain events, window focus and view input
 * go in, and `ch stats` (the api) and the dialog tell what was recorded. The
 * database is real SQLite in memory; restarting the app reopens it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StatsEventRow } from "../../api/entries/deps";
import { createMockDatabaseBoundary } from "../../boundaries/platform/database.test-utils";
import { createMockLogger } from "../../boundaries/platform/logging.test-utils";
import { createMockPathProvider } from "../../boundaries/platform/path-provider.test-utils";
import type { KeyboardInput } from "../../boundaries/shell/view";
import { createWindowHandle } from "../../boundaries/shell/types";
import { createViewBoundaryMock } from "../../boundaries/shell/view.state-mock";
import type { WorkspaceRef } from "../../intents/contract";
import type { DomainEvent } from "../../intents/lib/types";
import type { StatsReport } from "../../shared/stats-types";
import { makeProjectRef, makeWorkspaceRef } from "../../utils/ref";
import { createMockDialogManager } from "../presentation/dialog-manager.state-mock";
import { createStatsModule, type StatsModule } from "./stats-module";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const APP = makeProjectRef("git", "/p/app");
const SITE = makeProjectRef("git", "/p/site");
const ONE = makeWorkspaceRef(APP, "one");
const TWO = makeWorkspaceRef(APP, "two");
const THREE = makeWorkspaceRef(SITE, "three");

const KEY: KeyboardInput = {
  type: "keyDown",
  key: "a",
  isAutoRepeat: false,
  control: false,
  shift: false,
  alt: false,
  meta: false,
};

function setup() {
  const database = createMockDatabaseBoundary();
  const logger = createMockLogger();
  const viewLayer = createViewBoundaryMock();
  const view = viewLayer.adoptWindowWebContents(createWindowHandle("window-1"));
  const dialogs = createMockDialogManager();
  let focused = true;
  let focusListeners: ((focused: boolean) => void)[] = [];

  let stats: StatsModule;

  async function start(): Promise<void> {
    stats = createStatsModule({
      database,
      pathProvider: createMockPathProvider(),
      viewLayer,
      viewManager: { getUIViewHandle: () => view },
      windowManager: {
        isFocused: () => focused,
        onFocusChange: (listener) => {
          focusListeners.push(listener);
          return () => {
            focusListeners = focusListeners.filter((other) => other !== listener);
          };
        },
      },
      ui: dialogs.ui,
      logger,
    });
    await stats.module.hooks!["app-start"]!.init!.handler({} as never);
  }

  const emit = async (type: string, payload: unknown): Promise<void> => {
    await stats.module.events![type]!.handler({ type, payload } as DomainEvent);
  };

  return {
    database,
    logger,
    dialogs,
    start,
    stop: async () => {
      await stats.module.hooks!["app-shutdown"]!.stop!.handler({} as never);
    },
    /** The app dies: nothing more runs, nothing is closed. */
    crash: () => {
      vi.clearAllTimers();
      focusListeners = [];
    },
    get stats() {
      return stats;
    },
    created: (workspaceRef: WorkspaceRef, fresh = true) =>
      emit("workspace:created", { workspaceRef, fresh }),
    deleted: (workspaceRef: WorkspaceRef, worktreeRemoved = true) =>
      emit("workspace:deleted", { workspaceRef, worktreeRemoved }),
    status: (
      workspaceRef: WorkspaceRef,
      status: "busy" | "mixed" | "idle" | "none",
      workingAgents?: number
    ) => emit("agent:status-updated", { workspaceRef, status: { status, workingAgents } }),
    select: (workspaceRef: WorkspaceRef | null) =>
      emit("workspace:switched", workspaceRef === null ? null : { workspaceRef }),
    emit,
    focus: (next: boolean) => {
      focused = next;
      for (const listener of focusListeners) listener(next);
    },
    mouse: () => viewLayer.$.triggerMouseInput(view),
    key: () => viewLayer.$.triggerBeforeInputEvent(view, KEY),
    /** Every event recorded, as `[minutes since the test began, type, workspace]`. */
    log: (since: number) =>
      stats.api
        .events({ range: "all" })
        .map((row: StatsEventRow) => [
          (new Date(row.time).getTime() - since) / MINUTE,
          row.type + (row.estimated ? "?" : ""),
          row.workspace,
        ]),
  };
}

describe("StatsModule", () => {
  let app: ReturnType<typeof setup>;
  let began: number;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 9, 0));
    began = Date.now();
    app = setup();
    await app.start();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const wait = (time: number): void => {
    vi.advanceTimersByTime(time);
  };

  describe("the user's time", () => {
    beforeEach(async () => {
      await app.created(ONE);
      await app.created(TWO);
    });

    const userLog = () => app.log(began).filter(([, type]) => String(type).startsWith("user."));

    it("runs from the first input until two minutes after the last", async () => {
      await app.select(ONE);
      wait(MINUTE);
      app.mouse();
      wait(MINUTE);
      app.key();
      wait(10 * MINUTE);
      expect(userLog()).toEqual([
        [1, "user.active", "one"],
        [4, "user.inactive", "one"],
      ]);
    });

    it("goes to the workspace that is selected", async () => {
      await app.select(ONE);
      app.mouse();
      wait(MINUTE);
      await app.select(TWO);
      wait(MINUTE);
      await app.select(null);
      expect(userLog()).toEqual([
        [0, "user.active", "one"],
        [1, "user.inactive", "one"],
        [1, "user.active", "two"],
        [2, "user.inactive", "two"],
      ]);
    });

    it("needs the window's focus", async () => {
      await app.select(ONE);
      app.focus(false);
      app.mouse();
      expect(userLog()).toEqual([]);

      app.focus(true);
      app.mouse();
      wait(MINUTE);
      app.focus(false);
      expect(userLog()).toEqual([
        [0, "user.active", "one"],
        [1, "user.inactive", "one"],
      ]);
    });

    it("does not count without a selected workspace", () => {
      app.mouse();
      wait(MINUTE);
      expect(userLog()).toEqual([]);
    });

    it("does not count an agent's input", async () => {
      await app.select(ONE);
      app.stats.noteAgentInput();
      app.mouse();
      expect(userLog()).toEqual([]);

      wait(1_000);
      app.mouse();
      expect(userLog()).toHaveLength(1);
    });

    it("ends when its workspace is deleted", async () => {
      await app.select(ONE);
      app.mouse();
      wait(MINUTE);
      await app.deleted(ONE);
      expect(userLog().at(-1)).toEqual([1, "user.inactive", "one"]);
    });
  });

  describe("agents", () => {
    it("counts every working agent, and follows their number", async () => {
      await app.created(ONE);
      await app.status(ONE, "busy", 1);
      wait(10 * MINUTE);
      await app.status(ONE, "busy", 21);
      wait(10 * MINUTE);
      // Reports without a number, or with the same one, change nothing.
      await app.status(ONE, "busy");
      await app.status(ONE, "busy", 21);
      wait(10 * MINUTE);
      await app.status(ONE, "busy", 5);
      wait(10 * MINUTE);
      await app.status(ONE, "idle");
      wait(10 * MINUTE);

      const events = app.stats.api.events({ range: "today" });
      expect(events.map(({ type, agents }) => [type, agents])).toEqual([
        ["workspace.created", null],
        ["agent.busy", 1],
        ["agent.busy", 21],
        ["agent.busy", 5],
        ["agent.idle", null],
      ]);
      expect(app.stats.api.summary({ range: "today" })).toMatchObject({
        agentMinutes: 10 + 20 * 21 + 10 * 5,
        agentBusyMinutes: 40,
      });
    });

    it("counts the time only shells ran apart from agent time", async () => {
      await app.created(ONE);
      await app.status(ONE, "busy", 1);
      wait(10 * MINUTE);
      await app.status(ONE, "busy", 0);
      wait(20 * MINUTE);
      await app.status(ONE, "idle");
      expect(app.stats.api.events({ range: "today" }).map(({ agents }) => agents)).toEqual([
        null,
        1,
        0,
        null,
      ]);
      expect(app.stats.api.summary({ range: "today" })).toMatchObject({
        agentMinutes: 10,
        agentBusyMinutes: 30,
        shellOnlyMinutes: 20,
      });
    });

    it("records busy and mixed as working, once per change", async () => {
      await app.created(ONE);
      await app.status(ONE, "idle");
      await app.status(ONE, "busy");
      wait(MINUTE);
      await app.status(ONE, "mixed");
      wait(MINUTE);
      await app.status(ONE, "idle");
      await app.status(ONE, "none");
      expect(app.log(began)).toEqual([
        [0, "workspace.created", "one"],
        [0, "agent.busy", "one"],
        [2, "agent.idle", "one"],
      ]);
    });
  });

  describe("workspaces", () => {
    it("records creation, hibernation, waking and deletion", async () => {
      await app.created(ONE);
      await app.emit("workspace:hibernated", { workspaceRef: ONE });
      await app.emit("workspace:woken", { workspaceRef: ONE });
      await app.created(ONE, false);
      await app.deleted(ONE);
      expect(app.log(began).map(([, type]) => type)).toEqual([
        "workspace.created",
        "workspace.hibernated",
        "workspace.woken",
        "workspace.deleted",
      ]);
    });

    it("takes closing a project for no deletion", async () => {
      await app.created(ONE);
      await app.status(ONE, "busy");
      wait(MINUTE);
      await app.deleted(ONE, false);
      expect(app.log(began).map(([, type]) => type)).toEqual([
        "workspace.created",
        "agent.busy",
        "agent.idle",
      ]);
    });

    it("ignores the deletion of a workspace that was never shown", async () => {
      await app.deleted(ONE);
      expect(app.log(began)).toEqual([]);
    });

    it("counts a workspace apart from an earlier one of the same name", async () => {
      for (let round = 0; round < 2; round++) {
        await app.created(ONE);
        await app.status(ONE, "busy");
        wait(MINUTE);
        await app.deleted(ONE);
      }
      const { workspaces } = app.stats.api.summary({ range: "today" });
      expect(workspaces).toHaveLength(2);
      expect(new Set(workspaces.map((ws) => ws.instance)).size).toBe(2);
      expect(workspaces.every((ws) => ws.deleted && ws.agentMinutes === 1)).toBe(true);
    });

    it("takes the project's name, and knows what was hibernated before", async () => {
      await app.emit("project:opened", {
        project: {
          ref: SITE,
          name: "My Site",
          workspaces: [{ ref: THREE, metadata: { hibernated: "true" } }],
        },
      });
      wait(HOUR);
      const [event] = app.stats.api.events({});
      expect(event).toMatchObject({
        type: "workspace.hibernated",
        project: "My Site",
        estimated: true,
      });
      expect(app.stats.api.summary({}).hibernatedPercent).toBe(100);
    });
  });

  describe("sleep, crash and quit", () => {
    beforeEach(async () => {
      await app.created(ONE);
      await app.select(ONE);
      await app.status(ONE, "busy");
      app.mouse();
      wait(MINUTE);
    });

    it("ends the open periods at once on a clean quit", async () => {
      await app.stop();
      expect(app.database.openPaths).toEqual([]);

      wait(HOUR);
      await app.start();
      expect(app.log(began).slice(1)).toEqual([
        [0, "agent.busy", "one"],
        [0, "user.active", "one"],
        [1, "user.inactive", "one"],
        [1, "agent.idle", "one"],
      ]);
      expect(app.stats.api.summary({ range: "today" })).toMatchObject({
        activeMinutes: 1,
        agentMinutes: 1,
      });
    });

    it("ends them at the last saved time after a crash, as estimated", async () => {
      app.crash();
      wait(5 * HOUR);
      await app.start();
      expect(app.log(began).slice(3)).toEqual([
        [1, "user.inactive?", "one"],
        [1, "agent.idle?", "one"],
      ]);
    });

    it("leaves the time asleep out, and lets the agent work on afterwards", async () => {
      // Timers stand still while the machine sleeps; the clock does not.
      vi.setSystemTime(Date.now() + 8 * HOUR);
      await app.emit("app:resumed", {});
      wait(MINUTE);
      await app.status(ONE, "idle");
      expect(app.log(began).slice(3)).toEqual([
        [1, "user.inactive?", "one"],
        [1, "agent.idle?", "one"],
        [481, "agent.busy", "one"],
        [482, "agent.idle", "one"],
      ]);
    });

    it("never ends a period before it started", async () => {
      await app.status(ONE, "idle");
      wait(30_000);
      await app.status(ONE, "busy");
      vi.setSystemTime(Date.now() + HOUR);
      await app.emit("app:resumed", {});
      await app.status(ONE, "idle");
      expect(app.stats.api.summary({ range: "today" }).agentMinutes).toBe(1);
    });
  });

  describe("ch stats", () => {
    beforeEach(async () => {
      await app.created(ONE);
      await app.created(THREE);
      await app.status(ONE, "busy");
      await app.status(THREE, "busy");
      wait(30 * MINUTE);
      await app.status(ONE, "idle");
      wait(30 * MINUTE);
      await app.status(THREE, "idle");
      await app.deleted(ONE);
    });

    it("summarizes every project by default, over 30 days", () => {
      expect(app.stats.api.summary({})).toMatchObject({
        from: "2026-11-28",
        to: "2026-12-27",
        activeMinutes: 0,
        agentMinutes: 90,
        agentBusyMinutes: 60,
        created: 2,
        deleted: 1,
        typicalLifetimeMinutes: 60,
        by: "day",
        projects: [
          { project: "site", agentMinutes: 60 },
          { project: "app", agentMinutes: 30 },
        ],
        workspaces: [
          { project: "site", workspace: "three", deleted: false },
          { project: "app", workspace: "one", deleted: true },
        ],
      });
    });

    it("picks the unit by the range, and takes another", () => {
      const today = app.stats.api.summary({ range: "today" });
      expect(today.by).toBe("hour");
      expect(today.series[9]).toMatchObject({ start: "2026-12-27T09:00", agentMinutes: 90 });
      const weeks = app.stats.api.summary({ range: "30d" }, "week");
      expect(weeks.series).toHaveLength(5);
      expect(weeks.series.at(-1)).toMatchObject({ start: "2026-12-21", agentMinutes: 90 });
    });

    it("filters by project and workspace, by name or ref, deleted ones too", () => {
      const agentMinutes = (filter: { project?: string; workspace?: string }) =>
        app.stats.api.summary(filter).agentMinutes;
      expect(agentMinutes({ project: "app" })).toBe(30);
      expect(agentMinutes({ project: SITE })).toBe(60);
      expect(agentMinutes({ workspace: "one" })).toBe(30);
      expect(agentMinutes({ workspace: "app::one" })).toBe(30);
      expect(agentMinutes({ workspace: THREE })).toBe(60);
      expect(app.stats.api.events({ project: "site" })).toHaveLength(3);
      expect(() => app.stats.api.summary({ project: "nope" })).toThrow(/Nothing is recorded/);
      expect(() => app.stats.api.events({ project: "app", workspace: "three" })).toThrow(
        /Nothing is recorded/
      );
    });

    it("lists today's events by default, and a range's when asked", () => {
      vi.setSystemTime(Date.now() + DAY);
      expect(app.stats.api.events({})).toEqual([]);
      expect(app.stats.api.events({ from: "2026-12-27", to: "2026-12-27" })).toHaveLength(7);
      expect(app.stats.api.events({ range: "7d" })[0]).toMatchObject({
        type: "workspace.created",
        project: "app",
        workspace: "one",
        estimated: false,
      });
    });

    it("refuses a range that makes no sense", () => {
      const { api } = app.stats;
      expect(() => api.summary({ range: "7d", from: "2026-12-01" })).toThrow(/not both/);
      expect(() => api.summary({ from: "2026-02-30" })).toThrow(/no day/);
      expect(() => api.summary({ from: "2026-12-05", to: "2026-12-01" })).toThrow(/before/);
    });
  });

  describe("dialog", () => {
    const section = () => {
      const [first] = app.dialogs.lastHandle!.config.sections;
      if (first?.type !== "stats") throw new Error("not a statistics dialog");
      return first;
    };
    const ask = (query: Record<string, string>): StatsReport => {
      app.dialogs.lastHandle!.emitChange("stats", { from: "", to: "", project: "", ...query });
      return section().report;
    };

    it("opens once, on the last 30 days of every project, and closes", async () => {
      app.stats.openStats();
      app.stats.openStats();
      expect(app.dialogs.handles).toHaveLength(1);
      expect(section()).toMatchObject({
        query: { range: "30d", from: "2026-11-28", to: "2026-12-27", project: "" },
        report: { days: 30 },
      });

      app.dialogs.lastHandle!.emitAction(section().closeId);
      expect(app.dialogs.lastHandle!.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      app.stats.openStats();
      expect(app.dialogs.handles).toHaveLength(2);
    });

    it("answers another range and project", async () => {
      await app.created(ONE);
      await app.created(THREE);
      await app.status(THREE, "busy");
      wait(HOUR);
      app.stats.openStats();
      expect(section().projects.map((project) => project.name)).toEqual(["app", "site"]);
      expect(ask({ range: "today", project: APP }).totals.agent).toBe(0);
      expect(ask({ range: "today", project: SITE }).totals.agent).toBe(HOUR);
      expect(section().query).toMatchObject({ range: "today", project: SITE });
    });

    it("ignores a query that is none, and cuts a custom range to what is recorded", async () => {
      await app.created(ONE);
      vi.setSystemTime(Date.now() + 3 * DAY);
      app.stats.openStats();
      expect(ask({ range: "decade" }).days).toBe(30);
      expect(ask({ range: "custom", from: "2026-12-29", to: "2026-12-28" }).days).toBe(30);
      expect(ask({ range: "custom", from: "1002-01-01", to: "2026-12-28" })).toMatchObject({
        from: "2026-12-27",
        to: "2026-12-28",
      });
    });
  });

  describe("without a database", () => {
    it("lets the app run, logs why, and says so when asked", async () => {
      await app.stop();
      app.database.setBroken(true);
      await app.start();
      await app.created(ONE);
      app.mouse();
      app.stats.openStats();
      expect(app.dialogs.handles).toHaveLength(0);
      expect(app.logger.warn).toHaveBeenCalled();
      expect(() => app.stats.api.summary({})).toThrow(/not available/);
    });
  });
});
