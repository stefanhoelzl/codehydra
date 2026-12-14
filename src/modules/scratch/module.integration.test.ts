// @vitest-environment node
/**
 * Integration tests for the scratch project type: its hook handlers against
 * the core workspace registry and an in-memory filesystem, and its warm
 * workspace against a recording dispatcher (the intents it dispatches answer
 * as the test says).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createFileSystemMock,
  directory,
  file,
} from "../../boundaries/platform/filesystem.state-mock";
import type { MockFileSystemBoundary } from "../../boundaries/platform/filesystem.state-mock";
import { SILENT_LOGGER } from "../../boundaries/platform/logging";
import type { IntentModule } from "../../intents/lib/module";
import type { HookContext } from "../../intents/lib/operation";
import type { DomainEvent, Intent } from "../../intents/lib/types";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import { EVENT_APP_STARTED } from "../../intents/app-ready";
import { APP_SHUTDOWN_OPERATION_ID } from "../../intents/app-shutdown";
import { INTENT_OPEN_PROJECT, OPEN_PROJECT_OPERATION_ID } from "../../intents/open-project";
import { CLOSE_PROJECT_OPERATION_ID } from "../../intents/close-project";
import {
  EVENT_WORKSPACE_CREATED,
  INTENT_OPEN_WORKSPACE,
  OPEN_WORKSPACE_OPERATION_ID,
} from "../../intents/open-workspace";
import {
  DELETE_WORKSPACE_OPERATION_ID,
  EVENT_WORKSPACE_DELETED,
  INTENT_DELETE_WORKSPACE,
} from "../../intents/delete-workspace";
import { GET_OPTION_CHOICES_OPERATION_ID } from "../../intents/get-option-choices";
import {
  GET_WORKSPACE_STATUS_OPERATION_ID,
  INTENT_GET_WORKSPACE_STATUS,
} from "../../intents/get-workspace-status";
import { EVENT_SHORTCUT_KEY_PRESSED } from "../../intents/shortcut-key";
import { SCRATCH_SHORTCUT_KEY } from "../shortcut-module";
import { ApiError } from "../../api/errors";
import { Path } from "../../utils/path/path";
import { makeWorkspaceRef } from "../../utils/ref";
import { testPath } from "../../shared/test-fixtures";
import { createTestWorkspaceRegistry } from "../workspace-registry.test-utils";
import type { WorkspaceRegistryModule } from "../workspace-registry-module";
import {
  createScratchProjectModule,
  SCRATCH_PROJECT_OPTIONS,
  SCRATCH_PROJECT_REF,
  WARM_RETRY_DELAYS_MS,
} from "./module";

const ROOT = testPath("/root");
const SCRATCH_DIR = new Path(ROOT, "Scratch");
const pathOf = (name: string): string => new Path(SCRATCH_DIR, name).toString();
const refOf = (name: string) => makeWorkspaceRef(SCRATCH_PROJECT_REF, name);

interface Setup {
  module: IntentModule;
  fs: MockFileSystemBoundary;
  registry: WorkspaceRegistryModule;
  /** Every intent the module dispatched, in order. */
  dispatched: Intent[];
  /** What a hidden workspace:open does; resolves by default. */
  openHidden: (intent: Intent) => Promise<unknown>;
  reported: Error[];
  open: Set<string>;
}

function createSetup(
  entries: Record<string, ReturnType<typeof directory> | ReturnType<typeof file>> = {}
): Setup {
  const fs = createFileSystemMock({
    entries: { [ROOT.toString()]: directory(), ...entries },
  });
  const { registry } = createTestWorkspaceRegistry(fs);
  const dispatched: Intent[] = [];
  const reported: Error[] = [];
  const open = new Set<string>();
  // Names in rotation, so each warm-up gets the next one.
  let calls = 0;
  const words = [0.0, 0.5, 0.99];
  const setup: Setup = {
    module: undefined as unknown as IntentModule,
    fs,
    registry,
    dispatched,
    openHidden: async () => ({}),
    reported,
    open,
  };
  const dispatcher = {
    dispatch: vi.fn(async (intent: Intent) => {
      dispatched.push(intent);
      if (intent.type === INTENT_OPEN_WORKSPACE) return setup.openHidden(intent);
      if (intent.type === INTENT_DELETE_WORKSPACE) return { started: true };
      return {};
    }),
  } as unknown as Pick<Dispatcher, "dispatch">;
  setup.module = createScratchProjectModule({
    workspacesRoot: { current: () => ROOT },
    fs,
    store: { isOpen: (path) => open.has(path) },
    registry,
    dispatcher,
    reportError: (error) => reported.push(error),
    logger: SILENT_LOGGER,
    random: () => words[calls++ % words.length]!,
  });
  return setup;
}

/** Run one of the module's hook handlers. */
async function hook(
  module: IntentModule,
  operation: string,
  point: string,
  ctx: Record<string, unknown>
): Promise<unknown> {
  const handler = module.hooks?.[operation]?.[point]?.handler;
  if (handler === undefined) throw new Error(`no ${operation} ${point} handler`);
  return handler(ctx as unknown as HookContext);
}

async function emit(module: IntentModule, type: string, payload: unknown): Promise<void> {
  const handler = module.events?.[type]?.handler;
  if (handler === undefined) throw new Error(`no ${type} handler`);
  await handler({ type, payload } as DomainEvent);
}

/** Discover the project, as project:open does. */
async function discover(setup: Setup): Promise<unknown> {
  return hook(setup.module, OPEN_PROJECT_OPERATION_ID, "discover", {
    intent: { type: INTENT_OPEN_PROJECT, payload: {} },
    projectRef: SCRATCH_PROJECT_REF,
    projectPath: SCRATCH_DIR.toString(),
  });
}

/** Run the create hook for `name`, as workspace:open does. */
async function create(setup: Setup, name: string, payload: Record<string, unknown> = {}) {
  return hook(setup.module, OPEN_WORKSPACE_OPERATION_ID, "create", {
    intent: { type: INTENT_OPEN_WORKSPACE, payload: { workspaceName: name, ...payload } },
    fresh: true,
    workspaceName: name,
    projectRef: SCRATCH_PROJECT_REF,
    projectPath: SCRATCH_DIR.toString(),
  });
}

async function givenName(setup: Setup): Promise<string | undefined> {
  const result = (await hook(setup.module, GET_OPTION_CHOICES_OPERATION_ID, "list", {
    intent: { type: "project:get-option-choices", payload: {} },
    projectRef: SCRATCH_PROJECT_REF,
    projectPath: SCRATCH_DIR.toString(),
    fresh: false,
  })) as { result?: { name?: string } };
  return result.result?.name;
}

const hiddenOpens = (setup: Setup) =>
  setup.dispatched
    .filter((intent) => intent.type === INTENT_OPEN_WORKSPACE)
    .map((intent) => intent.payload as { workspaceName: string; hidden?: boolean });

describe("the scratch project type", () => {
  it("describes itself: a title option, names of its own, permanent", async () => {
    const { module } = createSetup();

    const answer = await hook(module, APP_START_OPERATION_ID, "register-project-types", {});

    expect(answer).toEqual({ result: SCRATCH_PROJECT_OPTIONS });
    expect(SCRATCH_PROJECT_OPTIONS).toMatchObject({ namesWorkspaces: true, permanent: true });
  });

  it("resolves only an open request naming its type, making its directory", async () => {
    const setup = createSetup();

    const git = await hook(setup.module, OPEN_PROJECT_OPERATION_ID, "resolve", {
      intent: { type: INTENT_OPEN_PROJECT, payload: { path: SCRATCH_DIR.toString() } },
    });
    const scratch = await hook(setup.module, OPEN_PROJECT_OPERATION_ID, "resolve", {
      intent: {
        type: INTENT_OPEN_PROJECT,
        payload: { path: SCRATCH_DIR.toString(), type: "scratch" },
      },
    });

    expect(git).toEqual({});
    expect(scratch).toEqual({
      result: {
        projectPath: SCRATCH_DIR.toString(),
        type: "scratch",
        config: {},
        identifier: "scratch",
      },
    });
    expect(setup.fs.$.entries.get(SCRATCH_DIR.toString())?.type).toBe("directory");
  });

  it("discovers its workspace directories, deleting the warm ones a previous run left", async () => {
    const setup = createSetup({
      [SCRATCH_DIR.toString()]: directory(),
      [pathOf("amber-fox")]: directory(),
      [pathOf("left-warm")]: directory(),
      [pathOf("amber-fox.code-workspace")]: file("{}"),
      [pathOf(".warm")]: file(JSON.stringify(["left-warm"])),
    });

    const result = (await discover(setup)) as { result: { workspaces: { name: string }[] } };

    expect(result.result.workspaces.map((ws) => ws.name)).toEqual(["amber-fox"]);
    expect(setup.fs.$.entries.has(pathOf("left-warm"))).toBe(false);
    expect(setup.registry.workspacesOf(SCRATCH_PROJECT_REF)?.map((ws) => ws.name)).toEqual([
      "amber-fox",
    ]);
  });

  it("creates a workspace as a directory, titled from the dialog's Title", async () => {
    const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
    await discover(setup);

    const result = await create(setup, "bold-otter", { options: { title: " What is a monad? " } });

    expect(result).toEqual({
      result: { workspacePath: pathOf("bold-otter"), metadata: { title: "What is a monad?" } },
    });
    expect(setup.fs.$.entries.get(pathOf("bold-otter"))?.type).toBe("directory");
    expect(setup.registry.metadata(new Path(pathOf("bold-otter")))["title"]).toBe(
      "What is a monad?"
    );
  });

  it("titles the warm workspace when it is shown", async () => {
    const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
    await discover(setup);
    await create(setup, "warm-one");

    await hook(setup.module, OPEN_WORKSPACE_OPERATION_ID, "show", {
      intent: { type: INTENT_OPEN_WORKSPACE, payload: { options: { title: "Regex help" } } },
      workspaceRef: refOf("warm-one"),
      workspacePath: pathOf("warm-one"),
      projectRef: SCRATCH_PROJECT_REF,
    });

    expect(setup.registry.metadata(new Path(pathOf("warm-one")))["title"]).toBe("Regex help");
  });

  it("refuses to be closed", async () => {
    const { module } = createSetup();

    await expect(
      hook(module, CLOSE_PROJECT_OPERATION_ID, "resolve", { projectRef: SCRATCH_PROJECT_REF })
    ).rejects.toThrow(ApiError);
  });

  it("objects to deleting a workspace that holds files unless confirmed, and removes its directory", async () => {
    const setup = createSetup({
      [SCRATCH_DIR.toString()]: directory(),
      [pathOf("full")]: directory(),
      [new Path(SCRATCH_DIR, "full", "notes.md").toString()]: file("x"),
      [pathOf("empty")]: directory(),
    });
    await discover(setup);
    const ctx = (name: string) => ({
      intent: { type: INTENT_DELETE_WORKSPACE, payload: { removeWorktree: true, force: false } },
      projectRef: SCRATCH_PROJECT_REF,
      workspacePath: pathOf(name),
    });

    expect(
      await hook(setup.module, DELETE_WORKSPACE_OPERATION_ID, "preflight", ctx("full"))
    ).toEqual({ result: { blocked: true, reason: "it holds 1 file" } });
    expect(
      await hook(setup.module, DELETE_WORKSPACE_OPERATION_ID, "preflight", ctx("empty"))
    ).toEqual({ result: {} });

    // A confirmed remove dialog (ignoreWarnings), force and a close that keeps
    // the directory are not objected to.
    for (const extra of [{ ignoreWarnings: true }, { force: true }, { removeWorktree: false }]) {
      const { intent, ...rest } = ctx("full");
      expect(
        await hook(setup.module, DELETE_WORKSPACE_OPERATION_ID, "preflight", {
          ...rest,
          intent: { ...intent, payload: { ...intent.payload, ...extra } },
        })
      ).toEqual({ result: {} });
    }

    await hook(setup.module, DELETE_WORKSPACE_OPERATION_ID, "delete", ctx("empty"));

    expect(setup.fs.$.entries.has(pathOf("empty"))).toBe(false);
    expect(setup.registry.workspacesOf(SCRATCH_PROJECT_REF)?.map((ws) => ws.name)).toEqual([
      "full",
    ]);
  });

  it("warns the remove dialog of the files a workspace holds", async () => {
    const setup = createSetup({
      [SCRATCH_DIR.toString()]: directory(),
      [pathOf("full")]: directory(),
      [new Path(SCRATCH_DIR, "full", "a.md").toString()]: file("x"),
      [new Path(SCRATCH_DIR, "full", "b.md").toString()]: file("y"),
      [pathOf("empty")]: directory(),
    });
    await discover(setup);
    const status = (name: string) =>
      hook(setup.module, GET_WORKSPACE_STATUS_OPERATION_ID, "get", {
        intent: { type: INTENT_GET_WORKSPACE_STATUS, payload: { workspaceRef: refOf(name) } },
        workspaceRef: refOf(name),
        workspacePath: pathOf(name),
        closing: false,
      });

    expect(await status("full")).toEqual({ result: { statusDescription: "Holds 2 files" } });
    expect(await status("empty")).toEqual({ result: {} });
  });

  describe("the warm workspace", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function started(setup: Setup): Promise<void> {
      await discover(setup);
      await emit(setup.module, EVENT_APP_STARTED, {});
      await vi.advanceTimersByTimeAsync(0);
    }

    it("opens the project at start, then a hidden workspace whose name the dialog gets", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });

      await started(setup);

      expect(setup.dispatched[0]).toEqual({
        type: INTENT_OPEN_PROJECT,
        payload: { path: SCRATCH_DIR.toString(), type: "scratch" },
      });
      const [warm] = hiddenOpens(setup);
      expect(warm).toMatchObject({ hidden: true, projectRef: SCRATCH_PROJECT_REF });
      expect(await givenName(setup)).toBe(warm!.workspaceName);
      expect(JSON.parse(await setup.fs.readFile(new Path(SCRATCH_DIR, ".warm")))).toEqual([
        warm!.workspaceName,
      ]);
    });

    it("warms the next one once the warm one is taken", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await started(setup);
      const first = hiddenOpens(setup)[0]!.workspaceName;

      await emit(setup.module, EVENT_WORKSPACE_CREATED, {
        workspaceRef: refOf(first),
        workspaceName: first,
        fresh: true,
      });
      await vi.advanceTimersByTimeAsync(0);

      const second = hiddenOpens(setup)[1]!.workspaceName;
      expect(second).not.toBe(first);
      expect(await givenName(setup)).toBe(second);
      expect(JSON.parse(await setup.fs.readFile(new Path(SCRATCH_DIR, ".warm")))).toEqual([second]);
    });

    it("warms another when the warm one is deleted before it is taken", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await started(setup);
      const first = hiddenOpens(setup)[0]!.workspaceName;

      await emit(setup.module, EVENT_WORKSPACE_DELETED, { workspaceRef: refOf(first) });
      await vi.advanceTimersByTimeAsync(0);

      expect(hiddenOpens(setup)).toHaveLength(2);
    });

    it("retries a failing warm-up, reports it once, then waits for a creation", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      setup.openHidden = async () => {
        throw new Error("agent server did not start");
      };

      await started(setup);
      expect(hiddenOpens(setup)).toHaveLength(1);
      expect(setup.reported.map((e) => e.message)).toEqual(["agent server did not start"]);
      // The failed one is deleted.
      expect(
        setup.dispatched.filter((intent) => intent.type === INTENT_DELETE_WORKSPACE)
      ).toHaveLength(1);

      for (const delay of WARM_RETRY_DELAYS_MS) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      expect(hiddenOpens(setup)).toHaveLength(1 + WARM_RETRY_DELAYS_MS.length);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(hiddenOpens(setup)).toHaveLength(1 + WARM_RETRY_DELAYS_MS.length);
      expect(setup.reported).toHaveLength(1);

      // A scratch workspace created the slow way: try again.
      setup.openHidden = async () => ({});
      await emit(setup.module, EVENT_WORKSPACE_CREATED, {
        workspaceRef: refOf("cold"),
        workspaceName: "cold",
        fresh: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(hiddenOpens(setup)).toHaveLength(2 + WARM_RETRY_DELAYS_MS.length);
    });

    it("keeps this run's warm workspace when the project is discovered again", async () => {
      // app:started opens the project restore opened already, and project:open
      // discovers again: the sweep of the last run's leftovers must not take
      // this run's warm workspace, whose editor and agent are running.
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await started(setup);
      const warm = hiddenOpens(setup)[0]!.workspaceName;
      await setup.fs.mkdir(new Path(SCRATCH_DIR, warm));

      await discover(setup);

      expect(setup.fs.$.entries.has(pathOf(warm))).toBe(true);
      expect(JSON.parse(await setup.fs.readFile(new Path(SCRATCH_DIR, ".warm")))).toEqual([warm]);
    });

    it("warms nothing while startup reopens workspaces, only once the app started", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await discover(setup);

      await emit(setup.module, EVENT_WORKSPACE_CREATED, {
        workspaceRef: refOf("reopened"),
        workspaceName: "reopened",
        fresh: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(hiddenOpens(setup)).toEqual([]);

      await emit(setup.module, EVENT_APP_STARTED, {});
      await vi.advanceTimersByTimeAsync(0);
      expect(hiddenOpens(setup)).toHaveLength(1);
    });

    it("quitting waits for a warm-up under way, then warms no more", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      let finishOpen: () => void = () => {};
      setup.openHidden = () => new Promise((resolve) => (finishOpen = () => resolve({})));
      await started(setup);
      expect(hiddenOpens(setup)).toHaveLength(1);

      let drained = false;
      const drain = hook(setup.module, APP_SHUTDOWN_OPERATION_ID, "drain", {}).then(
        () => (drained = true)
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(drained).toBe(false);

      finishOpen();
      await drain;
      expect(drained).toBe(true);

      // Taken or not, nothing warms after.
      await emit(setup.module, EVENT_WORKSPACE_DELETED, {
        workspaceRef: refOf(hiddenOpens(setup)[0]!.workspaceName),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(hiddenOpens(setup)).toHaveLength(1);
    });

    it("quitting stops waiting for a warm-up that hangs", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      setup.openHidden = () => new Promise(() => {});
      await started(setup);

      let drained = false;
      void hook(setup.module, APP_SHUTDOWN_OPERATION_ID, "drain", {}).then(() => (drained = true));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(drained).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(drained).toBe(true);
    });

    it("Alt+X, Shift+Enter takes the warm workspace under its name, without the dialog", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await started(setup);
      const warm = hiddenOpens(setup)[0]!.workspaceName;

      await emit(setup.module, EVENT_SHORTCUT_KEY_PRESSED, { key: SCRATCH_SHORTCUT_KEY });
      // A second press while the first is under way creates nothing more.
      await emit(setup.module, EVENT_SHORTCUT_KEY_PRESSED, { key: SCRATCH_SHORTCUT_KEY });
      await vi.advanceTimersByTimeAsync(0);

      const shown = hiddenOpens(setup).filter((payload) => payload.hidden !== true);
      expect(shown).toEqual([
        { projectRef: SCRATCH_PROJECT_REF, workspaceName: warm, source: "ui-ipc" },
      ]);
    });

    it("ignores other shortcut keys and presses before the app started", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await discover(setup);
      await emit(setup.module, EVENT_SHORTCUT_KEY_PRESSED, { key: SCRATCH_SHORTCUT_KEY });
      await emit(setup.module, EVENT_APP_STARTED, {});
      await emit(setup.module, EVENT_SHORTCUT_KEY_PRESSED, { key: "enter" });
      await vi.advanceTimersByTimeAsync(0);

      expect(hiddenOpens(setup).filter((payload) => payload.hidden !== true)).toEqual([]);
    });

    it("answers with a name kept until used while nothing is warm", async () => {
      const setup = createSetup({ [SCRATCH_DIR.toString()]: directory() });
      await discover(setup);

      const first = await givenName(setup);

      expect(await givenName(setup)).toBe(first);
      expect(first).toMatch(/^[a-z]+-[a-z]+$/);
    });
  });
});
