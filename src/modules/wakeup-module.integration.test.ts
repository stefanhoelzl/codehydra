// @vitest-environment node
/**
 * Integration tests for wakeup scripts: the wakeup module driven by the real
 * poll module and `poll:tick`, and the `workspace.wakeup.*` / `workspace.hibernate`
 * registry entries that set them.
 *
 * Workspaces live in a small in-memory store the fake operations read and
 * write (list, metadata, resolve, hibernate, wake, message); a fake script
 * runner answers each script with what the test set it to print.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod/v4";
import { createMockDispatcher } from "../intents/lib/dispatcher.test-utils";
import { createMockConfig } from "../boundaries/platform/config.test-utils";
import { createBehavioralLogger, SILENT_LOGGER } from "../boundaries/platform/logging.test-utils";
import { createMockPathProvider } from "../boundaries/platform/path-provider.test-utils";
import { createMockNotificationManager } from "./presentation/notification-manager.state-mock";
import type {
  IntentOf,
  Operation,
  OperationContext,
  OperationSchemas,
} from "../intents/lib/operation";
import { EVENT_APP_STARTED } from "../intents/app-ready";
import { APP_SHUTDOWN_OPERATION_ID } from "../intents/app-shutdown";
import { EVENT_WORKSPACE_DELETED } from "../intents/delete-workspace";
import { EVENT_PROJECT_CLOSED } from "../intents/close-project";
import type { HookContext } from "../intents/lib/operation";
import { INTENT_LIST_PROJECTS, type ListProjectsIntent } from "../intents/list-projects";
import { INTENT_GET_METADATA, type GetMetadataIntent } from "../intents/get-metadata";
import { INTENT_SET_METADATA, type SetMetadataIntent } from "../intents/set-metadata";
import {
  INTENT_RESOLVE_WORKSPACE,
  type ResolveWorkspaceIntent,
  type ResolveWorkspaceResult,
} from "../intents/resolve-workspace";
import {
  EVENT_WORKSPACE_WOKEN,
  INTENT_WAKE_WORKSPACE,
  type WakeWorkspaceIntent,
} from "../intents/wake-workspace";
import {
  EVENT_WORKSPACE_HIBERNATED,
  INTENT_HIBERNATE_WORKSPACE,
  type HibernateWorkspaceIntent,
} from "../intents/hibernate-workspace";
import {
  INTENT_SEND_AGENT_MESSAGE,
  type SendAgentMessageIntent,
  type SendAgentMessageResult,
} from "../intents/send-agent-message";
import { PollTickOperation } from "../intents/poll-tick";
import {
  INTENT_GET_WORKSPACE_STATUS,
  type GetWorkspaceStatusIntent,
} from "../intents/get-workspace-status";
import type { Project, ProjectId, WorkspaceName } from "../shared/api/types";
import type { WorkspaceRef } from "../intents/contract";
import { projPath, wsPath, testPath, workspaceRefIn } from "../shared/test-fixtures";
import { gitProjectRef } from "./git/ref";
import { createPollModule } from "./poll-module";
import {
  createWakeupModule,
  decodeWakeup,
  describeWakeup,
  WAKEUP_METADATA_KEY,
  WAKEUP_TAG_KEY,
} from "./wakeup-module";
import type { ScriptRequest, ScriptRunner } from "./scripts/script-runner";
import { createRegistry } from "../api/entries";
import type { OperationName } from "../api/names";
import type { OperationContext as EntryContext } from "../api/types";
import { Path } from "../utils/path/path";
import type { SecretsProvider, SecretsTarget } from "./secrets-module";

const MINUTE = 60_000;
const DAY_SECONDS = 24 * 60 * 60;
const PROJECT_PATH = projPath(testPath("/projects/repo").toString());
const PROJECT_REF = gitProjectRef(PROJECT_PATH);

interface StoredWorkspace {
  readonly name: string;
  readonly ref: WorkspaceRef;
  readonly path: string;
  metadata: Record<string, string>;
}

/** An operation that only records its intents and answers with `answer`. */
function fakeOperation<I extends { type: string; payload: unknown }, R>(
  type: I["type"],
  id: string,
  answer: (intent: I, emit: (event: { type: string; payload: unknown }) => void) => R | Promise<R>,
  events: Record<string, z.ZodType> = {}
) {
  const schemas = {
    type,
    payload: z.custom<I["payload"]>(),
    result: z.custom<R>(),
    events,
  } satisfies OperationSchemas;
  return new (class implements Operation<typeof schemas> {
    readonly id = id;
    readonly schemas = schemas;
    readonly dispatched: I[] = [];
    async execute(ctx: OperationContext<IntentOf<typeof schemas>, typeof schemas>): Promise<R> {
      const intent = ctx.intent as unknown as I;
      this.dispatched.push(intent);
      return answer(intent, (event) => void ctx.emit(event as never));
    }
  })();
}

function createSetup(options?: { secrets?: SecretsProvider }) {
  const dispatcher = createMockDispatcher();
  const cards = createMockNotificationManager();
  cards.register(dispatcher);
  const config = createMockConfig();

  const workspaces = new Map<WorkspaceRef, StoredWorkspace>();
  const add = (name: string, metadata: Record<string, string> = {}): StoredWorkspace => {
    const ref = workspaceRefIn(PROJECT_PATH, name);
    const workspace = {
      name,
      ref,
      path: wsPath(`${PROJECT_PATH}/${name}`),
      metadata: { base: "main", ...metadata },
    };
    workspaces.set(ref, workspace);
    return workspace;
  };
  const get = (ref: WorkspaceRef): StoredWorkspace => {
    const workspace = workspaces.get(ref);
    if (!workspace) throw new Error(`unknown workspace ${ref}`);
    return workspace;
  };

  const listOp = fakeOperation<ListProjectsIntent, Project[]>(
    INTENT_LIST_PROJECTS,
    "list-projects",
    () => [
      {
        ref: PROJECT_REF,
        id: "project-1" as ProjectId,
        name: "repo",
        path: PROJECT_PATH,
        workspaces: [...workspaces.values()].map((w) => ({
          ref: w.ref,
          projectId: "project-1" as ProjectId,
          name: w.name as WorkspaceName,
          branch: w.name,
          metadata: { ...w.metadata },
          path: wsPath(w.path),
        })),
      },
    ]
  );
  const getMetaOp = fakeOperation<GetMetadataIntent, Record<string, string>>(
    INTENT_GET_METADATA,
    "get-metadata",
    (intent) => ({ ...get(intent.payload.workspaceRef).metadata })
  );
  const setMetaOp = fakeOperation<SetMetadataIntent, void>(
    INTENT_SET_METADATA,
    "set-metadata",
    (intent) => {
      const { workspaceRef, key, value } = intent.payload;
      const workspace = get(workspaceRef);
      if (value === null) delete workspace.metadata[key];
      else workspace.metadata[key] = value;
    }
  );
  const resolveOp = fakeOperation<ResolveWorkspaceIntent, ResolveWorkspaceResult>(
    INTENT_RESOLVE_WORKSPACE,
    "resolve-workspace",
    (intent) => {
      const workspace = get(intent.payload.workspaceRef!);
      return {
        workspaceRef: workspace.ref,
        workspacePath: wsPath(workspace.path),
        projectRef: PROJECT_REF,
        projectPath: PROJECT_PATH,
        workspaceName: workspace.name as WorkspaceName,
        active: false,
        branch: workspace.name,
        metadata: { ...workspace.metadata },
        closing: null,
      };
    }
  );
  const hibernateOp = fakeOperation<HibernateWorkspaceIntent, void>(
    INTENT_HIBERNATE_WORKSPACE,
    "hibernate-workspace",
    (intent, emit) => {
      const workspace = get(intent.payload.workspaceRef);
      workspace.metadata["hibernated"] = "true";
      workspace.metadata["hibernated-at"] = new Date().toISOString();
      emit({
        type: EVENT_WORKSPACE_HIBERNATED,
        payload: {
          projectId: "project-1",
          workspaceName: workspace.name,
          workspaceRef: workspace.ref,
          projectRef: PROJECT_REF,
        },
      });
    },
    { [EVENT_WORKSPACE_HIBERNATED]: z.custom() }
  );
  const wakeOp = fakeOperation<WakeWorkspaceIntent, unknown>(
    INTENT_WAKE_WORKSPACE,
    "wake-workspace",
    (intent, emit) => {
      const workspace = get(intent.payload.workspaceRef);
      delete workspace.metadata["hibernated"];
      emit({
        type: EVENT_WORKSPACE_WOKEN,
        payload: {
          projectId: "project-1",
          workspaceName: workspace.name,
          workspaceRef: workspace.ref,
          projectRef: PROJECT_REF,
        },
      });
      return {};
    },
    { [EVENT_WORKSPACE_WOKEN]: z.custom() }
  );
  const messages = { held: false };
  const messageOp = fakeOperation<SendAgentMessageIntent, SendAgentMessageResult>(
    INTENT_SEND_AGENT_MESSAGE,
    "send-agent-message",
    // A send with `wake` wakes a hibernated workspace first, as the real one does.
    async (intent, emit) => {
      const workspace = get(intent.payload.workspaceRef);
      if (intent.payload.wake === true && workspace.metadata["hibernated"] === "true") {
        delete workspace.metadata["hibernated"];
        emit({
          type: EVENT_WORKSPACE_WOKEN,
          payload: {
            projectId: "project-1",
            workspaceName: workspace.name,
            workspaceRef: workspace.ref,
            projectRef: PROJECT_REF,
          },
        });
      }
      // Held: the woken agent has not come up yet (the real send waits for it).
      if (messages.held) await new Promise(() => {});
      return { sent: true };
    }
  );
  const statusOp = fakeOperation<GetWorkspaceStatusIntent, { isDirty: boolean }>(
    INTENT_GET_WORKSPACE_STATUS,
    "get-workspace-status",
    () => ({ isDirty: false })
  );
  dispatcher.registerOperation(listOp);
  dispatcher.registerOperation(getMetaOp);
  dispatcher.registerOperation(setMetaOp);
  dispatcher.registerOperation(resolveOp);
  dispatcher.registerOperation(hibernateOp);
  dispatcher.registerOperation(wakeOp);
  dispatcher.registerOperation(messageOp);
  dispatcher.registerOperation(statusOp);

  /** What each script prints, by script body. Unset: nothing (keep). */
  /** How a script ends. `hold`: it runs until `release` (or an abort) ends it. */
  interface Outcome {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    hold?: boolean;
  }
  const prints: Record<string, Outcome> = {};
  const requests: ScriptRequest[] = [];
  /** The held runs, by script body: ends one. */
  const held = new Map<string, (outcome: Outcome, canceled?: boolean) => void>();
  const runner: ScriptRunner = {
    async run(request) {
      requests.push(request);
      const pendingOf = (outcome: Outcome, canceled = false) => ({
        result: {
          status: canceled ? ("canceled" as const) : ("exited" as const),
          exitCode: canceled ? null : (outcome.exitCode ?? 0),
          stdout: outcome.stdout ?? "",
          stderr: outcome.stderr ?? "",
        },
        finish: async () => new Path(request.logDir, "run.log"),
      });
      const outcome = prints[request.script] ?? {};
      if (outcome.hold !== true) return pendingOf(outcome);
      return new Promise((resolve) => {
        const end = (ending: Outcome, canceled = false): void => {
          held.delete(request.script);
          resolve(pendingOf(ending, canceled));
        };
        held.set(request.script, end);
        request.signal?.addEventListener("abort", () => end({}, true));
      });
    },
  };

  const poll = createPollModule({
    dispatcher,
    config,
    logger: createBehavioralLogger(),
    runner,
    appLayer: { openPath: async () => {} },
    ...(options?.secrets !== undefined && { secrets: options.secrets }),
  });
  const wakeup = createWakeupModule({
    dispatcher,
    logger: createBehavioralLogger(),
    pathProvider: createMockPathProvider(),
    pollErrors: (owner) => poll.errors(owner),
    markWaiting: (job) => poll.markWaiting(job),
    runner,
    ...(options?.secrets !== undefined && { secrets: options.secrets }),
  });
  dispatcher.registerOperation(new PollTickOperation());
  dispatcher.registerModule(poll);
  dispatcher.registerModule(wakeup);

  const registry = createRegistry(
    {
      dispatcher,
      appLayer: { openPath: async () => undefined, openUrl: async () => undefined },
      awaitDeletion: () => ({ outcome: new Promise(() => {}), release: () => {} }),
      locks: {
        take: async () => ({ acquired: true, waitedMs: 0 }),
        release: () => {},
        list: () => [],
      },
      config,
      wakeups: wakeup.api,
      processes: { list: async () => null },
      pathExists: async () => false,
      readUserGuide: async () => "",
      plugins: () => {
        throw new Error("this test reaches no plugins");
      },
    },
    SILENT_LOGGER
  );
  /** Call an operation as a caller in `workspace` (null: in none) would. */
  const invoke = (
    name: OperationName,
    workspace: WorkspaceRef | null,
    input: Record<string, unknown> = {},
    signal: AbortSignal = new AbortController().signal
  ): Promise<unknown> => {
    const ctx: EntryContext = { workspaceRef: workspace, cwd: null, signal };
    return registry.invoke(registry.get(name), ctx, input);
  };
  /** Call an operation as the agent of `workspace` would. */
  const call = (
    name: OperationName,
    workspace: WorkspaceRef,
    input: Record<string, unknown> = {}
  ): Promise<unknown> => invoke(name, workspace, input);

  return {
    dispatcher,
    wakeup,
    poll,
    add,
    get,
    call,
    invoke,
    prints,
    requests,
    wakeOp,
    messageOp,
    messages,
    hibernateOp,
    get cards() {
      return cards.notifications.map((card) => card.opened);
    },
    settle: () => cards.settle(),
    start: async (): Promise<void> => {
      await poll.events![EVENT_APP_STARTED]!.handler({ type: EVENT_APP_STARTED, payload: {} });
    },
    tick: () => vi.advanceTimersByTimeAsync(MINUTE),
    /** Delete a workspace: gone from the list, then the event (a real deletion, or a project's teardown). */
    remove: async (workspace: StoredWorkspace, worktreeRemoved = true): Promise<void> => {
      workspaces.delete(workspace.ref);
      await wakeup.events![EVENT_WORKSPACE_DELETED]!.handler({
        type: EVENT_WORKSPACE_DELETED,
        payload: {
          projectId: "project-1" as ProjectId,
          workspaceName: workspace.name as WorkspaceName,
          workspaceRef: workspace.ref,
          projectRef: PROJECT_REF,
          worktreeRemoved,
        },
      });
    },
    /** The project closed (its workspaces already gone from the list). */
    closeProject: async (): Promise<void> => {
      await wakeup.events![EVENT_PROJECT_CLOSED]!.handler({
        type: EVENT_PROJECT_CLOSED,
        payload: { projectId: "project-1" as ProjectId, projectRef: PROJECT_REF },
      } as never);
    },
    /** End a held script as `outcome` says. */
    release: (script: string, outcome: Outcome): void => {
      const end = held.get(script);
      if (end === undefined) throw new Error(`no held run of ${script}`);
      end(outcome);
    },
    /** app:shutdown's "stop". */
    stop: async (): Promise<void> => {
      await wakeup.hooks![APP_SHUTDOWN_OPERATION_ID]!["stop"]!.handler({} as HookContext);
    },
    /** The app starts quitting: app:shutdown's "drain". */
    quit: async (): Promise<void> => {
      await wakeup.hooks![APP_SHUTDOWN_OPERATION_ID]!["drain"]!.handler({} as HookContext);
    },
    /** The texts sent to agents, by workspace name. */
    sent: (): { name: string; text: string }[] =>
      messageOp.dispatched.map((intent) => ({
        name: get(intent.payload.workspaceRef).name,
        text: intent.payload.text,
      })),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("wakeup entries", () => {
  it("sets a script with its shell and variables, without a sidebar tag", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");

    const shown = await setup.call("workspace.wakeup.set", ws.ref, {
      script: "gh pr checks 12",
      shell: "bash",
      env: ["GH_HOST=github.com", "EMPTY="],
    });

    expect(shown).toEqual({
      script: "gh pr checks 12",
      shell: "bash",
      env: { GH_HOST: "github.com", EMPTY: "" },
      timeoutSeconds: 14 * DAY_SECONDS,
    });
    expect(JSON.parse(ws.metadata[WAKEUP_METADATA_KEY]!)).toEqual({
      script: "gh pr checks 12",
      shell: "bash",
      env: { GH_HOST: "github.com", EMPTY: "" },
    });
    expect(ws.metadata[WAKEUP_TAG_KEY]).toBeUndefined();
  });

  it("refuses a variable that is not KEY=VALUE, or one of CodeHydra's own", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");

    await expect(
      setup.call("workspace.wakeup.set", ws.ref, { script: "x", env: ["NOPE"] })
    ).rejects.toMatchObject({ category: "usage" });
    await expect(
      setup.call("workspace.wakeup.set", ws.ref, { script: "x", env: ["_CH_API_PORT=1"] })
    ).rejects.toMatchObject({ category: "usage" });
    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
  });

  it("clears the script and a tag an older version set", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.wakeup.set", ws.ref, { script: "x" });
    ws.metadata[WAKEUP_TAG_KEY] = JSON.stringify({ label: "x" });

    await setup.call("workspace.wakeup.clear", ws.ref);

    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
    expect(ws.metadata[WAKEUP_TAG_KEY]).toBeUndefined();
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toBeNull();
  });

  it("is not writable as plain metadata", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");

    await expect(
      setup.call("metadata.set", ws.ref, { key: WAKEUP_METADATA_KEY, value: "{}" })
    ).rejects.toMatchObject({ category: "usage" });
  });

  it("hibernates with a script in one call, and keeps an existing one without it", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");

    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check", env: ["A=1"] });
    expect(ws.metadata["hibernated"]).toBe("true");
    expect(JSON.parse(ws.metadata[WAKEUP_METADATA_KEY]!)).toMatchObject({
      script: "check",
      env: { A: "1" },
    });

    delete ws.metadata["hibernated"];
    await setup.call("workspace.hibernate", ws.ref);
    expect(JSON.parse(ws.metadata[WAKEUP_METADATA_KEY]!)).toMatchObject({ script: "check" });
  });

  it("refuses shell or env on hibernate without a script", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");

    await expect(setup.call("workspace.hibernate", ws.ref, { env: ["A=1"] })).rejects.toMatchObject(
      { category: "usage" }
    );
    expect(setup.hibernateOp.dispatched).toHaveLength(0);
  });
});

describe("wakeup scripts: polling", () => {
  it("runs only hibernated workspaces' scripts, in their worktree", async () => {
    const setup = createSetup();
    const asleep = setup.add("asleep");
    const awake = setup.add("awake");
    await setup.call("workspace.wakeup.set", asleep.ref, { script: "check", env: ["A=1"] });
    await setup.call("workspace.wakeup.set", awake.ref, { script: "other" });
    asleep.metadata["hibernated"] = "true";

    await setup.start();

    expect(setup.requests).toHaveLength(1);
    const request = setup.requests[0]!;
    expect(request.script).toBe("check");
    expect(request.env).toEqual({ A: "1" });
    expect(request.cwd.equals(new Path(asleep.path))).toBe(true);
    expect(request.workspaceDir?.equals(new Path(asleep.path))).toBe(true);
    expect(request.input).toEqual({
      workspace: asleep.ref,
      project: PROJECT_REF,
      workspacePath: asleep.path,
    });
  });

  it("keeps a workspace asleep while its script prints nothing or keep", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });

    await setup.start();
    setup.prints["check"] = { stdout: '{"action":"keep"}' };
    await setup.tick();

    expect(setup.requests).toHaveLength(2);
    expect(setup.wakeOp.dispatched).toHaveLength(0);
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toMatchObject({
      script: "check",
      lastRun: { outcome: "keep" },
    });
  });

  it("wakes the workspace in place with its message, which the send delivers", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });
    setup.prints["check"] = { stdout: '{"action":"wake","message":"CI is green"}' };

    await setup.start();

    // A send with `wake` wakes a hibernated workspace itself (no switch) and
    // waits for its agent, which a send right after a wake could not.
    expect(setup.messageOp.dispatched.map((intent) => intent.payload)).toEqual([
      { workspaceRef: ws.ref, text: "CI is green", from: "CodeHydra · wakeup", wake: true },
    ]);
    expect(setup.wakeOp.dispatched).toHaveLength(0);
  });

  it("wakes in place without a message, clears the script and runs it no more", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });
    setup.prints["check"] = { stdout: '{"action":"wake"}' };

    await setup.start();
    await setup.settle();

    expect(setup.wakeOp.dispatched.map((intent) => intent.payload)).toEqual([
      { workspaceRef: ws.ref, stealFocus: false },
    ]);
    expect(setup.messageOp.dispatched).toHaveLength(0);
    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
    expect(ws.metadata[WAKEUP_TAG_KEY]).toBeUndefined();

    await setup.tick();
    expect(setup.requests).toHaveLength(1); // one-shot: nothing left to run
  });

  it("clears the script when something else wakes the workspace", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });

    await setup.call("workspace.wake", ws.ref);
    await setup.settle(); // the woken event is emitted, not awaited

    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
    expect(ws.metadata[WAKEUP_TAG_KEY]).toBeUndefined();
  });

  it("wakes on a failed run, telling its agent what went wrong, and announces it", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });
    setup.prints["check"] = { exitCode: 6, stderr: "gh: not logged in" };

    await setup.start();
    await setup.settle();

    const [sent] = setup.messageOp.dispatched;
    expect(sent?.payload).toMatchObject({ workspaceRef: ws.ref, wake: true });
    expect(sent?.payload.text).toContain("Your wakeup script failed (exit 6)");
    expect(sent?.payload.text).toContain("gh: not logged in");
    expect(setup.cards).toEqual([
      expect.objectContaining({
        title: "Wakeup script failed",
        message: "wakeup pr-12: exit 6 — see ch ws wakeup show",
      }),
    ]);
  });

  it("wakes on output that is not a verdict, showing its agent the output", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });
    setup.prints["check"] = { stdout: '{"action":"delete"}' };

    await setup.start();
    await setup.settle();

    const text = setup.messageOp.dispatched[0]?.payload.text ?? "";
    expect(text).toContain('printed JSON that is not {"action": "wake" | "keep"');
    expect(text).toContain('{"action":"delete"}');
    expect(setup.cards.map((card) => card.message)).toEqual([
      'wakeup pr-12: printed JSON that is not {"action": "wake" | "keep", "message"?: string} — see ch ws wakeup show',
    ]);
  });

  it("stays asleep through temporary failures until they have gone on for ten minutes", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });
    setup.prints["check"] = { exitCode: 75 };

    await setup.start();
    for (let minute = 0; minute < 9; minute++) await setup.tick();
    expect(setup.messageOp.dispatched).toHaveLength(0);
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toMatchObject({
      lastRun: { outcome: "failed" },
    });

    await setup.tick();
    await setup.tick();
    expect(setup.messageOp.dispatched.map((intent) => intent.payload.text)).toEqual([
      expect.stringContaining("Your wakeup script failed (temporary failure (exit 75))"),
    ]);
  });

  it("keeps polling while a woken agent comes up", async () => {
    const setup = createSetup();
    const waking = setup.add("waking");
    const other = setup.add("other");
    await setup.call("workspace.hibernate", waking.ref, { wakeup: "fails" });
    await setup.call("workspace.hibernate", other.ref, { wakeup: "check", timeout: "never" });
    setup.prints["fails"] = { exitCode: 1 };
    setup.messages.held = true;

    await setup.start(); // resolves although the send never does
    await setup.tick();
    expect(setup.requests.filter((request) => request.script === "check")).toHaveLength(2);
  });

  it("shows no failure of a script it replaced", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "old", timeout: "never" });
    setup.prints["old"] = { exitCode: 75 };
    await setup.start();
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toHaveProperty("error");

    await setup.call("workspace.wakeup.set", ws.ref, { script: "new" });
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.not.toHaveProperty("error");
  });

  it("includes the script in the workspace's status", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.wakeup.set", ws.ref, { script: "check" });

    await expect(setup.call("workspace.status", ws.ref)).resolves.toEqual({
      isDirty: false,
      hibernated: false,
      hibernatedAt: null,
      wakeup: { script: "check", shell: "bash", env: {}, timeoutSeconds: 14 * DAY_SECONDS },
    });
    await setup.call("workspace.wakeup.clear", ws.ref);
    await expect(setup.call("workspace.status", ws.ref)).resolves.toEqual({
      isDirty: false,
      hibernated: false,
      hibernatedAt: null,
      wakeup: null,
    });
  });

  it("includes whether and since when the workspace is hibernated in its status", async () => {
    const setup = createSetup();
    const at = "2026-10-27T14:02:11.000Z";
    const timed = setup.add("timed", { hibernated: "true", "hibernated-at": at });
    // Without a valid time (the backfill failed, a hand edit) it reads as now.
    const garbled = setup.add("garbled", { hibernated: "true", "hibernated-at": "soon" });
    // A stray time without the flag is not a hibernation.
    const awake = setup.add("awake", { "hibernated-at": at });

    await expect(setup.call("workspace.status", timed.ref)).resolves.toMatchObject({
      hibernated: true,
      hibernatedAt: at,
    });
    const before = Date.now();
    const status = (await setup.call("workspace.status", garbled.ref)) as {
      hibernated: boolean;
      hibernatedAt: string;
    };
    expect(status.hibernated).toBe(true);
    expect(Date.parse(status.hibernatedAt)).toBeGreaterThanOrEqual(before);
    await expect(setup.call("workspace.status", awake.ref)).resolves.toMatchObject({
      hibernated: false,
      hibernatedAt: null,
    });
  });
});

describe("wakeup scripts: secrets", () => {
  it("resolves the repository's secrets for every poll, and stores none", async () => {
    const targets: SecretsTarget[] = [];
    const secrets: SecretsProvider = {
      resolve: async (target) => {
        targets.push(target);
        return { env: { API_TOKEN: "s3cret", A: "from-vault" } };
      },
    };
    const setup = createSetup({ secrets });
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check", env: ["A=1"] });

    await setup.start();
    await setup.tick();

    expect(setup.requests).toHaveLength(2);
    // The script's own variables win.
    expect(setup.requests[1]!.env).toEqual({ API_TOKEN: "s3cret", A: "1" });
    expect(targets).toHaveLength(2);
    expect(new Path(targets[0]!.cwd).equals(new Path(ws.path))).toBe(true);
    expect(JSON.stringify(setup.get(ws.ref).metadata)).not.toContain("s3cret");
  });

  it("skips the script while the secrets are missing: no run, no failure", async () => {
    const secrets: SecretsProvider = {
      resolve: async () => ({ env: {}, missing: "exit 1" }),
    };
    const setup = createSetup({ secrets });
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });

    await setup.start();
    await setup.tick();

    expect(setup.requests).toHaveLength(0);
    expect(setup.get(ws.ref).metadata["hibernated"]).toBe("true");
    const shown = (await setup.call("workspace.wakeup.show", ws.ref)) as { lastRun?: unknown };
    expect(shown.lastRun).toBeUndefined();
  });
});

describe("wakeup: sidebar description", () => {
  it("is the script alone, and a timeout given, not the default", () => {
    const describe = (value: object) => describeWakeup(decodeWakeup(JSON.stringify(value))!);
    expect(describe({ script: "check", shell: "bash", env: {} })).toBe("check");
    expect(describe({ timeoutSeconds: 7200 })).toBe("after 2h");
    expect(describe({ script: "check", timeoutSeconds: 10 * DAY_SECONDS })).toBe(
      "check · or at the latest after 10d"
    );
  });
});

describe("wakeup: timeouts", () => {
  it("wakes a workspace with a wakeup after 14 days by default, telling its agent why", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check" });
    const hibernatedAt = ws.metadata["hibernated-at"]!;
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toMatchObject({
      timeoutSeconds: 14 * DAY_SECONDS,
      deadline: new Date(Date.parse(hibernatedAt) + 14 * DAY_SECONDS * 1000).toISOString(),
    });
    await setup.start();

    vi.setSystemTime(Date.parse(hibernatedAt) + 14 * DAY_SECONDS * 1000 - 2 * MINUTE);
    await setup.tick(); // one minute short of it: the script still runs
    expect(setup.sent()).toEqual([]);
    expect(setup.requests).toHaveLength(2);

    await setup.tick();
    expect(setup.sent()).toEqual([
      {
        name: "pr-12",
        text:
          `Woken because its timeout of 14d (the default) passed since it hibernated at ` +
          `${hibernatedAt}, before its wakeup script said to wake it.`,
      },
    ]);
    expect(setup.requests).toHaveLength(2); // timed out: its script no longer runs
  });

  it("takes a timeout alone, and one in other units", async () => {
    const setup = createSetup();
    const ws = setup.add("nap");
    await setup.call("workspace.hibernate", ws.ref, { timeout: "2h" });
    expect(JSON.parse(ws.metadata[WAKEUP_METADATA_KEY]!)).toEqual({ timeoutSeconds: 7200 });
    await setup.start();

    await vi.advanceTimersByTimeAsync(119 * MINUTE);
    expect(setup.sent()).toEqual([]);
    await setup.tick();
    expect(setup.sent()[0]?.text).toMatch(/^Woken because its timeout of 2h passed since/);
  });

  it("never times out with timeout never", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check", timeout: "never" });
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toMatchObject({
      timeoutSeconds: null,
    });
    await setup.start();

    vi.setSystemTime(Date.now() + 365 * DAY_SECONDS * 1000);
    await setup.tick();
    expect(setup.sent()).toEqual([]);
  });

  it("gives a plain hibernation no timeout", async () => {
    const setup = createSetup();
    const ws = setup.add("plain");
    await setup.call("workspace.hibernate", ws.ref);
    await setup.start();

    vi.setSystemTime(Date.now() + 30 * DAY_SECONDS * 1000);
    await setup.tick();
    expect(setup.sent()).toEqual([]);
    expect(setup.wakeOp.dispatched).toEqual([]);
  });

  it("refuses a timeout that is not a duration, and never on its own", async () => {
    const setup = createSetup();
    const ws = setup.add("ws");
    for (const timeout of ["10x", "0d", "d", "-1h", "never"]) {
      await expect(setup.call("workspace.wakeup.set", ws.ref, { timeout })).rejects.toMatchObject({
        category: "usage",
      });
    }
    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
  });
});

describe("wakeup scripts: cadence", () => {
  it("runs every tick for a day, then every 15 minutes, then every 2 hours after a week", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check", timeout: "never" });
    const hibernatedAt = Date.parse(ws.metadata["hibernated-at"]!);
    await setup.start();
    await setup.tick();
    expect(setup.requests).toHaveLength(2); // first day: every tick

    vi.setSystemTime(hibernatedAt + DAY_SECONDS * 1000);
    const runsIn = async (minutes: number): Promise<number> => {
      const before = setup.requests.length;
      for (let minute = 0; minute < minutes; minute++) await setup.tick();
      return setup.requests.length - before;
    };
    expect(await runsIn(30)).toBe(2); // after a day: every 15 minutes

    vi.setSystemTime(hibernatedAt + 7 * DAY_SECONDS * 1000);
    expect(await runsIn(1)).toBe(1); // overdue: its last run was days ago
    expect(await runsIn(119)).toBe(0); // after a week: every 2 hours
    expect(await runsIn(1)).toBe(1);
  });

  it("keeps a failing script's notification up while it is not due", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "check", timeout: "never" });
    vi.setSystemTime(Date.parse(ws.metadata["hibernated-at"]!) + 2 * DAY_SECONDS * 1000);
    setup.prints["check"] = { exitCode: 75 };
    await setup.start();
    await setup.tick();

    expect(setup.requests).toHaveLength(1);
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toMatchObject({
      error: { message: "temporary failure (exit 75), retrying" },
    });
  });

  it("runs a script just set on the next tick, however long the workspace slept", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    await setup.call("workspace.hibernate", ws.ref, { wakeup: "old", timeout: "never" });
    vi.setSystemTime(Date.parse(ws.metadata["hibernated-at"]!) + 8 * DAY_SECONDS * 1000);
    await setup.start();

    await setup.call("workspace.wakeup.set", ws.ref, { script: "new", timeout: "never" });
    await setup.tick();
    expect(setup.requests.map((request) => request.script)).toEqual(["old", "new"]);
  });
});

describe("ch wait-until", () => {
  /** Start a wait as a shell in `from` would; its outcome, once it has one. */
  function waitUntil(
    setup: ReturnType<typeof createSetup>,
    input: Record<string, unknown>,
    from: WorkspaceRef | null = null,
    signal = new AbortController().signal
  ) {
    const outcome: { value?: unknown; error?: unknown } = {};
    const promise = setup.invoke("workspace.wait-until", from, input, signal).then(
      (value) => {
        outcome.value = value;
      },
      (error: unknown) => {
        outcome.error = error;
      }
    );
    return { outcome, promise };
  }

  it("returns at once for a state a workspace is in already", async () => {
    const setup = createSetup();
    setup.add("sleeping", { hibernated: "true" });
    setup.add("awake");

    await expect(
      setup.invoke("workspace.wait-until", null, { hibernated: ["sleeping"] })
    ).resolves.toBe("sleeping is hibernated.");
    await expect(setup.invoke("workspace.wait-until", null, { woken: ["awake"] })).resolves.toBe(
      "awake is awake."
    );
  });

  it("waits until a workspace is deleted, and says so", async () => {
    const setup = createSetup();
    const closer = setup.add("closer");
    const wait = waitUntil(setup, { deleted: ["closer"] });
    await setup.settle();
    expect(wait.outcome).toEqual({});

    await setup.remove(closer);
    await wait.promise;
    expect(wait.outcome.value).toBe("closer was deleted (or its project closed).");
  });

  it("leaves a project's teardown to project:closed", async () => {
    const setup = createSetup();
    const closer = setup.add("closer");
    const wait = waitUntil(setup, { deleted: ["closer"] });

    await setup.remove(closer, false);
    expect(wait.outcome).toEqual({});
    await setup.closeProject();
    await wait.promise;
    expect(wait.outcome.value).toBe("closer was deleted (or its project closed).");
  });

  it("waits until a workspace hibernates, or a hibernated one wakes", async () => {
    const setup = createSetup();
    const other = setup.add("other");
    const sleeping = setup.add("sleeping", { hibernated: "true" });
    const caller = setup.add("caller");
    const hibernates = waitUntil(setup, { hibernated: ["other"] }, caller.ref);
    const wakes = waitUntil(setup, { woken: ["sleeping"] }, caller.ref);
    await setup.settle();
    expect([hibernates.outcome, wakes.outcome]).toEqual([{}, {}]);

    await setup.call("workspace.hibernate", other.ref);
    await hibernates.promise;
    expect(hibernates.outcome.value).toBe("other is hibernated.");

    await setup.call("workspace.wake", sleeping.ref);
    await wakes.promise;
    expect(wakes.outcome.value).toBe("sleeping is awake.");
  });

  it("with all, waits for every one, counting one that left its state again", async () => {
    const setup = createSetup();
    const a = setup.add("a");
    const b = setup.add("b");
    const wait = waitUntil(setup, { hibernated: ["a", "b"], all: true });

    await setup.call("workspace.hibernate", a.ref);
    await setup.call("workspace.wake", a.ref);
    await setup.settle();
    expect(wait.outcome).toEqual({});

    await setup.call("workspace.hibernate", b.ref);
    await wait.promise;
    expect(wait.outcome.value).toBe("a is hibernated; b is hibernated.");
  });

  it("without all, the first one wins, and mixes states", async () => {
    const setup = createSetup();
    const a = setup.add("a");
    setup.add("b");
    const wait = waitUntil(setup, { hibernated: ["b"], deleted: ["a"] });

    await setup.remove(a);
    await wait.promise;
    expect(wait.outcome.value).toBe("a was deleted (or its project closed).");
  });

  it("counts a full ref that is no longer open as gone, but refuses an unknown name", async () => {
    const setup = createSetup();
    const gone = workspaceRefIn(PROJECT_PATH, "gone");

    await expect(setup.invoke("workspace.wait-until", null, { hibernated: [gone] })).resolves.toBe(
      "gone is gone (deleted, or its project closed)."
    );
    await expect(
      setup.invoke("workspace.wait-until", null, { deleted: ["gone"] })
    ).rejects.toMatchObject({ category: "not-found" });
  });

  it("gives up after its timeout, saying what it still waits for", async () => {
    const setup = createSetup();
    setup.add("a");
    const wait = waitUntil(setup, { hibernated: ["a"], timeout: "2m" });

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await wait.promise;
    expect(wait.outcome.error).toMatchObject({
      category: "failed",
      message: "Timed out after 2m, still waiting until a hibernates.",
    });
  });

  it("ends when its caller goes away", async () => {
    const setup = createSetup();
    setup.add("a");
    const caller = new AbortController();
    const wait = waitUntil(setup, { deleted: ["a"] }, null, caller.signal);

    caller.abort();
    await wait.promise;
    expect(wait.outcome.error).toMatchObject({ category: "failed" });
  });

  it("refuses waiting for nothing, for itself, or for a timeout that is not a duration", async () => {
    const setup = createSetup();
    const self = setup.add("self");
    setup.add("a");

    for (const input of [{}, { deleted: ["self"] }, { deleted: ["a"], timeout: "soon" }]) {
      await expect(setup.invoke("workspace.wait-until", self.ref, input)).rejects.toMatchObject({
        category: "usage",
      });
    }
  });

  it("takes no project's closing for news while the app quits", async () => {
    const setup = createSetup();
    const a = setup.add("a");
    const wait = waitUntil(setup, { deleted: ["a"] });

    await setup.quit();
    await setup.remove(a, false);
    await setup.closeProject();
    await setup.settle();
    expect(wait.outcome).toEqual({});
  });
});

describe("wakeup: blocking scripts", () => {
  it("runs once from hibernation, never polled, and wakes with what it printed", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.start();

    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait" });
    await setup.settle();
    expect(JSON.parse(ws.metadata[WAKEUP_METADATA_KEY]!)).toEqual({
      script: "wait",
      shell: "bash",
      env: {},
      blocking: true,
    });
    expect(setup.requests).toHaveLength(1);
    expect(setup.requests[0]!.timeoutMs).toBeUndefined();
    await setup.tick();
    await setup.tick();
    expect(setup.requests).toHaveLength(1);
    await expect(setup.call("workspace.wakeup.show", ws.ref)).resolves.toMatchObject({
      script: "wait",
      blocking: true,
      runningSince: expect.any(String),
    });

    setup.release("wait", { stdout: "feature-x was deleted (or its project closed).\n" });
    await setup.settle();
    expect(setup.sent()).toEqual([
      { name: "pr-12", text: "feature-x was deleted (or its project closed)." },
    ]);
    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
  });

  it("wakes without a message when it printed nothing", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait" });
    await setup.settle();

    setup.release("wait", {});
    await setup.settle();
    expect(setup.wakeOp.dispatched.map((intent) => intent.payload)).toEqual([
      { workspaceRef: ws.ref, stealFocus: false },
    ]);
  });

  it("wakes on a failure, telling its agent what went wrong", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait" });
    await setup.settle();

    setup.release("wait", { exitCode: 6, stderr: 'No open workspace named "feature-x"' });
    await setup.settle();
    const text = setup.sent()[0]?.text ?? "";
    expect(text).toContain("Your wakeup script failed (exit 6)");
    expect(text).toContain('No open workspace named "feature-x"');
  });

  it("starts again next tick after exit 75, until that has gone on for ten minutes", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { exitCode: 75 };
    await setup.start();
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait" });
    await setup.settle();
    expect(setup.requests).toHaveLength(1);

    for (let minute = 0; minute < 9; minute++) await setup.tick();
    expect(setup.requests).toHaveLength(10);
    expect(setup.sent()).toEqual([]);

    await setup.tick();
    await setup.tick();
    expect(setup.sent().map((sent) => sent.text)).toEqual([
      expect.stringContaining("Your wakeup script failed (exit 75)"),
    ]);
  });

  it("is stopped when something else wakes the workspace", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait" });
    await setup.settle();

    await setup.call("workspace.wake", ws.ref);
    await setup.settle();
    expect(setup.requests[0]!.signal?.aborted).toBe(true);
    expect(setup.sent()).toEqual([]);
    expect(setup.wakeOp.dispatched).toHaveLength(1); // the user's own
    expect(ws.metadata[WAKEUP_METADATA_KEY]).toBeUndefined();
  });

  it("starts for a workspace asleep already: at app start, and when set", async () => {
    const setup = createSetup();
    const restarted = setup.add("restarted", { hibernated: "true" });
    const later = setup.add("later", { hibernated: "true" });
    restarted.metadata[WAKEUP_METADATA_KEY] = JSON.stringify({
      script: "wait-a",
      shell: "bash",
      env: {},
      blocking: true,
    });
    setup.prints["wait-a"] = { hold: true };
    setup.prints["wait-b"] = { hold: true };
    setup.prints["wait-c"] = { hold: true };

    await setup.start();
    expect(setup.requests.map((request) => request.script)).toEqual(["wait-a"]);

    await setup.call("workspace.wakeup.set", later.ref, { script: "wait-b", blocking: true });
    await setup.settle();
    expect(setup.requests.map((request) => request.script)).toEqual(["wait-a", "wait-b"]);

    // Replaced: the old one is stopped, the new one started.
    await setup.call("workspace.wakeup.set", later.ref, { script: "wait-c", blocking: true });
    await setup.settle();
    expect(setup.requests[1]!.signal?.aborted).toBe(true);
    expect(setup.requests.map((request) => request.script)).toEqual(["wait-a", "wait-b", "wait-c"]);
    expect(setup.sent()).toEqual([]);
  });

  it("is woken by its timeout like any wakeup, which stops the script", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.start();
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait", timeout: "2m" });
    await setup.settle();

    await setup.tick();
    await setup.tick();
    await setup.settle();
    expect(setup.sent()[0]?.text).toMatch(/^Woken because its timeout of 2m passed/);
    expect(setup.requests[0]!.signal?.aborted).toBe(true);
  });

  it("is stopped when the app quits, whose teardown it takes for no news", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait" });
    await setup.settle();

    await setup.quit();
    await setup.stop();
    await setup.settle();
    expect(setup.requests[0]!.signal?.aborted).toBe(true);
    expect(setup.sent()).toEqual([]);
    expect(setup.wakeOp.dispatched).toEqual([]);
  });

  it("refuses two kinds of script at once, and blocking without a script", async () => {
    const setup = createSetup();
    const ws = setup.add("pr-12");

    await expect(
      setup.call("workspace.hibernate", ws.ref, { wakeup: "a", wakeupBlocking: "b" })
    ).rejects.toMatchObject({ category: "usage" });
    await expect(
      setup.call("workspace.wakeup.set", ws.ref, { blocking: true, timeout: "2h" })
    ).rejects.toMatchObject({ category: "usage" });
    expect(setup.hibernateOp.dispatched).toHaveLength(0);
  });

  it("is described as running until it returns", () => {
    const describe = (value: object) => describeWakeup(decodeWakeup(JSON.stringify(value))!);
    expect(describe({ script: "ch wait-until --deleted x", blocking: true })).toBe(
      "until it returns: ch wait-until --deleted x"
    );
  });
});

describe("wakeup: blocking scripts and secrets", () => {
  it("starts with the repository's secrets, and not while they are missing", async () => {
    let missing: string | undefined = "exit 1";
    const secrets: SecretsProvider = {
      resolve: async () => ({
        env: { API_TOKEN: "s3cret" },
        ...(missing !== undefined && { missing }),
      }),
    };
    const setup = createSetup({ secrets });
    const ws = setup.add("pr-12");
    setup.prints["wait"] = { hold: true };
    await setup.start();
    await setup.call("workspace.hibernate", ws.ref, { wakeupBlocking: "wait", env: ["A=1"] });
    await setup.settle();
    expect(setup.requests).toHaveLength(0);

    missing = undefined;
    await setup.tick();
    expect(setup.requests.map((request) => request.env)).toEqual([{ API_TOKEN: "s3cret", A: "1" }]);
  });
});
