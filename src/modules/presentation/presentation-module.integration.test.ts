// @vitest-environment node
/**
 * Integration tests for PresentationModule (Phases A+B of the UI-state
 * architecture).
 *
 * Phase A (ui:event intake):
 * - zod validation, invalid events dropped with a warning
 * - log events routed to the LoggingService
 * - app:shutdown removes the ui:event listener
 *
 * Phase B (ui:state shadow snapshots):
 * - hand-written expected snapshots driven through domain events; the
 *   expectations deliberately do NOT share any translation code with the
 *   presenter, so a shared bug cannot hide in both.
 */

import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { createMockDispatcher } from "../../intents/lib/dispatcher.test-utils";
import { createMockConfig } from "../../boundaries/platform/config.test-utils";
import {
  AppShutdownOperation,
  INTENT_APP_SHUTDOWN,
  APP_SHUTDOWN_OPERATION_ID,
} from "../../intents/app-shutdown";
import type { AppShutdownIntent } from "../../intents/app-shutdown";
import type { IntentModule } from "../../intents/lib/module";
import type { DomainEvent } from "../../intents/lib/types";
import { createMockLogging } from "../../boundaries/platform/logging";
import { createMockViewManager } from "../../boundaries/shell/view-manager.test-utils";
import { createMockAccessor } from "../../boundaries/platform/config.test-utils";
import type { StateService } from "../../boundaries/platform/state-service";
import type { PersistedAccessor } from "../../boundaries/platform/store-definition";
import type { PathProvider } from "../../boundaries/platform/path-provider";
import { Path } from "../../utils/path/path";
import { descriptionOf } from "../../utils/workspace-conversion";
import type { ProcessTotals } from "../../api/entries/deps";
import type { CodeHydraTotals } from "../process-monitor/attribution";
import type { ProcessTrees } from "../process-monitor/process-monitor-module";
import type { WorkspaceRef } from "../../intents/contract";
import { ApiIpcChannels } from "../../shared/ipc";
import type { UiProjectRow, UiState, UiWorkspaceRow } from "../../shared/ui-state";
import type {
  Project,
  ProjectId,
  Workspace,
  WorkspaceName,
  WorkspaceLocator,
} from "../../shared/api/types";
import { EVENT_APP_STARTED } from "../../intents/app-ready";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import type { ShowUIHookResult } from "../../intents/app-start";
import { SETUP_OPERATION_ID, EVENT_SETUP_PROGRESS, EVENT_SETUP_ERROR } from "../../intents/setup";
import type { AgentSelectionHookContext } from "../../intents/app-start";
import type { HookOutput } from "../../intents/lib/operation";
import {
  EVENT_PROJECT_OPENED,
  EVENT_PROJECT_OPEN_FAILED,
  INTENT_OPEN_PROJECT,
} from "../../intents/open-project";
import { EVENT_WORKSPACE_WAKE_FAILED, INTENT_WAKE_WORKSPACE } from "../../intents/wake-workspace";
import { EVENT_PROJECT_CLOSED, CLOSE_PROJECT_OPERATION_ID } from "../../intents/close-project";
import type { CloseConfirmHookResult } from "../../intents/close-project";
import {
  EVENT_WORKSPACE_CREATED,
  EVENT_WORKSPACE_LOADING,
  EVENT_WORKSPACE_PREPARED,
  EVENT_WORKSPACE_CREATE_FAILED,
  INTENT_OPEN_WORKSPACE,
  type OpenWorkspacePayload,
  type WorkspaceOpenSource,
} from "../../intents/open-workspace";
import type { Intent } from "../../intents/lib/types";
import {
  DELETE_WORKSPACE_OPERATION_ID,
  EVENT_WORKSPACE_DELETED,
  EVENT_WORKSPACE_DELETION_PROGRESS,
  INTENT_DELETE_WORKSPACE,
} from "../../intents/delete-workspace";
import { ANY_VALUE } from "../../intents/lib/operation";
import type { Operation, OperationSchemas } from "../../intents/lib/operation";
import type { DispatchOrigin, InterceptContext } from "../../intents/lib/dispatcher";
import {
  EVENT_WORKSPACE_SWITCHED,
  INTENT_SWITCH_WORKSPACE,
  SWITCH_WORKSPACE_OPERATION_ID,
} from "../../intents/switch-workspace";
import { z } from "zod/v4";
import {
  GET_ACTIVE_WORKSPACE_OPERATION_ID,
  GetActiveWorkspaceOperation,
  INTENT_GET_ACTIVE_WORKSPACE,
} from "../../intents/get-active-workspace";
import {
  HIBERNATE_WORKSPACE_OPERATION_ID,
  type HibernatePipelineHookInput,
} from "../../intents/hibernate-workspace";
import { EVENT_AGENT_STATUS_UPDATED } from "../../intents/update-agent-status";
import { EVENT_METADATA_CHANGED } from "../../intents/set-metadata";
import { EVENT_SHORTCUT_ACTIVE_CHANGED } from "../../intents/set-shortcut-active";
import { EVENT_SHORTCUT_KEY_PRESSED } from "../../intents/shortcut-key";
import { createPresentationModule, type UiPresenter } from "./presentation-module";
import {
  INTENT_SHOW_NOTIFICATION,
  SHOW_NOTIFICATION_OPERATION_ID,
  type ShowNotificationPayload,
  type ShowNotificationResult,
} from "../../intents/show-notification";
import { projPath, wsPath, testPath, workspaceRefIn } from "../../shared/test-fixtures";
import { makeProjectRef, makeWorkspaceRef } from "../../utils/ref";
import { gitProjectRef } from "../git/ref";
import type { ProjectPath, ProjectRef } from "../../intents/contract";

// =============================================================================
// Test setup helpers
// =============================================================================

const PROJECT_ID = "alpha-12345678" as ProjectId;
const PROJECT_PATH = projPath("/projects/alpha");
const PROJECT_REF = gitProjectRef(PROJECT_PATH);
/** A row's snapshot key: its workspace ref. */
const keyOf = (name: string): string => makeWorkspaceRef(PROJECT_REF, name);
// Local copies of the sidebar-width default/floor (the source constants are no
// longer exported; the tests only need values that match main.ts's inlined
// 288, which is stable).
const SIDEBAR_DEFAULT_WIDTH = 288;
const SIDEBAR_MIN_WIDTH = 288;

function createDeps() {
  // Typed sendToUI spy for snapshot assertions; the rest of the view-manager
  // mock provides onFromUI + __emitFromUI for driving inbound ui:events.
  const sendToUI = vi.fn<(channel: string, ...args: unknown[]) => void>();
  const viewManager = createMockViewManager({ overrides: { sendToUI } });
  const projectColors = new Map<ProjectRef, number>();
  return {
    loggingService: createMockLogging(),
    viewManager,
    /** Typed handle to the push spy (deps.viewManager.sendToUI loses the Mock type). */
    sendToUI,
    windowManager: {
      getTheme: vi.fn(() => "dark" as const),
      onThemeChange: vi.fn<(callback: (theme: "dark" | "light") => void) => () => void>(() =>
        vi.fn()
      ),
      ...createFakeWindowFocus(),
    },
    fileSystem: {
      readFileBuffer: vi.fn<() => Promise<Buffer>>(() =>
        Promise.reject(new Error("no screenshot"))
      ),
    },
    pathProvider: {
      dataPath: (subpath: string) => new Path(`/data/${subpath}`),
    } as unknown as PathProvider,
    dispatcher: createMockDispatcher(),
    sidebarWidthConfig: createMockAccessor<number>("sidebar.width", SIDEBAR_DEFAULT_WIDTH),
    useAgentTitle: createMockAccessor<boolean>("agent.use-title", true),
    installGlobalCli: createMockAccessor<boolean>("cli.install-global", false),
    configService: createMockConfig(),
    stateService: createMockStateService(),
    /** Badge colors by project ref, as the local-project module would hand them out. */
    projectColors,
    projectColor: (projectRef: ProjectRef) => projectColors.get(projectRef),
    /** Permanent projects (a Scratch-like type), by ref; a test adds them. */
    permanentProjects: new Set<ProjectRef>(),
    isPermanentProject(projectRef: ProjectRef): boolean {
      return this.permanentProjects.has(projectRef);
    },
    processMonitor: createFakeProcessMonitor(),
    onOpenSettings: vi.fn<() => void>(),
    onOpenHelp: vi.fn<() => void>(),
    onOpenStats: vi.fn<() => void>(),
    onOpenNewWorkspace: vi.fn<(projectRef: ProjectRef | null, deselecting: boolean) => void>(),
    /** Whether the New workspace form holds input; a test sets it. */
    formEdited: false,
    creationFormEdited(): boolean {
      return this.formEdited;
    },
  };
}

/** The window's OS focus as the presenter sees it: focused until a test calls `setFocused`. */
function createFakeWindowFocus() {
  let focused = true;
  const listeners = new Set<(focused: boolean) => void>();
  return {
    isFocused: (): boolean => focused,
    onFocusChange(listener: (focused: boolean) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setFocused(next: boolean) {
      focused = next;
      for (const listener of listeners) listener(next);
    },
  };
}

/**
 * The process monitor as the presenter sees it: totals a test sets with
 * `publish` (which notifies like a finished scan), and whether it was told to
 * watch.
 */
function createFakeProcessMonitor() {
  let summaries = new Map<WorkspaceRef, ProcessTotals>();
  let totals: CodeHydraTotals | null = null;
  let trees: ProcessTrees | null = null;
  const listeners = new Set<() => void>();
  return {
    watching: false,
    summaries: (): ReadonlyMap<WorkspaceRef, ProcessTotals> => summaries,
    totals: (): CodeHydraTotals | null => totals,
    trees: (): ProcessTrees | null => trees,
    killProcess: vi.fn<(pid: number, startedAt: string | null) => Promise<boolean>>(() =>
      Promise.resolve(true)
    ),
    onSummaries(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setWatching(watching: boolean) {
      this.watching = watching;
    },
    publish(
      next: Record<string, ProcessTotals>,
      nextTotals: CodeHydraTotals | null = null,
      nextTrees: ProcessTrees | null = null
    ) {
      summaries = new Map(Object.entries(next) as [WorkspaceRef, ProcessTotals][]);
      totals = nextTotals;
      trees = nextTrees;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * Minimal StateService mock: register() returns a stateful, store-backed
 * accessor (mirrors createMockConfig for state.json). The presenter registers
 * `sidebar.collapsed-projects` here; tests flip it via the toggle ui:event and
 * read it back through the accessor. A value set before registering stands for
 * what state.json held, and is validated as loading it would be.
 */
function createMockStateService(): Pick<StateService, "register"> & {
  readonly values: ReadonlyMap<string, unknown>;
} {
  const store = new Map<string, unknown>();
  const register = (<T>(
    key: string,
    definition: { default: T; validate?: (value: unknown) => T | undefined }
  ): PersistedAccessor<T> => {
    if (!store.has(key)) store.set(key, definition.default);
    else if (definition.validate) {
      store.set(key, definition.validate(store.get(key)) ?? definition.default);
    }
    return {
      name: key,
      default: definition.default,
      get: () => store.get(key) as T,
      set: async (value: T) => {
        store.set(key, value);
      },
      reset: async () => {
        store.set(key, definition.default);
      },
      isDefault: () => store.get(key) === definition.default,
    };
  }) as unknown as StateService["register"];
  return { register, values: store };
}
type Deps = ReturnType<typeof createDeps>;

/** An interceptor's context for a dispatch no entry point named. */
const NO_ORIGIN: InterceptContext = { origin: undefined };

/** The persisted `sidebar.collapsed-projects` value. */
function stateValue(deps: Deps): unknown {
  return deps.stateService.values.get("sidebar.collapsed-projects");
}

/** Drive an inbound ui:event into the presenter (via the view-manager mock). */
function emitUiEvent(deps: Deps, event: unknown): void {
  deps.viewManager.__emitFromUI(ApiIpcChannels.UI_EVENT, event);
}

async function emit(module: IntentModule, type: string, payload: unknown): Promise<void> {
  const declaration = module.events?.[type];
  if (!declaration) throw new Error(`No handler for event ${type}`);
  await declaration.handler({ type, payload } as DomainEvent);
}

/** Run the presenter's notification:show hook, as the operation would. */
async function showNotification(
  module: IntentModule,
  payload: ShowNotificationPayload
): Promise<ShowNotificationResult> {
  const output = (await module.hooks![SHOW_NOTIFICATION_OPERATION_ID]!.show!.handler({
    intent: { type: INTENT_SHOW_NOTIFICATION, payload },
  } as never)) as { result: { result: ShowNotificationResult } };
  return output.result.result;
}

/** Flush the microtask coalescer (one macrotask is enough). */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function snapshots(deps: Deps): UiState[] {
  return deps.sendToUI.mock.calls
    .filter(([channel]) => channel === ApiIpcChannels.UI_STATE)
    .map(([, snapshot]) => snapshot as UiState);
}

function lastSnapshot(deps: Deps): UiState {
  const all = snapshots(deps);
  expect(all.length).toBeGreaterThan(0);
  return all[all.length - 1]!;
}

// The startup surfaces + mid-session loading are one reconciled modal "system
// dialog" now. These build the exact expected UiDialog entries (the first
// dialog minted gets id "dlg-1").
const STARTING_SPINNER = {
  type: "progress",
  style: "spinner",
  items: [{ id: "status", label: "CodeHydra is starting…", status: "running" }],
};
const LOADING_SPINNER = {
  type: "progress",
  style: "spinner",
  items: [{ id: "status", label: "Loading workspace...", status: "running" }],
};
function systemDialog(sections: unknown[], id = "dlg-1"): unknown {
  return { id, kind: "modal", config: { sections } };
}
/** The single open system dialog in the latest snapshot (asserts exactly one). */
function currentSystemDialog(deps: Deps): {
  id: string;
  kind: string;
  config: { sections: unknown[] };
} {
  const dialogs = lastSnapshot(deps).dialogs;
  expect(dialogs).toHaveLength(1);
  return dialogs[0]! as unknown as {
    id: string;
    kind: string;
    config: { sections: unknown[] };
  };
}

function makeWorkspace(
  name: string,
  options?: { url?: string; metadata?: Record<string, string> }
): Workspace {
  return {
    ref: workspaceRefIn(PROJECT_PATH, name),
    projectId: PROJECT_ID,
    name: name as WorkspaceName,
    subtitle: name,
    metadata: options?.metadata ?? {},
    path: wsPath(`${PROJECT_PATH}/.worktrees/${name}`),
    ...(options?.url !== undefined && { url: options.url }),
  };
}

function makeProject(workspaces: Workspace[], options?: { remoteUrl?: string }): Project {
  return {
    ref: gitProjectRef(PROJECT_PATH, options?.remoteUrl),
    id: PROJECT_ID,
    name: "alpha",
    path: PROJECT_PATH,
    workspaces,
    ...(options?.remoteUrl !== undefined && { remoteUrl: options.remoteUrl }),
  };
}

/** Mark the renderer connected (opens the snapshot stream) via ui-connected. */
function connect(deps: Deps): void {
  emitUiEvent(deps, { kind: "ui-connected" });
}

/**
 * Bring the module to the steady state: renderer connected + app:started
 * (startup phase left, normal main logic owns the view). Most snapshot tests
 * assert the post-startup view.
 */
async function startModule(deps: Deps): Promise<UiPresenter> {
  const module = createPresentationModule(deps);
  connect(deps);
  // Production ordering: the app:start `init` hook seeds + tracks theme before
  // app:started. Run it so the steady state mirrors that (theme subscription
  // registered, startup snapshots carry the real theme).
  await module.hooks![APP_START_OPERATION_ID]!.init!.handler({} as never);
  await emit(module, EVENT_APP_STARTED, {});
  await flush();
  return module;
}

/**
 * Open a project the way project:open does: announce it (every awake row
 * loading), then report each awake workspace opened.
 */
async function openProject(module: IntentModule, project: Project): Promise<void> {
  await emit(module, EVENT_PROJECT_OPENED, { project });
  for (const workspace of project.workspaces) {
    if (workspace.metadata["hibernated"] === "true") continue;
    await emit(module, EVENT_WORKSPACE_CREATED, {
      projectId: project.id,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      projectRef: project.ref,
      ...descriptionOf(workspace),
      metadata: workspace.metadata,
      workspaceUrl: workspace.url,
      stealFocus: false,
      fresh: false,
      source: "open-project",
    });
  }
}

function switchedPayload(workspace: Workspace): unknown {
  return {
    projectId: PROJECT_ID,
    projectName: "alpha",
    projectRef: PROJECT_REF,
    workspaceName: workspace.name,
    workspaceRef: workspace.ref,
    metadata: workspace.metadata,
  };
}

const BETA_ID = "beta-87654321" as ProjectId;

/** Open a second project "beta" with a single workspace "b". */
async function openBeta(
  module: IntentModule,
  options: { hibernated: boolean; startupPath?: ProjectPath }
): Promise<void> {
  const betaRef = gitProjectRef(projPath("/projects/beta"));
  await emit(module, EVENT_PROJECT_OPENED, {
    ...(options.startupPath !== undefined && { path: options.startupPath }),
    project: {
      ref: betaRef,
      id: BETA_ID,
      name: "beta",
      path: testPath("/projects/beta").toNative(),
      workspaces: [
        {
          ref: makeWorkspaceRef(betaRef, "b"),
          projectId: BETA_ID,
          name: "b" as WorkspaceName,
          branch: "b",
          metadata: options.hibernated ? { hibernated: "true" } : {},
          path: wsPath("/projects/beta/.worktrees/b"),
        },
      ],
    },
  });
}

// =============================================================================
// Phase A - ui:event intake
// =============================================================================

describe("PresentationModule - ui:event intake", () => {
  it("subscribes to the ui:event channel (ui-connected opens the stream)", () => {
    const deps = createDeps();
    createPresentationModule(deps);

    // The presenter is listening: a ui-connected event opens the snapshot
    // stream and flushes the genesis snapshot.
    emitUiEvent(deps, { kind: "ui-connected" });
    expect(snapshots(deps).length).toBeGreaterThan(0);
  });

  it("drops events with an unknown kind and warns", () => {
    const deps = createDeps();
    createPresentationModule(deps);

    emitUiEvent(deps, { kind: "not-a-real-event" });
    // panel-visibility left the schema with the read cutover (the creation
    // panel is derived state); a stale emitter is dropped like any unknown.
    emitUiEvent(deps, { kind: "panel-visibility", open: true });

    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledTimes(2);
    expect(logger?.debug).not.toHaveBeenCalled();
  });

  it("drops events with invalid payload fields and warns", () => {
    const deps = createDeps();
    createPresentationModule(deps);

    emitUiEvent(deps, { kind: "log", level: "shout", logger: "ui" });
    emitUiEvent(deps, { kind: "hover", region: "main" });
    emitUiEvent(deps, "not an object");

    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledTimes(3);
    expect(logger?.debug).not.toHaveBeenCalled();
  });
});

// =============================================================================
// Phase A - log routing
// =============================================================================

describe("PresentationModule - log routing", () => {
  it("delegates log events to the correct logger method", () => {
    const deps = createDeps();
    createPresentationModule(deps);

    emitUiEvent(deps, {
      kind: "log",
      level: "info",
      logger: "ui",
      message: "test message",
      context: { key: "value" },
    });

    expect(deps.loggingService.createLogger).toHaveBeenCalledWith("ui");
    const logger = deps.loggingService.getLogger("ui");
    expect(logger?.info).toHaveBeenCalledWith("test message", { key: "value" });
  });

  it("falls back to 'ui' logger for invalid logger names", () => {
    const deps = createDeps();
    createPresentationModule(deps);

    emitUiEvent(deps, {
      kind: "log",
      level: "warn",
      logger: "invalid-name",
      message: "fallback test",
    });

    const logger = deps.loggingService.getLogger("ui");
    expect(logger?.warn).toHaveBeenCalledWith("fallback test", undefined);
  });

  it("accepts 'api' as a valid renderer logger name", () => {
    const deps = createDeps();
    createPresentationModule(deps);

    emitUiEvent(deps, {
      kind: "log",
      level: "debug",
      logger: "api",
      message: "api log",
    });

    expect(deps.loggingService.createLogger).toHaveBeenCalledWith("api");
  });

  it("swallows errors from the logging service", () => {
    const deps = createDeps();
    createPresentationModule(deps);
    deps.loggingService.createLogger = vi.fn(() => {
      throw new Error("logging broke");
    });

    expect(() => {
      emitUiEvent(deps, {
        kind: "log",
        level: "error",
        logger: "ui",
        message: "should not crash",
      });
    }).not.toThrow();
  });
});

// =============================================================================
// Phase B - ui:state snapshots
// =============================================================================

describe("PresentationModule - ui:state snapshots", () => {
  it("does not push before ui-connected", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);

    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });
    await flush();

    expect(snapshots(deps)).toHaveLength(0);
  });

  it("pushes the boot-splash snapshot immediately on ui-connected", async () => {
    const deps = createDeps();
    createPresentationModule(deps);

    connect(deps);

    // The genesis "starting" splash is flushed synchronously on connect: a
    // blank `main: starting` base with the boot-splash system dialog on top.
    expect(snapshots(deps)).toEqual([
      {
        sidebar: {
          projects: [],
          width: SIDEBAR_DEFAULT_WIDTH,
          mode: "overlay",
          find: null,
          processSummary: "off",
          processLevel: "total",
          processTreeHeight: 0.25,
        },
        frames: {},
        main: { kind: "starting" },
        theme: "dark",
        silent: false,
        mode: "dialog",
        capturing: false,
        dialogs: [systemDialog([STARTING_SPINNER])],
        notifications: [],
      },
    ]);
    // The push is logged at two fidelities (see "push logging" below): the
    // bounded projection at debug, the verbatim snapshot at silly.
    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.silly).toHaveBeenCalledWith("ui:state push", {
      snapshot: JSON.stringify(snapshots(deps)[0]),
    });
    expect(logger?.debug).toHaveBeenCalledWith("ui:state push", {
      state: expect.stringContaining('"main":{"kind":"starting"}') as string,
    });
  });

  it("pushes the ground-state snapshot (creation panel) once startup completes", async () => {
    const deps = createDeps();
    await startModule(deps);

    expect(lastSnapshot(deps)).toEqual({
      sidebar: {
        projects: [],
        width: SIDEBAR_DEFAULT_WIDTH,
        mode: "overlay",
        find: null,
        processSummary: "off",
        processLevel: "total",
        processTreeHeight: 0.25,
      },
      frames: {},
      main: { kind: "creation" },
      theme: "dark",
      silent: false,
      mode: "hover",
      capturing: false,
      dialogs: [],
      notifications: [],
    });
  });

  it("ships the `silent` config in every ui:state push", async () => {
    const deps = createDeps();
    deps.configService = createMockConfig({ defaults: { silent: true } });
    await startModule(deps);

    expect(lastSnapshot(deps)?.silent).toBe(true);
  });

  it("includes pre-start events in the first post-startup snapshot (witnesses genesis)", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    await openProject(module, makeProject([workspace]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));

    connect(deps);
    await emit(module, EVENT_APP_STARTED, {});
    await flush();

    expect(lastSnapshot(deps)).toEqual({
      sidebar: {
        projects: [
          {
            id: PROJECT_ID,
            name: "alpha",
            title: PROJECT_PATH,
            remote: false,
            colorIndex: 0,
            workspaces: [
              {
                key: keyOf("main"),
                name: "main",
                subtitle: "main",
                status: "ready",
                hibernated: false,
                agent: { type: "none" },
                fresh: false,
                tags: [],
                active: true,
              },
            ],
            collapsed: false,
            hibernatedView: "hidden",
          },
        ],
        width: SIDEBAR_DEFAULT_WIDTH,
        mode: "overlay",
        find: null,
        processSummary: "off",
        processLevel: "total",
        processTreeHeight: 0.25,
      },
      frames: { [keyOf("main")]: "http://127.0.0.1:1/main" },
      main: { kind: "workspace", frameKey: keyOf("main") },
      theme: "dark",
      silent: false,
      mode: "workspace",
      capturing: false,
      dialogs: [],
      notifications: [],
    });
  });

  it("shows the subtitle and icon its type gives a row, and the newer one after a reopen", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = {
      ...makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" }),
      subtitleIcon: "branch" as const,
    };
    await openProject(module, makeProject([workspace]));
    await flush();

    const rowOf = (): UiWorkspaceRow => lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    expect(rowOf()).toMatchObject({ name: "feat", subtitle: "feat", subtitleIcon: "branch" });

    // Reopened on another branch, with no icon this time: the row follows.
    await emit(module, EVENT_WORKSPACE_CREATED, {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
      subtitle: "elsewhere",
      metadata: {},
      workspaceUrl: "http://127.0.0.1:1/feat",
      fresh: false,
    });
    await flush();

    expect(rowOf().subtitle).toBe("elsewhere");
    expect(rowOf()).not.toHaveProperty("subtitleIcon");
  });

  it("sorts projects and workspaces in AaBbCc display order", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    const project: Project = {
      ref: gitProjectRef(PROJECT_PATH),
      id: PROJECT_ID,
      name: "alpha",
      path: PROJECT_PATH,
      workspaces: [makeWorkspace("beta"), makeWorkspace("Alpha"), makeWorkspace("apple")],
    };
    await emit(module, EVENT_PROJECT_OPENED, { project });
    await flush();

    const names = lastSnapshot(deps).sidebar.projects[0]!.workspaces.map((w) => w.name);
    expect(names).toEqual(["Alpha", "apple", "beta"]);
  });

  it("uses the remote URL as project title for cloned projects", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    await emit(module, EVENT_PROJECT_OPENED, {
      project: makeProject([], { remoteUrl: "https://github.com/x/alpha.git" }),
    });
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.title).toBe("https://github.com/x/alpha.git");
  });

  it("coalesces multiple synchronous mutations into one push", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const before = snapshots(deps).length;

    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    // Fire both without yielding between them. (Not workspace:switched: that
    // asks the lifecycle module first, so it lands a tick later.)
    void emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    void emit(module, EVENT_METADATA_CHANGED, {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      key: "tags.x",
      value: "{}",
    });
    await flush();

    expect(snapshots(deps).length).toBe(before + 1);
  });

  it("shows the creation panel whenever no workspace is active (ground state)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });
    await flush();

    // A project is open but nothing is active: the panel is the main view.
    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
  });

  it("workspace:loading inserts a creating placeholder and activates it (leaving the panel)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
      base: "main",
    });
    await flush();

    const snapshot = lastSnapshot(deps);
    expect(snapshot.sidebar.projects[0]!.workspaces).toEqual([
      {
        key: keyOf("feat"),
        name: "feat",
        status: "creating",
        hibernated: false,
        agent: { type: "none" },
        fresh: false,
        tags: [],
        active: true,
      },
    ]);
    // No runtime yet: the placeholder has no frame, so main points at the
    // creating workspace (blank behind the dialog) and the mid-session loading
    // system dialog covers it.
    expect(snapshot.frames).toEqual({});
    expect(snapshot.main).toEqual({ kind: "workspace", frameKey: keyOf("feat") });
    // Mid-session loading is a "panel" (no blur/dim over the live sidebar), not a
    // blocking modal — rendered below the sidebar by PanelView, like the deletion
    // panel. A panel does not count as a modal, so the mode is not "dialog".
    expect(currentSystemDialog(deps).kind).toBe("panel");
    expect(currentSystemDialog(deps).config.sections).toEqual([LOADING_SPINNER]);
    expect(snapshot.mode).not.toBe("dialog");
  });

  it("workspace:created swaps the creating placeholder in place (same key)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });

    await emit(module, EVENT_WORKSPACE_CREATED, {
      projectId: PROJECT_ID,
      workspaceName: "feat" as WorkspaceName,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "feat"),
      projectRef: PROJECT_REF,
      branch: "feat",
      metadata: { base: "main" },
      workspaceUrl: "http://127.0.0.1:1/feat",
      fresh: true,
    });
    await flush();

    const snapshot = lastSnapshot(deps);
    expect(snapshot.sidebar.projects[0]!.workspaces).toEqual([
      {
        key: keyOf("feat"),
        name: "feat",
        status: "ready",
        hibernated: false,
        agent: { type: "none" },
        fresh: false,
        tags: [],
        active: true,
      },
    ]);
    expect(snapshot.frames).toEqual({ [keyOf("feat")]: "http://127.0.0.1:1/feat" });
    expect(snapshot.main).toEqual({ kind: "workspace", frameKey: keyOf("feat") });
  });

  it("leads with a permanent project, which has no close button", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const scratchRef = makeProjectRef("scratch", "scratch");
    deps.permanentProjects.add(scratchRef);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });
    await emit(module, EVENT_PROJECT_OPENED, {
      project: {
        ref: scratchRef,
        id: "scratch-12345678" as ProjectId,
        name: "Scratch",
        path: projPath("/root/Scratch"),
        workspaces: [
          {
            ref: makeWorkspaceRef(scratchRef, "amber-fox"),
            projectId: "scratch-12345678" as ProjectId,
            name: "amber-fox" as WorkspaceName,
            metadata: {},
            path: wsPath("/root/Scratch/amber-fox"),
          },
        ],
      },
    });
    await flush();

    const projects = lastSnapshot(deps).sidebar.projects;
    expect(projects.map((p) => [p.name, p.permanent])).toEqual([
      ["Scratch", true],
      ["alpha", undefined],
    ]);
  });

  it("mounts a hidden workspace's frame with no row, then gives it a row once shown", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    await emit(module, EVENT_WORKSPACE_PREPARED, {
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "warm"),
      projectRef: PROJECT_REF,
      workspaceUrl: "http://127.0.0.1:1/warm",
    });
    await flush();

    let snapshot = lastSnapshot(deps);
    expect(snapshot.sidebar.projects[0]!.workspaces).toEqual([]);
    expect(snapshot.frames).toEqual({ [keyOf("warm")]: "http://127.0.0.1:1/warm" });

    await emit(module, EVENT_WORKSPACE_LOADING, { workspaceName: "warm", projectRef: PROJECT_REF });
    await emit(module, EVENT_WORKSPACE_CREATED, {
      projectId: PROJECT_ID,
      workspaceName: "warm" as WorkspaceName,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "warm"),
      projectRef: PROJECT_REF,
      metadata: {},
      workspaceUrl: "http://127.0.0.1:1/warm",
      fresh: true,
    });
    await flush();

    snapshot = lastSnapshot(deps);
    expect(snapshot.sidebar.projects[0]!.workspaces.map((ws) => ws.key)).toEqual([keyOf("warm")]);
    expect(snapshot.frames).toEqual({ [keyOf("warm")]: "http://127.0.0.1:1/warm" });
    expect(snapshot.main).toEqual({ kind: "workspace", frameKey: keyOf("warm") });
  });

  it("drops a hidden workspace's frame when it is deleted", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_PREPARED, {
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "warm"),
      projectRef: PROJECT_REF,
      workspaceUrl: "http://127.0.0.1:1/warm",
    });

    await emit(module, EVENT_WORKSPACE_DELETED, {
      projectId: PROJECT_ID,
      workspaceName: "warm" as WorkspaceName,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "warm"),
      projectRef: PROJECT_REF,
      workspacePath: "/w/warm",
    });
    await flush();

    expect(lastSnapshot(deps).frames).toEqual({});
  });

  it("a background workspace:loading shows the placeholder without taking the view", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const existing = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await openProject(module, makeProject([existing]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(existing));

    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "agent-made",
      projectRef: PROJECT_REF,
      stealFocus: false,
    });
    await flush();

    const snapshot = lastSnapshot(deps);
    // The row appears the moment the creation starts — visibility and focus are
    // separate decisions — but the user stays where they were.
    expect(
      snapshot.sidebar.projects[0]!.workspaces.map((w) => [w.name, w.status, w.active])
    ).toEqual([
      ["agent-made", "creating", false],
      ["feat", "ready", true],
    ]);
    expect(snapshot.main).toEqual({ kind: "workspace", frameKey: keyOf("feat") });
  });

  it("a creating placeholder survives switching away from it", async () => {
    // The disappear/reappear regression: walking away from an in-flight
    // creation used to evict its row, which then popped back on
    // workspace:created.
    const deps = createDeps();
    const module = await startModule(deps);
    const existing = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await openProject(module, makeProject([existing]));
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "deps",
      projectRef: PROJECT_REF,
    });

    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(existing));
    await flush();

    const snapshot = lastSnapshot(deps);
    expect(
      snapshot.sidebar.projects[0]!.workspaces.map((w) => [w.name, w.status, w.active])
    ).toEqual([
      ["deps", "creating", false],
      ["feat", "ready", true],
    ]);
  });

  it("workspace:created does not pull the view back after the user moved on", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const existing = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await openProject(module, makeProject([existing]));
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "deps",
      projectRef: PROJECT_REF,
    });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(existing));

    await emit(module, EVENT_WORKSPACE_CREATED, {
      projectId: PROJECT_ID,
      workspaceName: "deps" as WorkspaceName,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "deps"),
      projectRef: PROJECT_REF,
      branch: "deps",
      metadata: {},
      workspaceUrl: "http://127.0.0.1:1/deps",
      fresh: true,
    });
    await flush();

    const snapshot = lastSnapshot(deps);
    expect(
      snapshot.sidebar.projects[0]!.workspaces.map((w) => [w.name, w.status, w.active])
    ).toEqual([
      ["deps", "ready", false],
      ["feat", "ready", true],
    ]);
    expect(snapshot.main).toEqual({ kind: "workspace", frameKey: keyOf("feat") });
  });

  it("workspace:loading is name-guarded against existing workspaces", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("Feat")]) });

    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces).toHaveLength(1);
  });

  it("workspace:create-failed rolls back the placeholder and clears active", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });

    await emit(module, EVENT_WORKSPACE_CREATE_FAILED, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
      error: "boom",
    });
    await flush();

    const snapshot = lastSnapshot(deps);
    expect(snapshot.sidebar.projects[0]!.workspaces).toEqual([]);
    expect(snapshot.main).toEqual({ kind: "creation" });
  });

  it("deletion progress drives deleting / delete-failed / removal", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    const progressBase = {
      workspaceRef: workspace.ref,
      workspaceName: workspace.name,
      projectId: PROJECT_ID,
      options: { keepBranch: false },
      operations: [],
    };

    await emit(module, EVENT_WORKSPACE_DELETION_PROGRESS, {
      ...progressBase,
      completed: false,
      hasErrors: false,
    });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.status).toBe("deleting");

    await emit(module, EVENT_WORKSPACE_DELETION_PROGRESS, {
      ...progressBase,
      completed: true,
      hasErrors: true,
    });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.status).toBe("delete-failed");

    await emit(module, EVENT_WORKSPACE_DELETED, {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
    });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces).toEqual([]);
  });

  it("keeps the IDE frame mounted until the agent has been stopped", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();

    const frameKey = keyOf("feat");
    expect(lastSnapshot(deps).frames).toEqual({ [frameKey]: "http://127.0.0.1:1/feat" });

    const progressBase = {
      workspaceRef: workspace.ref,
      workspaceName: workspace.name,
      projectId: PROJECT_ID,
      options: { keepBranch: false },
      operations: [],
    };

    // The pipeline emits its first progress event BEFORE the shutdown hook
    // point runs. Unmounting here drops the iframe, which disconnects the IDE
    // client and disposes the extension host — out from under the graceful
    // agent exit still travelling over it. The agent then survives as an orphan
    // holding the worktree, and removal fails. So the frame must stay.
    await emit(module, EVENT_WORKSPACE_DELETION_PROGRESS, {
      ...progressBase,
      completed: false,
      hasErrors: false,
    });
    await flush();
    expect(lastSnapshot(deps).frames).toEqual({ [frameKey]: "http://127.0.0.1:1/feat" });

    // Only once the delete "shutdown" hook point has run — which the dispatcher
    // defers until "agent-stopped" is provided — is the frame released.
    await module.hooks![DELETE_WORKSPACE_OPERATION_ID]!["shutdown"]!.handler({
      intent: {
        type: INTENT_DELETE_WORKSPACE,
        payload: {
          workspaceRef: workspace.ref,
          options: { keepBranch: false },
          force: false,
          removeWorktree: true,
        },
      },
      projectRef: PROJECT_REF,
      workspaceRef: workspace.ref,
      workspaceName: workspace.name,
      active: false,
    } as never);
    await flush();
    expect(lastSnapshot(deps).frames).toEqual({});

    // And it stays released after a failure, where workspace:deleted never
    // arrives. The deletion panel covers the workspace area in its place.
    await emit(module, EVENT_WORKSPACE_DELETION_PROGRESS, {
      ...progressBase,
      completed: true,
      hasErrors: true,
    });
    await flush();
    expect(lastSnapshot(deps).frames).toEqual({});
  });

  it("gates the frame release on the agent-stopped capability", () => {
    const module = createPresentationModule(createDeps());
    const handler = module.hooks![DELETE_WORKSPACE_OPERATION_ID]!["shutdown"]!;

    // Without this the handler runs in the first wave, i.e. before the agent has
    // been asked to exit — which is the bug this whole hook exists to prevent.
    expect(handler.requires).toEqual({ "agent-stopped": ANY_VALUE });
  });

  it("is the single source of deletion progress: full via accessor, render-ready on the row", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    const ref = workspace.ref;

    expect(module.deletionProgress(ref)).toBeUndefined();

    await emit(module, EVENT_WORKSPACE_DELETION_PROGRESS, {
      workspaceRef: ref,
      workspaceName: workspace.name,
      projectId: PROJECT_ID,
      options: { keepBranch: true },
      operations: [{ id: "cleanup", label: "Removing", status: "error", error: "EBUSY" }],
      completed: true,
      hasErrors: true,
      blockingProcesses: [
        {
          pid: 4242,
          name: "node",
          commandLine: "node x",
          files: "/w/a",
          cwd: testPath("/w").toNative(),
        },
      ],
    });
    await flush();

    // Accessor exposes the FULL domain progress (pids, options) for the modal.
    const full = module.deletionProgress(ref);
    expect(full?.options).toEqual({ keepBranch: true });
    expect(full?.blockingProcesses?.[0]?.pid).toBe(4242);

    // The row carries only the render-ready view (no pids / options / paths).
    const row = lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    expect(row.deletionProgress).toEqual({
      operations: [{ id: "cleanup", label: "Removing", status: "error", error: "EBUSY" }],
      completed: true,
      hasErrors: true,
      blockingProcessCount: 1,
    });

    // Cleared on successful completion.
    await emit(module, EVENT_WORKSPACE_DELETION_PROGRESS, {
      workspaceRef: ref,
      workspaceName: workspace.name,
      projectId: PROJECT_ID,
      options: { keepBranch: true },
      operations: [],
      completed: true,
      hasErrors: false,
    });
    await flush();
    expect(module.deletionProgress(ref)).toBeUndefined();
  });

  it("a project row carries the badge color its project was given", async () => {
    const deps = createDeps();
    deps.projectColors.set(PROJECT_REF, 7);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("feat")]) });
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.colorIndex).toBe(7);
  });

  it("agent status updates land inline on the row", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    await emit(module, EVENT_AGENT_STATUS_UPDATED, {
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      active: false,
      status: {
        status: "busy",
        counts: { idle: 1, busy: 2 },
        changedAt: "2026-11-05T10:00:00.000Z",
      },
    });
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.agent).toEqual({
      type: "busy",
      counts: { idle: 1, busy: 2, total: 3 },
      changedAt: "2026-11-05T10:00:00.000Z",
    });
  });

  it("hibernation metadata flips the row, unmounts the frame, and shows the hibernated screen", async () => {
    const deps = createDeps();
    deps.fileSystem.readFileBuffer = vi.fn(() => Promise.resolve(Buffer.from("PNG")));
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));

    await emit(module, EVENT_METADATA_CHANGED, {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      key: "hibernated",
      value: "true",
    });
    await flush();

    // First push after the flip: screenshot still loading.
    const loading = snapshots(deps).find((s) => s.main.kind === "hibernated");
    expect(loading?.main).toEqual({
      kind: "hibernated",
      screenshot: null,
      hibernatedAt: expect.any(String),
    });
    expect(loading?.frames).toEqual({});
    expect(loading?.sidebar.projects[0]!.workspaces[0]!.hibernated).toBe(true);

    // The async read completes and triggers a re-push with the data URL.
    await flush();
    expect(lastSnapshot(deps).main).toEqual({
      kind: "hibernated",
      screenshot: `data:image/png;base64,${Buffer.from("PNG").toString("base64")}`,
      hibernatedAt: expect.any(String),
    });
    expect(deps.fileSystem.readFileBuffer).toHaveBeenCalledWith(
      new Path(`/data/screenshots/${PROJECT_ID}/feat.png`)
    );
  });

  it("carries the hibernation time on the row and the hibernated screen while asleep", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const at = "2026-10-27T14:02:11.000Z";
    const workspace = makeWorkspace("feat", {
      url: "http://127.0.0.1:1/feat",
      metadata: { hibernated: "true", "hibernated-at": at },
    });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]).toMatchObject({
      hibernated: true,
      hibernatedAt: at,
    });
    expect(lastSnapshot(deps).main).toMatchObject({ kind: "hibernated", hibernatedAt: at });

    // Wake clears the flag, then the time: the row drops it with the flag.
    const change = (key: string) => ({
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      key,
      value: null,
    });
    await emit(module, EVENT_METADATA_CHANGED, change("hibernated"));
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]).not.toHaveProperty(
      "hibernatedAt"
    );
    await emit(module, EVENT_METADATA_CHANGED, change("hibernated-at"));
    await flush();

    // Hibernating again records a fresh time before the flag flips.
    const later = "2026-10-30T09:00:00.000Z";
    await emit(module, EVENT_METADATA_CHANGED, { ...change("hibernated-at"), value: later });
    await emit(module, EVENT_METADATA_CHANGED, { ...change("hibernated"), value: "true" });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]).toMatchObject({
      hibernated: true,
      hibernatedAt: later,
    });

    // A time written while asleep (the hibernation module's backfill) shows at once.
    const backfilled = "2026-10-29T08:00:00.000Z";
    await emit(module, EVENT_METADATA_CHANGED, { ...change("hibernated-at"), value: backfilled });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]).toMatchObject({
      hibernatedAt: backfilled,
    });
  });

  it("shows a hibernated workspace without a valid time as hibernated now, and warns", async () => {
    const now = new Date("2026-11-17T10:00:00.000Z");
    vi.useFakeTimers({ now, toFake: ["Date"] });
    try {
      const deps = createDeps();
      const module = await startModule(deps);
      const legacy = makeWorkspace("legacy", { metadata: { hibernated: "true" } });
      const garbled = makeWorkspace("garbled", {
        metadata: { hibernated: "true", "hibernated-at": "yesterday-ish" },
      });
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([legacy, garbled]) });
      await flush();

      for (const row of lastSnapshot(deps).sidebar.projects[0]!.workspaces) {
        expect(row).toMatchObject({ hibernated: true, hibernatedAt: now.toISOString() });
      }
      const logger = deps.loggingService.getLogger("presenter");
      expect(logger?.warn).toHaveBeenCalledWith(
        "Hibernated workspace has no valid hibernated-at; showing it as hibernated now",
        { workspace: legacy.ref }
      );
      expect(logger?.warn).toHaveBeenCalledWith(
        "Hibernated workspace has no valid hibernated-at; showing it as hibernated now",
        { workspace: garbled.ref }
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to a null screenshot when the PNG is missing", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", {
      url: "http://127.0.0.1:1/feat",
      metadata: { hibernated: "true" },
    });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();
    await flush();

    expect(lastSnapshot(deps).main).toEqual({
      kind: "hibernated",
      screenshot: null,
      hibernatedAt: expect.any(String),
    });
  });

  it("tag metadata changes update the row tags (add, recolor, remove)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    const change = (key: string, value: string | null): Promise<void> =>
      emit(module, EVENT_METADATA_CHANGED, {
        projectId: PROJECT_ID,
        workspaceName: workspace.name,
        workspaceRef: workspace.ref,
        key,
        value,
      });

    await change("tags.bugfix", "{}");
    await change("tags.wip", '{"color":"#ff0"}');
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.tags).toEqual([
      { name: "bugfix" },
      { name: "wip", color: "#ff0" },
    ]);

    await change("tags.bugfix", null);
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.tags).toEqual([
      { name: "wip", color: "#ff0" },
    ]);
  });

  it("carries a tag's label and description through the metadata patch path", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    const change = (key: string, value: string | null): Promise<void> =>
      emit(module, EVENT_METADATA_CHANGED, {
        projectId: PROJECT_ID,
        workspaceName: workspace.name,
        workspaceRef: workspace.ref,
        key,
        value,
      });

    await change("tags.review", '{"color":"#4b6de8","label":"🔍","description":"waiting"}');
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.tags).toEqual([
      { name: "review", color: "#4b6de8", label: "🔍", description: "waiting" },
    ]);

    // Overwriting the same key replaces the tag rather than appending a second one,
    // and a full-replace write drops the fields it omits.
    await change("tags.review", '{"label":"✅"}');
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.tags).toEqual([
      { name: "review", label: "✅" },
    ]);
  });

  it("reads the title metadata into the row, and clears it when emptied", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    // Seed a workspace that already carries a title (project:open path).
    const workspace = makeWorkspace("feat-branch", { metadata: { title: "  My title  " } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();
    // Trimmed on intake; the branch name is untouched (identity).
    const seeded = lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    expect(seeded.title).toBe("My title");
    expect(seeded.name).toBe("feat-branch");

    const change = (value: string | null): Promise<void> =>
      emit(module, EVENT_METADATA_CHANGED, {
        projectId: PROJECT_ID,
        workspaceName: workspace.name,
        workspaceRef: workspace.ref,
        key: "title",
        value,
      });

    await change("Renamed");
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.title).toBe("Renamed");

    // Emptying the title clears it (row reverts to the branch name).
    await change("");
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.title).toBeUndefined();
  });

  it("shows the agent's title where the workspace has none, and its own over it", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat-branch", {
      metadata: { "agent-title": "Session title query" },
    });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();
    const row = (): { title?: string } => lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    expect(row().title).toBe("Session title query");

    const change = (key: string, value: string | null): Promise<void> =>
      emit(module, EVENT_METADATA_CHANGED, {
        projectId: PROJECT_ID,
        workspaceName: workspace.name,
        workspaceRef: workspace.ref,
        key,
        value,
      });

    // The agent retitles its session: the row follows.
    await change("agent-title", "Rename the sidebar");
    await flush();
    expect(row().title).toBe("Rename the sidebar");

    // A title of the workspace's own wins, and the agent's shows again once it is cleared.
    await change("title", "Mine");
    await flush();
    expect(row().title).toBe("Mine");
    await change("title", null);
    await flush();
    expect(row().title).toBe("Rename the sidebar");
  });

  it("hides the agent's title while agent.use-title is off", async () => {
    const deps = createDeps();
    await deps.useAgentTitle.set(false);
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat-branch", {
      metadata: { "agent-title": "Session title query" },
    });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.title).toBeUndefined();
  });

  it("ignores metadata keys the UI does not care about (no push)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();
    const before = snapshots(deps).length;

    await emit(module, EVENT_METADATA_CHANGED, {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      key: "some-plugin-key",
      value: "whatever",
    });
    await flush();

    expect(snapshots(deps).length).toBe(before);
  });

  it("workspace:switched null deselects: creation panel shows, no row active", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));

    await emit(module, EVENT_WORKSPACE_SWITCHED, null);
    await flush();

    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.active).toBe(false);
    // The frame stays mounted: deselecting must not tear down the workspace.
    expect(lastSnapshot(deps).frames).toEqual({
      [keyOf("feat")]: "http://127.0.0.1:1/feat",
    });
  });

  it("drops a workspace:switched that a later switch overtook", async () => {
    // Deselect (open the creation panel) while the earlier switch's event is
    // still held up by a slow handler ahead of the presenter.
    const deps = createDeps();
    let active: WorkspaceLocator | null = null;
    deps.dispatcher.registerOperation(new GetActiveWorkspaceOperation());
    deps.dispatcher.registerModule({
      name: "active-stub",
      hooks: {
        [GET_ACTIVE_WORKSPACE_OPERATION_ID]: {
          get: { handler: async () => ({ result: { workspaceRef: active } }) },
        },
      },
    });
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    active = { projectId: PROJECT_ID, workspaceName: workspace.name, ref: workspace.ref };
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();
    expect(lastSnapshot(deps).main).toEqual({ kind: "workspace", frameKey: keyOf("feat") });

    active = null;
    await emit(module, EVENT_WORKSPACE_SWITCHED, null);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();

    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.active).toBe(false);
  });

  it("project:closed falls back to the first remaining workspace", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspaceA = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspaceA]) });

    const otherId = "beta-87654321" as ProjectId;
    const betaRef = gitProjectRef(projPath("/projects/beta"));
    const workspaceB: Workspace = {
      ref: makeWorkspaceRef(betaRef, "b"),
      projectId: otherId,
      name: "b" as WorkspaceName,
      subtitle: "b",
      metadata: {},
      path: wsPath("/projects/beta/.worktrees/b"),
      url: "http://127.0.0.1:1/b",
    };
    await emit(module, EVENT_PROJECT_OPENED, {
      project: {
        ref: betaRef,
        id: otherId,
        name: "beta",
        path: testPath("/projects/beta").toNative(),
        workspaces: [workspaceB],
      },
    });
    await emit(module, EVENT_WORKSPACE_SWITCHED, {
      projectId: otherId,
      projectName: "beta",
      projectRef: betaRef,
      workspaceName: workspaceB.name,
      workspaceRef: workspaceB.ref,
      metadata: {},
    });

    await emit(module, EVENT_PROJECT_CLOSED, {
      projectId: otherId,
      projectRef: betaRef,
    });
    await flush();

    const snapshot = lastSnapshot(deps);
    expect(snapshot.sidebar.projects).toHaveLength(1);
    expect(snapshot.main).toEqual({ kind: "workspace", frameKey: keyOf("a") });
  });

  it("theme changes re-push with the new theme", async () => {
    const deps = createDeps();
    await startModule(deps);
    const onThemeChange = deps.windowManager.onThemeChange.mock.calls[0]![0];

    onThemeChange("light");
    await flush();

    expect(lastSnapshot(deps).theme).toBe("light");
  });
});

// =============================================================================
// Sidebar resize
// =============================================================================

describe("PresentationModule - sidebar resize", () => {
  it("ships the persisted width in the snapshot's sidebar region", async () => {
    const deps = createDeps();
    await deps.sidebarWidthConfig.set(420);
    await startModule(deps);

    expect(lastSnapshot(deps).sidebar.width).toBe(420);
  });

  it("clamps a below-floor persisted width up to the minimum in the snapshot", async () => {
    const deps = createDeps();
    // A hand-edited config.json could hold a value below the grow-only floor.
    await deps.sidebarWidthConfig.set(120);
    await startModule(deps);

    expect(lastSnapshot(deps).sidebar.width).toBe(SIDEBAR_MIN_WIDTH);
  });

  it("persists a resize-sidebar event and echoes it in the next snapshot", async () => {
    const deps = createDeps();
    await startModule(deps);

    emitUiEvent(deps, { kind: "resize-sidebar", width: 512 });
    await flush();

    expect(deps.sidebarWidthConfig.get()).toBe(512);
    expect(lastSnapshot(deps).sidebar.width).toBe(512);
  });

  it("clamps a resize-sidebar width to the minimum before persisting", async () => {
    const deps = createDeps();
    await startModule(deps);

    emitUiEvent(deps, { kind: "resize-sidebar", width: 10 });
    await flush();

    expect(deps.sidebarWidthConfig.get()).toBe(SIDEBAR_MIN_WIDTH);
    expect(lastSnapshot(deps).sidebar.width).toBe(SIDEBAR_MIN_WIDTH);
  });

  it("ships sidebar.mode in the snapshot's sidebar region", async () => {
    const deps = createDeps();
    await deps.configService.set("sidebar.mode", "docked");
    await startModule(deps);

    expect(lastSnapshot(deps).sidebar.mode).toBe("docked");
  });

  it("persists a set-sidebar-mode event and echoes it in the next snapshot", async () => {
    const deps = createDeps();
    await startModule(deps);
    expect(lastSnapshot(deps).sidebar.mode).toBe("overlay");

    emitUiEvent(deps, { kind: "set-sidebar-mode", mode: "docked" });
    await flush();

    expect(deps.configService.getEffective()["sidebar.mode"]).toBe("docked");
    expect(lastSnapshot(deps).sidebar.mode).toBe("docked");

    emitUiEvent(deps, { kind: "set-sidebar-mode", mode: "overlay" });
    await flush();

    expect(lastSnapshot(deps).sidebar.mode).toBe("overlay");
  });

  it("persists a set-silent event and echoes it in the next snapshot", async () => {
    const deps = createDeps();
    await startModule(deps);
    expect(lastSnapshot(deps).silent).toBe(false);

    emitUiEvent(deps, { kind: "set-silent", silent: true });
    await flush();

    expect(deps.configService.getEffective()["silent"]).toBe(true);
    expect(lastSnapshot(deps).silent).toBe(true);

    emitUiEvent(deps, { kind: "set-silent", silent: false });
    await flush();

    expect(lastSnapshot(deps).silent).toBe(false);
  });

  describe("process summary", () => {
    it("is off by default: no polling, no totals on the rows", async () => {
      const deps = createDeps();
      const module = await startModule(deps);
      const ws = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([ws]) });
      deps.processMonitor.publish({ [ws.ref]: { cpuPercent: 5, rssBytes: 1024, count: 1 } });
      await flush();

      expect(lastSnapshot(deps).sidebar.processSummary).toBe("off");
      expect(deps.processMonitor.watching).toBe(false);
      expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.processes).toBeUndefined();
    });

    it("persists set-sidebar-process-summary, starts polling and re-pushes each scan's totals", async () => {
      const deps = createDeps();
      const module = await startModule(deps);
      const ws = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([ws]) });

      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "total" });
      await flush();
      expect(deps.configService.getEffective()["sidebar.process-summary"]).toBe("total");
      expect(lastSnapshot(deps).sidebar.processSummary).toBe("total");
      expect(deps.processMonitor.watching).toBe(true);

      deps.processMonitor.publish({ [ws.ref]: { cpuPercent: 12, rssBytes: 2048, count: 3 } });
      await flush();
      expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.processes).toEqual({
        cpuPercent: 12,
        rssBytes: 2048,
        count: 3,
      });

      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "off" });
      await flush();
      expect(deps.processMonitor.watching).toBe(false);
      expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.processes).toBeUndefined();
    });

    it("follows a value set elsewhere (settings, ch config) on the next push", async () => {
      const deps = createDeps();
      await deps.configService.set("sidebar.process-summary", "breakdown");
      await startModule(deps);

      expect(lastSnapshot(deps).sidebar.processSummary).toBe("breakdown");
      expect(lastSnapshot(deps).sidebar.processLevel).toBe("breakdown");
      expect(deps.processMonitor.watching).toBe(true);
    });

    it("reads the old boolean values as total and off", async () => {
      const deps = createDeps();
      await startModule(deps);
      const definition = deps.configService.getDefinitions().get("sidebar.process-summary")!;

      expect(definition.validate(true)).toBe("total");
      expect(definition.validate(false)).toBe("off");
      expect(definition.validate("tree")).toBe("tree");
      expect(definition.validate("on")).toBeUndefined();
      expect(definition.parse("true")).toBe("total");
      expect(definition.parse("false")).toBe("off");
      expect(definition.parse("breakdown")).toBe("breakdown");
    });

    it("remembers the last level, where turning the summary back on returns", async () => {
      const deps = createDeps();
      const module = await startModule(deps);

      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "tree" });
      await flush();
      expect(deps.stateService.values.get("sidebar.process-level")).toBe("tree");

      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "off" });
      await flush();
      expect(lastSnapshot(deps).sidebar.processSummary).toBe("off");
      expect(lastSnapshot(deps).sidebar.processLevel).toBe("tree");

      await emit(module, EVENT_SHORTCUT_KEY_PRESSED, { key: "p" });
      await flush();
      expect(lastSnapshot(deps).sidebar.processSummary).toBe("tree");
    });

    it("puts CodeHydra's whole footprint on the sidebar only while the summary is on", async () => {
      const deps = createDeps();
      const module = await startModule(deps);
      const ws = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([ws]) });
      const totals: CodeHydraTotals = {
        all: { cpuPercent: 30, rssBytes: 3072, count: 6 },
        workspaces: { cpuPercent: 10, rssBytes: 1024, count: 2 },
        codeServer: { cpuPercent: 0, rssBytes: 0, count: 1 },
        codehydra: { cpuPercent: 20, rssBytes: 2048, count: 3 },
      };
      deps.processMonitor.publish({}, totals);
      await flush();
      expect(lastSnapshot(deps).sidebar.processTotals).toBeUndefined();

      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "total" });
      await flush();
      expect(lastSnapshot(deps).sidebar.processTotals).toEqual(totals);
    });

    it("carries the process tree, by project and workspace, only at the tree level", async () => {
      const deps = createDeps();
      const module = await startModule(deps);
      const ws = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
      const idle = makeWorkspace("b", { url: "http://127.0.0.1:1/b" });
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([ws, idle]) });
      const node = {
        pid: 42,
        ppid: 1,
        name: "vite",
        commandLine: "vite",
        cwd: "/w",
        cpuPercent: 3,
        rssBytes: 100,
        startedAt: "2026-01-01T00:00:00.000Z",
        ports: [5173],
        subtree: { cpuPercent: 3, rssBytes: 100, count: 1 },
        children: [],
      };
      const ide = { ...node, pid: 7, name: "node", ports: [] };
      const processes = (root: typeof node) => ({
        scannedAt: "2026-01-01T00:00:01.000Z",
        total: root.subtree,
        processes: [root],
      });
      const trees: ProcessTrees = {
        workspaces: new Map([[ws.ref, processes(node)]]),
        groups: new Map([["codeServer", processes(ide)]]),
      };
      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "breakdown" });
      deps.processMonitor.publish({}, null, trees);
      await flush();
      expect(lastSnapshot(deps).sidebar.processTree).toBeUndefined();

      emitUiEvent(deps, { kind: "set-sidebar-process-summary", mode: "tree" });
      await flush();
      expect(lastSnapshot(deps).sidebar.processTree).toEqual({
        projects: [
          {
            id: PROJECT_ID,
            name: "alpha",
            total: node.subtree,
            workspaces: [{ key: ws.ref, name: "a", total: node.subtree, processes: [node] }],
          },
        ],
        codeServer: [ide],
        codehydra: [],
      });
    });

    it("persists the tree's height, clamped", async () => {
      const deps = createDeps();
      await startModule(deps);

      emitUiEvent(deps, { kind: "resize-process-tree", fraction: 0.4 });
      await flush();
      expect(lastSnapshot(deps).sidebar.processTreeHeight).toBe(0.4);

      emitUiEvent(deps, { kind: "resize-process-tree", fraction: 2 });
      await flush();
      expect(deps.stateService.values.get("sidebar.process-tree-height")).toBe(0.7);
    });

    it("hands kill-process to the monitor", async () => {
      const deps = createDeps();
      await startModule(deps);

      emitUiEvent(deps, { kind: "kill-process", pid: 42, startedAt: "2026-01-01T00:00:00.000Z" });
      await flush();
      expect(deps.processMonitor.killProcess).toHaveBeenCalledWith(42, "2026-01-01T00:00:00.000Z");
    });

    it("shows no totals on a hibernated row", async () => {
      const deps = createDeps();
      await deps.configService.set("sidebar.process-summary", "total");
      const module = await startModule(deps);
      const asleep = makeWorkspace("b", { metadata: { hibernated: "true" } });
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([asleep]) });
      deps.processMonitor.publish({ [asleep.ref]: { cpuPercent: 1, rssBytes: 1024, count: 1 } });
      await flush();

      const row = lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
      expect(row.hibernated).toBe(true);
      expect(row.processes).toBeUndefined();
    });
  });

  it("toggle-project-collapsed flips the project's flag and persists it", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("a")]) });
    const project = (): UiProjectRow => lastSnapshot(deps).sidebar.projects[0]!;
    expect(project().collapsed).toBe(false);

    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });
    await flush();
    // Collapsed: the rows still ride along (the renderer folds them away).
    expect(project().collapsed).toBe(true);
    expect(project().workspaces.map((w) => w.name)).toEqual(["a"]);
    expect(stateValue(deps)).toEqual([PROJECT_REF]);

    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });
    await flush();
    expect(project().collapsed).toBe(false);
    expect(stateValue(deps)).toEqual([]);
  });

  it("toggle-project-collapsed for an unknown project is dropped", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("a")]) });

    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: "nope-00000000" });
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(false);
    expect(stateValue(deps)).toEqual([]);
  });

  it("a collapsed project reopens expanded after it is closed", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const open = (): Promise<void> =>
      emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("a")]) });
    await open();
    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });

    await emit(module, EVENT_PROJECT_CLOSED, { projectId: PROJECT_ID, projectRef: PROJECT_REF });
    await open();
    await flush();

    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(false);
    expect(stateValue(deps)).toEqual([]);
  });

  it("switching to a workspace in a collapsed project expands it, and leaving keeps it so", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const a = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a]) });
    await openBeta(module, { hibernated: false });
    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });

    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    await flush();

    expect(stateValue(deps)).toEqual([]);
    await emit(module, EVENT_WORKSPACE_SWITCHED, null);
    await flush();
    expect(lastSnapshot(deps).sidebar.projects.map((p) => p.collapsed)).toEqual([false, false]);
  });

  it.each([
    ["creating", {}],
    ["creating in the background", { stealFocus: false }],
  ])("%s in a collapsed project expands it right away", async (_, extra) => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("a")]) });
    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });

    expect(stateValue(deps)).toEqual([PROJECT_REF]);

    await emit(module, EVENT_WORKSPACE_LOADING, {
      projectRef: PROJECT_REF,
      workspaceName: "fresh",
      ...extra,
    } as never);
    await flush();
    expect(stateValue(deps)).toEqual([]);
    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(false);
  });

  describe("a finished creation", () => {
    const created = (name: string, extra: object = {}): object => ({
      projectId: PROJECT_ID,
      workspaceName: name as WorkspaceName,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, name),
      projectRef: PROJECT_REF,
      branch: name,
      metadata: {},
      workspaceUrl: `http://127.0.0.1:1/${name}`,
      fresh: true,
      ...extra,
    });

    async function creating(deps: Deps, extra: object = {}): Promise<UiPresenter> {
      const module = await startModule(deps);
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("a")]) });
      await emit(module, EVENT_WORKSPACE_LOADING, {
        projectRef: PROJECT_REF,
        workspaceName: "fresh",
        ...extra,
      } as never);
      return module;
    }

    function recordSwitches(deps: Deps): unknown[] {
      const switches: unknown[] = [];
      deps.dispatcher = {
        dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
          if (intent.type === "workspace:switch") switches.push(intent.payload);
          return Promise.resolve(null);
        }),
        withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
      } as unknown as Deps["dispatcher"];
      return switches;
    }

    it("lands when the view stayed on its placeholder", async () => {
      const deps = createDeps();
      const module = await creating(deps);
      const switches = recordSwitches(deps);

      await emit(module, EVENT_WORKSPACE_CREATED, created("fresh") as never);

      expect(switches).toEqual([{ workspaceRef: makeWorkspaceRef(PROJECT_REF, "fresh") }]);
    });

    it("does not pull you back after you left for the creation panel", async () => {
      const deps = createDeps();
      const module = await creating(deps);
      await emit(module, EVENT_WORKSPACE_SWITCHED, null);
      await flush();
      const switches = recordSwitches(deps);

      await emit(module, EVENT_WORKSPACE_CREATED, created("fresh") as never);
      await flush();

      expect(switches).toEqual([]);
      expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
    });

    it("does not pull you back after you left for another workspace", async () => {
      const deps = createDeps();
      const module = await creating(deps);
      await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(makeWorkspace("a")));
      await flush();
      const switches = recordSwitches(deps);

      await emit(module, EVENT_WORKSPACE_CREATED, created("fresh") as never);

      expect(switches).toEqual([]);
    });

    it("a background one lands only on an empty view nobody left", async () => {
      const deps = createDeps();
      const module = await creating(deps, { stealFocus: false });
      const switches = recordSwitches(deps);

      await emit(module, EVENT_WORKSPACE_CREATED, created("fresh", { stealFocus: false }) as never);
      expect(switches).toEqual([{ workspaceRef: makeWorkspaceRef(PROJECT_REF, "fresh") }]);

      switches.length = 0;
      await emit(module, EVENT_WORKSPACE_LOADING, {
        projectRef: PROJECT_REF,
        workspaceName: "peeked",
        stealFocus: false,
      } as never);
      emitUiEvent(deps, {
        kind: "switch-workspace",
        key: lastSnapshot(deps).sidebar.projects[0]!.workspaces.find((w) => w.name === "peeked")!
          .key,
      });
      await emit(module, EVENT_WORKSPACE_SWITCHED, null);
      await flush();
      await emit(
        module,
        EVENT_WORKSPACE_CREATED,
        created("peeked", { stealFocus: false }) as never
      );
      expect(switches).toEqual([]);
    });

    it("a background one does not land in a project collapsed meanwhile", async () => {
      const deps = createDeps();
      const module = await creating(deps, { stealFocus: false });
      emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });
      await flush();
      const switches = recordSwitches(deps);

      await emit(module, EVENT_WORKSPACE_CREATED, created("fresh", { stealFocus: false }) as never);

      expect(switches).toEqual([]);
    });

    describe("a wake", () => {
      const a = makeWorkspace("a");
      const reopened = (extra: object = {}): never =>
        ({
          ...created("a", { fresh: false, workspaceRef: a.ref }),
          ...extra,
        }) as never;
      async function waking(deps: Deps, payload: object = {}): Promise<UiPresenter> {
        const module = await startModule(deps);
        await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a]) });
        const found = (module.interceptors ?? []).find((i) => i.id === "track-wake-landing");
        await found!.before!(
          {
            type: INTENT_WAKE_WORKSPACE,
            payload: { workspaceRef: a.ref, ...payload },
          } as never,
          NO_ORIGIN
        );
        return module;
      }

      it("lands when you asked for it and stayed", async () => {
        const deps = createDeps();
        const module = await waking(deps);
        const switches = recordSwitches(deps);

        await emit(module, EVENT_WORKSPACE_CREATED, reopened());

        expect(switches).toEqual([{ workspaceRef: a.ref }]);
      });

      it("does not pull you back after any switch, also one back to where you were", async () => {
        const deps = createDeps();
        const module = await waking(deps);
        await module.hooks![SWITCH_WORKSPACE_OPERATION_ID]!.activate!.handler({
          workspaceRef: null,
        } as never);
        const switches = recordSwitches(deps);

        await emit(module, EVENT_WORKSPACE_CREATED, reopened());

        expect(switches).toEqual([]);
      });

      it("in the background never lands, even with nothing active", async () => {
        const deps = createDeps();
        const module = await waking(deps, { stealFocus: false });
        const switches = recordSwitches(deps);

        await emit(module, EVENT_WORKSPACE_CREATED, reopened({ stealFocus: false }));

        expect(switches).toEqual([]);
      });

      it("does not land when the open was downgraded to the background", async () => {
        const deps = createDeps();
        const module = await waking(deps);
        const switches = recordSwitches(deps);

        await emit(module, EVENT_WORKSPACE_CREATED, reopened({ stealFocus: false }));

        expect(switches).toEqual([]);
      });

      it("a failed one is forgotten", async () => {
        const deps = createDeps();
        const module = await waking(deps);
        await emit(module, EVENT_WORKSPACE_WAKE_FAILED, {
          workspaceRef: a.ref,
          error: "nope",
        } as never);
        const switches = recordSwitches(deps);

        await emit(module, EVENT_WORKSPACE_CREATED, reopened());

        expect(switches).toEqual([]);
      });
    });

    it("leaving a placeholder for the workspace still active main-side moves the view", async () => {
      const deps = createDeps();
      const module = await creating(deps);
      const a = makeWorkspace("a");

      await module.hooks![SWITCH_WORKSPACE_OPERATION_ID]!.activate!.handler({
        workspaceRef: a.ref,
      } as never);
      await flush();

      expect(lastSnapshot(deps).main).toEqual({ kind: "workspace", frameKey: keyOf("a") });
    });
  });

  it("auto-select is told to skip collapsed projects", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("a")]) });
    await openBeta(module, { hibernated: false });
    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });

    const output = await module.hooks![SWITCH_WORKSPACE_OPERATION_ID]!["find-candidates"]!.handler(
      {} as never
    );

    expect(output).toEqual({ result: { excludedProjects: [PROJECT_REF] } });
  });

  it("closing the active project lands in an expanded one, else on nothing", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const a = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a]) });
    await openBeta(module, { hibernated: false });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    await flush();
    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: BETA_ID });
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];

    await emit(module, EVENT_PROJECT_CLOSED, { projectId: PROJECT_ID, projectRef: PROJECT_REF });

    expect(dispatched).toEqual([{ type: "workspace:switch", payload: { workspaceRef: null } }]);
    expect(stateValue(deps)).toEqual([gitProjectRef(projPath("/projects/beta"))]);
  });

  it("orders hibernated (newest first), then automated, then awake by name", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const sleep = (at: string, wakeup?: string): Record<string, string> => ({
      hibernated: "true",
      "hibernated-at": at,
      ...(wakeup !== undefined && {
        wakeup: JSON.stringify({ script: wakeup, shell: "bash", env: {} }),
      }),
    });
    await emit(module, EVENT_PROJECT_OPENED, {
      project: makeProject([
        makeWorkspace("zeta"),
        makeWorkspace("old", { metadata: sleep("2026-01-01T00:00:00.000Z") }),
        makeWorkspace("auto-old", { metadata: sleep("2026-01-01T00:00:00.000Z", "x") }),
        makeWorkspace("alpha"),
        makeWorkspace("auto-new", { metadata: sleep("2026-03-01T00:00:00.000Z", "y") }),
        makeWorkspace("new", { metadata: sleep("2026-03-01T00:00:00.000Z") }),
      ]),
    });

    const rows = lastSnapshot(deps).sidebar.projects[0]!.workspaces;
    expect(rows.map((w) => w.name)).toEqual([
      "new",
      "old",
      "auto-new",
      "auto-old",
      "alpha",
      "zeta",
    ]);
    expect(rows.find((w) => w.name === "auto-new")).toMatchObject({ wakeupScript: "y" });
    expect(rows.find((w) => w.name === "new")).not.toHaveProperty("wakeupScript");
  });

  it("carries the wakeup script only while hibernated, and never the legacy wakeup tag", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("a", {
      metadata: {
        wakeup: JSON.stringify({ script: "gh pr checks 12", shell: "bash", env: {} }),
        "tags.wakeup": JSON.stringify({ label: "x" }),
        "tags.review": JSON.stringify({ color: "#22c55e" }),
      },
    });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    const row = () => lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    await flush();
    expect(row()).not.toHaveProperty("wakeupScript");
    expect(row().tags.map((t) => t.name)).toEqual(["review"]);

    const change = (key: string, value: string | null) =>
      emit(module, EVENT_METADATA_CHANGED, {
        projectId: PROJECT_ID,
        workspaceName: "a",
        workspaceRef: workspace.ref,
        key,
        value,
      });
    await change("hibernated", "true");
    await flush();
    expect(row()).toMatchObject({ wakeupScript: "gh pr checks 12" });

    await change("wakeup", null);
    await flush();
    expect(row()).not.toHaveProperty("wakeupScript");
    await change("tags.wakeup", JSON.stringify({ label: "x" }));
    await flush();
    expect(row().tags.map((t) => t.name)).toEqual(["review"]);
  });

  it("set-hibernated-view sets one project's view; hibernating folds it away", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const a = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a]) });
    await openBeta(module, { hibernated: true });
    const projects = (): readonly UiProjectRow[] => lastSnapshot(deps).sidebar.projects;

    emitUiEvent(deps, { kind: "set-hibernated-view", projectId: PROJECT_ID, view: "all" });
    await flush();
    expect(projects().map((p) => p.hibernatedView)).toEqual(["all", "hidden"]);

    await emit(module, EVENT_METADATA_CHANGED, {
      projectId: PROJECT_ID,
      workspaceName: "a",
      workspaceRef: a.ref,
      key: "hibernated",
      value: "true",
    });
    await flush();
    expect(projects()[0]!.hibernatedView).toBe("hidden");
  });

  it("set-find opens Find at the manual view and keeps the sidebar expanded", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const a = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    await openProject(module, makeProject([a]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    await flush();
    expect(lastSnapshot(deps).mode).toBe("workspace");

    emitUiEvent(deps, { kind: "set-find", active: true });
    await flush();
    expect(lastSnapshot(deps).sidebar.find).toEqual({ hibernatedView: "all" });
    expect(lastSnapshot(deps).mode).toBe("hover");

    emitUiEvent(deps, { kind: "set-find", active: false });
    await flush();
    expect(lastSnapshot(deps).sidebar.find).toBeNull();
    expect(lastSnapshot(deps).mode).toBe("workspace");
  });

  it("open-settings opens the settings dialog", async () => {
    const deps = createDeps();
    await startModule(deps);

    emitUiEvent(deps, { kind: "open-settings" });

    expect(deps.onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("open-help opens the help dialog", async () => {
    const deps = createDeps();
    await startModule(deps);

    emitUiEvent(deps, { kind: "open-help" });

    expect(deps.onOpenHelp).toHaveBeenCalledTimes(1);
  });

  it("open-stats opens the statistics dialog", async () => {
    const deps = createDeps();
    await startModule(deps);

    emitUiEvent(deps, { kind: "open-stats" });

    expect(deps.onOpenStats).toHaveBeenCalledTimes(1);
  });

  it("open-new-workspace deselects and presets the project", async () => {
    const deps = createDeps();
    const { onOpenNewWorkspace } = deps;
    const module = await startModule(deps);
    const a = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    await openProject(module, makeProject([a]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    const dispatched: unknown[] = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: unknown) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];

    emitUiEvent(deps, { kind: "open-new-workspace", projectId: PROJECT_ID });
    emitUiEvent(deps, { kind: "open-new-workspace", projectId: null });
    emitUiEvent(deps, { kind: "open-new-workspace", projectId: "nope-00000000" });

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: null } },
      { type: "workspace:switch", payload: { workspaceRef: null } },
    ]);
    expect(onOpenNewWorkspace.mock.calls).toEqual([
      [PROJECT_REF, true],
      [null, true],
    ]);
  });
});

// =============================================================================
// Shutdown
// =============================================================================

describe("PresentationModule - shutdown", () => {
  it("removes the ui:event listener on app:shutdown", async () => {
    const dispatcher = createMockDispatcher();
    dispatcher.registerOperation(new AppShutdownOperation());

    const deps = createDeps();
    const presentationModule = createPresentationModule(deps);

    const quitModule: IntentModule = {
      name: "test-quit",
      hooks: {
        [APP_SHUTDOWN_OPERATION_ID]: {
          quit: { handler: async () => {} },
        },
      },
    };

    dispatcher.registerModule(presentationModule);
    dispatcher.registerModule(quitModule);

    // The presenter is listening: connect, then a hover event triggers a push.
    connect(deps);
    await flush();
    emitUiEvent(deps, { kind: "hover", region: "sidebar" });
    await flush();
    const pushesBefore = snapshots(deps).length;
    expect(pushesBefore).toBeGreaterThan(0);

    await dispatcher.dispatch<AppShutdownIntent>({
      type: INTENT_APP_SHUTDOWN,
      payload: {},
    });

    // After shutdown the ui:event listener is removed: further events do nothing.
    emitUiEvent(deps, { kind: "hover", region: null });
    await flush();
    expect(snapshots(deps).length).toBe(pushesBefore);
  });
});

// =============================================================================
// Load-bearing ui:event routing (remove-workspace / close-project)
// =============================================================================

describe("PresentationModule - ui:event routing", () => {
  /** Replace the deps dispatcher with a recording stub. */
  function recordDispatches(deps: Deps): Array<{ type: string; payload: unknown }> {
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    return dispatched;
  }

  it("ui-connected flushes buffered notifications and pushes the snapshot (no app:ready)", () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    createPresentationModule(deps);

    emitUiEvent(deps, { kind: "ui-connected" });

    // app:ready is dispatched by the app:start `start` hook now, not here.
    expect(dispatched).toEqual([]);
    // The boot splash flushed immediately so the renderer isn't blank.
    expect(snapshots(deps)).toHaveLength(1);
    expect(snapshots(deps)[0]!.main).toEqual({ kind: "starting" });
  });

  it("remove-workspace resolves the key and dispatches an interactive delete", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    const workspace = makeWorkspace("main");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    emitUiEvent(deps, {
      kind: "remove-workspace",
      key: keyOf("main"),
    });

    expect(dispatched).toEqual([
      {
        type: "workspace:delete",
        payload: {
          workspaceRef: workspace.ref,
          force: false,
          removeWorktree: true,
          interactive: true,
        },
      },
    ]);
  });

  it("drops remove-workspace for a stale key with a warning", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    emitUiEvent(deps, {
      kind: "remove-workspace",
      key: keyOf("vanished"),
    });

    expect(dispatched).toHaveLength(0);
    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledWith("Dropped remove-workspace for unknown key", {
      key: keyOf("vanished"),
    });
  });

  it("drops remove-workspace for a creating placeholder (nothing to delete yet)", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });

    emitUiEvent(deps, {
      kind: "remove-workspace",
      key: keyOf("feat"),
    });

    expect(dispatched).toHaveLength(0);
  });

  it("switch-workspace resolves the key and dispatches a switch (default focus)", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    const workspace = makeWorkspace("main");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    emitUiEvent(deps, {
      kind: "switch-workspace",
      key: keyOf("main"),
    });

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: workspace.ref } },
    ]);
  });

  it("switch-workspace with key null deselects (creation panel)", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    await startModule(deps);

    emitUiEvent(deps, { kind: "switch-workspace", key: null });

    expect(dispatched).toEqual([{ type: "workspace:switch", payload: { workspaceRef: null } }]);
  });

  it("drops switch-workspace for a stale key with a warning", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    emitUiEvent(deps, {
      kind: "switch-workspace",
      key: keyOf("vanished"),
    });

    expect(dispatched).toHaveLength(0);
    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledWith("Dropped switch-workspace for unknown key", {
      key: keyOf("vanished"),
    });
  });

  it("wake-workspace resolves the key and dispatches a wake", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    const workspace = makeWorkspace("main", { metadata: { hibernated: "true" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    emitUiEvent(deps, {
      kind: "wake-workspace",
      key: keyOf("main"),
    });

    expect(dispatched).toEqual([
      { type: "workspace:wake", payload: { workspaceRef: workspace.ref, source: "ui-ipc" } },
    ]);
  });

  it("drops wake-workspace for a stale key with a warning", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    emitUiEvent(deps, {
      kind: "wake-workspace",
      key: keyOf("vanished"),
    });

    expect(dispatched).toHaveLength(0);
    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledWith("Dropped wake-workspace for unknown key", {
      key: keyOf("vanished"),
    });
  });

  it("hibernate-workspace resolves the key and dispatches a hibernate", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    const workspace = makeWorkspace("main");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    emitUiEvent(deps, {
      kind: "hibernate-workspace",
      key: keyOf("main"),
    });

    expect(dispatched).toEqual([
      { type: "workspace:hibernate", payload: { workspaceRef: workspace.ref } },
    ]);
  });

  it("shows a workspace missing its secrets with the reason, and a click retries", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("main");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    let retries = 0;

    const unmark = module.markSecretsMissing({
      workspaceRef: workspace.ref,
      reason: "exit 1",
      retry: () => (retries += 1),
    });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.secretsMissing).toBe("exit 1");

    emitUiEvent(deps, { kind: "retry-secrets", key: keyOf("main") });
    expect(retries).toBe(1);

    unmark();
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.secretsMissing).toBeUndefined();
  });

  it("drops hibernate-workspace for a stale key with a warning", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    emitUiEvent(deps, {
      kind: "hibernate-workspace",
      key: keyOf("vanished"),
    });

    expect(dispatched).toHaveLength(0);
    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledWith("Dropped hibernate-workspace for unknown key", {
      key: keyOf("vanished"),
    });
  });

  it("close-project resolves the projectId and dispatches an interactive close", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });

    emitUiEvent(deps, {
      kind: "close-project",
      projectId: PROJECT_ID,
    });

    expect(dispatched).toEqual([
      {
        type: "project:close",
        payload: { projectRef: PROJECT_REF, interactive: true },
      },
    ]);
  });

  it("drops close-project for an unknown projectId with a warning", async () => {
    const deps = createDeps();
    const dispatched = recordDispatches(deps);
    createPresentationModule(deps);

    emitUiEvent(deps, {
      kind: "close-project",
      projectId: "ghost-00000000",
    });

    expect(dispatched).toHaveLength(0);
    const logger = deps.loggingService.getLogger("presenter");
    expect(logger?.warn).toHaveBeenCalledWith("Dropped close-project for unknown project", {
      projectId: "ghost-00000000",
    });
  });
});

// =============================================================================
// Startup flow (boot splash, first-run setup, agent-selection, loading)
// =============================================================================

describe("PresentationModule - startup flow", () => {
  /** Run a hook handler directly. */
  function runHook(
    module: IntentModule,
    opId: string,
    point: string,
    ctx: unknown
  ): Promise<unknown> {
    return module.hooks![opId]![point]!.handler(ctx as never) as Promise<unknown>;
  }

  /** Emit a system-dialog action (the button clicks the renderer sends). */
  function action(deps: Deps, actionId: string, data?: Record<string, string>): void {
    const { id } = currentSystemDialog(deps);
    emitUiEvent(deps, { kind: "dialog-action", dialogId: id, actionId, ...(data && { data }) });
  }

  it("starts in the boot-splash phase and shows the starting system dialog on connect", async () => {
    const deps = createDeps();
    createPresentationModule(deps);
    connect(deps);

    // Blank base + the boot-splash dialog; the modal ⇒ dialog mode (Alt+X inert).
    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
    expect(lastSnapshot(deps).mode).toBe("dialog");
    expect(currentSystemDialog(deps).config.sections).toEqual([STARTING_SPINNER]);
  });

  it("app:start show-ui sets the starting phase and advertises retry support", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);

    const result = (
      (await runHook(module, APP_START_OPERATION_ID, "show-ui", {
        intent: { type: "app:start", payload: {} },
      })) as HookOutput<ShowUIHookResult>
    ).result!;
    await flush();

    expect(result.retrySupported).toBe(true);
    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
  });

  it("app:setup show-ui shows the setup dialog with pending rows", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);

    await runHook(module, SETUP_OPERATION_ID, "show-ui", {
      intent: { type: "app:setup", payload: {} },
    });
    await flush();

    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
    expect(currentSystemDialog(deps).config.sections).toEqual([
      { type: "text", content: "Setting up CodeHydra", style: "heading" },
      { type: "text", content: "This is only required on first startup.", style: "subtitle" },
      {
        type: "progress",
        style: "bar",
        items: [
          { id: "vscode", label: "VSCode", status: "pending" },
          { id: "agent", label: "Agent", status: "pending" },
          { id: "setup", label: "Setup", status: "pending" },
        ],
      },
    ]);
  });

  it("setup:progress accumulates rows; setup:error adds the error text + Retry/Quit", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);
    await runHook(module, SETUP_OPERATION_ID, "show-ui", {
      intent: { type: "app:setup", payload: {} },
    });

    await emit(module, EVENT_SETUP_PROGRESS, { id: "vscode", status: "done" });
    await emit(module, EVENT_SETUP_PROGRESS, {
      id: "agent",
      status: "running",
      message: "Downloading",
      progress: 42,
    });
    await emit(module, EVENT_SETUP_PROGRESS, { id: "setup", status: "failed" });
    await flush();

    expect(currentSystemDialog(deps).config.sections).toContainEqual({
      type: "progress",
      style: "bar",
      items: [
        { id: "vscode", label: "VSCode", status: "done" },
        { id: "agent", label: "Agent", status: "running", message: "Downloading", progress: 42 },
        // "failed" maps to "error".
        { id: "setup", label: "Setup", status: "error" },
      ],
    });

    await emit(module, EVENT_SETUP_ERROR, { message: "boom" });
    await flush();
    const sections = currentSystemDialog(deps).config.sections;
    expect(sections).toContainEqual({ type: "text", content: "boom", style: "error" });
    expect(sections).toContainEqual({
      type: "group",
      items: [
        { type: "button", id: "retry", label: "Retry", variant: "primary", autofocus: true },
        { type: "button", id: "quit", label: "Quit", variant: "secondary" },
      ],
    });
  });

  it("agent-selection parks until Continue, then provides the agentType capability", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);

    const ctx: AgentSelectionHookContext = {
      intent: { type: "app:start", payload: {} },
      availableAgents: [
        { agent: "claude", label: "Claude", icon: "sparkle" },
        { agent: "opencode", label: "OpenCode", icon: "terminal" },
      ],
    };
    const handlerDecl = module.hooks![APP_START_OPERATION_ID]!["agent-selection"]!;
    const pending = handlerDecl.handler(ctx as never);
    await flush();

    // The picker dialog is shown with the available agents + a Continue button.
    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
    expect(currentSystemDialog(deps).config.sections).toEqual([
      { type: "text", content: "Choose Agent", style: "heading" },
      {
        type: "radio",
        id: "agent",
        autofocus: true,
        options: [
          { id: "claude", label: "Claude", icon: "sparkle" },
          { id: "opencode", label: "OpenCode", icon: "terminal" },
        ],
      },
      {
        type: "checkbox",
        id: "install-cli",
        label: "Install the ch command for every shell, not only CodeHydra's terminals",
      },
      {
        type: "group",
        items: [{ type: "button", id: "continue", label: "Continue", variant: "primary" }],
      },
    ]);

    // The user picks opencode and clicks Continue (a dialog action).
    action(deps, "continue", { agent: "opencode", "install-cli": "false" });
    const output = await pending;

    // The handler returns the chosen agent as the agent-selection hook result.
    expect(output).toEqual({ result: "opencode" });
    // Left unchecked, the PATH is not touched.
    expect(deps.installGlobalCli.get()).toBe(false);
  });

  it("the first-run question turns on the global ch command when checked", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);
    const ctx: AgentSelectionHookContext = {
      intent: { type: "app:start", payload: {} },
      availableAgents: [{ agent: "claude", label: "Claude", icon: "sparkle" }],
    };
    const pending = module.hooks![APP_START_OPERATION_ID]!["agent-selection"]!.handler(
      ctx as never
    );
    await flush();

    action(deps, "continue", { agent: "claude", "install-cli": "true" });
    await pending;

    expect(deps.installGlobalCli.get()).toBe(true);
  });

  it("app:setup hide-ui returns to the boot-splash dialog", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);
    await runHook(module, SETUP_OPERATION_ID, "show-ui", {
      intent: { type: "app:setup", payload: {} },
    });

    await runHook(module, SETUP_OPERATION_ID, "hide-ui", {
      intent: { type: "app:setup", payload: {} },
    });
    await flush();

    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
    expect(currentSystemDialog(deps).config.sections).toEqual([STARTING_SPINNER]);
  });

  it("app:start start shows the loading dialog until app:started", async () => {
    const deps = createDeps();
    const dispatched: Array<{ type: string }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string }) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    const module = createPresentationModule(deps);
    connect(deps);

    await runHook(module, APP_START_OPERATION_ID, "start", {
      intent: { type: "app:start", payload: {} },
    });
    await flush();

    // app:ready is dispatched by the app:start operation (after all start handlers),
    // not by this handler — the handler only advances the UI phase.
    expect(dispatched).toEqual([]);
    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
    // Boot-phase loading stays a blocking modal (MainView is unmounted while
    // main is "starting", so DialogHost must own the screen).
    expect(currentSystemDialog(deps).kind).toBe("modal");
    expect(currentSystemDialog(deps).config.sections).toEqual([LOADING_SPINNER]);

    // app:started leaves the startup flow: the dialog closes, creation is ground.
    await emit(module, EVENT_APP_STARTED, {});
    await flush();
    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
    expect(lastSnapshot(deps).dialogs).toEqual([]);
  });

  it("the setup-error Retry action resolves the parked await-retry hook", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);
    await runHook(module, APP_START_OPERATION_ID, "show-ui", {
      intent: { type: "app:start", payload: {} },
    });
    // Enter setup + fail so the dialog shows the Retry button.
    await runHook(module, SETUP_OPERATION_ID, "show-ui", {
      intent: { type: "app:setup", payload: {} },
    });
    await emit(module, EVENT_SETUP_ERROR, { message: "boom" });
    await flush();

    // The operation waits by collecting the await-retry hook; the handler parks
    // until the Retry action resolves it, then returns.
    let resolved = false;
    void runHook(module, APP_START_OPERATION_ID, "await-retry", {
      intent: { type: "app:start", payload: {} },
    }).then(() => {
      resolved = true;
    });
    await flush();
    action(deps, "retry");
    await flush();

    expect(resolved).toBe(true);
  });

  it("the setup-error Quit action dispatches app:shutdown", async () => {
    const deps = createDeps();
    const dispatched: Array<{ type: string }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string }) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    createPresentationModule(deps);
    connect(deps);

    action(deps, "quit");

    expect(dispatched).toEqual([{ type: "app:shutdown", payload: {} }]);
  });

  it("app:shutdown stop REJECTS a parked agent-selection so nothing is persisted", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);

    const ctx: AgentSelectionHookContext = {
      intent: { type: "app:start", payload: {} },
      availableAgents: [{ agent: "claude", label: "Claude", icon: "sparkle" }],
    };
    const pending = module.hooks![APP_START_OPERATION_ID]!["agent-selection"]!.handler(
      ctx as never
    );

    await runHook(module, APP_SHUTDOWN_OPERATION_ID, "stop", {
      intent: { type: "app:shutdown", payload: {} },
    });

    // The parked promise rejects: app:start unwinds WITHOUT reaching save-agent,
    // so a quit-mid-selection never persists an agent the user didn't choose.
    await expect(pending).rejects.toThrow(/shutting down/);
    // The system dialog is closed and stays closed.
    expect(lastSnapshot(deps).dialogs).toEqual([]);
  });
});

// =============================================================================
// Close-project confirmation dialog (the "confirm" hook on project:close)
// =============================================================================

describe("PresentationModule - close confirm", () => {
  function runConfirm(
    deps: Deps,
    input: { remoteUrl?: string; workspaceCount?: number }
  ): Promise<CloseConfirmHookResult> {
    const module = createPresentationModule(deps);
    // Open the snapshot stream so the confirm dialog appears in ui:state, and
    // reach the steady state (app started) so the startup system dialog closes —
    // project:close only happens post-startup, so the confirm dialog is alone.
    connect(deps);
    void emit(module, EVENT_APP_STARTED, {});
    const workspaces = Array.from({ length: input.workspaceCount ?? 2 }, (_, i) => ({
      workspaceRef: makeWorkspaceRef(PROJECT_REF, `ws${i + 1}`),
      workspacePath: `${PROJECT_PATH}/.worktrees/ws${i + 1}`,
    }));
    const hookInput = {
      intent: {
        type: "project:close",
        payload: { projectRef: PROJECT_REF, interactive: true },
      },
      projectRef: PROJECT_REF,
      projectPath: PROJECT_PATH,
      ...(input.remoteUrl !== undefined && { remoteUrl: input.remoteUrl }),
      workspaces,
    };
    return (
      module.hooks![CLOSE_PROJECT_OPERATION_ID]!["confirm"]!.handler(hookInput as never) as Promise<
        HookOutput<CloseConfirmHookResult>
      >
    ).then((output) => output.result!);
  }

  function buttonLabel(config: { sections: readonly unknown[] }): string | undefined {
    for (const section of config.sections as Array<{
      type: string;
      items?: Array<{ type: string; id: string; label?: string }>;
    }>) {
      if (section.type !== "group") continue;
      return section.items?.find((item) => item.id === "close")?.label;
    }
    return undefined;
  }

  function checkbox(
    config: { sections: readonly unknown[] },
    id: string
  ): { value?: boolean; disabled?: boolean } | undefined {
    return (
      config.sections as Array<{ type: string; id?: string; value?: boolean; disabled?: boolean }>
    ).find((s) => s.type === "checkbox" && s.id === id);
  }

  // The presenter owns the dialog now; read it from the snapshot and drive user
  // interactions via dialog ui:events (routed to the internal session by id).
  type SnapshotDialog = { id: string; kind: string; config: { sections: readonly unknown[] } };
  function currentDialog(deps: Deps): SnapshotDialog {
    const dialogs = lastSnapshot(deps).dialogs;
    expect(dialogs.length).toBeGreaterThan(0);
    return dialogs[dialogs.length - 1]! as unknown as SnapshotDialog;
  }
  function action(deps: Deps, id: string, actionId: string, data?: Record<string, string>): void {
    emitUiEvent(deps, { kind: "dialog-action", dialogId: id, actionId, ...(data && { data }) });
  }
  function change(deps: Deps, id: string, fieldId: string, data: Record<string, string>): void {
    emitUiEvent(deps, { kind: "dialog-change", dialogId: id, fieldId, data });
  }
  function dismiss(deps: Deps, id: string): void {
    emitUiEvent(deps, { kind: "dialog-dismiss", dialogId: id });
  }
  /** After a close, the dialog is removed from the snapshot. */
  async function expectClosed(deps: Deps): Promise<void> {
    await flush();
    expect(lastSnapshot(deps).dialogs).toEqual([]);
  }

  it("local project: workspace count, remove-all checkbox, Close Project button", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { workspaceCount: 2 });
    await flush();
    const dialog = currentDialog(deps);

    expect(dialog.kind).toBe("modal");
    const texts = (dialog.config.sections as Array<{ type: string; content?: string }>)
      .filter((s) => s.type === "text")
      .map((s) => s.content);
    expect(texts).toContain("Close Project");
    expect(texts).toContain(
      "This project has 2 workspaces that will remain on disk after closing."
    );
    expect(checkbox(dialog.config, "remove-all")).toMatchObject({ value: false });
    expect(checkbox(dialog.config, "keep-repo")).toBeUndefined();
    // Positive polarity, off by default: a local directory is the user's own
    // working copy, so it survives unless they say otherwise.
    expect(checkbox(dialog.config, "remove-repo")).toMatchObject({ value: false });
    expect(buttonLabel(dialog.config)).toBe("Close Project");

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: false, removeLocalRepo: false });
    await expectClosed(deps);
  });

  it("local project: removing the directory forces remove-all and names the path", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { workspaceCount: 2 });
    await flush();
    let dialog = currentDialog(deps);

    change(deps, dialog.id, "remove-repo", { "remove-repo": "true" });
    await flush();
    dialog = currentDialog(deps);

    expect(checkbox(dialog.config, "remove-all")).toMatchObject({ value: true, disabled: true });
    expect(buttonLabel(dialog.config)).toBe("Delete & Close");
    const texts = (dialog.config.sections as Array<{ type: string; content?: string }>)
      .filter((s) => s.type === "text")
      .map((s) => s.content);
    // The path is the recovery-route stand-in: there is no remote URL to name.
    expect(texts).toContain(
      `This will permanently delete ${PROJECT_PATH} and all workspaces, ` +
        "including any uncommitted changes."
    );

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: true, removeLocalRepo: true });
  });

  it("unchecking the directory removal withdraws the implied remove-all (interlock)", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { workspaceCount: 2 });
    await flush();
    let dialog = currentDialog(deps);

    change(deps, dialog.id, "remove-repo", { "remove-repo": "true" });
    await flush();
    change(deps, currentDialog(deps).id, "remove-repo", { "remove-repo": "false" });
    await flush();
    dialog = currentDialog(deps);

    expect(checkbox(dialog.config, "remove-all")).toMatchObject({ value: false });
    expect(checkbox(dialog.config, "remove-all")!.disabled).toBeFalsy();
    expect(buttonLabel(dialog.config)).toBe("Close Project");

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: false, removeLocalRepo: false });
  });

  it("local project with no workspaces still offers the directory removal", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { workspaceCount: 0 });
    await flush();
    let dialog = currentDialog(deps);

    // remove-all lives behind the workspace count; remove-repo does not.
    expect(checkbox(dialog.config, "remove-all")).toBeUndefined();
    expect(checkbox(dialog.config, "remove-repo")).toMatchObject({ value: false });

    change(deps, dialog.id, "remove-repo", { "remove-repo": "true" });
    await flush();
    dialog = currentDialog(deps);

    const texts = (dialog.config.sections as Array<{ type: string; content?: string }>)
      .filter((s) => s.type === "text")
      .map((s) => s.content);
    expect(texts).toContain(
      `This will permanently delete ${PROJECT_PATH}, including any uncommitted changes.`
    );

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: true, removeLocalRepo: true });
  });

  it("checking remove-all updates the warning and button label, and submits removeAll", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { workspaceCount: 1 });
    await flush();
    let dialog = currentDialog(deps);

    change(deps, dialog.id, "remove-all", { "remove-all": "true" });
    await flush();
    dialog = currentDialog(deps);

    expect(buttonLabel(dialog.config)).toBe("Remove & Close");
    const texts = (dialog.config.sections as Array<{ type: string; content?: string }>)
      .filter((s) => s.type === "text")
      .map((s) => s.content);
    expect(texts).toContain(
      "All workspaces and their branches will be removed, including any uncommitted changes."
    );

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: true, removeLocalRepo: false });
  });

  it("remote project defaults to deleting the repo (remove-all forced + disabled)", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { remoteUrl: "https://example.com/repo.git" });
    await flush();
    const dialog = currentDialog(deps);

    expect(checkbox(dialog.config, "remove-all")).toMatchObject({ value: true, disabled: true });
    expect(checkbox(dialog.config, "keep-repo")).toMatchObject({ value: false });
    expect(buttonLabel(dialog.config)).toBe("Delete & Close");
    const texts = (dialog.config.sections as Array<{ type: string; content?: string }>)
      .filter((s) => s.type === "text")
      .map((s) => s.content);
    expect(
      texts.some(
        (t) => t?.includes("permanently delete") && t.includes("https://example.com/repo.git")
      )
    ).toBe(true);

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: true, removeLocalRepo: true });
  });

  it("keeping the cloned repository withdraws the implied remove-all (interlock)", async () => {
    const deps = createDeps();
    const pending = runConfirm(deps, { remoteUrl: "https://example.com/repo.git" });
    await flush();
    let dialog = currentDialog(deps);

    change(deps, dialog.id, "keep-repo", { "keep-repo": "true", "remove-all": "true" });
    await flush();
    dialog = currentDialog(deps);

    expect(checkbox(dialog.config, "remove-all")).toMatchObject({ value: false });
    expect(checkbox(dialog.config, "remove-all")!.disabled).toBeFalsy();
    expect(buttonLabel(dialog.config)).toBe("Close Project");

    action(deps, dialog.id, "close");
    await expect(pending).resolves.toEqual({ removeAll: false, removeLocalRepo: false });
  });

  it("Cancel and Escape resolve canceled", async () => {
    const deps = createDeps();
    const viaCancel = runConfirm(deps, {});
    await flush();
    const cancel = currentDialog(deps);
    action(deps, cancel.id, "cancel");
    await expect(viaCancel).resolves.toEqual({ canceled: true });
    await expectClosed(deps);

    const deps2 = createDeps();
    const viaDismiss = runConfirm(deps2, {});
    await flush();
    const dismissDialog = currentDialog(deps2);
    dismiss(deps2, dismissDialog.id);
    await expect(viaDismiss).resolves.toEqual({ canceled: true });
    await expectClosed(deps2);
  });
});

// =============================================================================
// UI mode computation (shortcut > dialog > hover > workspace)
// =============================================================================

describe("PresentationModule - UI mode", () => {
  function mode(deps: Deps): UiState["mode"] {
    return lastSnapshot(deps).mode;
  }

  it("workspace mode when a workspace is active and nothing else applies", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();

    expect(mode(deps)).toBe("workspace");
  });

  it("hover mode while the creation panel is the ground state (no workspace active)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });
    await flush();

    expect(lastSnapshot(deps).main.kind).toBe("creation");
    expect(mode(deps)).toBe("hover");
  });

  it("hover mode when the sidebar hover region is set (workspace active)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();
    expect(mode(deps)).toBe("workspace");

    emitUiEvent(deps, { kind: "hover", region: "sidebar" });
    await flush();
    expect(mode(deps)).toBe("hover");

    emitUiEvent(deps, { kind: "hover", region: null });
    await flush();
    expect(mode(deps)).toBe("workspace");
  });

  it("dialog mode when a modal dialog is open (beats hover)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });
    await flush();
    // Ground state ⇒ hover.
    expect(mode(deps)).toBe("hover");

    // Open a modal dialog → dialogModalOpen flips the mode to "dialog".
    module.dialog({ sections: [] }, { kind: "modal" });
    await flush();
    expect(mode(deps)).toBe("dialog");
  });

  it("shortcut mode wins over dialog/hover/workspace", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });

    module.dialog({ sections: [] }, { kind: "modal" });
    await emit(module, EVENT_SHORTCUT_ACTIVE_CHANGED, { active: true });
    await flush();
    expect(mode(deps)).toBe("shortcut");

    await emit(module, EVENT_SHORTCUT_ACTIVE_CHANGED, { active: false });
    await flush();
    // Falls back to dialog (the modal is still open).
    expect(mode(deps)).toBe("dialog");
  });

  it("a panel-kind dialog does NOT count as a modal (no dialog mode)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();

    module.dialog({ sections: [] }, { kind: "panel" });
    await flush();
    expect(mode(deps)).toBe("workspace");
  });
});

// =============================================================================
// Hibernation capture hooks (collapse the sidebar out of the screenshot)
// =============================================================================

describe("PresentationModule - hibernation capture hooks", () => {
  function captureInput(active: boolean): HibernatePipelineHookInput {
    return {
      intent: { type: "workspace:hibernate", payload: {} },
      projectRef: PROJECT_REF,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "main"),
      projectId: PROJECT_ID,
      workspaceName: "main" as WorkspaceName,
      active,
    } as HibernatePipelineHookInput;
  }

  async function prepare(module: UiPresenter, active: boolean): Promise<unknown> {
    return module.hooks![HIBERNATE_WORKSPACE_OPERATION_ID]!["prepare-capture"]!.handler(
      captureInput(active)
    );
  }

  async function cleanup(module: UiPresenter, active: boolean): Promise<unknown> {
    return module.hooks![HIBERNATE_WORKSPACE_OPERATION_ID]!["cleanup-capture"]!.handler(
      captureInput(active)
    );
  }

  /** Active workspace + shortcut mode: the exact state hibernate fires from. */
  async function activeInShortcutMode(deps: Deps): Promise<UiPresenter> {
    const module = await startModule(deps);
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await emit(module, EVENT_SHORTCUT_ACTIVE_CHANGED, { active: true });
    await flush();
    return module;
  }

  it("prepare-capture flips capturing on and waits for the collapsed paint", async () => {
    const deps = createDeps();
    const module = await activeInShortcutMode(deps);
    expect(lastSnapshot(deps).capturing).toBe(false);
    expect(lastSnapshot(deps).mode).toBe("shortcut");

    await prepare(module, true);

    // The snapshot carries capturing=true (the renderer folds this into an
    // always-collapsed sidebar) while mode stays "shortcut", and main awaited
    // the paint barrier so the following capture sees the collapsed sidebar.
    expect(lastSnapshot(deps).capturing).toBe(true);
    expect(lastSnapshot(deps).mode).toBe("shortcut");
    expect(deps.viewManager.waitForUIPaint).toHaveBeenCalledTimes(1);
  });

  it("cleanup-capture restores capturing to false", async () => {
    const deps = createDeps();
    const module = await activeInShortcutMode(deps);
    await prepare(module, true);
    expect(lastSnapshot(deps).capturing).toBe(true);

    await cleanup(module, true);
    await flush();

    expect(lastSnapshot(deps).capturing).toBe(false);
  });

  it("is a no-op for a background (inactive) hibernation", async () => {
    const deps = createDeps();
    const module = await activeInShortcutMode(deps);
    const pushesBefore = snapshots(deps).length;

    await prepare(module, false);
    await cleanup(module, false);
    await flush();

    expect(deps.viewManager.waitForUIPaint).not.toHaveBeenCalled();
    expect(snapshots(deps).length).toBe(pushesBefore);
    expect(lastSnapshot(deps).capturing).toBe(false);
  });
});

// =============================================================================
// Shortcut navigation (the presenter runs nav over its own ordered rows)
// =============================================================================

describe("PresentationModule - shortcut navigation", () => {
  /** Replace the deps dispatcher with a recording stub. */
  function recordDispatches(deps: Deps): Array<{ type: string; payload: unknown }> {
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    return dispatched;
  }

  function key(module: IntentModule, k: string): Promise<void> {
    return emit(module, EVENT_SHORTCUT_KEY_PRESSED, { key: k });
  }

  const refOf = (name: string): string => makeWorkspaceRef(PROJECT_REF, name);

  async function withWorkspaces(
    deps: Deps,
    names: string[],
    activeName: string | null
  ): Promise<IntentModule> {
    const module = await startModule(deps);
    const workspaces = names.map((n) => makeWorkspace(n, { url: `http://127.0.0.1:1/${n}` }));
    await openProject(module, makeProject(workspaces));
    if (activeName) {
      const active = workspaces.find((w) => w.name === activeName)!;
      await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(active));
    }
    return module;
  }

  it("up navigates to the previous workspace (focus:false)", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b", "c"], "b");
    const dispatched = recordDispatches(deps);

    await key(module, "up");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: refOf("a"), focus: false } },
    ]);
  });

  it("down navigates to the next workspace", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b", "c"], "b");
    const dispatched = recordDispatches(deps);

    await key(module, "down");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: refOf("c"), focus: false } },
    ]);
  });

  it("up with no active workspace targets the last; down targets the first", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b", "c"], null);
    const dispatched = recordDispatches(deps);

    await key(module, "up");
    await key(module, "down");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: refOf("c"), focus: false } },
      { type: "workspace:switch", payload: { workspaceRef: refOf("a"), focus: false } },
    ]);
  });

  it("navigation steps over a still-creating row instead of stopping on it", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "c"], "a");
    // "b" sorts between them and has no path yet — nothing to switch to.
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "b",
      projectRef: PROJECT_REF,
      stealFocus: false,
    });
    const dispatched = recordDispatches(deps);

    await key(module, "down");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: refOf("c"), focus: false } },
    ]);
  });

  it("a numeric jump targets the Nth awake workspace", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b", "c"], null);
    const dispatched = recordDispatches(deps);

    await key(module, "2");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: refOf("b"), focus: false } },
    ]);
  });

  it("a numeric jump beyond the workspace count is ignored", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b"], null);
    const dispatched = recordDispatches(deps);

    await key(module, "5");

    expect(dispatched).toEqual([]);
  });

  it("left/right navigation prefers idle workspaces, skipping hibernated", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const a = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    const b = makeWorkspace("b", { url: "http://127.0.0.1:1/b", metadata: { hibernated: "true" } });
    const c = makeWorkspace("c", { url: "http://127.0.0.1:1/c" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a, b, c]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    // Mark c idle; b is hibernated (skipped) and would otherwise be the next.
    await emit(module, EVENT_AGENT_STATUS_UPDATED, {
      workspaceRef: c.ref,
      projectRef: PROJECT_REF,
      projectId: PROJECT_ID,
      workspaceName: c.name,
      active: false,
      status: { status: "idle", counts: { idle: 1, busy: 0 } },
    });
    const dispatched = recordDispatches(deps);

    await key(module, "right");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: c.ref, focus: false } },
    ]);
  });

  it("h hibernates an awake active workspace and wakes a hibernated one", async () => {
    const deps = createDeps();
    const awake = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    const module = await startModule(deps);
    await openProject(module, makeProject([awake]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(awake));
    const dispatched = recordDispatches(deps);

    await key(module, "h");
    expect(dispatched).toEqual([
      { type: "workspace:hibernate", payload: { workspaceRef: awake.ref } },
    ]);

    // Flip to hibernated, then h again → wake.
    await emit(module, EVENT_METADATA_CHANGED, {
      projectId: PROJECT_ID,
      workspaceName: awake.name,
      workspaceRef: awake.ref,
      key: "hibernated",
      value: "true",
    });
    dispatched.length = 0;
    await key(module, "h");
    expect(dispatched).toEqual([
      { type: "workspace:wake", payload: { workspaceRef: awake.ref, source: "ui-ipc" } },
    ]);
  });

  it("p toggles sidebar.process-summary, and the monitor's polling with it", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    await key(module, "p");
    await flush();
    expect(lastSnapshot(deps).sidebar.processSummary).toBe("total");
    expect(deps.configService.getEffective()["sidebar.process-summary"]).toBe("total");
    expect(deps.processMonitor.watching).toBe(true);

    await key(module, "p");
    await flush();
    expect(lastSnapshot(deps).sidebar.processSummary).toBe("off");
    expect(deps.processMonitor.watching).toBe(false);
  });

  it("d toggles sidebar.mode between overlay and docked", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    await key(module, "d");
    await flush();
    expect(lastSnapshot(deps).sidebar.mode).toBe("docked");
    expect(deps.configService.getEffective()["sidebar.mode"]).toBe("docked");

    await key(module, "d");
    await flush();
    expect(lastSnapshot(deps).sidebar.mode).toBe("overlay");
  });

  it("m toggles silent on and off", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    expect(lastSnapshot(deps).silent).toBe(false);

    await key(module, "m");
    await flush();
    expect(lastSnapshot(deps).silent).toBe(true);
    expect(deps.configService.getEffective()["silent"]).toBe(true);

    await key(module, "m");
    await flush();
    expect(lastSnapshot(deps).silent).toBe(false);
  });

  it("t toggles the active project's hibernated view: hidden, all, hidden", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const awake = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([awake]) });
    await openBeta(module, { hibernated: true });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(awake));
    const views = (): string[] => lastSnapshot(deps).sidebar.projects.map((p) => p.hibernatedView);

    const seen: string[][] = [];
    for (let i = 0; i < 2; i++) {
      await key(module, "t");
      await flush();
      seen.push(views());
    }
    expect(seen).toEqual([
      ["all", "hidden"],
      ["hidden", "hidden"],
    ]);
  });

  it("c collapses the active project as a header click does, and expands it", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a"], "a");
    await openBeta(module, { hibernated: false });
    const betaB = makeWorkspaceRef(gitProjectRef(projPath("/projects/beta")), "b");
    const dispatched = recordDispatches(deps);
    const collapsed = (): boolean[] => lastSnapshot(deps).sidebar.projects.map((p) => p.collapsed);

    await key(module, "c");
    await flush();
    expect(collapsed()).toEqual([true, false]);
    expect(stateValue(deps)).toEqual([PROJECT_REF]);
    // It moves on to the next expanded project.
    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: betaB, focus: false } },
    ]);

    // (The mocked switch does not land: "a" is still active.)
    await key(module, "c");
    await flush();
    expect(collapsed()).toEqual([false, false]);
    expect(stateValue(deps)).toEqual([]);
  });

  it("c is a no-op while Find is open", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a"], "a");
    await key(module, "f");
    await key(module, "c");
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(false);
  });

  it("t in Find toggles Find's view for every project: all, hidden", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a"], "a");
    await key(module, "f");
    await flush();
    expect(lastSnapshot(deps).sidebar.find).toEqual({ hibernatedView: "all" });

    const seen: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      await key(module, "t");
      await flush();
      seen.push(lastSnapshot(deps).sidebar.find?.hibernatedView);
    }
    expect(seen).toEqual(["hidden", "all"]);
    // The projects' own views are untouched.
    expect(lastSnapshot(deps).sidebar.projects[0]!.hibernatedView).toBe("hidden");
  });

  it("t is a no-op without an active workspace", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, {
      project: makeProject([makeWorkspace("b", { metadata: { hibernated: "true" } })]),
    });
    await emit(module, EVENT_WORKSPACE_SWITCHED, null);

    await key(module, "t");
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.hibernatedView).toBe("hidden");
  });

  it("up/down skip hibernated rows", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const a = makeWorkspace("a", { url: "http://127.0.0.1:1/a" });
    const b = makeWorkspace("b", { metadata: { hibernated: "true" } });
    const c = makeWorkspace("c", { url: "http://127.0.0.1:1/c" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a, b, c]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(c));
    const dispatched = recordDispatches(deps);

    // Order is b (hibernated, first), a, c: down from c wraps past b to a.
    await key(module, "down");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: a.ref, focus: false } },
    ]);
  });

  it("arrows and digits skip the workspaces of a collapsed project", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a"], "a");
    await openBeta(module, { hibernated: false });
    const betaB = makeWorkspaceRef(gitProjectRef(projPath("/projects/beta")), "b");
    const dispatched = recordDispatches(deps);

    await key(module, "down");
    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: betaB, focus: false } },
    ]);

    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: BETA_ID });
    dispatched.length = 0;
    await key(module, "down");
    await key(module, "right");
    await key(module, "2");
    expect(dispatched).toEqual([]);
  });

  it("left/right count a workspace without an agent as idle, before busy ones", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b", "c"], "a");
    await emit(module, EVENT_AGENT_STATUS_UPDATED, {
      workspaceRef: refOf("b"),
      projectRef: PROJECT_REF,
      projectId: PROJECT_ID,
      workspaceName: "b",
      active: false,
      status: { status: "busy", counts: { idle: 0, busy: 1 } },
    });
    const dispatched = recordDispatches(deps);

    await key(module, "right");

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: refOf("c"), focus: false } },
    ]);
  });

  it("left/right stay on the only idle workspace rather than leave it for a busy one", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b", "c"], "a");
    for (const name of ["a", "b", "c"]) {
      await emit(module, EVENT_AGENT_STATUS_UPDATED, {
        workspaceRef: refOf(name),
        projectRef: PROJECT_REF,
        projectId: PROJECT_ID,
        workspaceName: name,
        active: false,
        status:
          name === "a"
            ? { status: "idle", counts: { idle: 1, busy: 0 } }
            : { status: "busy", counts: { idle: 0, busy: 1 } },
      });
    }
    const dispatched = recordDispatches(deps);

    await key(module, "right");
    await key(module, "left");

    expect(dispatched).toEqual([]);
  });

  it("left/right do nothing when no workspace is idle", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b"], "a");
    for (const name of ["a", "b"]) {
      await emit(module, EVENT_AGENT_STATUS_UPDATED, {
        workspaceRef: refOf(name),
        projectRef: PROJECT_REF,
        projectId: PROJECT_ID,
        workspaceName: name,
        active: false,
        status: { status: "busy", counts: { idle: 0, busy: 1 } },
      });
    }
    const dispatched = recordDispatches(deps);

    await key(module, "right");
    await key(module, "left");

    expect(dispatched).toEqual([]);
  });

  it("collapsing the active workspace's project moves to the next expanded project", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a"], "a");
    await openBeta(module, { hibernated: false });
    const betaB = makeWorkspaceRef(gitProjectRef(projPath("/projects/beta")), "b");
    const dispatched = recordDispatches(deps);

    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });
    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: betaB, focus: false } },
    ]);

    // Collapsing a project the active workspace is not in moves nothing.
    dispatched.length = 0;
    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: BETA_ID });
    expect(dispatched).toEqual([]);
  });

  it("collapsing the last expanded project leaves nothing active", async () => {
    const deps = createDeps();
    await withWorkspaces(deps, ["a"], "a");
    const dispatched = recordDispatches(deps);

    emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });

    expect(dispatched).toEqual([
      { type: "workspace:switch", payload: { workspaceRef: null, focus: false } },
    ]);
  });

  it("f opens Find", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a"], "a");

    await key(module, "f");
    await flush();

    expect(lastSnapshot(deps).sidebar.find).toEqual({ hibernatedView: "all" });
  });

  it("enter deselects (switch to null) so the creation panel shows", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["main"], "main");
    const dispatched = recordDispatches(deps);

    await key(module, "enter");

    expect(dispatched).toEqual([{ type: "workspace:switch", payload: { workspaceRef: null } }]);
  });

  it("enter is a no-op when the creation panel is already showing", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["main"], null);
    const dispatched = recordDispatches(deps);

    await key(module, "enter");

    expect(dispatched).toEqual([]);
  });

  it("delete triggers the interactive remove flow for the active workspace", async () => {
    const deps = createDeps();
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    const module = await startModule(deps);
    await openProject(module, makeProject([workspace]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    const dispatched = recordDispatches(deps);

    await key(module, "delete");

    expect(dispatched).toEqual([
      {
        type: "workspace:delete",
        payload: {
          workspaceRef: workspace.ref,
          force: false,
          removeWorktree: true,
          interactive: true,
        },
      },
    ]);
  });

  it("delete is a no-op while the active workspace is still creating", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });
    const dispatched = recordDispatches(deps);

    await key(module, "delete");

    expect(dispatched).toEqual([]);
  });

  it("ignores unrecognized keys", async () => {
    const deps = createDeps();
    const module = await withWorkspaces(deps, ["a", "b"], "a");
    const dispatched = recordDispatches(deps);

    await key(module, "z");

    expect(dispatched).toEqual([]);
  });
});

// =============================================================================
// Background-focus suppression (the suppress-background-focus interceptor)
//
// A workspace an agent opens in the background asks to steal the view with
// stealFocus. While the sidebar is expanded (mode !== "workspace") that yank is
// jarring, so the interceptor downgrades the request to stealFocus: false. The
// open still happens; the arriving row flashes and picks up the "new" tag.
// =============================================================================

describe("PresentationModule - background-focus suppression", () => {
  /** The module's background-focus interceptor. */
  function interceptor(module: UiPresenter) {
    const found = (module.interceptors ?? []).find((i) => i.id === "suppress-background-focus");
    expect(found).toBeDefined();
    return found!;
  }

  /** A workspace:open intent from `source`, requesting focus (or as given). */
  function openIntent(source: WorkspaceOpenSource, stealFocus?: boolean): Intent {
    const payload: OpenWorkspacePayload = {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
      source,
      ...(stealFocus !== undefined && { stealFocus }),
    };
    return { type: INTENT_OPEN_WORKSPACE, payload };
  }

  function stealFocusOf(intent: Intent | null): boolean | undefined {
    return (intent?.payload as OpenWorkspacePayload | undefined)?.stealFocus;
  }

  /** Drive the presenter to workspace mode (an active, non-hibernated workspace). */
  async function toWorkspaceMode(deps: Deps): Promise<UiPresenter> {
    const module = await startModule(deps);
    const workspace = makeWorkspace("main", { url: "http://127.0.0.1:1/main" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();
    expect(lastSnapshot(deps).mode).toBe("workspace");
    return module;
  }

  it("never modifies non-open intents", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const other: Intent = { type: "workspace:switch", payload: { workspaceRef: null } };
    expect(await interceptor(module).before(other, NO_ORIGIN)).toBe(other);
  });

  for (const source of ["mcp", "api-server", "auto-workspace"] as const) {
    it(`downgrades stealFocus for a background ${source} open while the sidebar is expanded`, async () => {
      const deps = createDeps();
      // Steady state with no workspace ⇒ creation panel ⇒ hover (expanded).
      const module = await startModule(deps);
      expect(lastSnapshot(deps).mode).toBe("hover");

      const result = await interceptor(module).before(openIntent(source, true), NO_ORIGIN);
      expect(stealFocusOf(result)).toBe(false);
    });
  }

  it("downgrades an undefined (default-switch) stealFocus too", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const result = await interceptor(module).before(openIntent("mcp"), NO_ORIGIN);
    expect(stealFocusOf(result)).toBe(false);
  });

  it("leaves the open untouched when the sidebar is not expanded (workspace mode)", async () => {
    const deps = createDeps();
    const module = await toWorkspaceMode(deps);
    const intent = openIntent("mcp", true);
    const result = await interceptor(module).before(intent, NO_ORIGIN);
    expect(result).toBe(intent);
    expect(stealFocusOf(result)).toBe(true);
  });

  it("never touches interactive sources, even while expanded", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    expect(lastSnapshot(deps).mode).toBe("hover");

    for (const source of ["ui-ipc", "creation", "open-project"] as const) {
      const intent = openIntent(source, true);
      const result = await interceptor(module).before(intent, NO_ORIGIN);
      expect(result).toBe(intent);
      expect(stealFocusOf(result)).toBe(true);
    }
  });

  it("leaves an already-background open (stealFocus:false) unchanged", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const intent = openIntent("mcp", false);
    const result = await interceptor(module).before(intent, NO_ORIGIN);
    expect(result).toBe(intent);
    expect(stealFocusOf(result)).toBe(false);
  });

  it("suppresses in shortcut mode as well as hover", async () => {
    const deps = createDeps();
    const module = await toWorkspaceMode(deps);
    // Enter shortcut mode.
    await emit(module, EVENT_SHORTCUT_ACTIVE_CHANGED, { active: true });
    await flush();
    expect(lastSnapshot(deps).mode).toBe("shortcut");

    const result = await interceptor(module).before(openIntent("mcp", true), NO_ORIGIN);
    expect(stealFocusOf(result)).toBe(false);
  });
});

// =============================================================================
// An edited New workspace form (the keep-edited-creation-form interceptor)
//
// While the form is the main view and holds the user's input, only a switch the
// user asked for (origin ui, shortcut or notification) leaves it. Driven through
// the real dispatcher, with a stand-in workspace:switch that records each switch
// that got past the interceptors.
// =============================================================================

describe("PresentationModule - an edited New workspace form", () => {
  const a = makeWorkspace("a");
  const b = makeWorkspace("b");

  /** The presenter on the creation panel, with its interceptor on a recording dispatcher. */
  async function onTheForm(deps: Deps, edited: boolean) {
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a, b]) });
    await flush();
    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
    deps.formEdited = edited;

    const keep = (module.interceptors ?? []).find((i) => i.id === "keep-edited-creation-form");
    expect(keep).toBeDefined();
    deps.dispatcher.addInterceptor(keep!);
    const switches: unknown[] = [];
    const schemas = {
      type: INTENT_SWITCH_WORKSPACE,
      payload: z.unknown(),
      result: z.unknown(),
    } satisfies OperationSchemas;
    const operation: Operation<typeof schemas> = {
      id: "record-switch",
      schemas,
      execute: async (ctx) => {
        switches.push(ctx.intent.payload);
      },
    };
    deps.dispatcher.registerOperation(operation);
    return { module, switches };
  }

  /** Switch to `b` as a dispatch from `origin` would; resolves to whether it got through. */
  function switchFrom(deps: Deps, origin: DispatchOrigin | undefined): Promise<boolean> {
    return deps.dispatcher.dispatch(
      { type: INTENT_SWITCH_WORKSPACE, payload: { workspaceRef: b.ref } },
      origin === undefined ? undefined : { origin }
    ).accepted;
  }

  /** A fresh creation of `name` finishing in the background, inside a dispatch from `origin`. */
  async function backgroundCreation(
    deps: Deps,
    module: UiPresenter,
    origin: DispatchOrigin,
    name: string
  ): Promise<void> {
    await deps.dispatcher.withOrigin({ origin }, async () => {
      await emit(module, EVENT_WORKSPACE_LOADING, {
        projectRef: PROJECT_REF,
        workspaceName: name,
        stealFocus: false,
      });
      await emit(module, EVENT_WORKSPACE_CREATED, {
        projectId: PROJECT_ID,
        workspaceName: name,
        workspaceRef: makeWorkspaceRef(PROJECT_REF, name),
        projectRef: PROJECT_REF,
        branch: name,
        metadata: {},
        workspaceUrl: `http://127.0.0.1:1/${name}`,
        stealFocus: false,
        fresh: true,
      });
    });
    await flush();
  }

  it("a background creation finishing does not pull an edited form away", async () => {
    const deps = createDeps();
    const { module, switches } = await onTheForm(deps, true);

    await backgroundCreation(deps, module, "mcp", "agent-made");

    expect(switches).toEqual([]);
    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
  });

  it("a background creation finishing still lands on an untouched form", async () => {
    const deps = createDeps();
    const { module, switches } = await onTheForm(deps, false);

    await backgroundCreation(deps, module, "auto-workspace", "polled");

    expect(switches).toEqual([{ workspaceRef: makeWorkspaceRef(PROJECT_REF, "polled") }]);
  });

  const nonUser = [
    undefined,
    "mcp",
    "cli",
    "sidekick",
    "auto-workspace",
    "agent-hook",
    "startup",
    "app",
    "system",
  ] as const;
  for (const origin of nonUser) {
    it(`drops a switch from ${origin ?? "no origin"} while the form is edited`, async () => {
      const deps = createDeps();
      const { switches } = await onTheForm(deps, true);

      expect(await switchFrom(deps, origin)).toBe(false);
      expect(switches).toEqual([]);
    });
  }

  for (const origin of ["ui", "shortcut", "notification"] as const) {
    it(`lets the user's own switch (${origin}) leave an edited form`, async () => {
      const deps = createDeps();
      const { switches } = await onTheForm(deps, true);

      expect(await switchFrom(deps, origin)).toBe(true);
      expect(switches).toEqual([{ workspaceRef: b.ref }]);
    });
  }

  it("a sidebar click leaves an edited form", async () => {
    const deps = createDeps();
    const { switches } = await onTheForm(deps, true);

    emitUiEvent(deps, { kind: "switch-workspace", key: b.ref });
    await flush();

    expect(switches).toEqual([{ workspaceRef: b.ref }]);
  });

  it("lets any switch through while the form is not on screen", async () => {
    const deps = createDeps();
    const { module, switches } = await onTheForm(deps, true);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    await flush();

    expect(await switchFrom(deps, "mcp")).toBe(true);
    expect(switches).toEqual([{ workspaceRef: b.ref }]);
  });

  it("lets a switch through once the form is untouched again", async () => {
    const deps = createDeps();
    const { switches } = await onTheForm(deps, true);
    deps.formEdited = false;

    expect(await switchFrom(deps, "mcp")).toBe(true);
    expect(switches).toEqual([{ workspaceRef: b.ref }]);
  });
});

// =============================================================================
// Push logging
//
// Every push is logged twice: a bounded projection at `debug` (what a bug
// report captured at the default level carries) and the verbatim snapshot at
// `silly`. The projection drops exactly the three unbounded fields — dialog
// configs, frame URLs, and the hibernation screenshot's bytes.
// =============================================================================

describe("PresentationModule - reloadFrame", () => {
  it("reloads a mounted workspace's frame by its key", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();

    expect(module.reloadFrame(workspace.ref)).toBe(true);
    expect(deps.viewManager.reloadFrame).toHaveBeenCalledWith(keyOf("feat"));
  });

  it("does nothing for a hibernated workspace, which has no frame", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", {
      url: "http://127.0.0.1:1/feat",
      metadata: { hibernated: "true" },
    });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();

    expect(module.reloadFrame(workspace.ref)).toBe(false);
    expect(deps.viewManager.reloadFrame).not.toHaveBeenCalled();
  });

  it("does nothing for a workspace it does not know", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    expect(module.reloadFrame(makeWorkspaceRef(PROJECT_REF, "elsewhere"))).toBe(false);
    expect(deps.viewManager.reloadFrame).not.toHaveBeenCalled();
  });
});

describe("PresentationModule - push logging", () => {
  /** The context of the last `debug` "ui:state push", parsed back from JSON. */
  function loggedProjection(deps: Deps): Record<string, unknown> {
    const logger = deps.loggingService.getLogger("presenter")!;
    const call = logger.debug.mock.calls.filter(([message]) => message === "ui:state push").at(-1);
    expect(call).toBeDefined();
    return JSON.parse(call![1]!.state as string) as Record<string, unknown>;
  }

  it("projects frames to their keys and drops the IDE URLs", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:25448/?folder=/ws/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();

    expect(lastSnapshot(deps).frames).toEqual({ [keyOf("feat")]: workspace.url });
    expect(loggedProjection(deps).frames).toEqual([keyOf("feat")]);
  });

  it("projects dialogs to id + kind, dropping the config", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    // A create-workspace dialog carries one dropdown suggestion per branch —
    // 428 remote branches was 22.8 KB of the 26.7 KB snapshot in the report.
    module.dialog(
      {
        sections: [
          {
            type: "dropdown",
            id: "name",
            suggestions: [
              {
                items: Array.from({ length: 428 }, (_, i) => ({
                  value: `origin/feature-${i}`,
                  label: `origin/feature-${i}`,
                })),
              },
            ],
          },
        ],
      },
      { kind: "panel" }
    );
    await flush();

    const dialogs = lastSnapshot(deps).dialogs;
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.config.sections).toHaveLength(1);

    const projected = loggedProjection(deps);
    expect(projected.dialogs).toEqual([{ id: dialogs[0]!.id, kind: "panel" }]);
    expect(JSON.stringify(projected)).not.toContain("origin/feature-");
  });

  it("projects the hibernation screenshot to its length", async () => {
    const deps = createDeps();
    deps.fileSystem.readFileBuffer = vi.fn(() => Promise.resolve(Buffer.from("PNG")));
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { metadata: { hibernated: "true" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();
    await flush();

    const main = lastSnapshot(deps).main as { kind: string; screenshot: string };
    expect(main.screenshot).toMatch(/^data:image\/png;base64,/);
    expect(loggedProjection(deps).main).toEqual({
      kind: "hibernated",
      screenshot: main.screenshot.length,
      hibernatedAt: expect.any(String),
    });
    expect(JSON.stringify(loggedProjection(deps))).not.toContain("data:image");
  });

  it("preserves a null screenshot (the PNG read failed)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { metadata: { hibernated: "true" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();
    await flush();

    expect(lastSnapshot(deps).main).toEqual({
      kind: "hibernated",
      screenshot: null,
      hibernatedAt: expect.any(String),
    });
    expect(loggedProjection(deps).main).toEqual({
      kind: "hibernated",
      screenshot: null,
      hibernatedAt: expect.any(String),
    });
  });

  it("keeps rows, notifications and flags verbatim", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { metadata: { "tags.new": '{"color":"blue"}' } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await showNotification(module, { config: { title: "Update available", type: "info" } });
    await flush();

    const snapshot = lastSnapshot(deps);
    const projected = loggedProjection(deps);
    expect(projected.sidebar).toEqual(snapshot.sidebar);
    expect(projected.notifications).toEqual(snapshot.notifications);
    expect(projected.mode).toBe(snapshot.mode);
    expect(projected.theme).toBe(snapshot.theme);
    expect(projected.capturing).toBe(snapshot.capturing);
    expect(projected.silent).toBe(snapshot.silent);
  });

  it("logs the verbatim snapshot at silly", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { url: "http://127.0.0.1:25448/?folder=/ws/feat" });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await flush();

    const logger = deps.loggingService.getLogger("presenter")!;
    const call = logger.silly.mock.calls.filter(([message]) => message === "ui:state push").at(-1);
    expect(call).toBeDefined();
    expect(JSON.parse(call![1]!.snapshot as string)).toEqual(lastSnapshot(deps));
    // One line of each per push — silly is additive, not a replacement.
    expect(logger.silly.mock.calls.length).toBe(
      logger.debug.mock.calls.filter(([message]) => message === "ui:state push").length
    );
  });
});

describe("PresentationModule - attention highlight", () => {
  const ATTENTION = { sections: [], needsAttention: true };
  const IDLE_ATTENTION = { type: "idle", counts: { idle: 1, busy: 0, total: 1 } };

  /** The agent status of the named row in the latest snapshot. */
  function rowAgent(deps: Deps, name: string): unknown {
    const rows = lastSnapshot(deps).sidebar.projects[0]!.workspaces;
    return rows.find((row) => row.name === name)!.agent;
  }

  it("marks a workspace's row while a dialog opened against it waits on the user", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    const handle = module.dialog(ATTENTION, { kind: "modal", workspaceRef: workspace.ref });
    await flush();
    expect(rowAgent(deps, "feat")).toEqual(IDLE_ATTENTION);

    handle.close();
    await flush();
    expect(rowAgent(deps, "feat")).toEqual({ type: "none" });
  });

  it("marks the placeholder row of a workspace still being created", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });

    // The hook-trust question during after-worktree-created: the worktree
    // exists, but the row is still a pathless placeholder.
    const handle = module.dialog(ATTENTION, {
      kind: "modal",
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "feat"),
    });
    await flush();
    expect(rowAgent(deps, "feat")).toEqual(IDLE_ATTENTION);

    handle.close();
    await flush();
    expect(rowAgent(deps, "feat")).toEqual({ type: "none" });
  });

  it("matches the placeholder by the name it was given", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feature/x",
      projectRef: PROJECT_REF,
    });

    // `feature/x` lives in `feature%x`: the ref carries the name, not the directory.
    module.dialog(ATTENTION, {
      kind: "modal",
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "feature/x"),
    });
    await flush();

    expect(rowAgent(deps, "feature/x")).toEqual(IDLE_ATTENTION);
  });

  it("does not mark a placeholder for a same-named workspace of another project", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });

    module.dialog(ATTENTION, {
      kind: "modal",
      workspaceRef: workspaceRefIn(projPath("/projects/beta"), "feat"),
    });
    await flush();

    expect(rowAgent(deps, "feat")).toEqual({ type: "none" });
  });
});

// =============================================================================
// Fresh idle rows (new since the user last saw them)
// =============================================================================

describe("PresentationModule - fresh idle rows", () => {
  const IDLE = { status: "idle", counts: { idle: 1, busy: 0 } } as const;
  const BUSY = { status: "busy", counts: { idle: 0, busy: 1 } } as const;
  const MIXED = { status: "mixed", counts: { idle: 1, busy: 1 } } as const;
  const main = makeWorkspace("main");
  const feat = makeWorkspace("feat");

  /** Project alpha with main and feat open, main active. */
  async function onMain(deps: Deps): Promise<UiPresenter> {
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([main, feat]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(main));
    return module;
  }

  async function report(
    module: IntentModule,
    workspace: Workspace,
    status: typeof IDLE | typeof BUSY | typeof MIXED
  ): Promise<void> {
    await emit(module, EVENT_AGENT_STATUS_UPDATED, {
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      active: false,
      status,
    });
  }

  async function isFresh(deps: Deps, name: string): Promise<boolean> {
    await flush();
    const rows = lastSnapshot(deps).sidebar.projects[0]!.workspaces;
    return rows.find((row) => row.name === name)!.fresh;
  }

  it("marks a workspace that finished out of sight, until the user goes there", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    await report(module, feat, BUSY);
    await report(module, feat, IDLE);
    expect(await isFresh(deps, "feat")).toBe(true);

    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    expect(await isFresh(deps, "feat")).toBe(false);
  });

  it("stays seen when it finishes while the user is on it", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    await report(module, main, BUSY);
    await report(module, main, IDLE);

    expect(await isFresh(deps, "main")).toBe(false);
  });

  it("counts the active workspace as unseen while the window has no focus", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    deps.windowManager.setFocused(false);
    await report(module, main, BUSY);
    await report(module, main, IDLE);
    expect(await isFresh(deps, "main")).toBe(true);

    deps.windowManager.setFocused(true);
    expect(await isFresh(deps, "main")).toBe(false);
  });

  it("marks an agent that connects idle", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    await report(module, feat, IDLE);

    expect(await isFresh(deps, "feat")).toBe(true);
  });

  describe("in a collapsed project", () => {
    /** Nothing active, alpha collapsed after `before` was reported for feat. */
    async function collapsed(
      deps: Deps,
      before?: typeof IDLE | typeof BUSY | typeof MIXED
    ): Promise<UiPresenter> {
      const module = await startModule(deps);
      await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([main, feat]) });
      if (before !== undefined) await report(module, feat, before);
      emitUiEvent(deps, { kind: "toggle-project-collapsed", projectId: PROJECT_ID });
      expect(stateValue(deps)).toEqual([PROJECT_REF]);
      return module;
    }

    it.each([
      ["busy", BUSY],
      ["mixed", MIXED],
    ])("a workspace turning idle from %s expands it", async (_, before) => {
      const deps = createDeps();
      const module = await collapsed(deps, before);
      await report(module, feat, IDLE);
      await flush();

      expect(stateValue(deps)).toEqual([]);
      expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(false);
    });

    it.each([
      ["an agent connecting idle", undefined, IDLE],
      ["a repeated idle report", IDLE, IDLE],
      ["one of several agents finishing", BUSY, MIXED],
      ["an agent starting to work", IDLE, BUSY],
    ])("%s keeps it collapsed", async (_, before, next) => {
      const deps = createDeps();
      const module = await collapsed(deps, before);
      await report(module, feat, next);

      expect(stateValue(deps)).toEqual([PROJECT_REF]);
    });
  });

  it("waits for the last busy session: mixed is still working", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    await report(module, feat, IDLE);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(main));
    await report(module, feat, MIXED);
    expect(await isFresh(deps, "feat")).toBe(false);

    await report(module, feat, IDLE);
    expect(await isFresh(deps, "feat")).toBe(true);
  });

  it("an idle report that changes nothing does not mark a seen workspace again", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    await report(module, feat, IDLE);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(main));
    await report(module, feat, IDLE);

    expect(await isFresh(deps, "feat")).toBe(false);
  });

  it("keeps a waiting question fresh, even on the active workspace, until it closes", async () => {
    const deps = createDeps();
    const module = await onMain(deps);
    await report(module, main, IDLE);
    const handle = module.dialog(
      { sections: [], needsAttention: true },
      { kind: "modal", workspaceRef: main.ref }
    );
    expect(await isFresh(deps, "main")).toBe(true);

    handle.close();
    expect(await isFresh(deps, "main")).toBe(false);
  });
});

describe("PresentationModule - leaving a seen idle workspace", () => {
  const IDLE = { status: "idle", counts: { idle: 1, busy: 0 } } as const;
  const BUSY = { status: "busy", counts: { idle: 0, busy: 1 } } as const;
  const main = makeWorkspace("main");
  const feat = makeWorkspace("feat");

  /** Project alpha with main and feat open, main active; agent:notice-seen recorded. */
  async function onMain(deps: Deps): Promise<{ module: UiPresenter; seen: WorkspaceRef[] }> {
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([main, feat]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(main));
    await flush();
    const seen: WorkspaceRef[] = [];
    const real = deps.dispatcher;
    deps.dispatcher = {
      dispatch: ((intent: Parameters<Deps["dispatcher"]["dispatch"]>[0]) => {
        if (intent.type === "agent:notice-seen") {
          seen.push((intent.payload as { workspaceRef: WorkspaceRef }).workspaceRef);
          return Promise.resolve();
        }
        return real.dispatch(intent);
      }) as Deps["dispatcher"]["dispatch"],
      withOrigin: real.withOrigin.bind(real),
    } as unknown as Deps["dispatcher"];
    return { module, seen };
  }

  async function report(
    module: IntentModule,
    workspace: Workspace,
    status: typeof IDLE | typeof BUSY
  ): Promise<void> {
    await emit(module, EVENT_AGENT_STATUS_UPDATED, {
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      active: false,
      status,
    });
  }

  it("tells the agent once the user leaves a workspace they saw idle", async () => {
    const deps = createDeps();
    const { module, seen } = await onMain(deps);
    await report(module, feat, BUSY);
    await report(module, feat, IDLE);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await flush();
    expect(seen).toEqual([]);

    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(main));
    await flush();
    expect(seen).toEqual([feat.ref]);
  });

  it("tells it when an idle the user watched arrive is left", async () => {
    const deps = createDeps();
    const { module, seen } = await onMain(deps);
    await report(module, main, BUSY);
    await report(module, main, IDLE);
    await flush();
    expect(seen).toEqual([]);

    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await flush();
    expect(seen).toEqual([main.ref]);
  });

  it("says nothing for a workspace left unseen: the window had no focus", async () => {
    const deps = createDeps();
    const { module, seen } = await onMain(deps);
    deps.windowManager.setFocused(false);
    await report(module, main, BUSY);
    await report(module, main, IDLE);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await flush();

    expect(seen).toEqual([]);
  });

  it("says nothing for a workspace left busy", async () => {
    const deps = createDeps();
    const { module, seen } = await onMain(deps);
    await report(module, main, BUSY);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await flush();

    expect(seen).toEqual([]);
  });

  it("tells it on every visit that leaves it idle: the agent decides what is a notice", async () => {
    const deps = createDeps();
    const { module, seen } = await onMain(deps);
    await report(module, main, BUSY);
    await report(module, main, IDLE);
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await flush();
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(main));
    await flush();
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await flush();

    expect(seen).toEqual([main.ref, main.ref]);
  });
});

// =============================================================================
// Sidebar notifications (notification:show / notification:close hooks)
// =============================================================================

describe("PresentationModule - sidebar notifications", () => {
  it("renders an attached card with its workspace's row key and name", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { metadata: { title: "Login form" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    await showNotification(module, {
      config: { title: "Build done", type: "info" },
      workspaceRef: workspace.ref,
    });
    await flush();

    const [card] = lastSnapshot(deps).notifications;
    const row = lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    expect(card!.workspace).toEqual({ key: row.key, name: "Login form" });
  });

  it("names an attached card's workspace by its agent's title when it has none", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat", { metadata: { "agent-title": "Session title" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    await showNotification(module, {
      config: { title: "Build done", type: "info" },
      workspaceRef: workspace.ref,
    });
    await flush();

    expect(lastSnapshot(deps).notifications[0]!.workspace?.name).toBe("Session title");
  });

  it("leaves an unattached card without a workspace", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    await showNotification(module, { config: { title: "Update available", type: "info" } });
    await flush();

    expect(lastSnapshot(deps).notifications[0]!.workspace).toBeUndefined();
  });

  it("closes an attached card, and answers its waiter null, when the workspace is deleted", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("feat");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });

    const answer = showNotification(module, {
      config: { title: "Deploy?", type: "info", actions: [{ id: "yes", label: "Yes" }] },
      workspaceRef: workspace.ref,
      wait: true,
    });
    await flush();
    expect(lastSnapshot(deps).notifications).toHaveLength(1);

    await emit(module, EVENT_WORKSPACE_DELETED, {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
    });
    await flush();

    expect(await answer).toEqual({ choice: null });
    expect(lastSnapshot(deps).notifications).toEqual([]);
  });

  it("answers a waiter with the clicked button and closes the card", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    const answer = showNotification(module, {
      config: { title: "Deploy?", type: "info", actions: [{ id: "yes", label: "Yes" }] },
      wait: true,
    });
    await flush();
    const [card] = lastSnapshot(deps).notifications;

    emitUiEvent(deps, { kind: "notification-event", notificationId: card!.id, actionId: "yes" });
    await flush();

    expect(await answer).toEqual({ choice: "yes" });
    expect(lastSnapshot(deps).notifications).toEqual([]);
  });

  it("answers missing, rather than failing, for a card that is gone", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    // A failed dispatch is logged as an app error; a dismissed card is not one.
    await expect(
      showNotification(module, { config: { title: "Heads up", type: "info" }, id: "ntf-99" })
    ).resolves.toEqual({ missing: true });
  });

  it("closes a card on dismiss even when nothing waits on it", async () => {
    const deps = createDeps();
    const module = await startModule(deps);

    const result = await showNotification(module, {
      config: { title: "Hook failed", type: "error", dismissible: true },
    });
    await flush();
    expect(lastSnapshot(deps).notifications).toHaveLength(1);

    emitUiEvent(deps, {
      kind: "notification-event",
      notificationId: (result as { id: string }).id,
      actionId: "dismiss",
    });
    await flush();

    expect(lastSnapshot(deps).notifications).toEqual([]);
  });
});

describe("PresentationModule - running repository hooks", () => {
  const FEAT_REF = makeWorkspaceRef(PROJECT_REF, "feat");

  function openHook(
    workspaceName: string,
    cancel: () => void = vi.fn(),
    phase: "open" | "delete" = "open"
  ) {
    return {
      workspaceRef: makeWorkspaceRef(PROJECT_REF, workspaceName),
      workspaceName,
      entry: "after-worktree-created",
      phase,
      cancel,
    };
  }

  /** The Cancel buttons on the current system dialog, as [id, label]. */
  function cancelButtons(deps: Deps): Array<[string, string]> {
    const buttons: Array<[string, string]> = [];
    for (const section of currentSystemDialog(deps).config.sections as Array<{
      type: string;
      items?: Array<{ type?: string; id: string; label?: string }>;
    }>) {
      if (section.type !== "group") continue;
      for (const item of section.items ?? []) buttons.push([item.id, item.label ?? ""]);
    }
    return buttons;
  }

  function click(deps: Deps, actionId: string): void {
    const { id } = currentSystemDialog(deps);
    emitUiEvent(deps, { kind: "dialog-action", dialogId: id, actionId });
  }

  it("offers a Cancel per hook on the startup screen, each naming its workspace", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);
    await module.hooks![APP_START_OPERATION_ID]!.start!.handler({
      intent: { type: "app:start", payload: {} },
    } as never);

    const cancelA = vi.fn();
    module.trackRunningHook(openHook("a", cancelA));
    module.trackRunningHook(openHook("b"));
    await flush();

    expect(currentSystemDialog(deps).kind).toBe("modal");
    expect(currentSystemDialog(deps).config.sections[0]).toEqual({
      type: "progress",
      style: "spinner",
      items: [
        { id: "status", label: "Loading workspace...", status: "running" },
        { id: "hook-0", label: "Running after-worktree-created (a)", status: "running" },
        { id: "hook-1", label: "Running after-worktree-created (b)", status: "running" },
      ],
    });
    expect(cancelButtons(deps)).toEqual([
      ["cancel-hook:0", "Cancel after-worktree-created (a)"],
      ["cancel-hook:1", "Cancel after-worktree-created (b)"],
    ]);

    click(deps, "cancel-hook:0");
    expect(cancelA).toHaveBeenCalledTimes(1);
  });

  /** A password manager run: hooks of one group. */
  function secretsRun(workspaceName: string, cancel: () => void = vi.fn()) {
    return {
      ...openHook(workspaceName, cancel),
      entry: "password manager (op)",
      group: "Loading secrets (op)",
    };
  }

  it("gives a group of hooks one row and one Cancel on the startup screen", async () => {
    const deps = createDeps();
    const module = createPresentationModule(deps);
    connect(deps);
    await module.hooks![APP_START_OPERATION_ID]!.start!.handler({
      intent: { type: "app:start", payload: {} },
    } as never);

    const cancels = ["a", "b", "c", "d"].map((name) => {
      const cancel = vi.fn();
      module.trackRunningHook(secretsRun(name, cancel));
      return cancel;
    });
    await flush();

    expect(currentSystemDialog(deps).config.sections[0]).toMatchObject({
      items: [
        { id: "status" },
        { label: "Loading secrets (op): a, b and 2 more", status: "running" },
      ],
    });
    expect(cancelButtons(deps)).toEqual([["cancel-group:Loading secrets (op)", "Cancel"]]);

    click(deps, "cancel-group:Loading secrets (op)");
    for (const cancel of cancels) expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("offers Cancel on the loading panel of the workspace being created", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]) });
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "feat",
      projectRef: PROJECT_REF,
    });

    const cancel = vi.fn();
    const untrack = module.trackRunningHook(openHook("feat", cancel));
    await flush();

    expect(currentSystemDialog(deps).kind).toBe("panel");
    expect(cancelButtons(deps)).toEqual([["cancel-hook:0", "Cancel"]]);
    click(deps, "cancel-hook:0");
    expect(cancel).toHaveBeenCalledTimes(1);

    // The hook ending takes its row and Cancel with it; the workspace still loads.
    untrack();
    await flush();
    expect(currentSystemDialog(deps).config.sections).toEqual([LOADING_SPINNER]);
  });

  it("covers a running open hook of the active workspace that is not being created (a wake)", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const feat = makeWorkspace("feat", { metadata: { hibernated: "true" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([feat]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));

    const untrack = module.trackRunningHook(openHook("feat"));
    await flush();
    expect(currentSystemDialog(deps).kind).toBe("panel");
    expect(cancelButtons(deps)).toEqual([["cancel-hook:0", "Cancel"]]);

    untrack();
    await flush();
    expect(lastSnapshot(deps).dialogs).toEqual([]);
  });

  describe("a hook no loading surface shows", () => {
    function notificationCards(deps: Deps) {
      return lastSnapshot(deps).notifications;
    }

    it("gets a notification with Cancel once it has run past the grace period", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const deps = createDeps();
        const module = createPresentationModule(deps);
        connect(deps);
        await emit(module, EVENT_APP_STARTED, {});
        await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([makeWorkspace("main")]) });

        const cancel = vi.fn();
        const untrack = module.trackRunningHook(openHook("feat", cancel));
        await vi.advanceTimersByTimeAsync(0);
        // A hook that finishes quickly never flashes a card.
        expect(notificationCards(deps)).toEqual([]);

        await vi.advanceTimersByTimeAsync(1500);
        const [card] = notificationCards(deps);
        expect(card?.config).toEqual({
          type: "spinner",
          title: "Running after-worktree-created",
          message: "feat in alpha",
          actions: [{ id: "cancel", label: "Cancel", variant: "secondary" }],
        });

        emitUiEvent(deps, {
          kind: "notification-event",
          notificationId: card!.id,
          actionId: "cancel",
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(cancel).toHaveBeenCalledTimes(1);

        untrack();
        await vi.advanceTimersByTimeAsync(0);
        expect(notificationCards(deps)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    describe("of a group", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      async function started() {
        const deps = createDeps();
        const module = createPresentationModule(deps);
        connect(deps);
        await emit(module, EVENT_APP_STARTED, {});
        return { deps, module };
      }

      it("shares one notification, which outlives a gap between hooks", async () => {
        const { deps, module } = await started();
        const untrackA = module.trackRunningHook(secretsRun("a"));
        await vi.advanceTimersByTimeAsync(1500);
        const untrackB = module.trackRunningHook(secretsRun("b"));
        await vi.advanceTimersByTimeAsync(0);

        const [card, ...others] = notificationCards(deps);
        expect(others).toEqual([]);
        expect(card?.config).toEqual({
          type: "spinner",
          title: "Loading secrets (op)",
          message: "a, b",
          actions: [{ id: "cancel", label: "Cancel", variant: "secondary" }],
        });

        untrackA();
        untrackB();
        await vi.advanceTimersByTimeAsync(1900);
        const untrackC = module.trackRunningHook(secretsRun("c"));
        await vi.advanceTimersByTimeAsync(1000);
        expect(notificationCards(deps)).toMatchObject([{ id: card!.id, config: { message: "c" } }]);

        untrackC();
        await vi.advanceTimersByTimeAsync(2000);
        expect(notificationCards(deps)).toEqual([]);
      });

      it("cancels every hook of the group, and does not come back for them", async () => {
        const { deps, module } = await started();
        const cancels = [vi.fn(), vi.fn()];
        module.trackRunningHook(secretsRun("a", cancels[0]));
        module.trackRunningHook(secretsRun("b", cancels[1]));
        await vi.advanceTimersByTimeAsync(1500);

        emitUiEvent(deps, {
          kind: "notification-event",
          notificationId: notificationCards(deps)[0]!.id,
          actionId: "cancel",
        });
        await vi.advanceTimersByTimeAsync(3000);

        for (const cancel of cancels) expect(cancel).toHaveBeenCalledTimes(1);
        expect(notificationCards(deps)).toEqual([]);
      });

      it("shows no notification while its only hook is on the loading panel", async () => {
        const { deps, module } = await started();
        const feat = makeWorkspace("feat", { metadata: { hibernated: "true" } });
        await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([feat]) });
        module.trackRunningHook(secretsRun("feat"));
        await vi.advanceTimersByTimeAsync(1500);
        expect(notificationCards(deps)).toHaveLength(1);

        await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
        await vi.advanceTimersByTimeAsync(0);
        expect(notificationCards(deps)).toEqual([]);
        expect(cancelButtons(deps)).toEqual([["cancel-hook:0", "Cancel"]]);
      });
    });

    it("trades its notification for the loading panel when its workspace becomes active", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const deps = createDeps();
        const module = createPresentationModule(deps);
        connect(deps);
        await emit(module, EVENT_APP_STARTED, {});
        const feat = makeWorkspace("feat", { metadata: { hibernated: "true" } });
        await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([feat]) });

        module.trackRunningHook(openHook("feat"));
        await vi.advanceTimersByTimeAsync(1500);
        expect(notificationCards(deps)).toHaveLength(1);

        await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
        await vi.advanceTimersByTimeAsync(0);
        expect(notificationCards(deps)).toEqual([]);
        expect(currentSystemDialog(deps).kind).toBe("panel");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("leaves a deletion hook to the deletion panel, which cancels by workspace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const deps = createDeps();
      const module = createPresentationModule(deps);
      connect(deps);
      await emit(module, EVENT_APP_STARTED, {});

      const cancelFeat = vi.fn();
      const cancelOther = vi.fn();
      module.trackRunningHook(openHook("feat", cancelFeat, "delete"));
      module.trackRunningHook(openHook("other", cancelOther, "delete"));
      await vi.advanceTimersByTimeAsync(1500);

      expect(lastSnapshot(deps).notifications).toEqual([]);
      expect(lastSnapshot(deps).dialogs).toEqual([]);

      module.cancelRunningHooks(FEAT_REF);
      expect(cancelFeat).toHaveBeenCalledTimes(1);
      expect(cancelOther).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// =============================================================================
// Loading rows (discovered workspaces not opened yet) and the startup screen
// =============================================================================

describe("PresentationModule - loading rows", () => {
  function recordDispatches(deps: Deps): Array<{ type: string; payload: unknown }> {
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    return dispatched;
  }

  function rows(deps: Deps): Array<[string, string, boolean]> {
    return lastSnapshot(deps).sidebar.projects.flatMap((project) =>
      project.workspaces.map((w): [string, string, boolean] => [w.name, w.status, w.active])
    );
  }

  function createdPayload(workspace: Workspace): unknown {
    return {
      projectId: PROJECT_ID,
      workspaceName: workspace.name,
      workspaceRef: workspace.ref,
      projectRef: PROJECT_REF,
      ...descriptionOf(workspace),
      metadata: workspace.metadata,
      workspaceUrl: `http://127.0.0.1:1/${workspace.name}`,
      stealFocus: false,
      fresh: false,
      source: "open-project",
    };
  }

  function failedPayload(workspace: Workspace, error: string): unknown {
    return {
      workspaceName: workspace.name,
      projectRef: PROJECT_REF,
      error,
      source: "open-project",
    };
  }

  const FAILED_PANEL = (error: string): unknown[] => [
    { type: "text", content: "Could not open workspace", style: "heading" },
    { type: "text", content: error, style: "error" },
    {
      type: "group",
      items: [
        { type: "button", id: "retry-open", label: "Retry", variant: "primary" },
        { type: "button", id: "delete-failed-open", label: "Delete", variant: "secondary" },
      ],
    },
  ];

  function click(deps: Deps, actionId: string): void {
    const { id } = currentSystemDialog(deps);
    emitUiEvent(deps, { kind: "dialog-action", dialogId: id, actionId });
  }

  it("an announced awake workspace loads until workspace:created; a hibernated one does not", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const awake = makeWorkspace("a");
    const asleep = makeWorkspace("b", { metadata: { hibernated: "true" } });
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([awake, asleep]) });
    await flush();

    // The hibernated row sorts first.
    expect(rows(deps)).toEqual([
      ["b", "ready", false],
      ["a", "loading", false],
    ]);
    expect(lastSnapshot(deps).frames).toEqual({});

    await emit(module, EVENT_WORKSPACE_CREATED, createdPayload(awake));
    await flush();

    expect(rows(deps)).toEqual([
      ["b", "ready", false],
      ["a", "ready", false],
    ]);
    expect(lastSnapshot(deps).frames).toEqual({ [keyOf("a")]: "http://127.0.0.1:1/a" });
  });

  it("an active loading workspace shows the loading panel over its missing frame", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await flush();

    expect(lastSnapshot(deps).main).toEqual({ kind: "workspace", frameKey: keyOf("a") });
    expect(currentSystemDialog(deps).kind).toBe("panel");
    expect(currentSystemDialog(deps).config.sections).toEqual([LOADING_SPINNER]);
    expect(lastSnapshot(deps).mode).not.toBe("dialog");
  });

  it("a loading workspace can be neither hibernated nor deleted from the keyboard", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    const dispatched = recordDispatches(deps);

    await emit(module, EVENT_SHORTCUT_KEY_PRESSED, { key: "h" });
    await emit(module, EVENT_SHORTCUT_KEY_PRESSED, { key: "delete" });

    expect(dispatched).toEqual([]);
  });

  it("a reopen that fails keeps its row, with the reason, and a panel offering Retry and Delete", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await emit(module, EVENT_WORKSPACE_CREATE_FAILED, failedPayload(workspace, "agent crashed"));
    await flush();

    const row = lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!;
    expect(row).toMatchObject({ status: "open-failed", openError: "agent crashed", active: true });
    expect(currentSystemDialog(deps).kind).toBe("panel");
    expect(currentSystemDialog(deps).config.sections).toEqual(FAILED_PANEL("agent crashed"));

    const dispatched = recordDispatches(deps);
    click(deps, "delete-failed-open");
    expect(dispatched).toEqual([
      {
        type: INTENT_DELETE_WORKSPACE,
        payload: {
          workspaceRef: workspace.ref,
          force: false,
          removeWorktree: true,
          interactive: true,
        },
      },
    ]);
  });

  it("Retry — from the panel or the row — opens it again, loading until it lands or fails anew", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const workspace = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([workspace]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(workspace));
    await emit(module, EVENT_WORKSPACE_CREATE_FAILED, failedPayload(workspace, "first"));
    await flush();
    const dispatched = recordDispatches(deps);

    click(deps, "retry-open");
    await flush();
    expect(dispatched).toEqual([
      { type: "workspace:wake", payload: { workspaceRef: workspace.ref, source: "ui-ipc" } },
    ]);
    expect(rows(deps)).toEqual([["a", "loading", true]]);
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]!.openError).toBeUndefined();

    // The wake failed before reaching workspace:open.
    await emit(module, EVENT_WORKSPACE_WAKE_FAILED, {
      workspaceRef: workspace.ref,
      error: "second",
    });
    await flush();
    expect(lastSnapshot(deps).sidebar.projects[0]!.workspaces[0]).toMatchObject({
      status: "open-failed",
      openError: "second",
    });

    // The row's Retry echoes the key as wake-workspace.
    dispatched.length = 0;
    emitUiEvent(deps, { kind: "wake-workspace", key: keyOf("a") });
    await flush();
    expect(dispatched).toEqual([
      { type: "workspace:wake", payload: { workspaceRef: workspace.ref, source: "ui-ipc" } },
    ]);

    await emit(module, EVENT_WORKSPACE_CREATED, { ...(createdPayload(workspace) as object) });
    await flush();
    expect(rows(deps)).toEqual([["a", "ready", true]]);
  });

  it("a background creation's placeholder takes the view on click and becomes active once created", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const feat = makeWorkspace("feat", { url: "http://127.0.0.1:1/feat" });
    await openProject(module, makeProject([feat]));
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(feat));
    await emit(module, EVENT_WORKSPACE_LOADING, {
      workspaceName: "deps",
      projectRef: PROJECT_REF,
      stealFocus: false,
    });
    const dispatched = recordDispatches(deps);

    emitUiEvent(deps, { kind: "switch-workspace", key: keyOf("deps") });
    await flush();
    expect(dispatched).toEqual([]);
    expect(rows(deps)).toEqual([
      ["deps", "creating", true],
      ["feat", "ready", false],
    ]);
    expect(currentSystemDialog(deps).config.sections).toEqual([LOADING_SPINNER]);

    await emit(module, EVENT_WORKSPACE_CREATED, {
      projectId: PROJECT_ID,
      workspaceName: "deps" as WorkspaceName,
      workspaceRef: makeWorkspaceRef(PROJECT_REF, "deps"),
      projectRef: PROJECT_REF,
      branch: "deps",
      metadata: {},
      workspaceUrl: "http://127.0.0.1:1/deps",
      fresh: true,
      stealFocus: false,
    });
    expect(dispatched).toEqual([
      {
        type: "workspace:switch",
        payload: { workspaceRef: makeWorkspaceRef(PROJECT_REF, "deps") },
      },
    ]);
  });
});

describe("PresentationModule - startup screen", () => {
  const BETA_PATH = projPath("/projects/beta");

  function trackOpens(module: UiPresenter) {
    const found = (module.interceptors ?? []).find((i) => i.id === "track-startup-opens");
    expect(found).toBeDefined();
    return found!;
  }

  async function toRunning(deps: Deps): Promise<UiPresenter> {
    const module = createPresentationModule(deps);
    connect(deps);
    await module.hooks![APP_START_OPERATION_ID]!.start!.handler({
      intent: { type: "app:start", payload: {} },
    } as never);
    return module;
  }

  it("ends once every startup project:open announced itself or failed, landing on the topmost awake row", async () => {
    const deps = createDeps();
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    // The workspace the lifecycle module reports active.
    let active: WorkspaceLocator | null = null;
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        if (intent.type === INTENT_GET_ACTIVE_WORKSPACE) return Promise.resolve(active);
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    const module = await toRunning(deps);

    for (const path of [PROJECT_PATH, BETA_PATH]) {
      const intent: Intent = { type: INTENT_OPEN_PROJECT, payload: { path } };
      expect(await trackOpens(module).before(intent, NO_ORIGIN)).toBe(intent);
    }

    const zeta = makeWorkspace("zeta");
    const asleep = makeWorkspace("alpha", { metadata: { hibernated: "true" } });
    const beta = makeWorkspace("beta");
    // Quicker discovery elsewhere already landed on zeta.
    await emit(module, EVENT_PROJECT_OPENED, {
      project: makeProject([zeta, asleep, beta]),
      path: PROJECT_PATH,
    });
    active = { projectId: PROJECT_ID, workspaceName: zeta.name, ref: zeta.ref };
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(zeta));
    await flush();
    expect(lastSnapshot(deps).main).toEqual({ kind: "starting" });
    expect(currentSystemDialog(deps).kind).toBe("modal");
    expect(dispatched).toEqual([]);

    await emit(module, EVENT_PROJECT_OPEN_FAILED, { path: BETA_PATH, reason: "not a repository" });
    await flush();

    // The topmost awake row, whichever project announced itself first.
    expect(dispatched).toEqual([{ type: "workspace:switch", payload: { workspaceRef: beta.ref } }]);
    active = { projectId: PROJECT_ID, workspaceName: beta.name, ref: beta.ref };
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(beta));
    await flush();
    expect(lastSnapshot(deps).main).toEqual({ kind: "workspace", frameKey: keyOf("beta") });
    expect(rows(deps)).toEqual([
      ["alpha", "ready", false],
      ["beta", "loading", true],
      ["zeta", "loading", false],
    ]);
    // The startup modal gave way to the active workspace's loading panel.
    expect(currentSystemDialog(deps).kind).toBe("panel");
  });

  it.each([
    ["", PROJECT_REF],
    [", collapsed by a ref from before project types", `ch::local::${PROJECT_PATH}`],
  ])("lands in an expanded project rather than a collapsed one above it%s", async (_, saved) => {
    const deps = createDeps();
    (deps.stateService.values as Map<string, unknown>).set("sidebar.collapsed-projects", [saved]);
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        if (intent.type === INTENT_GET_ACTIVE_WORKSPACE) return Promise.resolve(null);
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    const module = await toRunning(deps);
    for (const path of [PROJECT_PATH, BETA_PATH]) {
      await trackOpens(module).before({ type: INTENT_OPEN_PROJECT, payload: { path } }, NO_ORIGIN);
    }

    // "alpha" (collapsed) sorts above "beta" (expanded).
    await emit(module, EVENT_PROJECT_OPENED, {
      project: makeProject([makeWorkspace("a")]),
      path: PROJECT_PATH,
    });
    await openBeta(module, { hibernated: false, startupPath: BETA_PATH });
    await flush();

    const betaB = makeWorkspaceRef(gitProjectRef(BETA_PATH), "b");
    expect(dispatched).toEqual([{ type: "workspace:switch", payload: { workspaceRef: betaB } }]);
    expect(stateValue(deps)).toEqual([PROJECT_REF]);
  });

  it("lands on nothing when no expanded project has an awake row", async () => {
    const deps = createDeps();
    (deps.stateService.values as Map<string, unknown>).set("sidebar.collapsed-projects", [
      PROJECT_REF,
    ]);
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        if (intent.type === INTENT_GET_ACTIVE_WORKSPACE) return Promise.resolve(null);
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    const module = await toRunning(deps);
    for (const path of [PROJECT_PATH, BETA_PATH]) {
      await trackOpens(module).before({ type: INTENT_OPEN_PROJECT, payload: { path } }, NO_ORIGIN);
    }

    const a = makeWorkspace("a");
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a]), path: PROJECT_PATH });
    await openBeta(module, { hibernated: true, startupPath: BETA_PATH });
    await flush();

    // Nothing to land on: the creation panel, and the project stays collapsed.
    expect(dispatched).toEqual([]);
    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(true);
  });

  it("a landing that arrived before the end of startup does not expand, and is undone", async () => {
    const deps = createDeps();
    (deps.stateService.values as Map<string, unknown>).set("sidebar.collapsed-projects", [
      PROJECT_REF,
    ]);
    const a = makeWorkspace("a");
    const dispatched: Array<{ type: string; payload: unknown }> = [];
    deps.dispatcher = {
      dispatch: vi.fn((intent: { type: string; payload: unknown }) => {
        if (intent.type === INTENT_GET_ACTIVE_WORKSPACE) {
          return Promise.resolve({ projectId: PROJECT_ID, workspaceName: a.name, ref: a.ref });
        }
        dispatched.push(intent);
        return Promise.resolve();
      }),
      withOrigin: <T>(_options: unknown, fn: () => T): T => fn(),
    } as unknown as Deps["dispatcher"];
    const module = await toRunning(deps);
    await trackOpens(module).before(
      { type: INTENT_OPEN_PROJECT, payload: { path: PROJECT_PATH } },
      NO_ORIGIN
    );

    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([a]) });
    await emit(module, EVENT_WORKSPACE_SWITCHED, switchedPayload(a));
    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(true);

    // The open never announced itself under its path: app:started ends startup.
    await emit(module, EVENT_APP_STARTED, {});
    await flush();

    expect(dispatched).toEqual([{ type: "workspace:switch", payload: { workspaceRef: null } }]);
    expect(lastSnapshot(deps).sidebar.projects[0]!.collapsed).toBe(true);
  });

  it("ignores project:opens outside startup", async () => {
    const deps = createDeps();
    const module = await startModule(deps);
    const intent: Intent = { type: INTENT_OPEN_PROJECT, payload: { path: PROJECT_PATH } };
    expect(await trackOpens(module).before(intent, NO_ORIGIN)).toBe(intent);
    await emit(module, EVENT_PROJECT_OPENED, { project: makeProject([]), path: PROJECT_PATH });
    await flush();
    expect(lastSnapshot(deps).main).toEqual({ kind: "creation" });
  });

  function rows(deps: Deps): Array<[string, string, boolean]> {
    return lastSnapshot(deps).sidebar.projects.flatMap((project) =>
      project.workspaces.map((w): [string, string, boolean] => [w.name, w.status, w.active])
    );
  }
});
