/**
 * StatsModule - records how the user and the agents spend their time, and shows it.
 *
 * Recording ({@link StatsRecorder}) follows domain events, the window's focus
 * and the UI view's input; it is always on, stays in `stats.db` in the data
 * directory, and is part of no telemetry and no bug report. The figures
 * ({@link buildReport}) feed two readers: the dialog behind the sidebar's bar
 * chart (the `open-stats` ui event, forwarded by the presenter) and the
 * `stats.*` operations (`ch stats`, MCP).
 *
 * Statistics never get in the way: when the database cannot be opened or
 * written, that is logged and the app goes on without them.
 *
 * Hooks:
 * - app-start/init: open the database, start recording (needs the window)
 * - app-shutdown/stop: end the open periods, close the database
 */

import { ApiError } from "../../api/errors";
import type { Stats, StatsEventRow, StatsFilter, StatsSummary } from "../../api/entries/deps";
import type { DatabaseBoundary } from "../../boundaries/platform/database";
import type { Logger } from "../../boundaries/platform/logging";
import type { PathProvider } from "../../boundaries/platform/path-provider";
import type { ViewBoundary } from "../../boundaries/shell/view";
import type { IViewManager } from "../../boundaries/shell/view-manager.interface";
import type { WindowManager } from "../../boundaries/shell/window-manager";
import { EVENT_APP_RESUMED } from "../../intents/app-resume";
import { APP_SHUTDOWN_OPERATION_ID } from "../../intents/app-shutdown";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import { defineEvents, defineHooks } from "../../intents/declarations";
import { EVENT_WORKSPACE_DELETED } from "../../intents/delete-workspace";
import {
  EVENT_WORKSPACE_HIBERNATED,
  HIBERNATED_METADATA_KEY,
} from "../../intents/hibernate-workspace";
import type { IntentModule } from "../../intents/lib/module";
import { EVENT_PROJECT_OPENED } from "../../intents/open-project";
import { EVENT_WORKSPACE_CREATED } from "../../intents/open-workspace";
import { EVENT_WORKSPACE_SWITCHED } from "../../intents/switch-workspace";
import { EVENT_AGENT_STATUS_UPDATED } from "../../intents/update-agent-status";
import { EVENT_WORKSPACE_WOKEN } from "../../intents/wake-workspace";
import type { DialogConfig } from "../../shared/dialog-types";
import { getErrorMessage } from "../../shared/error-utils";
import {
  STATS_RANGES,
  type StatsQuery,
  type StatsRange,
  type StatsReport,
  type StatsTotals,
  type StatsUnit,
} from "../../shared/stats-types";
import type { Unsubscribe } from "../../shared/types";
import { parseProjectRef } from "../../utils/ref";
import type { UiPresenter } from "../presentation/presentation-module";
import type { DialogHandle } from "../presentation/sessions";
import {
  addDays,
  clampRange,
  dayOf,
  countDays,
  isDay,
  localIso,
  presetRange,
  startOf,
  type DayRange,
} from "./days";
import { StatsRecorder } from "./recorder";
import { activityUnit, barUnit, buildReport } from "./report";
import { StatsStore, type StatsWorkspace } from "./store";

const SECTION_ID = "stats";
const ACTION_CLOSE = "close";
const DEFAULT_RANGE = "30d";

export interface StatsModuleDeps {
  readonly database: DatabaseBoundary;
  readonly pathProvider: Pick<PathProvider, "dataPath">;
  readonly viewLayer: Pick<ViewBoundary, "onBeforeInputEvent" | "onMouseInput">;
  readonly viewManager: Pick<IViewManager, "getUIViewHandle">;
  readonly windowManager: Pick<WindowManager, "isFocused" | "onFocusChange">;
  readonly ui: Pick<UiPresenter, "dialog">;
  readonly logger: Logger;
}

export interface StatsModule {
  readonly module: IntentModule;
  /** For the `stats.*` operations. */
  readonly api: Stats;
  /** Open the statistics dialog; a no-op while it is open. */
  openStats(): void;
  /** An agent sent input to a browser tab, which must not count as the user's. */
  noteAgentInput(): void;
}

export function createStatsModule(deps: StatsModuleDeps): StatsModule {
  const { logger } = deps;

  /** Set while recording: from app start until shutdown, unless the database failed. */
  let running: { readonly store: StatsStore; readonly recorder: StatsRecorder } | null = null;
  let subscriptions: readonly Unsubscribe[] = [];
  let activeDialog: DialogHandle | null = null;
  /** Whether the last write failed, so that a full disk is not logged on every event. */
  let failing = false;

  /** Run recording work. Statistics must never break what they record. */
  function guard(work: () => void): void {
    try {
      work();
      failing = false;
    } catch (error) {
      if (!failing) logger.warn("Could not record statistics", { error: getErrorMessage(error) });
      failing = true;
    }
  }

  function record(work: (recorder: StatsRecorder) => void): void {
    const current = running;
    if (current !== null) guard(() => work(current.recorder));
  }

  function start(): void {
    const path = deps.pathProvider.dataPath("stats.db");
    let recorder: StatsRecorder;
    try {
      const db = deps.database.open(path);
      try {
        const store = new StatsStore(db);
        recorder = new StatsRecorder(store, guard);
        running = { store, recorder };
      } catch (error) {
        db.close();
        throw error;
      }
    } catch (error) {
      logger.warn("Could not open the statistics database", {
        path: path.toString(),
        error: getErrorMessage(error),
      });
      return;
    }

    const view = deps.viewManager.getUIViewHandle();
    const input = (): void => record((r) => r.input());
    subscriptions = [
      deps.viewLayer.onBeforeInputEvent(view, input),
      deps.viewLayer.onMouseInput(view, input),
      deps.windowManager.onFocusChange((focused) => record((r) => r.setFocused(focused))),
    ];
    guard(() => recorder.setFocused(deps.windowManager.isFocused()));
  }

  function stop(): void {
    const current = running;
    if (current === null) return;
    for (const unsubscribe of subscriptions) unsubscribe();
    subscriptions = [];
    running = null;
    guard(() => current.recorder.stop());
    guard(() => current.store.close());
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  function openStore(): StatsStore {
    if (running === null) {
      throw new ApiError("failed", "Statistics are not available (see CodeHydra's log).");
    }
    return running.store;
  }

  const firstDay = (store: StatsStore): string | null => {
    const first = store.firstEventAt();
    return first === null ? null : dayOf(first);
  };

  function report(
    store: StatsStore,
    range: DayRange,
    workspaces: readonly StatsWorkspace[],
    activity?: StatsUnit
  ): StatsReport {
    const from = startOf(range.from);
    const events = [
      ...store.stateBefore(from),
      ...store.eventsBetween(from, startOf(addDays(range.to, 1))),
    ];
    return buildReport(
      { workspaces, events },
      range,
      Date.now(),
      activity === undefined ? {} : { activity }
    );
  }

  /** The days a `ch stats` call asks for. */
  function rangeOf(store: StatsStore, filter: StatsFilter, fallback: "today" | "30d"): DayRange {
    const { range, from, to } = filter;
    const today = dayOf(Date.now());
    if (from === undefined && to === undefined) {
      return presetRange(range ?? fallback, today, firstDay(store));
    }
    if (range !== undefined) {
      throw new ApiError("usage", "Give either a range or from/to, not both.");
    }
    for (const day of [from, to]) {
      if (day !== undefined && !isDay(day))
        throw new ApiError("usage", `There is no day "${day}".`);
    }
    const earliest = firstDay(store);
    const last = to ?? today;
    const first = from ?? (earliest !== null && earliest < last ? earliest : last);
    if (first > last) {
      throw new ApiError("usage", `The range ends (${last}) before it starts (${first}).`);
    }
    return clampRange({ from: first, to: last }, today, earliest);
  }

  /** The workspaces a `ch stats` call asks for, deleted ones and closed projects included. */
  function workspacesOf(store: StatsStore, filter: StatsFilter): readonly StatsWorkspace[] {
    const { project, workspace } = filter;
    let found = store.workspaces();
    if (project !== undefined) {
      found = found.filter(
        ({ projectName, projectRef }) =>
          projectName === project ||
          projectRef === project ||
          parseProjectRef(projectRef)?.identifier === project
      );
      if (found.length === 0) {
        throw new ApiError("not-found", `Nothing is recorded for a project "${project}".`);
      }
    }
    if (workspace !== undefined) {
      found = found.filter(
        ({ name, projectName, ref, instance }) =>
          name === workspace ||
          `${projectName}::${name}` === workspace ||
          ref === workspace ||
          instance === workspace
      );
      if (found.length === 0) {
        throw new ApiError("not-found", `Nothing is recorded for a workspace "${workspace}".`);
      }
    }
    return found;
  }

  const minutes = (time: number): number => Math.round(time / 60_000);
  const inMinutes = ({ active, agent, busy }: StatsTotals) => ({
    activeMinutes: minutes(active),
    agentMinutes: minutes(agent),
    agentBusyMinutes: minutes(busy),
  });

  const api: Stats = {
    summary(filter, by): StatsSummary {
      const store = openStore();
      const range = rangeOf(store, filter, DEFAULT_RANGE);
      const days = countDays(range.from, range.to);
      const unit = by ?? (activityUnit(days) === "hour" ? "hour" : barUnit(days));
      const result = report(store, range, workspacesOf(store, filter), unit);
      const { created, deleted, typicalLifetime, hibernated } = result.lifecycle;
      return {
        from: result.from,
        to: result.to,
        ...inMinutes(result.totals),
        created,
        deleted,
        typicalLifetimeMinutes: typicalLifetime === null ? null : minutes(typicalLifetime),
        hibernatedPercent: hibernated === null ? null : Math.round(hibernated * 100),
        by: unit,
        series: result.activity.buckets.map((bucket) => ({
          start:
            bucket.hour === undefined
              ? bucket.from
              : `${bucket.from}T${String(bucket.hour).padStart(2, "0")}:00`,
          ...inMinutes(bucket),
        })),
        projects: result.projects.map((project) => ({
          project: project.name,
          ...inMinutes(project),
          ref: project.ref,
        })),
        workspaces: result.projects.flatMap((project) =>
          project.workspaces.map((workspace) => ({
            project: project.name,
            workspace: workspace.name,
            ...inMinutes(workspace),
            deleted: workspace.deleted,
            instance: workspace.instance,
          }))
        ),
      };
    },

    events(filter): readonly StatsEventRow[] {
      const store = openStore();
      const range = rangeOf(store, filter, "today");
      const workspaces = new Map(workspacesOf(store, filter).map((ws) => [ws.instance, ws]));
      return store
        .eventsBetween(startOf(range.from), startOf(addDays(range.to, 1)))
        .flatMap((event) => {
          const workspace = workspaces.get(event.instance);
          if (workspace === undefined) return [];
          return [
            {
              time: localIso(event.time),
              type: event.type,
              project: workspace.projectName,
              workspace: workspace.name,
              instance: event.instance,
              estimated: event.estimated,
              agents: event.agents,
            },
          ];
        });
    },
  };

  // ---------------------------------------------------------------------------
  // Dialog
  // ---------------------------------------------------------------------------

  function dialogConfig(store: StatsStore, asked: StatsQuery): DialogConfig {
    const today = dayOf(Date.now());
    const earliest = firstDay(store);
    const range =
      asked.range === "custom"
        ? clampRange(asked, today, earliest)
        : presetRange(asked.range, today, earliest);
    const workspaces = store.workspaces();
    const projects = new Map(workspaces.map((ws) => [ws.projectRef as string, ws.projectName]));
    const project = projects.has(asked.project) ? asked.project : "";
    return {
      layout: "form",
      sections: [
        {
          type: "stats",
          id: SECTION_ID,
          closeId: ACTION_CLOSE,
          query: { range: asked.range, ...range, project },
          projects: [...projects]
            .map(([ref, name]) => ({ ref, name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
          earliest: earliest ?? today,
          today,
          report: report(
            store,
            range,
            workspaces.filter((ws) => project === "" || ws.projectRef === project)
          ),
        },
      ],
    };
  }

  /** What the dialog's controls ask for; null when it is not a range that exists. */
  function parseQuery(data: Readonly<Record<string, string>>): StatsQuery | null {
    const range = STATS_RANGES.find(
      (candidate): candidate is StatsRange => candidate === data.range
    );
    const { from = "", to = "", project = "" } = data;
    if (range === undefined) return null;
    if (range === "custom" && (!isDay(from) || !isDay(to) || from > to)) return null;
    return { range, from, to, project };
  }

  function openStats(): void {
    if (activeDialog !== null) return;
    if (running === null) {
      logger.warn("There are no statistics to show: the database is not open");
      return;
    }
    const { store } = running;
    let config: DialogConfig;
    try {
      config = dialogConfig(store, { range: DEFAULT_RANGE, from: "", to: "", project: "" });
    } catch (error) {
      logger.warn("Could not read the statistics", { error: getErrorMessage(error) });
      return;
    }
    const handle = deps.ui.dialog(config);
    activeDialog = handle;
    handle.onEvent((event) => {
      if (event.actionId === ACTION_CLOSE) handle.close();
    });
    handle.onChange((event) => {
      const query = parseQuery(event.data);
      if (query === null) return;
      try {
        handle.update(dialogConfig(store, query));
      } catch (error) {
        logger.warn("Could not read the statistics", { error: getErrorMessage(error) });
      }
    });
    void handle.closed.then(() => {
      activeDialog = null;
    });
  }

  return {
    api,
    openStats,
    noteAgentInput: () => running?.recorder.agentInput(),
    module: {
      name: "stats",
      events: defineEvents({
        [EVENT_APP_RESUMED]: {
          handler: async (): Promise<void> => record((r) => r.checkAlive()),
        },
        [EVENT_PROJECT_OPENED]: {
          handler: async (event): Promise<void> => {
            const { project } = event.payload;
            record((r) => {
              r.nameProject(project.ref, project.name);
              for (const workspace of project.workspaces) {
                r.discovered(workspace.ref, workspace.metadata[HIBERNATED_METADATA_KEY] === "true");
              }
            });
          },
        },
        [EVENT_WORKSPACE_CREATED]: {
          handler: async (event): Promise<void> => {
            const { workspaceRef, fresh } = event.payload;
            record((r) => (fresh ? r.created(workspaceRef) : r.discovered(workspaceRef, false)));
          },
        },
        [EVENT_WORKSPACE_DELETED]: {
          handler: async (event): Promise<void> => {
            const { workspaceRef, worktreeRemoved } = event.payload;
            record((r) => r.removed(workspaceRef, worktreeRemoved));
          },
        },
        [EVENT_WORKSPACE_HIBERNATED]: {
          handler: async (event): Promise<void> =>
            record((r) => r.hibernated(event.payload.workspaceRef)),
        },
        [EVENT_WORKSPACE_WOKEN]: {
          handler: async (event): Promise<void> =>
            record((r) => r.woken(event.payload.workspaceRef)),
        },
        [EVENT_WORKSPACE_SWITCHED]: {
          handler: async (event): Promise<void> =>
            record((r) => r.select(event.payload?.workspaceRef ?? null)),
        },
        [EVENT_AGENT_STATUS_UPDATED]: {
          handler: async (event): Promise<void> => {
            const { workspaceRef, status } = event.payload;
            record((r) => {
              if (status.status === "busy") r.setBusy(workspaceRef, status.workingAgents);
              else if (status.status === "mixed") r.setBusy(workspaceRef, undefined);
              else r.setIdle(workspaceRef);
            });
          },
        },
      }),
      hooks: defineHooks({
        [APP_START_OPERATION_ID]: {
          init: {
            requires: { "ui-ready": true },
            handler: async (): Promise<void> => start(),
          },
        },
        [APP_SHUTDOWN_OPERATION_ID]: {
          stop: { handler: async (): Promise<void> => stop() },
        },
      }),
    },
  };
}
