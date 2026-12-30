// @vitest-environment node
/**
 * Integration tests for the plugin module's hooks.
 *
 * Runs against the real OpenWorkspaceOperation and DeleteWorkspaceOperation so
 * the assertions cover the seams that matter: a hook's environment reaching the
 * agent's start and the terminals' config, a setup hook's title and tags folding
 * into `workspace:created`, a refusal stopping the deletion pipeline — and, new
 * with plugins, several plugins composing on one entry.
 *
 * The filesystem and the process runner are behavioural mocks. A test says what
 * a script *does* by keying an outcome on its body: the runner writes each body
 * to a temp file, and the mock reads it back at spawn time. What running a real
 * script takes is the script runner's boundary test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import { createMockDispatcher } from "../../intents/lib/dispatcher.test-utils";
import { createMockConfig } from "../../boundaries/platform/config.test-utils";
import { createMockState, type MockStateService } from "../../boundaries/platform/state.test-utils";
import { createBehavioralLogger } from "../../boundaries/platform/logging.test-utils";
import {
  createFileSystemMock,
  directory,
  file,
} from "../../boundaries/platform/filesystem.state-mock";
import { createMockProcessRunner } from "../../boundaries/platform/process.state-mock";
import { createMockPathProvider } from "../../boundaries/platform/path-provider.test-utils";
import {
  createMockGitClient,
  fakeCommit,
  type MockGitClient,
} from "../../boundaries/platform/git-client.state-mock";
import { INTENT_LIST_PROJECTS } from "../../intents/list-projects";
import { INTENT_OPEN_PROJECT } from "../../intents/open-project";
import { INTENT_REFRESH_PROJECT, type RefreshProjectIntent } from "../../intents/refresh-project";
import { remoteDirName } from "./remotes";
import {
  registerTestInfrastructure,
  createTestViewManager,
} from "../../intents/operations.test-utils";
import {
  OpenWorkspaceOperation,
  OPEN_WORKSPACE_OPERATION_ID,
  INTENT_OPEN_WORKSPACE,
  EVENT_WORKSPACE_CREATED,
  type OpenWorkspaceIntent,
  type CreateHookResult,
  type FinalizeHookResult,
  type FinalizeHookInput,
  type SetupHookInput,
  type SetupHookResult,
  type WorkspaceCreatedEvent,
} from "../../intents/open-workspace";
import {
  DeleteWorkspaceOperation,
  INTENT_DELETE_WORKSPACE,
  EVENT_WORKSPACE_DELETION_PROGRESS,
  DELETE_WORKSPACE_OPERATION_ID,
  type DeleteWorkspaceIntent,
  type WorkspaceDeletionProgressEvent,
} from "../../intents/delete-workspace";
import type { IntentModule } from "../../intents/lib/module";
import type { HookContext, HookOutput } from "../../intents/lib/operation";
import type { DomainEvent } from "../../intents/lib/types";
import {
  SetMetadataOperation,
  SET_METADATA_OPERATION_ID,
  type SetMetadataIntent,
} from "../../intents/set-metadata";
import type { ProjectId, WorkspaceName } from "../../shared/api/types";
import type {
  DialogActionEvent,
  DialogConfig,
  DialogDismissEvent,
} from "../../shared/dialog-types";
import type { NotificationConfig } from "../../shared/notification-types";
import type { Schedule } from "../../api/entries/deps";
import {
  createMockNotificationManager,
  type MockNotificationManager,
} from "../presentation/notification-manager.state-mock";
import { projPath, wsPath, testPath } from "../../shared/test-fixtures";
import { Path } from "../../utils/path/path";
import type { RunningHook } from "../presentation/presentation-module";
import { createPluginModule, type PluginModule } from "./module";
import { createScripts } from "../scripts/scripts";
import { createPollModule } from "../poll-module";
import { INTENT_POLL_TICK, PollTickOperation, type PollTickIntent } from "../../intents/poll-tick";
import { z } from "zod/v4";
import { OperationRegistry } from "../../api/registry";
import { defineEntry } from "../../api/types";
import { EVENT_APP_STARTED } from "../../intents/app-ready";
import { APP_SHUTDOWN_OPERATION_ID } from "../../intents/app-shutdown";
import type { Config } from "../../boundaries/platform/config";
import type { Operation, OperationSchemas } from "../../intents/lib/operation";
import type { HookOutputSink } from "./output-sink";
import { makeWorkspaceRef } from "../../utils/ref";
import { gitProjectRef } from "../git/ref";
import type { ProjectRef } from "../../intents/contract";
import { descriptionOf } from "../../utils/workspace-conversion";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import { testProjectTypes } from "../../intents/project-type-options.test-utils";
import type { SecretsProvider, SecretsResolveOptions, SecretsTarget } from "../secrets-module";
import type { PrepareHookInput, PrepareHookResult } from "../../intents/open-workspace";

const PROJECT_ROOT = projPath("/project");
const PROJECT_ID = "project-ea0135bc" as ProjectId;
const WORKSPACE_PATH = wsPath("/workspaces/feature-x");
/** How a git-like type describes feature-x: the branch as subtitle, branch and base as details. */
const FEATURE_X_DESCRIPTION = {
  subtitle: "feature-x",
  subtitleIcon: "branch",
  details: { branch: "feature-x", base: "main" },
} as const;
const PROJECT_REF = gitProjectRef(PROJECT_ROOT);
const WORKSPACE_REF = makeWorkspaceRef(PROJECT_REF, "feature-x");
const WORKSPACE_URL = "http://127.0.0.1:25448/?folder=/workspaces/feature-x";
const HOME = testPath("/home");
const LOCAL_PLUGINS = new Path(HOME, "plugins");
const WORKSPACE_PLUGINS = new Path(WORKSPACE_PATH, ".codehydra", "plugins");
const DEFAULT_BRANCH = "origin/main";
const PLUGINS_FOLDER = ".codehydra/plugins";

/** What the agent module contributes to the agent terminal's environment. */
const AGENT_ENV = { _CH_WORKSPACE_PATH: WORKSPACE_PATH };

interface ScriptOutcome {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  /** Never exits on its own — only a kill ends it. */
  readonly hangs?: boolean;
}

interface SetupOptions {
  /** Local plugins: file name (`x.yaml`) → manifest text. */
  readonly local?: Record<string, string>;
  /** The worktree's plugins: file name → manifest text. */
  readonly workspace?: Record<string, string>;
  /** What each script does, keyed by its body (trimmed). */
  readonly outcomes?: Record<string, ScriptOutcome>;
  readonly enabled?: boolean;
  /** Seeds `plugins.state`. */
  readonly pluginsEnabled?: Record<string, boolean>;
  /** The project refs the startup migration knows, by path. */
  readonly projectRefs?: ReadonlyMap<string, ProjectRef>;
  /** How the trust dialog answers: an action id plus unchecked plugin names. */
  readonly trustAnswer?: {
    action: string;
    unchecked?: string[];
    dismiss?: boolean;
    hangs?: boolean;
  };
  /** What the project's default branch holds at its tip. */
  readonly defaultBranch?: { commit: string; files: Record<string, string> };
  /** Seeds `auto-workspaces` tracking entries. */
  readonly tracking?: Record<string, unknown>;
  /** Seeds `plugins.config`. */
  readonly sources?: string;
  /** Other folders' plugins: folder → file name → manifest text. */
  readonly folders?: Record<string, Record<string, string>>;
  /**
   * The repository's secrets: handed to the plugin module, and contributed to
   * the workspace environment at "prepare" as the secrets module does.
   */
  readonly secrets?: SecretsProvider;
}

interface TestSetup {
  readonly dispatcher: Dispatcher;
  readonly module: PluginModule;
  readonly fileSystem: ReturnType<typeof createFileSystemMock>;
  readonly stateService: MockStateService;
  readonly createdEvents: WorkspaceCreatedEvent[];
  readonly progress: WorkspaceDeletionProgressEvent[];
  readonly finalizeEnv: Array<Record<string, string>>;
  readonly terminalEnv: Array<Record<string, string>>;
  readonly agentStartEnv: Array<Record<string, string>>;
  readonly notifications: readonly NotificationConfig[];
  /** The cards themselves: closed or not, and clicks on them. */
  readonly cards: MockNotificationManager;
  /** Files handed to the system's default app. */
  readonly opened: string[];
  readonly dialogs: DialogConfig[];
  readonly sinkLines: Array<{ source: string; line: string }>;
  readonly metadataWrites: Array<{ key: string; value: string | null }>;
  /** Bodies of the scripts run, in order. */
  readonly ran: string[];
  /** Parsed stdin of each script run, in order. */
  readonly stdin: unknown[];
  /** Env of each script run, in order. */
  readonly envs: NodeJS.ProcessEnv[];
  /** The directory each script ran in, in order. */
  readonly cwds: string[];
  readonly runningHooks: RunningHook[];
  /** Inputs the registry's `log` entry was invoked with, by automations. */
  readonly logged: unknown[];
  readonly config: Config;
  readonly git: MockGitClient;
  /** The projects `project:list` answers with, once `registerProjects` is called. */
  projects: Array<{
    ref: ProjectRef;
    name: string;
    path: string;
    defaultBaseBranch?: string;
    workspaces: [];
  }>;
  /** Fetches asked for, by project. */
  readonly fetched: unknown[];
  /** Where the clock stands, for schedules. */
  now: number;
  /** Lands a commit on the default branch. */
  moveBranch(commit: string, files: Record<string, string>): void;
  /** Gives a commit another folder, outside `.codehydra/plugins`. */
  commitFolder(commit: string, folder: string, files: Record<string, string>): void;
  /** One poll, as the timer dispatches it. */
  tick(): Promise<void>;
  killedCount(): number;
  /** Start the app's automations (and stop them again when the test ends). */
  startApp(): Promise<void>;
}

function manifestEntries(
  dir: Path,
  manifests: Record<string, string> | undefined
): Record<string, ReturnType<typeof file> | ReturnType<typeof directory>> {
  const entries: Record<string, ReturnType<typeof file> | ReturnType<typeof directory>> = {};
  if (manifests === undefined) return entries;
  entries[dir.toString()] = directory();
  for (const [name, text] of Object.entries(manifests)) {
    const path = new Path(dir, name);
    entries[path.dirname.toString()] = directory();
    entries[path.toString()] = file(text);
  }
  return entries;
}

function createTestSetup(options?: SetupOptions): TestSetup {
  const dispatcher = createMockDispatcher();
  const createdEvents: WorkspaceCreatedEvent[] = [];
  const progress: WorkspaceDeletionProgressEvent[] = [];
  const finalizeEnv: Array<Record<string, string>> = [];
  const terminalEnv: Array<Record<string, string>> = [];
  const agentStartEnv: Array<Record<string, string>> = [];
  const cards = createMockNotificationManager();
  cards.register(dispatcher);
  const opened: string[] = [];
  const appLayer = {
    openPath: async (path: string): Promise<void> => {
      opened.push(path);
    },
  };
  const dialogs: DialogConfig[] = [];
  const sinkLines: Array<{ source: string; line: string }> = [];
  const metadataWrites: Array<{ key: string; value: string | null }> = [];
  const ran: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const cwds: string[] = [];
  const runningHooks: RunningHook[] = [];
  const trustAnswer = options?.trustAnswer ?? { action: "remember" };

  const views = createTestViewManager(null);
  registerTestInfrastructure(dispatcher, {
    workspaces: {
      [WORKSPACE_PATH]: {
        projectPath: PROJECT_ROOT,
        workspaceName: "feature-x" as WorkspaceName,
        subtitle: "feature-x",
        details: { branch: "feature-x", base: "main" },
        metadata: { base: "main" },
      },
    },
    projects: { [PROJECT_ROOT]: { projectId: PROJECT_ID } },
    activeWorkspaceRef: null,
    viewManager: views.viewManager,
  });
  dispatcher.registerOperation(new OpenWorkspaceOperation(testProjectTypes()));
  dispatcher.registerOperation(new DeleteWorkspaceOperation(testProjectTypes()));
  dispatcher.registerOperation(new SetMetadataOperation());

  const fileSystem = createFileSystemMock({
    entries: {
      [PROJECT_ROOT]: directory(),
      [WORKSPACE_PATH]: directory(),
      [HOME.toString()]: directory(),
      ...manifestEntries(LOCAL_PLUGINS, options?.local),
      ...manifestEntries(WORKSPACE_PLUGINS, options?.workspace),
      ...Object.assign(
        {},
        ...Object.entries(options?.folders ?? {}).map(([dir, manifests]) =>
          manifestEntries(new Path(dir), manifests)
        )
      ),
    },
  });

  const outcomes = options?.outcomes ?? {};
  const processRunner = createMockProcessRunner({
    onSpawn: (command, args, cwd, env) => {
      cwds.push(String(cwd));
      // cmd gets the script as its (quoted) command, every other shell as its last argument.
      const scriptFile = new Path(args.at(-1) ?? command.replace(/^"|"$/g, ""));
      const entry = fileSystem.$.entries.get(scriptFile.toString());
      const body = entry?.type === "file" ? String(entry.content).trim() : "";
      ran.push(body);
      envs.push(env ?? {});
      const outcome = outcomes[body];
      if (outcome === undefined) {
        // Loud on purpose: a silent default reads as "ran and said nothing".
        throw new Error(`test ran a script with no declared outcome: ${body}`);
      }
      if (outcome.hangs === true) return { untilKilled: true };
      return {
        exitCode: outcome.exitCode ?? 0,
        stdout: outcome.stdout ?? "",
        stderr: outcome.stderr ?? "",
      };
    },
  });

  const sink: HookOutputSink = {
    write: (_workspacePath, source, line) => sinkLines.push({ source, line }),
    opening: () => {},
    closed: () => {},
  };

  const ui = {
    dialog: (config: DialogConfig) => {
      dialogs.push(config);
      const data: Record<string, string> = {};
      for (const section of config.sections) {
        if (section.type === "checkbox") {
          const name = section.id.slice("plugin:".length);
          data[section.id] = trustAnswer.unchecked?.includes(name) ? "false" : "true";
        }
      }
      return {
        id: "dlg-1",
        update: () => {},
        close: () => {},
        onEvent: () => () => {},
        onChange: () => () => {},
        onDismiss: () => () => {},
        nextEvent: (): Promise<DialogActionEvent | DialogDismissEvent> =>
          trustAnswer.hangs === true
            ? new Promise(() => {})
            : Promise.resolve(
                trustAnswer.dismiss === true
                  ? { dialogId: "dlg-1", kind: "dismiss" }
                  : { dialogId: "dlg-1", actionId: trustAnswer.action, data }
              ),
        closed: Promise.resolve(),
      };
    },
    trackRunningHook: (hook: RunningHook) => {
      runningHooks.push(hook);
      return () => {
        runningHooks.splice(runningHooks.indexOf(hook), 1);
      };
    },
  };

  const openWorkspaceHost: IntentModule = {
    name: "test-open-workspace-host",
    hooks: {
      [OPEN_WORKSPACE_OPERATION_ID]: {
        create: {
          handler: async (ctx: HookContext): Promise<HookOutput<CreateHookResult>> => {
            const existing = (ctx.intent as OpenWorkspaceIntent).payload.existingWorkspace;
            return {
              result: {
                workspacePath: WORKSPACE_PATH,
                // A git-like type: the branch as subtitle, branch and base as details.
                ...(existing ? descriptionOf(existing) : FEATURE_X_DESCRIPTION),
                metadata: existing?.metadata ?? { base: "main" },
              },
            };
          },
        },
        setup: {
          handler: async (ctx: HookContext): Promise<HookOutput<SetupHookResult>> => {
            agentStartEnv.push({ ...(ctx as SetupHookInput).workspaceEnv });
            return { result: { envVars: AGENT_ENV, agentType: "opencode" } };
          },
        },
        finalize: {
          handler: async (ctx: HookContext): Promise<HookOutput<FinalizeHookResult>> => {
            finalizeEnv.push({ ...(ctx as FinalizeHookInput).envVars });
            terminalEnv.push({ ...(ctx as FinalizeHookInput).workspaceEnv });
            return { result: { workspaceUrl: WORKSPACE_URL } };
          },
        },
      },
      [DELETE_WORKSPACE_OPERATION_ID]: {
        delete: { handler: async (): Promise<void> => {} },
      },
      [SET_METADATA_OPERATION_ID]: {
        set: {
          handler: async (ctx: HookContext): Promise<void> => {
            const { payload } = ctx.intent as SetMetadataIntent;
            metadataWrites.push({ key: payload.key, value: payload.value });
          },
        },
      },
    },
    events: {
      [EVENT_WORKSPACE_CREATED]: {
        handler: async (event: DomainEvent): Promise<void> => {
          createdEvents.push(event as WorkspaceCreatedEvent);
        },
      },
      [EVENT_WORKSPACE_DELETION_PROGRESS]: {
        handler: async (event: DomainEvent): Promise<void> => {
          progress.push(event as WorkspaceDeletionProgressEvent);
        },
      },
    },
  };
  dispatcher.registerModule(openWorkspaceHost);

  const stateService = createMockState({
    values: {
      "plugins.state": options?.pluginsEnabled ?? {},
      ...(options?.tracking !== undefined && { "auto-workspaces": options.tracking }),
    },
  });
  const logged: unknown[] = [];
  const fetched: unknown[] = [];
  const git = createMockGitClient({
    fileSystem,
    ...(options?.defaultBranch !== undefined && {
      repositories: {
        [PROJECT_ROOT]: {
          revisions: { [DEFAULT_BRANCH]: options.defaultBranch.commit },
          folders: {
            [`${options.defaultBranch.commit}:${PLUGINS_FOLDER}`]: options.defaultBranch.files,
          },
        },
      },
    }),
  });
  let clock = new Date("2026-03-10T12:00:30").getTime();
  const registry = new OperationRegistry([
    // The fields an automation's create item takes here; the real ones are
    // workspace.create's (items.integration.test.ts).
    defineEntry({
      name: "workspace.create",
      kind: "command",
      description: "test create",
      input: z.object({
        project: z.string().optional(),
        name: z.string(),
        stealFocus: z.boolean().optional().default(false),
      }),
      requiresWorkspace: false,
      handler: async () => undefined,
    }),
    defineEntry({
      name: "workspace.switch",
      kind: "command",
      description: "test switch",
      input: z.object({ workspace: z.string(), project: z.string().optional() }).strict(),
      requiresWorkspace: false,
      handler: async (_ctx, input) => {
        logged.push(input);
      },
    }),
    defineEntry({
      name: "log",
      kind: "command",
      description: "test log",
      input: z.object({ message: z.string() }).strict(),
      requiresWorkspace: false,
      handler: async (_ctx, input) => {
        logged.push(input);
      },
    }),
  ]);
  const config = createMockConfig({
    defaults: {
      "plugins.enabled": options?.enabled ?? true,
      "paths.bash": null,
      "plugins.config": options?.sources ?? "",
    },
  });
  const pathProvider = createMockPathProvider({ homeRootDir: HOME });
  const runner = createScripts({
    config,
    fileSystem,
    processRunner,
    logger: createBehavioralLogger(),
    tempDir: pathProvider.tempPath("plugins"),
    binDir: new Path(testPath("/data/bin")),
    platform: "linux",
    env: { PATH: "/usr/bin" },
  });
  // Automations run through the poll, as in the app.
  const poll = createPollModule({
    dispatcher,
    config,
    logger: createBehavioralLogger(),
    runner,
    appLayer,
    ...(options?.secrets !== undefined && { secrets: options.secrets }),
  });
  dispatcher.registerOperation(new PollTickOperation());
  dispatcher.registerModule(poll);
  const module = createPluginModule({
    fileSystem,
    runner,
    poll,
    appLayer,
    logger: createBehavioralLogger(),
    config,
    stateService,
    dispatcher,
    ui,
    pathProvider: createMockPathProvider({ homeRootDir: HOME }),
    git,
    sink,
    projectRefs: async () => options?.projectRefs ?? new Map(),
    registry: () => registry,
    ...(options?.secrets !== undefined && { secrets: options.secrets }),
    platform: "linux",
    now: () => clock,
  });
  dispatcher.registerModule(module);
  const secrets = options?.secrets;
  if (secrets !== undefined) {
    dispatcher.registerModule({
      name: "test-secrets",
      hooks: {
        [OPEN_WORKSPACE_OPERATION_ID]: {
          prepare: {
            handler: async (ctx: HookContext): Promise<HookOutput<PrepareHookResult>> => {
              const input = ctx as PrepareHookInput;
              const { env } = await secrets.resolve(
                {
                  projectPath: input.projectPath,
                  cwd: input.workspacePath,
                  label: input.workspaceName,
                },
                { share: input.intent }
              );
              return { result: { env } };
            },
          },
        },
      },
    });
  }

  return {
    projects: [],
    fetched,
    get now() {
      return clock;
    },
    set now(value: number) {
      clock = value;
    },
    moveBranch: (commit, files) => {
      const repo = git.$.repositories.get(PROJECT_ROOT) as unknown as {
        revisions: Map<string, string>;
        folders: Map<string, Record<string, string>>;
      };
      repo.revisions.set(DEFAULT_BRANCH, commit);
      repo.folders.set(`${commit}:${PLUGINS_FOLDER}`, files);
    },
    commitFolder: (commit, folder, files) => {
      const repo = git.$.repositories.get(PROJECT_ROOT) as unknown as {
        folders: Map<string, Record<string, string>>;
      };
      repo.folders.set(`${commit}:${folder}`, files);
    },
    tick: async () => {
      await dispatcher.dispatch<PollTickIntent>({ type: INTENT_POLL_TICK, payload: {} });
    },
    dispatcher,
    module,
    fileSystem,
    stateService,
    createdEvents,
    progress,
    finalizeEnv,
    terminalEnv,
    agentStartEnv,
    get notifications() {
      return cards.notifications.map((card) => card.opened);
    },
    cards,
    opened,
    dialogs,
    sinkLines,
    metadataWrites,
    ran,
    get stdin() {
      return Array.from({ length: processRunner.$.spawnedCount }, (_, i) =>
        JSON.parse(processRunner.$.spawned(i).$.input ?? "null")
      );
    },
    envs,
    cwds,
    runningHooks,
    logged,
    config,
    git,
    startApp: async () => {
      await poll.events![EVENT_APP_STARTED]!.handler({ type: EVENT_APP_STARTED, payload: {} });
      stoppers.push(() =>
        poll.hooks![APP_SHUTDOWN_OPERATION_ID]!["stop"]!.handler({
          intent: { type: "app:shutdown", payload: {} },
        })
      );
    },
    killedCount: () =>
      Array.from({ length: processRunner.$.spawnedCount }, (_, i) =>
        processRunner.$.spawned(i)
      ).filter((proc) => proc.$.killCalls.length > 0).length,
  };
}

/** A manifest with one document holding these hooks. */
function hooksManifest(hooks: Record<string, string>, extra = ""): string {
  const lines = Object.entries(hooks).map(
    ([entry, script]) => `  ${entry}: ${JSON.stringify(script)}`
  );
  return `${extra}hooks:\n${lines.join("\n")}\n`;
}

async function openWorkspace(setup: TestSetup): Promise<void> {
  await setup.dispatcher.dispatch<OpenWorkspaceIntent>({
    type: INTENT_OPEN_WORKSPACE,
    payload: { workspaceName: "feature-x", projectRef: PROJECT_REF },
  });
}

async function reopenWorkspace(setup: TestSetup): Promise<void> {
  await setup.dispatcher.dispatch<OpenWorkspaceIntent>({
    type: INTENT_OPEN_WORKSPACE,
    payload: {
      workspaceName: "feature-x",
      projectRef: PROJECT_REF,
      existingWorkspace: {
        path: WORKSPACE_PATH,
        name: "feature-x",
        ...FEATURE_X_DESCRIPTION,
        metadata: { base: "main" },
      },
    },
  });
}

async function deleteWorkspace(setup: TestSetup, force = false): Promise<void> {
  await setup.dispatcher.dispatch<DeleteWorkspaceIntent>({
    type: INTENT_DELETE_WORKSPACE,
    payload: { workspaceRef: WORKSPACE_REF, removeWorktree: true, force },
  });
}

function rowOf(setup: TestSetup): { status: string; error?: string | undefined } | undefined {
  const last = setup.progress.at(-1);
  return last?.payload.operations.find((op) => op.id === "repo-hook");
}

async function untilHookRunning(setup: TestSetup): Promise<RunningHook> {
  for (let i = 0; i < 50 && setup.runningHooks.length === 0; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const hook = setup.runningHooks[0];
  if (!hook) throw new Error("no hook was offered for cancel");
  return hook;
}

/** Lets fire-and-forget event subscribers finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

// The plugin's own env is under test here. With the variable already in the
// app's environment the operation adds none of its defaults.
beforeEach(() => {
  vi.stubEnv("GIT_OPTIONAL_LOCKS", "0");
});

/** Stops polling started by a test's startApp(). */
const stoppers: Array<() => unknown> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of stoppers.splice(0)) await stop();
});

// =============================================================================

describe("no plugins", () => {
  it("opens and deletes a workspace without running anything", async () => {
    const setup = createTestSetup();
    await openWorkspace(setup);
    await deleteWorkspace(setup);

    expect(setup.ran).toEqual([]);
    expect(setup.createdEvents).toHaveLength(1);
    expect(rowOf(setup)).toBeUndefined();
  });
});

describe("after-worktree-created", () => {
  it("hands a local plugin's script its workspace, with the plugin dirs in its env", async () => {
    const setup = createTestSetup({
      local: { "setup/plugin.yaml": hooksManifest({ "after-worktree-created": "echo setup" }) },
      outcomes: { "echo setup": {} },
    });
    await openWorkspace(setup);

    expect(setup.stdin[0]).toEqual({
      workspaceName: "feature-x",
      workspacePath: WORKSPACE_PATH,
      projectPath: PROJECT_ROOT,
      workspace: WORKSPACE_REF,
      project: PROJECT_REF,
      // The creation's options, as workspace:open checked them: none were given.
      options: {},
      subtitle: "feature-x",
      details: { branch: "feature-x", base: "main" },
    });
    expect(new Path(setup.envs[0]!.CH_PLUGIN_DIR!).equals(new Path(LOCAL_PLUGINS, "setup"))).toBe(
      true
    );
    expect(new Path(setup.envs[0]!.CH_WORKSPACE_DIR!).equals(new Path(WORKSPACE_PATH))).toBe(true);
  });

  it("hands the script the create options it was made with", async () => {
    const setup = createTestSetup({
      local: { "setup/plugin.yaml": hooksManifest({ "after-worktree-created": "echo setup" }) },
      outcomes: { "echo setup": {} },
    });
    await setup.dispatcher.dispatch<OpenWorkspaceIntent>({
      type: INTENT_OPEN_WORKSPACE,
      payload: {
        workspaceName: "feature-x",
        projectRef: PROJECT_REF,
        options: { base: "develop", tracking: "origin/feature-x" },
      },
    });

    expect(setup.stdin[0]).toMatchObject({
      options: { base: "develop", tracking: "origin/feature-x" },
    });
  });

  it("merges titles and tags across plugins, later plugins winning", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      workspace: { "b.yaml": hooksManifest({ "after-worktree-created": "echo b" }) },
      pluginsEnabled: { [`project:${PROJECT_REF}:b`]: true },
      outcomes: {
        "echo a": {
          stdout: JSON.stringify({ title: "From A", tags: { a: {}, both: { label: "a" } } }),
        },
        "echo b": { stdout: JSON.stringify({ title: "From B", tags: { both: { label: "b" } } }) },
      },
    });
    await openWorkspace(setup);

    // Local plugins run before the workspace's.
    expect(setup.ran).toEqual(["echo a", "echo b"]);
    const metadata = setup.createdEvents[0]!.payload.metadata;
    expect(metadata["title"]).toBe("From B");
    expect(metadata["tags.a"]).toBe("{}");
    expect(metadata["tags.both"]).toBe(JSON.stringify({ label: "b" }));
  });

  it("still opens the workspace when a plugin fails, runs the next one, and says so", async () => {
    const setup = createTestSetup({
      local: {
        "a.yaml": hooksManifest({ "after-worktree-created": "exit 3" }),
        "b.yaml": hooksManifest({ "after-worktree-created": "echo b" }),
      },
      outcomes: {
        "exit 3": { exitCode: 3, stderr: "token=secret boom" },
        "echo b": { stdout: JSON.stringify({ title: "B" }) },
      },
    });
    await openWorkspace(setup);

    expect(setup.createdEvents).toHaveLength(1);
    expect(setup.createdEvents[0]!.payload.metadata["title"]).toBe("B");
    const card = setup.notifications.find((n) => n.title === "Plugin failed");
    // The text names no log path — the Open log button holds it.
    expect(card?.message).toBe(
      "local:default:a after-worktree-created: exit 3 — see ch plugin errors"
    );
    // What the script printed stays in its log, never in the card.
    expect(card?.message).not.toContain("secret");

    const [error] = setup.module.api.errors();
    expect(error).toMatchObject({ plugin: "local:default:a", entry: "after-worktree-created" });
    const log = await setup.fileSystem.readFile(new Path(error!.logPath!));
    expect(log).toContain("token=secret boom");
  });

  it("opens the failed run's log from its card, and closes the card on the next success", async () => {
    const outcomes: Record<string, ScriptOutcome> = { "run a": { exitCode: 3 } };
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "run a" }) },
      outcomes,
    });
    await openWorkspace(setup);
    await setup.cards.settle();
    const [error] = setup.module.api.errors();
    expect(setup.notifications[0]!.actions).toEqual([
      { id: "open-log", label: "Open log", keepOpen: true },
    ]);

    setup.cards.emitEvent(0, { actionId: "open-log" });
    await setup.cards.settle();
    expect(setup.opened).toEqual([error!.logPath]);
    expect(setup.cards.notifications[0]!.closed).toBe(false);

    outcomes["run a"] = {};
    await openWorkspace(setup);
    await setup.cards.settle();
    expect(setup.cards.notifications[0]!.closed).toBe(true);
    expect(setup.module.api.errors()).toEqual([]);
    // The failure is past now, read back from its log.
    expect(await setup.module.api.pastErrors()).toEqual([
      {
        plugin: "local:default:a",
        entry: "after-worktree-created",
        message: "exit 3",
        logPath: error!.logPath,
        at: expect.any(String),
      },
    ]);
  });

  it("treats exit 75 like any other exit: only automations retry", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "exit 75" }) },
      outcomes: { "exit 75": { exitCode: 75 } },
    });
    await openWorkspace(setup);

    expect(setup.notifications.find((n) => n.title === "Plugin failed")?.message).toBe(
      "local:default:a after-worktree-created: exit 75 — see ch plugin errors"
    );
  });

  it("rejects output that is not the declared shape", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      outcomes: { "echo a": { stdout: JSON.stringify({ titel: "typo" }) } },
    });
    await openWorkspace(setup);

    expect(setup.metadataWrites).toEqual([]);
    expect(setup.module.api.errors()[0]?.message).toMatch(/does not match its contract/);
  });

  it("does not run for a re-opened workspace", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      outcomes: { "echo a": {} },
    });
    await reopenWorkspace(setup);

    expect(setup.ran).toEqual([]);
  });

  it("shows the script's output in the workspace, tagged with its plugin", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      outcomes: { "echo a": { stderr: "installing\n" } },
    });
    await openWorkspace(setup);

    expect(setup.sinkLines).toEqual([
      { source: "local:default:a after-worktree-created stderr", line: "installing" },
    ]);
  });
});

describe("before-workspace-opened", () => {
  it("runs on every open and merges env across plugins, minus CodeHydra's own", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "before-workspace-opened": "echo a" }) },
      workspace: { "b.yaml": hooksManifest({ "before-workspace-opened": "echo b" }) },
      pluginsEnabled: { [`project:${PROJECT_REF}:b`]: true },
      outcomes: {
        "echo a": { stdout: JSON.stringify({ env: { A: "1", SHARED: "a" } }) },
        "echo b": { stdout: JSON.stringify({ env: { SHARED: "b", _CH_X: "no" } }) },
      },
    });
    await reopenWorkspace(setup);

    expect(setup.stdin[0]).toMatchObject({ reopened: true });
    expect(setup.agentStartEnv[0]).toMatchObject({ A: "1", SHARED: "b" });
    expect(setup.agentStartEnv[0]).not.toHaveProperty("_CH_X");
    expect(setup.terminalEnv[0]).toMatchObject({ A: "1", SHARED: "b" });
  });
});

describe("before-worktree-deleted", () => {
  it("stops at the first refusal and shows its reason on the row", async () => {
    const setup = createTestSetup({
      local: {
        "a.yaml": hooksManifest({ "before-worktree-deleted": "echo a" }),
        "b.yaml": hooksManifest({ "before-worktree-deleted": "echo b" }),
      },
      outcomes: {
        "echo a": { stdout: JSON.stringify({ blocked: true, reason: "unpushed work" }) },
        "echo b": {},
      },
    });
    await deleteWorkspace(setup);

    expect(setup.ran).toEqual(["echo a"]);
    expect(rowOf(setup)).toMatchObject({ status: "error", error: "unpushed work" });
    // The worktree removal never ran.
    const last = setup.progress.at(-1)!.payload;
    expect(last.operations.find((op) => op.id === "cleanup-workspace")?.status).toBe("pending");
  });

  it("hands the script the delete options in effect, nested, the type's defaults applied", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "before-worktree-deleted": "echo a" }) },
      outcomes: { "echo a": {} },
    });
    await deleteWorkspace(setup);

    // Nothing was asked for: git's default is what the deletion runs with.
    expect(setup.stdin[0]).toMatchObject({ options: { keepBranch: false } });
    expect(setup.stdin[0]).not.toHaveProperty("keepBranch");
  });

  it("fails closed when a gate breaks", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "before-worktree-deleted": "exit 1" }) },
      outcomes: { "exit 1": { exitCode: 1 } },
    });
    await deleteWorkspace(setup);

    expect(rowOf(setup)).toMatchObject({
      status: "error",
      error: expect.stringMatching(/exit 1 — see ch plugin errors$/),
    });
    const last = setup.progress.at(-1)!.payload;
    expect(last.operations.find((op) => op.id === "cleanup-workspace")?.status).toBe("pending");
  });

  it("is skipped in force mode", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "before-worktree-deleted": "echo a" }) },
      outcomes: { "echo a": { stdout: JSON.stringify({ blocked: true }) } },
    });
    await deleteWorkspace(setup, true);

    expect(setup.ran).toEqual([]);
  });
});

describe("on-workspace-opened", () => {
  it("fires without blocking the open, ignoring its stdout", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "on-workspace-opened": "echo a" }) },
      outcomes: { "echo a": { stdout: "not json at all" } },
    });
    await openWorkspace(setup);
    await settle();

    expect(setup.ran).toEqual(["echo a"]);
    expect(setup.module.api.errors()).toEqual([]);
  });
});

describe("cancel", () => {
  it("kills a canceled open hook and opens the workspace without it", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "sleep" }) },
      outcomes: { sleep: { hangs: true } },
    });
    const opening = openWorkspace(setup);
    const hook = await untilHookRunning(setup);
    expect(hook.entry).toBe("after-worktree-created (local:default:a)");
    hook.cancel();
    await opening;

    expect(setup.killedCount()).toBe(1);
    expect(setup.createdEvents).toHaveLength(1);
    expect(setup.module.api.errors()[0]?.message).toBe("canceled");
  });
});

describe("shutdown", () => {
  it("cancels a hook still running when the app quits, and raises nothing", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "sleep" }) },
      outcomes: { sleep: { hangs: true } },
    });
    const opening = openWorkspace(setup);
    await untilHookRunning(setup);

    await setup.module.hooks![APP_SHUTDOWN_OPERATION_ID]!["stop"]!.handler({
      intent: { type: "app:shutdown", payload: {} },
    });
    await opening;

    expect(setup.killedCount()).toBe(1);
    expect(setup.notifications.filter((n) => n.title === "Plugin failed")).toEqual([]);
  });

  it("starts no hook once the app is quitting", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      outcomes: { "echo a": {} },
    });

    await setup.module.hooks![APP_SHUTDOWN_OPERATION_ID]!["stop"]!.handler({
      intent: { type: "app:shutdown", payload: {} },
    });
    await openWorkspace(setup);

    expect(setup.ran).toEqual([]);
  });
});

describe("documents and platforms", () => {
  it("runs every document that applies, in order, and skips the others", async () => {
    const setup = createTestSetup({
      local: {
        "a.yaml": [
          hooksManifest({ "after-worktree-created": "echo one" }),
          "---",
          hooksManifest(
            { "after-worktree-created": "echo win" },
            "platform: windows\nshell: cmd\n"
          ),
          "---",
          hooksManifest({ "after-worktree-created": "echo two" }, "platform: [linux, macos]\n"),
        ].join("\n"),
      },
      outcomes: { "echo one": {}, "echo two": {} },
    });
    await openWorkspace(setup);

    expect(setup.ran).toEqual(["echo one", "echo two"]);
  });

  it("skips a plugin whose manifest is invalid, says why once, and runs the rest", async () => {
    const setup = createTestSetup({
      local: {
        "broken.yaml": "hooks:\n  after-worktree-craeted: echo x\n",
        "ok.yaml": hooksManifest({ "after-worktree-created": "echo ok" }),
      },
      outcomes: { "echo ok": {} },
    });
    await openWorkspace(setup);
    await reopenWorkspace(setup);

    expect(setup.ran).toEqual(["echo ok"]);
    const cards = setup.notifications.filter((n) => n.title === "Plugin cannot run");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.message).toMatch(
      /local:default:broken: document 1: hooks: unknown key after-worktree-craeted/
    );
  });

  it("closes a problem's card once the plugin is fixed, and keeps the problem as past", async () => {
    const setup = createTestSetup({
      local: { "broken.yaml": "hooks:\n  after-worktree-craeted: echo x\n" },
      outcomes: { "echo x": {} },
    });
    await openWorkspace(setup);
    await setup.cards.settle();
    expect(setup.notifications[0]!.actions).toBeUndefined();

    await setup.fileSystem.writeFile(
      new Path(LOCAL_PLUGINS, "broken.yaml"),
      hooksManifest({ "on-workspace-opened": "echo x" })
    );
    await reopenWorkspace(setup);
    await setup.cards.settle();

    expect(setup.cards.notifications[0]!.closed).toBe(true);
    expect(setup.module.api.errors()).toEqual([]);
    expect(await setup.module.api.pastErrors()).toMatchObject([
      { plugin: "local:default:broken", message: expect.stringMatching(/unknown key/) },
    ]);
  });
});

describe("trust", () => {
  it("asks once for every workspace plugin, all checked, and remembers the answer", async () => {
    const setup = createTestSetup({
      workspace: {
        "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }),
        "b.yaml": hooksManifest({ "after-worktree-created": "echo b" }),
      },
      outcomes: { "echo a": {}, "echo b": {} },
      trustAnswer: { action: "remember", unchecked: ["b"] },
    });
    await openWorkspace(setup);

    expect(setup.dialogs).toHaveLength(1);
    const boxes = setup.dialogs[0]!.sections.filter((section) => section.type === "checkbox");
    expect(boxes.map((box) => (box.type === "checkbox" ? [box.label, box.value] : null))).toEqual([
      ["a", true],
      ["b", true],
    ]);
    expect(setup.ran).toEqual(["echo a"]);
    expect(setup.stateService.getEffective()["plugins.state"]).toEqual({
      [`project:${PROJECT_REF}:a`]: true,
      [`project:${PROJECT_REF}:b`]: false,
    });

    await reopenWorkspace(setup);
    expect(setup.dialogs).toHaveLength(1);
  });

  it("runs the checked plugins just this time, storing nothing", async () => {
    const setup = createTestSetup({
      workspace: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      outcomes: { "echo a": {} },
      trustAnswer: { action: "once" },
    });
    await openWorkspace(setup);

    expect(setup.ran).toEqual(["echo a"]);
    expect(setup.stateService.getEffective()["plugins.state"]).toEqual({});
  });

  it("never runs a disabled local plugin", async () => {
    const setup = createTestSetup({
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      pluginsEnabled: { "local:default:a": false },
    });
    await openWorkspace(setup);

    expect(setup.ran).toEqual([]);
  });

  it("moves answers older versions stored to today's keys at app start", async () => {
    const gone = new Path(testPath("/gone")).toString();
    const setup = createTestSetup({
      pluginsEnabled: {
        [`workspace:${new Path(PROJECT_ROOT).toString()}:a`]: true,
        [`workspace:${gone}:b`]: false,
        [`workspace:${PROJECT_REF}:d`]: true,
        "local:c": false,
        // A ref from before project types names a git project.
        [`project:ch::local::${new Path(PROJECT_ROOT).toString()}:f`]: true,
        // Already current: left alone.
        "remote:acme:e": false,
      },
      projectRefs: new Map([[new Path(PROJECT_ROOT).toString(), PROJECT_REF]]),
    });

    await setup.module.hooks![APP_START_OPERATION_ID]!["migrations"]!.handler({
      intent: { type: "app:start", payload: {} },
    });

    expect(setup.stateService.getEffective()["plugins.state"]).toEqual({
      [`project:${PROJECT_REF}:a`]: true,
      // An answer whose project has no record keeps its path; the project asks afresh.
      [`project:${gone}:b`]: false,
      [`project:${PROJECT_REF}:d`]: true,
      [`project:${PROJECT_REF}:f`]: true,
      // Before sources, a local plugin was the default folder's.
      "local:default:c": false,
      "remote:acme:e": false,
    });
  });
});

describe("kill switch", () => {
  it("runs no hooks when plugins.enabled is false", async () => {
    const setup = createTestSetup({
      enabled: false,
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
    });
    await openWorkspace(setup);

    expect(setup.ran).toEqual([]);
  });

  it("runs no automations either", async () => {
    const setup = createTestSetup({
      enabled: false,
      local: {
        "notes.yaml": "automations:\n  a: list\n",
      },
      outcomes: { list: { stdout: "[]" } },
    });

    await setup.startApp();

    expect(setup.ran).toEqual([]);
  });
});

describe("ch plugin", () => {
  const scope = {
    workspace: {
      workspacePath: WORKSPACE_PATH,
      projectRef: PROJECT_REF,
      projectPath: PROJECT_ROOT,
    },
  };

  it("lists local and repository plugins with their state and platforms", async () => {
    const setup = createTestSetup({
      local: { "a/plugin.yaml": "platform: [linux, macos]\nhooks: {}\n" },
      workspace: { "b.yaml": "hooks: {}\n" },
    });

    const list = await setup.module.api.list(scope);

    expect(list.map((p) => [p.id, p.state, p.platforms])).toEqual([
      ["local:default:a", "enabled", ["linux", "macos"]],
      ["project:project:b", "ask", ["linux", "windows", "macos"]],
    ]);
    expect(new Path(list[0]!.path).equals(new Path(LOCAL_PLUGINS, "a"))).toBe(true);
  });

  it("disables and re-enables a plugin", async () => {
    const setup = createTestSetup({ workspace: { "b.yaml": "hooks: {}\n" } });

    await setup.module.api.setState(scope, "project:project:b", "enabled");
    expect((await setup.module.api.list(scope))[0]?.state).toBe("enabled");
    await setup.module.api.setState(scope, "project:project:b", "disabled");
    expect((await setup.module.api.list(scope))[0]?.state).toBe("disabled");
  });

  it("refuses a plugin that does not exist", async () => {
    const setup = createTestSetup();

    await expect(setup.module.api.setState(scope, "local:default:nope", "enabled")).rejects.toThrow(
      /No plugin local:default:nope/
    );
  });

  it("renders items through a template file, leaving empty fields out", async () => {
    const setup = createTestSetup({
      local: { "tpl.yaml": 'action: workspace.create\nname: "pr-{{ n }}"\nprompt: "{{ body }}"\n' },
    });

    const rendered = await setup.module.api.render(
      new Path(LOCAL_PLUGINS, "tpl.yaml").toNative(),
      JSON.stringify([{ n: 1, body: "Review" }, { n: 2 }])
    );

    expect(rendered).toEqual([
      { action: "workspace.create", name: "pr-1", prompt: "Review" },
      { action: "workspace.create", name: "pr-2" },
    ]);
  });

  it("refuses to render anything but a JSON array, so a failed command is not an empty list", async () => {
    const setup = createTestSetup({ local: { "tpl.yaml": "name: x\n" } });
    const template = new Path(LOCAL_PLUGINS, "tpl.yaml").toNative();

    await expect(setup.module.api.render(template, "")).rejects.toThrow(/not JSON/);
    await expect(setup.module.api.render(template, '{"a":1}')).rejects.toThrow(/JSON array/);
  });

  it("describes the items an automation prints as JSON Schema", () => {
    const schema = createTestSetup().module.api.schema("items");

    expect(schema).toMatchObject({ type: "array" });
  });

  it("describes the manifest as JSON Schema", () => {
    const schema = createTestSetup().module.api.schema("manifest");

    expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys(schema["properties"] as object)).toEqual(
      expect.arrayContaining(["shell", "platform", "hooks", "automations"])
    );
  });
});

describe("automations", () => {
  it("runs an automation's action once per item its script prints", async () => {
    const setup = createTestSetup({
      local: {
        "notes/plugin.yaml": ["automations:", "  hello: list-notes"].join("\n"),
      },
      outcomes: {
        "list-notes": {
          stdout: JSON.stringify([
            { action: "log", message: "note 1" },
            { action: "log", message: "note 2" },
          ]),
        },
      },
    });

    await setup.startApp();

    expect(setup.logged).toEqual([{ message: "note 1" }, { message: "note 2" }]);
    // Run from the plugin's own directory, with ch on PATH.
    expect(new Path(setup.envs[0]!.CH_PLUGIN_DIR!).equals(new Path(LOCAL_PLUGINS, "notes"))).toBe(
      true
    );
  });

  it("gives an automation the values of its plugin's settings", async () => {
    const setup = createTestSetup({
      sources: "default:\n  config:\n    notes: {token: t1}\n",
      local: {
        "notes.yaml": [
          "config:",
          "  token: {type: string, required: true}",
          "automations:",
          "  hello: list-notes",
        ].join("\n"),
      },
      outcomes: { "list-notes": { stdout: "[]" } },
    });

    await setup.startApp();

    expect(setup.envs[0]).toMatchObject({ CH_CONFIG_TOKEN: "t1" });
  });

  it("reports a script that does not print an array, pointing at its log", async () => {
    const setup = createTestSetup({
      local: {
        "notes.yaml": ["automations:", "  hello: list-notes"].join("\n"),
      },
      outcomes: { "list-notes": { stdout: '{"not":"an array"}' } },
    });

    await setup.startApp();

    expect(setup.module.api.errors()).toMatchObject([
      {
        plugin: "local:default:notes",
        entry: "automations.hello",
        message: "printed JSON that is not an array",
      },
    ]);
    expect(setup.module.api.errors()[0]?.logPath).toBeDefined();
  });

  describe("exit 75", () => {
    const POLL_MS = 60_000;
    const RETRYING = "temporary failure (exit 75), retrying";

    beforeEach(() => {
      // setImmediate stays real: the mocks settle on it.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function setupTemporary(): {
      setup: TestSetup;
      outcomes: Record<string, { exitCode?: number; stdout?: string }>;
    } {
      const outcomes: Record<string, { exitCode?: number; stdout?: string }> = {
        "list-notes": { exitCode: 75 },
      };
      const setup = createTestSetup({
        local: { "notes.yaml": ["automations:", "  hello: list-notes"].join("\n") },
        outcomes,
      });
      return { setup, outcomes };
    }
    const failedCards = (setup: TestSetup): readonly NotificationConfig[] =>
      setup.notifications.filter((n) => n.title === "Plugin failed");

    it("is listed as retrying, with no card, until it has lasted ten minutes", async () => {
      const { setup } = setupTemporary();
      await setup.startApp();

      expect(setup.module.api.errors()).toMatchObject([
        { plugin: "local:default:notes", entry: "automations.hello", message: RETRYING },
      ]);
      expect(failedCards(setup)).toEqual([]);

      await vi.advanceTimersByTimeAsync(9 * POLL_MS);
      expect(failedCards(setup)).toEqual([]);

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(setup.module.api.errors()[0]?.message).toBe("exit 75");
      expect(failedCards(setup).map((card) => card.message)).toEqual([
        "local:default:notes automations.hello: exit 75 — see ch plugin errors",
      ]);

      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(failedCards(setup)).toHaveLength(1);
    });

    it("starts the ten minutes over after a success", async () => {
      const { setup, outcomes } = setupTemporary();
      await setup.startApp();

      await vi.advanceTimersByTimeAsync(8 * POLL_MS);
      outcomes["list-notes"] = { stdout: "[]" };
      await vi.advanceTimersByTimeAsync(POLL_MS);
      outcomes["list-notes"] = { exitCode: 75 };
      await vi.advanceTimersByTimeAsync(5 * POLL_MS);

      expect(setup.module.api.errors()[0]?.message).toBe(RETRYING);
      expect(failedCards(setup)).toEqual([]);
    });

    it("reports a real failure at once, and starts the ten minutes over after it", async () => {
      const { setup, outcomes } = setupTemporary();
      await setup.startApp();

      await vi.advanceTimersByTimeAsync(8 * POLL_MS);
      outcomes["list-notes"] = { exitCode: 1 };
      await vi.advanceTimersByTimeAsync(POLL_MS);
      expect(failedCards(setup).map((card) => card.message)).toEqual([
        "local:default:notes automations.hello: exit 1 — see ch plugin errors",
      ]);

      outcomes["list-notes"] = { exitCode: 75 };
      await vi.advanceTimersByTimeAsync(5 * POLL_MS);
      expect(setup.module.api.errors()[0]?.message).toBe(RETRYING);
      expect(failedCards(setup)).toHaveLength(1);
    });
  });

  it("does not run automations from a worktree", async () => {
    const setup = createTestSetup({
      workspace: {
        "repo.yaml": "automations:\n  a: x\n",
      },
    });

    await setup.startApp();

    expect(setup.ran).toEqual([]);
  });
});

describe("sources", () => {
  const WORK = new Path(testPath("/work-plugins"));
  const REMOTE_URL = "https://example.com/acme/ch-plugins.git";
  const REMOTES = createMockPathProvider({ homeRootDir: HOME }).dataPath("plugins/remotes");
  const scope = {
    workspace: {
      workspacePath: WORKSPACE_PATH,
      projectRef: PROJECT_REF,
      projectPath: PROJECT_ROOT,
    },
  };

  /** Put a remote's plugins where its first checkout lands. */
  async function seedRemote(
    setup: TestSetup,
    manifests: Record<string, string>,
    key = "acme"
  ): Promise<void> {
    const tree = new Path(
      REMOTES,
      remoteDirName({ key, url: REMOTE_URL }),
      "trees",
      fakeCommit(REMOTE_URL, "main")
    );
    for (const [name, text] of Object.entries(manifests)) {
      const path = new Path(tree, name);
      await setup.fileSystem.mkdir(path.dirname);
      await setup.fileSystem.writeFile(path, text);
    }
  }

  it("runs another folder's plugins after the default folder's, named by its entry", async () => {
    const setup = createTestSetup({
      sources: `work:\n  path: ${JSON.stringify(WORK.toString())}\n`,
      local: { "a.yaml": hooksManifest({ "after-worktree-created": "echo a" }) },
      folders: {
        [WORK.toString()]: { "x.yaml": hooksManifest({ "after-worktree-created": "echo x" }) },
      },
      outcomes: { "echo a": {}, "echo x": {} },
    });

    await openWorkspace(setup);

    expect(setup.ran).toEqual(["echo a", "echo x"]);
    expect((await setup.module.api.list({ workspace: null })).map((p) => p.id)).toEqual([
      "local:default:a",
      "local:work:x",
    ]);
  });

  it("gives a plugin's scripts the values of its settings, and no one else's", async () => {
    const setup = createTestSetup({
      sources: "default:\n  config:\n    a: {token: t1}\n",
      local: {
        "a.yaml": hooksManifest(
          { "after-worktree-created": "echo a" },
          "config:\n  token: {type: string, required: true}\n  region: {type: enum, values: [eu, us], default: eu}\n"
        ),
        "b.yaml": hooksManifest({ "after-worktree-created": "echo b" }),
      },
      outcomes: { "echo a": {}, "echo b": {} },
    });
    // One inherited from CodeHydra's own environment never reaches a script.
    vi.stubEnv("CH_CONFIG_TOKEN", "leaked");

    await openWorkspace(setup);

    expect(setup.envs[0]).toMatchObject({ CH_CONFIG_TOKEN: "t1", CH_CONFIG_REGION: "eu" });
    expect(setup.envs[1]).not.toHaveProperty("CH_CONFIG_TOKEN");
    // Settings reach the script's environment, never its logged stdin.
    expect(JSON.stringify(setup.stdin[0])).not.toContain("t1");
  });

  it("does not run a plugin whose values do not fit its settings, and says why", async () => {
    const setup = createTestSetup({
      sources: "default:\n  config:\n    b: {x: 1}\n    ghost: {y: 2}\n",
      local: {
        "a.yaml": hooksManifest(
          { "after-worktree-created": "echo a" },
          "config:\n  token: {type: string, required: true}\n"
        ),
        "b.yaml": hooksManifest({ "after-worktree-created": "echo b" }),
      },
    });

    await openWorkspace(setup);

    expect(setup.ran).toEqual([]);
    expect(setup.module.api.errors().map((error) => [error.plugin, error.message])).toEqual([
      ["local:default:a", "config.token is required: set it in plugins.config"],
      ["local:default:b", "plugins.config sets x, which the plugin does not declare"],
      [
        "local:default:ghost",
        "plugins.config sets values for ghost, which local:default does not have",
      ],
    ]);
    expect(setup.notifications.map((card) => card.title)).toContain("Plugin cannot run");
  });

  it("gives a repository's plugins the values of the project entry naming it", async () => {
    const setup = createTestSetup({
      sources: `mine:\n  type: project\n  project: project\n  config:\n    b: {k: v}\n`,
      workspace: {
        "b.yaml": hooksManifest(
          { "after-worktree-created": "echo b" },
          "config:\n  k: {type: string}\n"
        ),
      },
      pluginsEnabled: { [`project:${PROJECT_REF}:b`]: true },
      outcomes: { "echo b": {} },
    });
    registerListProjects(setup);

    await openWorkspace(setup);

    expect(setup.envs[0]).toMatchObject({ CH_CONFIG_K: "v" });
    expect((await setup.module.api.list(scope)).map((p) => p.id)).toEqual(["project:project:b"]);
  });

  it("reports two project entries naming one project, using neither", async () => {
    const setup = createTestSetup({
      sources:
        "one:\n  type: project\n  project: project\n  config:\n    b: {k: v}\n" +
        `two:\n  type: project\n  project: ${JSON.stringify(PROJECT_ROOT)}\n`,
      workspace: {
        "b.yaml": hooksManifest(
          { "after-worktree-created": "echo b" },
          "config:\n  k: {type: string}\n"
        ),
      },
      pluginsEnabled: { [`project:${PROJECT_REF}:b`]: true },
      outcomes: { "echo b": {} },
    });
    registerListProjects(setup);

    await openWorkspace(setup);

    expect(setup.envs[0]).not.toHaveProperty("CH_CONFIG_K");
    expect(setup.module.api.errors()).toContainEqual(
      expect.objectContaining({ message: "one and two name the same project; keep one" })
    );
  });

  it("adds a repository, runs its plugins, and removes it with its clone", async () => {
    const setup = createTestSetup({
      outcomes: { "echo deploy": {} },
    });
    await seedRemote(setup, {
      "plugins/deploy.yaml": hooksManifest({ "after-worktree-created": "echo deploy" }),
    });

    const added = await setup.module.api.add({
      source: REMOTE_URL,
      name: "acme",
      path: "plugins",
      cwd: null,
    });

    expect(added).toMatchObject({
      id: "remote:acme",
      type: "remote",
      location: REMOTE_URL,
      status: `${fakeCommit(REMOTE_URL, "main").slice(0, 7)}, fetched just now`,
    });
    expect(String(setup.config.getEffective()["plugins.config"])).toContain("type: remote");

    await openWorkspace(setup);
    expect(setup.ran).toEqual(["echo deploy"]);
    const [deploy] = await setup.module.api.list({ workspace: null });
    expect(deploy).toMatchObject({ id: "remote:acme:deploy", source: "acme", state: "enabled" });

    await setup.module.api.remove("acme");

    expect(setup.config.getEffective()["plugins.config"]).toBe("");
    expect(
      setup.fileSystem.$.entries.has(
        new Path(REMOTES, remoteDirName({ key: "acme", url: REMOTE_URL })).toString()
      )
    ).toBe(false);
  });

  it("adds a folder by name, refusing a name already taken", async () => {
    const setup = createTestSetup({ folders: { [WORK.toString()]: { "x.yaml": "hooks: {}\n" } } });

    expect(await setup.module.api.add({ source: WORK.toString(), cwd: null })).toMatchObject({
      id: "local:work-plugins",
      type: "local",
    });
    expect((await setup.module.api.list({ workspace: null })).map((p) => p.id)).toEqual([
      "local:work-plugins:x",
    ]);
    await expect(
      setup.module.api.add({ source: WORK.toString(), cwd: null })
    ).rejects.toMatchObject({ category: "conflict" });
    await expect(
      setup.module.api.add({ source: WORK.toString(), ref: "main", cwd: null })
    ).rejects.toMatchObject({ category: "usage" });
  });

  it("updates remotes only, and never removes the default folder", async () => {
    const setup = createTestSetup({
      sources: `work:\n  path: ${JSON.stringify(WORK.toString())}\n`,
    });

    await expect(setup.module.api.update("work")).rejects.toMatchObject({ category: "usage" });
    await expect(setup.module.api.update("nope")).rejects.toMatchObject({
      category: "not-found",
    });
    await expect(setup.module.api.remove("default")).rejects.toMatchObject({ category: "usage" });
    expect(await setup.module.api.update()).toEqual([]);
  });

  it("lists a remote not checked out yet, saying so", async () => {
    const setup = createTestSetup({
      sources: `acme:\n  type: remote\n  url: ${REMOTE_URL}\n`,
    });

    const list = await setup.module.api.list({ workspace: null });

    expect(list).toEqual([expect.objectContaining({ id: "remote:acme:*", status: "cloning" })]);
  });

  it("names the default folder's automations by their source in tracking entries from before", async () => {
    const setup = createTestSetup({
      tracking: {
        "notes/hello/1": { workspaceName: "ws-1", createdAt: "2026-01-01T00:00:00.000Z" },
        "local:work:x/hello/2": { workspaceName: "ws-2", createdAt: "2026-01-01T00:00:00.000Z" },
      },
    });

    await setup.module.hooks![APP_START_OPERATION_ID]!["migrations"]!.handler({
      intent: { type: "app:start", payload: {} },
    });

    expect(Object.keys(setup.stateService.getEffective()["auto-workspaces"] as object)).toEqual([
      "local:default:notes/hello/1",
      "local:work:x/hello/2",
    ]);
  });
});

/** The open projects, as `project:list` answers: just this test's. */
function registerListProjects(setup: TestSetup): void {
  const schemas = {
    type: INTENT_LIST_PROJECTS,
    payload: z.unknown(),
    result: z.unknown(),
  } satisfies OperationSchemas;
  class ListProjectsOp implements Operation<typeof schemas> {
    readonly id = "list-projects";
    readonly schemas = schemas;
    async execute(): Promise<unknown> {
      return [{ ref: PROJECT_REF, name: "project", path: PROJECT_ROOT, workspaces: [] }];
    }
  }
  setup.dispatcher.registerOperation(new ListProjectsOp());
}

/** `project:list` answers with `setup.projects`, and fetches are recorded. */
function registerProjects(setup: TestSetup): void {
  const listSchemas = {
    type: INTENT_LIST_PROJECTS,
    payload: z.unknown(),
    result: z.unknown(),
  } satisfies OperationSchemas;
  class ListOp implements Operation<typeof listSchemas> {
    readonly id = "list-projects";
    readonly schemas = listSchemas;
    async execute(): Promise<unknown> {
      return setup.projects;
    }
  }
  const basesSchemas = {
    type: INTENT_REFRESH_PROJECT,
    payload: z.custom<RefreshProjectIntent["payload"]>(),
    result: z.unknown(),
  } satisfies OperationSchemas;
  class BasesOp implements Operation<typeof basesSchemas> {
    readonly id = "refresh-project";
    readonly schemas = basesSchemas;
    async execute(ctx: { intent: { payload: unknown } }): Promise<unknown> {
      setup.fetched.push(ctx.intent.payload);
      return undefined;
    }
  }
  // A path is opened, which for an open project answers with that project.
  const openSchemas = {
    type: INTENT_OPEN_PROJECT,
    payload: z.unknown(),
    result: z.unknown(),
  } satisfies OperationSchemas;
  class OpenOp implements Operation<typeof openSchemas> {
    readonly id = "open-project";
    readonly schemas = openSchemas;
    async execute(): Promise<unknown> {
      return setup.projects[0];
    }
  }
  setup.dispatcher.registerOperation(new ListOp());
  setup.dispatcher.registerOperation(new BasesOp());
  setup.dispatcher.registerOperation(new OpenOp());
}

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const TRUST_KEY = (name: string): string => `project:${PROJECT_REF}:${name}`;

const THIS_PROJECT = {
  ref: PROJECT_REF,
  name: "project",
  path: PROJECT_ROOT,
  defaultBaseBranch: DEFAULT_BRANCH,
  workspaces: [] as [],
};

/** A project whose default branch holds these plugins, open, and trusted unless told otherwise. */
function repositorySetup(
  files: Record<string, string>,
  options?: SetupOptions & { untrusted?: boolean }
): TestSetup {
  const setup = createTestSetup({
    ...options,
    defaultBranch: { commit: COMMIT_A, files },
    pluginsEnabled:
      options?.pluginsEnabled ??
      (options?.untrusted === true
        ? {}
        : Object.fromEntries(
            Object.keys(files).map((file) => [TRUST_KEY(file.split(/[./]/)[0]!), true])
          )),
  });
  registerProjects(setup);
  setup.projects = [THIS_PROJECT];
  return setup;
}

const automation = (script: string): string => `automations:\n  a: ${script}\n`;

describe("a repository's automations", () => {
  it("run from the default branch, whatever a worktree holds", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("from-branch") },
      {
        workspace: { "github.yaml": automation("from-worktree") },
        outcomes: { "from-branch": { stdout: "[]" } },
      }
    );

    await setup.tick();

    expect(setup.ran).toEqual(["from-branch"]);
  });

  it("are told their project on stdin", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("list") },
      { outcomes: { list: { stdout: "[]" } } }
    );

    await setup.tick();

    expect(setup.stdin[0]).toEqual({ project: PROJECT_REF, projectPath: PROJECT_ROOT });
  });

  it("find a folder plugin's files through CH_PLUGIN_DIR", async () => {
    const setup = repositorySetup(
      { "github/plugin.yaml": automation("list"), "github/run.sh": "echo" },
      { outcomes: { list: { stdout: "[]" } } }
    );

    await setup.tick();

    expect(setup.envs[0]!.CH_PLUGIN_DIR).toContain(COMMIT_A);
  });

  it("run in the default branch's checkout, which holds the whole repository", async () => {
    const setup = repositorySetup(
      { "nightly.yaml": automation("./scripts/nightly.sh") },
      { outcomes: { "./scripts/nightly.sh": { stdout: "[]" } } }
    );
    setup.commitFolder(COMMIT_A, "scripts", { "nightly.sh": "echo []" });

    await setup.tick();

    const checkout = new Path(setup.cwds[0]!);
    expect(checkout.basename).toBe(COMMIT_A);
    expect(checkout.toString()).toContain("project-automations");
    expect(
      setup.fileSystem.$.entries.has(new Path(checkout, "scripts", "nightly.sh").toString())
    ).toBe(true);
  });

  it("are a worktree of the project that discovery is told to leave alone", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("list") },
      { outcomes: { list: { stdout: "[]" } } }
    );

    await setup.tick();

    const worktrees = await setup.git.listWorktrees(new Path(PROJECT_ROOT));
    expect(worktrees.map((wt) => new Path(wt.path).basename)).toContain(COMMIT_A);
  });

  it("retry a branch git could not read, rather than taking it for one without plugins", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("list") },
      { outcomes: { list: { stdout: "[]" } } }
    );
    vi.spyOn(setup.git, "hasFolder").mockRejectedValueOnce(new Error("git broke"));

    await setup.tick();
    expect(setup.ran).toEqual([]);
    expect(setup.module.api.errors()[0]?.message).toContain("git broke");

    await setup.tick();
    expect(setup.ran).toEqual(["list"]);
    expect(setup.module.api.errors()).toEqual([]);
  });

  it("leave a plugin's hooks to the worktree", async () => {
    const setup = repositorySetup(
      { "github.yaml": hooksManifest({ "after-worktree-created": "from-branch" }) },
      {
        workspace: { "github.yaml": hooksManifest({ "after-worktree-created": "from-worktree" }) },
        outcomes: { "from-worktree": { stdout: "{}" } },
      }
    );

    await setup.tick();
    await openWorkspace(setup);

    expect(setup.ran).toEqual(["from-worktree"]);
  });

  it("follow the default branch, and drop the old copy", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("one") },
      { outcomes: { one: { stdout: "[]" }, two: { stdout: "[]" } } }
    );
    await setup.tick();

    setup.moveBranch(COMMIT_B, { "github.yaml": automation("two") });
    await setup.tick();

    expect(setup.ran).toEqual(["one", "two"]);
    const copies = [...setup.fileSystem.$.entries.keys()].filter((key) =>
      key.includes("project-automations")
    );
    expect(copies.some((key) => key.includes(COMMIT_B))).toBe(true);
    expect(copies.some((key) => key.includes(COMMIT_A))).toBe(false);
  });

  it("run nothing from a branch without the folder, and raise no problem", async () => {
    const setup = createTestSetup({ defaultBranch: { commit: COMMIT_A, files: {} } });
    registerProjects(setup);
    setup.projects = [THIS_PROJECT];

    await setup.tick();

    expect(setup.ran).toEqual([]);
    expect(setup.dialogs).toEqual([]);
    expect(setup.module.api.errors()).toEqual([]);
    // Nothing checked out for a branch with nothing to run.
    expect(await setup.git.listWorktrees(new Path(PROJECT_ROOT))).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ name: COMMIT_A })])
    );
    expect([...setup.fileSystem.$.entries.keys()].some((key) => key.includes(COMMIT_A))).toBe(
      false
    );
  });

  it("report a broken manifest on the default branch", async () => {
    const setup = repositorySetup({ "github.yaml": "automations: [nonsense\n" });

    await setup.tick();

    expect(setup.ran).toEqual([]);
    expect(setup.module.api.errors()[0]).toMatchObject({ plugin: "project:project:github" });
  });

  it("forget a broken manifest once the default branch fixes it", async () => {
    const setup = repositorySetup(
      { "github.yaml": "automations: [nonsense\n" },
      { outcomes: { list: { stdout: "[]" } } }
    );
    await setup.tick();

    setup.moveBranch(COMMIT_B, { "github.yaml": automation("list") });
    await setup.tick();

    expect(setup.module.api.errors()).toEqual([]);
    expect(setup.ran).toEqual(["list"]);
  });

  it("default an item to their own project, and sign what they create by name", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("list") },
      {
        outcomes: {
          list: { stdout: JSON.stringify([{ action: "workspace.create", name: "feature-x" }]) },
        },
      }
    );

    await setup.tick();

    expect(setup.createdEvents).toHaveLength(1);
    expect(setup.metadataWrites).toContainEqual({
      key: "source",
      value: "project:project:github/a",
    });
  });

  it("look a bare workspace name up in their own project", async () => {
    const setup = repositorySetup(
      { "github.yaml": automation("list") },
      {
        outcomes: {
          list: {
            stdout: JSON.stringify([
              { action: "workspace.switch", workspace: "pr-1" },
              { action: "workspace.switch", workspace: "other::pr-2" },
              { action: "workspace.switch", workspace: "pr-3", project: "other" },
            ]),
          },
        },
      }
    );

    await setup.tick();

    expect(setup.logged).toEqual([
      { workspace: "pr-1", project: PROJECT_ROOT },
      { workspace: "other::pr-2" },
      { workspace: "pr-3", project: "other" },
    ]);
  });

  describe("trust", () => {
    const FILES = { "github.yaml": automation("repo-script") };
    const OUTCOMES = { "repo-script": { stdout: "[]" }, "own-script": { stdout: "[]" } };

    it("asks without holding the poll up, and only once", async () => {
      const setup = repositorySetup(FILES, {
        untrusted: true,
        local: { "own.yaml": automation("own-script") },
        outcomes: OUTCOMES,
        trustAnswer: { action: "remember", hangs: true },
      });

      await setup.tick();
      await setup.tick();

      expect(setup.ran).toEqual(["own-script", "own-script"]);
      expect(setup.dialogs).toHaveLength(1);
    });

    it("Remember stores the answer, which covers the plugin from then on", async () => {
      const setup = repositorySetup(FILES, { untrusted: true, outcomes: OUTCOMES });

      await setup.tick();
      await settle();
      await setup.tick();

      expect(setup.ran).toEqual(["repo-script"]);
      expect(setup.stateService.getEffective()["plugins.state"]).toEqual({
        [TRUST_KEY("github")]: true,
      });
    });

    it("Just this time lasts until restart, stored nowhere", async () => {
      const setup = repositorySetup(FILES, {
        untrusted: true,
        outcomes: OUTCOMES,
        trustAnswer: { action: "once" },
      });

      await setup.tick();
      await settle();
      await setup.tick();
      await setup.tick();

      expect(setup.ran).toEqual(["repo-script", "repo-script"]);
      expect(setup.dialogs).toHaveLength(1);
      expect(setup.stateService.getEffective()["plugins.state"]).toEqual({});
    });

    it("a dismissal means no until restart, without asking again", async () => {
      const setup = repositorySetup(FILES, {
        untrusted: true,
        outcomes: OUTCOMES,
        trustAnswer: { action: "", dismiss: true },
      });

      await setup.tick();
      await settle();
      await setup.tick();

      expect(setup.ran).toEqual([]);
      expect(setup.dialogs).toHaveLength(1);
    });

    it("one answer covers a plugin's hooks too", async () => {
      const setup = repositorySetup(
        { "github.yaml": automation("repo-script") },
        {
          untrusted: true,
          workspace: { "github.yaml": hooksManifest({ "after-worktree-created": "setup" }) },
          outcomes: { ...OUTCOMES, setup: { stdout: "{}" } },
        }
      );

      await setup.tick();
      await settle();
      await openWorkspace(setup);

      expect(setup.dialogs).toHaveLength(1);
      expect(setup.ran).toEqual(["setup"]);
    });

    it("a disabled plugin does not run, and nothing is asked", async () => {
      const setup = repositorySetup(FILES, {
        pluginsEnabled: { [TRUST_KEY("github")]: false },
      });

      await setup.tick();

      expect(setup.ran).toEqual([]);
      expect(setup.dialogs).toEqual([]);
    });
  });

  describe("tracking", () => {
    const KEY = `project:${PROJECT_REF}:github/a/pr-1`;
    const TRACKING = { [KEY]: { workspaceName: "pr-1", createdAt: "2026-01-01T00:00:00.000Z" } };
    const tracked = (setup: TestSetup): string[] =>
      Object.keys(setup.stateService.getEffective()["auto-workspaces"] as object);

    it("stands while the project is closed", async () => {
      const setup = repositorySetup({ "github.yaml": automation("x") }, { tracking: TRACKING });
      setup.projects = [];

      await setup.tick();

      expect(tracked(setup)).toEqual([KEY]);
    });

    it("stands while the plugin's question is unanswered", async () => {
      const setup = repositorySetup(
        { "github.yaml": automation("x") },
        { tracking: TRACKING, untrusted: true, trustAnswer: { action: "", hangs: true } }
      );

      await setup.tick();

      expect(tracked(setup)).toEqual([KEY]);
    });

    it("stands while the plugin's question was answered no until restart", async () => {
      const setup = repositorySetup(
        { "github.yaml": automation("x") },
        { tracking: TRACKING, untrusted: true, trustAnswer: { action: "", dismiss: true } }
      );

      await setup.tick();
      await settle();
      await setup.tick();

      expect(setup.ran).toEqual([]);
      expect(tracked(setup)).toEqual([KEY]);
    });

    it("goes when the plugin is disabled for good", async () => {
      const setup = repositorySetup(
        { "github.yaml": automation("x") },
        { tracking: TRACKING, pluginsEnabled: { [TRUST_KEY("github")]: false } }
      );

      await setup.tick();

      expect(tracked(setup)).toEqual([]);
    });

    it("goes when the automation is removed from an open project", async () => {
      const setup = repositorySetup(
        { "github.yaml": automation("x") },
        { tracking: TRACKING, outcomes: { x: { stdout: "[]" } } }
      );
      setup.moveBranch(COMMIT_B, { "other.yaml": "hooks: {}\n" });

      await setup.tick();

      expect(tracked(setup)).toEqual([]);
    });
  });

  describe("two open projects sharing a name", () => {
    const OTHER_ROOT = projPath("/elsewhere/project");
    const OTHER_REF = gitProjectRef(OTHER_ROOT);

    function twoProjects(): TestSetup {
      const files = { "github.yaml": automation("list") };
      const setup = repositorySetup(files, {
        outcomes: { list: { exitCode: 1 } },
        pluginsEnabled: {
          [TRUST_KEY("github")]: true,
          [`project:${OTHER_REF}:github`]: true,
        },
      });
      const repo = setup.git.$.repositories.get(PROJECT_ROOT)!;
      (setup.git.$ as unknown as { addRepository(path: string, r: unknown): void }).addRepository(
        OTHER_ROOT,
        repo
      );
      setup.projects = [THIS_PROJECT, { ...THIS_PROJECT, ref: OTHER_REF, path: OTHER_ROOT }];
      return setup;
    }

    it("run and fail apart", async () => {
      const setup = twoProjects();

      await setup.tick();

      expect(setup.ran).toEqual(["list", "list"]);
      expect(setup.module.api.errors()).toHaveLength(2);
    });

    it("refuse being enabled by a name that could mean either", async () => {
      const setup = twoProjects();

      await expect(
        setup.module.api.setState({ workspace: null }, "project:project:github", "disabled")
      ).rejects.toMatchObject({ category: "usage" });
    });
  });

  describe("ch plugin", () => {
    it("lists them with no workspace, and can answer for them", async () => {
      const setup = repositorySetup({ "github.yaml": automation("x") }, { untrusted: true });

      const [row] = await setup.module.api.list({ workspace: null });
      expect(row).toMatchObject({
        id: "project:project:github",
        state: "ask",
        project: PROJECT_REF,
        status: `default branch ${COMMIT_A.slice(0, 7)}`,
      });

      await setup.module.api.setState({ workspace: null }, "project:project:github", "enabled");

      expect(setup.stateService.getEffective()["plugins.state"]).toEqual({
        [TRUST_KEY("github")]: true,
      });
    });

    it("shows one row for a plugin in both the worktree and the default branch", async () => {
      const setup = repositorySetup(
        { "github.yaml": automation("x") },
        { workspace: { "github.yaml": hooksManifest({ "after-worktree-created": "y" }) } }
      );

      const rows = await setup.module.api.list({
        workspace: {
          workspacePath: WORKSPACE_PATH,
          projectRef: PROJECT_REF,
          projectPath: PROJECT_ROOT,
        },
      });

      expect(rows.filter((row) => row.id === "project:project:github")).toHaveLength(1);
    });

    it("update fetches the open projects", async () => {
      const setup = repositorySetup({});

      await setup.module.api.update();

      expect(setup.fetched).toEqual([{ projectRef: PROJECT_REF }]);
    });

    it("the app's start fetches them too", async () => {
      const setup = repositorySetup({});

      await setup.module.events![EVENT_APP_STARTED]!.handler({
        type: EVENT_APP_STARTED,
        payload: {},
      });
      await settle();

      expect(setup.fetched).toEqual([{ projectRef: PROJECT_REF }]);
    });
  });
});

describe("schedule", () => {
  const scheduled = (schedule: string, script = "list"): string =>
    `automations:\n  a:\n    schedule: ${schedule}\n    script: ${script}\n`;
  const OK = { list: { stdout: "[]" } };
  const HOUR = 60 * 60_000;

  it("runs at the first poll after the app starts, then waits its interval", async () => {
    const setup = createTestSetup({ local: { "n.yaml": scheduled("hourly") }, outcomes: OK });
    await setup.tick();
    expect(setup.ran).toEqual(["list"]);

    setup.now += HOUR - 1000;
    await setup.tick();
    expect(setup.ran).toEqual(["list"]);

    setup.now += 1000;
    await setup.tick();
    expect(setup.ran).toEqual(["list", "list"]);
  });

  it("runs once at the first poll after a long sleep, not once per interval missed", async () => {
    const setup = createTestSetup({ local: { "n.yaml": scheduled("daily") }, outcomes: OK });
    await setup.tick();

    setup.now += 3 * 24 * HOUR;
    await setup.tick();
    await setup.tick();

    expect(setup.ran).toEqual(["list", "list"]);
  });

  it("leaves an automation without one running every poll", async () => {
    const setup = createTestSetup({ local: { "n.yaml": automation("list") }, outcomes: OK });

    await setup.tick();
    await setup.tick();

    expect(setup.ran).toEqual(["list", "list"]);
  });

  it("keeps its wait while disabled, so enabling it again does not run it early", async () => {
    const setup = createTestSetup({ local: { "n.yaml": scheduled("hourly") }, outcomes: OK });
    await setup.tick();

    await setup.module.api.setState({ workspace: null }, "local:default:n", "disabled");
    await setup.tick();
    setup.now += 10 * 60_000;
    await setup.module.api.setState({ workspace: null }, "local:default:n", "enabled");
    await setup.tick();

    expect(setup.ran).toEqual(["list"]);
  });

  it("keeps a failing automation's card between its runs", async () => {
    const setup = createTestSetup({
      local: { "n.yaml": scheduled("hourly") },
      outcomes: { list: { exitCode: 1 } },
    });
    await setup.tick();
    expect(setup.module.api.errors()).toHaveLength(1);

    setup.now += 60_000;
    await setup.tick();
    expect(setup.ran).toEqual(["list"]);
    expect(setup.module.api.errors()).toHaveLength(1);
    expect(setup.cards.notifications.every((card) => !card.closed)).toBe(true);
  });

  it("tries again at the next poll after exit 75, and waits its interval once it ran", async () => {
    const outcomes: Record<string, { exitCode?: number; stdout?: string }> = {
      list: { exitCode: 75 },
    };
    const setup = createTestSetup({ local: { "n.yaml": scheduled("hourly") }, outcomes });
    await setup.tick();
    expect(setup.module.api.errors()).toHaveLength(1);

    // The network is back a minute later.
    outcomes["list"] = { stdout: "[]" };
    setup.now += 60_000;
    await setup.tick();
    expect(setup.ran).toEqual(["list", "list"]);
    expect(setup.module.api.errors()).toEqual([]);

    // An hour on it fails once more: a new failure, not an hour-old one.
    outcomes["list"] = { exitCode: 75 };
    setup.now += HOUR - 1000;
    await setup.tick();
    expect(setup.ran).toHaveLength(2);
    setup.now += 1000;
    await setup.tick();
    expect(setup.ran).toHaveLength(3);
    expect(setup.notifications.filter((n) => n.title === "Plugin failed")).toEqual([]);
  });

  it("tries again at the next poll after a timeout", async () => {
    // setImmediate stays real: the mocks settle on it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcomes: Record<string, { hangs?: boolean; stdout?: string }> = {
        list: { hangs: true },
      };
      const setup = createTestSetup({ local: { "n.yaml": scheduled("hourly") }, outcomes });
      const hanging = setup.tick();
      await vi.waitFor(() => expect(setup.ran).toEqual(["list"]));
      await vi.advanceTimersByTimeAsync(30_000);
      await hanging;
      expect(setup.module.api.errors()).toHaveLength(1);
      expect(setup.notifications.filter((n) => n.title === "Plugin failed")).toEqual([]);

      outcomes["list"] = { stdout: "[]" };
      setup.now += 60_000;
      await setup.tick();
      expect(setup.ran).toEqual(["list", "list"]);
      expect(setup.module.api.errors()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists when it runs next: now until it has run, then a wait after", async () => {
    const setup = createTestSetup({ local: { "n.yaml": scheduled("hourly") }, outcomes: OK });
    const nextRun = async (): Promise<string | undefined> =>
      (await setup.module.api.automations())[0]?.nextRun;

    expect(await nextRun()).toBe(new Date(setup.now).toISOString());
    const ranAt = setup.now;
    await setup.tick();
    expect(await nextRun()).toBe(new Date(ranAt + HOUR).toISOString());
  });

  it("reports one that is not an interval as a problem", async () => {
    const setup = createTestSetup({ local: { "n.yaml": scheduled('"0 3 * * *"') } });

    await setup.tick();

    expect(setup.ran).toEqual([]);
    expect(setup.module.api.errors()[0]?.message).toMatch(/schedule: .*hourly/);
  });
});

describe("ch plugin automation", () => {
  const NOWHERE = { workspace: null };
  const IN_WORKSPACE = {
    workspace: {
      workspacePath: WORKSPACE_PATH,
      projectRef: PROJECT_REF,
      projectPath: PROJECT_ROOT,
    },
  };
  const request = { name: "reviews", script: "list", repo: false };
  const contentOf = (setup: TestSetup, path: Path): unknown => {
    const entry = setup.fileSystem.$.entries.get(path.toString());
    return entry?.type === "file" ? String(entry.content) : undefined;
  };

  it("add writes a manifest to the user's folder, which then runs", async () => {
    const setup = createTestSetup({ outcomes: { list: { stdout: "[]" } } });

    const added = await setup.module.api.addAutomation(NOWHERE, request);
    await setup.tick();

    expect(added).toMatchObject({
      plugin: "local:default:reviews",
      takesEffect: "at the next poll",
    });
    expect(setup.ran).toEqual(["list"]);
  });

  it("add writes the shell it is told", async () => {
    const setup = createTestSetup();

    await setup.module.api.addAutomation(NOWHERE, { ...request, shell: "powershell" });

    expect(contentOf(setup, new Path(LOCAL_PLUGINS, "reviews.yaml"))).toContain("powershell");
  });

  it("add writes a schedule", async () => {
    const setup = createTestSetup();

    await setup.module.api.addAutomation(NOWHERE, { ...request, schedule: "daily" });

    const rows = await setup.module.api.automations();
    expect(rows).toEqual([
      expect.objectContaining({
        automation: "local:default:reviews/reviews",
        schedule: "daily",
        state: "enabled",
        nextRun: expect.any(String),
      }),
    ]);
  });

  it("add refuses an invalid schedule, writing nothing", async () => {
    const setup = createTestSetup();

    await expect(
      setup.module.api.addAutomation(NOWHERE, { ...request, schedule: "soon" as Schedule })
    ).rejects.toMatchObject({ category: "usage" });

    expect(contentOf(setup, new Path(LOCAL_PLUGINS, "reviews.yaml"))).toBeUndefined();
  });

  it("add refuses a name the folder already has", async () => {
    const setup = createTestSetup({ local: { "reviews.yaml": automation("x") } });

    await expect(setup.module.api.addAutomation(NOWHERE, request)).rejects.toMatchObject({
      category: "conflict",
    });
  });

  it("add --repo writes to the worktree, running nothing until merged", async () => {
    const setup = repositorySetup({}, { outcomes: {} });

    const added = await setup.module.api.addAutomation(IN_WORKSPACE, { ...request, repo: true });
    await setup.tick();

    expect(added).toMatchObject({ plugin: "project:project:reviews" });
    expect(added.takesEffect).toContain("merged");
    expect(contentOf(setup, new Path(WORKSPACE_PLUGINS, "reviews.yaml"))).toContain("list");
    expect(setup.ran).toEqual([]);
  });

  it("add --repo needs a workspace", async () => {
    const setup = createTestSetup();

    await expect(
      setup.module.api.addAutomation(NOWHERE, { ...request, repo: true })
    ).rejects.toMatchObject({ category: "no-workspace" });
  });

  it("remove deletes the file add wrote", async () => {
    const setup = createTestSetup();
    await setup.module.api.addAutomation(NOWHERE, request);

    await setup.module.api.removeAutomation(NOWHERE, "reviews", false);

    expect(contentOf(setup, new Path(LOCAL_PLUGINS, "reviews.yaml"))).toBeUndefined();
    expect(await setup.module.api.automations()).toEqual([]);
  });

  it("remove --repo deletes from the worktree", async () => {
    const setup = createTestSetup({
      workspace: { "reviews.yaml": "automations:\n  reviews: x\n" },
    });

    const removed = await setup.module.api.removeAutomation(IN_WORKSPACE, "reviews", true);

    expect(removed.takesEffect).toContain("merged");
    expect(removed.takesEffect).not.toContain("trusted");

    expect(contentOf(setup, new Path(WORKSPACE_PLUGINS, "reviews.yaml"))).toBeUndefined();
  });

  it.each([
    ["hooks beside it", "automations:\n  reviews: x\nhooks:\n  on-workspace-opened: y\n"],
    ["a second automation", "automations:\n  reviews: x\n  more: y\n"],
    ["settings", "automations:\n  reviews: x\nconfig:\n  token: {type: string}\n"],
    ["a platform", "platform: linux\nautomations:\n  reviews: x\n"],
    ["a second document", "automations:\n  reviews: x\n---\nshell: cmd\n"],
    ["an invalid manifest", "automations: [\n"],
  ])("remove refuses a file with %s", async (_what, text) => {
    const setup = createTestSetup({ local: { "reviews.yaml": text } });

    await expect(
      setup.module.api.removeAutomation(NOWHERE, "reviews", false)
    ).rejects.toMatchObject({ category: "usage" });

    expect(contentOf(setup, new Path(LOCAL_PLUGINS, "reviews.yaml"))).toBe(text);
  });

  it("remove refuses a folder plugin", async () => {
    const setup = createTestSetup({
      local: { "reviews/plugin.yaml": "automations:\n  reviews: x\n" },
    });

    await expect(
      setup.module.api.removeAutomation(NOWHERE, "reviews", false)
    ).rejects.toMatchObject({ category: "usage" });
  });

  it("remove points at another source's automation", async () => {
    const setup = createTestSetup({
      sources: `work:\n  path: ${testPath("/work").toString()}\n`,
      folders: { [testPath("/work").toString()]: { "tools.yaml": "automations:\n  reviews: x\n" } },
    });

    await expect(
      setup.module.api.removeAutomation(NOWHERE, "reviews", false)
    ).rejects.toMatchObject({ category: "usage", message: expect.stringContaining("tools.yaml") });
  });

  it("remove points at the plugin named like the automation, of several sources having it", async () => {
    const setup = createTestSetup({
      sources: `work:\n  path: ${testPath("/work").toString()}\n`,
      folders: {
        [testPath("/work").toString()]: {
          "tools.yaml": "automations:\n  reviews: x\n",
          "reviews.yaml": "automations:\n  reviews: y\n",
        },
      },
    });

    await expect(
      setup.module.api.removeAutomation(NOWHERE, "reviews", false)
    ).rejects.toMatchObject({ message: expect.stringContaining("reviews.yaml") });
  });

  it("remove says when there is no such automation", async () => {
    const setup = createTestSetup();

    await expect(setup.module.api.removeAutomation(NOWHERE, "nope", false)).rejects.toMatchObject({
      category: "not-found",
    });
  });

  it("list shows a project's automations from its default branch", async () => {
    const setup = repositorySetup({ "github.yaml": automation("x") }, { untrusted: true });

    expect(await setup.module.api.automations()).toEqual([
      expect.objectContaining({
        automation: "project:project:github/a",
        project: PROJECT_REF,
        state: "ask",
      }),
    ]);
  });
});

// =============================================================================

/**
 * Secrets as the secrets module hands them out: one resolution per share
 * object. `missing` set = the manager fails.
 */
function fakeSecrets(env: Record<string, string>): SecretsProvider & {
  readonly calls: Array<{ target: SecretsTarget; options: SecretsResolveOptions | undefined }>;
  resolutions: number;
  missing: string | undefined;
} {
  const shared = new WeakSet<object>();
  const fake = {
    calls: [] as Array<{ target: SecretsTarget; options: SecretsResolveOptions | undefined }>,
    resolutions: 0,
    missing: undefined as string | undefined,
    resolve: async (target: SecretsTarget, options?: SecretsResolveOptions) => {
      fake.calls.push({ target, options });
      const share = options?.share;
      if (share === undefined || !shared.has(share)) fake.resolutions += 1;
      if (share !== undefined) shared.add(share);
      return fake.missing === undefined ? { env: { ...env } } : { env: {}, missing: fake.missing };
    },
  };
  return fake;
}

describe("secrets", () => {
  it("gives every hook of one open the workspace's secrets, resolved once", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    const setup = createTestSetup({
      secrets,
      local: {
        "a.yaml": hooksManifest({
          "after-worktree-created": "setup",
          "before-workspace-opened": "env",
        }),
      },
      outcomes: { setup: { stdout: "{}" }, env: { stdout: "{}" } },
    });

    await openWorkspace(setup);

    expect(setup.ran).toEqual(["setup", "env"]);
    expect(setup.envs[0]).toMatchObject({ API_TOKEN: "s3cret" });
    expect(setup.envs[1]).toMatchObject({ API_TOKEN: "s3cret" });
    expect(setup.terminalEnv[0]).toMatchObject({ API_TOKEN: "s3cret" });
    expect(secrets.resolutions).toBe(1);
    expect(new Path(secrets.calls[0]!.target.cwd).equals(new Path(WORKSPACE_PATH))).toBe(true);
  });

  it("resolves again on every open", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    const setup = createTestSetup({ secrets });

    await reopenWorkspace(setup);
    await reopenWorkspace(setup);

    expect(secrets.resolutions).toBe(2);
  });

  it("keeps a secret when a plugin's env names the same variable", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    const setup = createTestSetup({
      secrets,
      local: { "a.yaml": hooksManifest({ "before-workspace-opened": "env" }) },
      outcomes: { env: { stdout: JSON.stringify({ env: { API_TOKEN: "plugin", A: "1" } }) } },
    });

    await reopenWorkspace(setup);

    expect(setup.terminalEnv[0]).toMatchObject({ API_TOKEN: "s3cret", A: "1" });
  });

  it("lets a plugin's settings win over a secret of the same name", async () => {
    const secrets = fakeSecrets({ CH_CONFIG_TOKEN: "from-vault" });
    const setup = repositorySetup(
      {
        "notes.yaml": [
          "config:",
          "  token: {type: string, required: true}",
          "automations:",
          "  a: list",
        ].join("\n"),
      },
      {
        secrets,
        sources: `project:\n  type: project\n  project: ${PROJECT_ROOT}\n  config:\n    notes: {token: t1}\n`,
        outcomes: { list: { stdout: "[]" } },
      }
    );

    await setup.tick();

    expect(setup.envs[0]).toMatchObject({ CH_CONFIG_TOKEN: "t1" });
  });

  it("resolves a repository's automation's secrets on every run", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    const setup = repositorySetup(
      { "github.yaml": automation("list") },
      { secrets, outcomes: { list: { stdout: "[]" } } }
    );

    await setup.tick();
    await setup.tick();

    expect(setup.envs).toHaveLength(2);
    expect(setup.envs[1]).toMatchObject({ API_TOKEN: "s3cret" });
    expect(secrets.resolutions).toBe(2);
    expect(secrets.calls[0]!.options?.timeoutMs).toBeGreaterThan(0);
    expect(new Path(secrets.calls[0]!.target.projectPath).equals(new Path(PROJECT_ROOT))).toBe(
      true
    );
  });

  it("skips a repository's automation while its secrets are missing, and keeps it due", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    secrets.missing = "exit 1";
    const setup = repositorySetup(
      { "github.yaml": "automations:\n  a:\n    schedule: daily\n    script: list\n" },
      { secrets, outcomes: { list: { stdout: "[]" } } }
    );

    await setup.tick();
    expect(setup.ran).toEqual([]);
    expect(setup.module.api.errors()).toEqual([]);

    secrets.missing = undefined;
    await setup.tick();
    expect(setup.ran).toEqual(["list"]);
    expect(setup.envs[0]).toMatchObject({ API_TOKEN: "s3cret" });
  });

  it("tells the secrets which workspace and occasion a hook runs for", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    const setup = createTestSetup({
      secrets,
      local: { "a.yaml": hooksManifest({ "before-workspace-opened": "env" }) },
      outcomes: { env: { stdout: "{}" } },
    });

    await reopenWorkspace(setup);

    expect(secrets.calls.map((call) => call.target.workspace?.phase)).toContain("open");
  });

  it("gives a user's automation none", async () => {
    const secrets = fakeSecrets({ API_TOKEN: "s3cret" });
    const setup = createTestSetup({
      secrets,
      local: { "notes.yaml": automation("list") },
      outcomes: { list: { stdout: "[]" } },
    });

    await setup.startApp();

    expect(setup.envs[0]).not.toHaveProperty("API_TOKEN");
    expect(secrets.calls).toHaveLength(0);
  });
});
