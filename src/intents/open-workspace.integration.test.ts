// @vitest-environment node
/**
 * Integration tests for open-workspace operation through the Dispatcher.
 *
 * Tests verify the full dispatch pipeline: intent -> hooks -> event -> result,
 * including event emission on success, error propagation on failure,
 * and fatal handling of agent/setup failures.
 *
 * Test plan items covered:
 * #1: Creates workspace with correct return value
 * #2: Emits workspace:created event with full payload
 * #3: Worktree creation failure propagates error
 * #4: Agent server failure fails workspace creation
 * #5: Setup handler failure fails workspace creation
 * #6: Unknown project throws
 * #7: Initial prompt included in event payload
 * #8: stealFocus flag included in event payload
 * #9: Interceptor cancels creation
 * #10: Setup handlers receive the new worktree's project and workspace paths
 * #12: No setup-hook side effects when worktree creation fails
 * #15: existingWorkspace skips worktree creation
 * #16: existingWorkspace uses projectPath directly
 * #18: project:resolve failure propagates error
 * #21: workspace:open never switches: the presenter lands
 *
 * Regression coverage (APP_LIFECYCLE_INTENTS #10):
 * The agentModule's setup hook behavior (starting per-workspace server) is tested
 * in test #4 ("agent server failure fails workspace creation"). This verifies that
 * the extended agentModule (which now also has app:start/stop hooks in the production
 * bootstrap) still correctly handles per-workspace server startup via its
 * workspace:open setup hook.
 */

import { createMockDispatcher } from "./lib/dispatcher.test-utils";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Dispatcher } from "./lib/dispatcher";
import type { IntentInterceptor } from "./lib/dispatcher";

import { z } from "zod/v4";
import { INTENT_LIST_PROJECTS } from "./list-projects";
import { INTENT_OPEN_PROJECT } from "./open-project";
import {
  OpenWorkspaceOperation,
  OPEN_WORKSPACE_OPERATION_ID,
  INTENT_OPEN_WORKSPACE,
  EVENT_WORKSPACE_CREATED,
  EVENT_WORKSPACE_LOADING,
  EVENT_WORKSPACE_PREPARED,
  WORKSPACE_ENV_DEFAULTS,
  WORKSPACE_REF_ENV_VAR,
} from "./open-workspace";
import type {
  OpenWorkspaceIntent,
  OpenWorkspacePayload,
  WorkspaceLoadingEvent,
  CreateHookInput,
  CreateHookResult,
  SetupHookInput,
  SetupHookResult,
  FinalizeHookInput,
  FinalizeHookResult,
  PrepareHookResult,
  WorkspaceCreatedEvent,
  ExistingWorkspaceData,
  ShowHookInput,
} from "./open-workspace";
import type { IntentModule } from "./lib/module";
import type { HookContext, HookOutput } from "./lib/operation";
import type { DomainEvent, Intent } from "./lib/types";
import type { ProjectId, Workspace, WorkspaceName } from "../shared/api/types";

const PROJECT_ID = "project-ea0135bc" as ProjectId;
import { Path } from "../utils/path/path";
import { descriptionOf } from "../utils/workspace-conversion";
import { SWITCH_WORKSPACE_OPERATION_ID } from "./switch-workspace";
import type { SwitchWorkspaceHookResult, ActivateHookInput } from "./switch-workspace";
import { registerTestInfrastructure } from "./operations.test-utils";
import type { MockWorkspaceEntry } from "./operations.test-utils";
import { GET_ACTIVE_WORKSPACE_OPERATION_ID } from "./get-active-workspace";
import type { GetActiveWorkspaceHookResult } from "./get-active-workspace";
import type { WorkspaceLocator } from "../shared/api/types";
import { projPath, wsPath, testPath } from "../shared/test-fixtures";
import { makeWorkspaceRef } from "../utils/ref";
import { gitProjectRef } from "../modules/git/ref";
import type { WorkspacePath } from "./contract";
import { testProjectTypes } from "./project-type-options.test-utils";
import { ApiError } from "../api/errors";
import { INTENT_GET_METADATA } from "./get-metadata";
import { INTENT_DELETE_WORKSPACE } from "./delete-workspace";

// =============================================================================
// Test Constants
// =============================================================================

const PROJECT_ROOT = projPath("/project");
const PROJECT_REF = gitProjectRef(PROJECT_ROOT);
/** Every open sets this in the workspace environment. */
const REF_ENV = { [WORKSPACE_REF_ENV_VAR]: makeWorkspaceRef(PROJECT_REF, "feature-x") };
const WORKSPACE_PATH = wsPath("/workspaces/feature-x");
const WORKSPACE_BRANCH = "feature-x";
const WORKSPACE_METADATA: Readonly<Record<string, string>> = { base: "main" };
const WORKSPACE_URL = "http://127.0.0.1:8080/?folder=/workspaces/feature-x";

// =============================================================================
// Behavioral Mocks
// =============================================================================

interface MockWorkspaceProvider {
  createWorkspace: (
    name: string,
    baseBranch: string
  ) => Promise<{
    name: string;
    path: Path;
    branch: string;
    metadata: Readonly<Record<string, string>>;
  }>;
}

function createMockWorkspaceProvider(): MockWorkspaceProvider {
  return {
    createWorkspace: async (name: string) => ({
      name,
      path: new Path(WORKSPACE_PATH),
      branch: WORKSPACE_BRANCH,
      metadata: WORKSPACE_METADATA,
    }),
  };
}

interface MockServerManager {
  startServer: (workspacePath: string) => Promise<number>;
  setInitialPrompt?: (workspacePath: string, config: unknown) => Promise<void>;
}

function createMockServerManager(opts?: { throwOnStart?: boolean }): MockServerManager {
  return {
    startServer: async () => {
      if (opts?.throwOnStart) {
        throw new Error("Agent server failed to start");
      }
      return 9090;
    },
    setInitialPrompt: vi.fn(),
  };
}

/** A setup-hook call, recorded so tests can assert what setup handlers are handed. */
interface SetupCall {
  projectPath: string;
  workspacePath: string;
}

// =============================================================================
// Test Setup
// =============================================================================

interface TestSetupOptions {
  serverManager?: MockServerManager;
  envVars?: Record<string, string>;
  throwOnCreate?: boolean;
  setupThrows?: boolean;
  workspaceUrl?: string;
  /** Active workspace ref returned by GetActiveWorkspaceOperation. Default: null (no active workspace). */
  activeWorkspaceRef?: WorkspaceLocator | null;
  /**
   * Dynamic active-workspace ref, re-read on every get-active-workspace
   * dispatch. Lets a test move the active workspace mid-creation (the user
   * navigating away while a workspace is still being made). Replaces
   * activeWorkspaceRef when given.
   */
  activeWorkspaceRefFn?: () => WorkspaceLocator | null;
}

interface TestSetup {
  dispatcher: Dispatcher;
  projectId: ProjectId;
  /** Every setup-hook call, in order. */
  setupCalls: SetupCall[];
  /** Set of project paths recognized by the resolve module. Add paths here for custom project tests. */
  knownProjectPaths: Set<string>;
}

function createTestSetup(opts?: TestSetupOptions): TestSetup {
  const projectId = PROJECT_ID;
  const provider = createMockWorkspaceProvider();
  const serverManager = opts?.serverManager ?? createMockServerManager();
  const envVars = opts?.envVars ?? { AGENT_PORT: "9090" };
  const setupCalls: SetupCall[] = [];
  const workspaceUrl = opts?.workspaceUrl ?? WORKSPACE_URL;

  const dispatcher = createMockDispatcher();

  dispatcher.registerOperation(new OpenWorkspaceOperation(testProjectTypes()));

  // Tracks known project paths for project:resolve resolution.
  // Only PROJECT_ROOT is known by default; tests can add more.
  const knownProjectPaths = new Set<string>([PROJECT_ROOT]);

  // Shared infra: a workspace created (or reopened) here resolves to the
  // project and name it was opened with, so a switch to it resolves by ref;
  // any other path resolves under PROJECT_ROOT with the basename as its name.
  // Projects resolve from knownProjectPaths.
  const opened = new Map<WorkspacePath, MockWorkspaceEntry>();
  registerTestInfrastructure(dispatcher, {
    workspaces: Object.assign(
      (wsPath: WorkspacePath) =>
        opened.get(wsPath) ?? {
          projectPath: PROJECT_ROOT,
          workspaceName: wsPath.slice(wsPath.lastIndexOf("/") + 1) as WorkspaceName,
        },
      { paths: () => opened.keys() }
    ),
    projects: (projectPath) =>
      knownProjectPaths.has(projectPath)
        ? { projectId: PROJECT_ID, projectName: "test" }
        : undefined,
    // Left unwired when a dynamic ref is supplied, so the module below is the
    // only handler on the "get" hook point.
    ...(opts?.activeWorkspaceRefFn === undefined && {
      activeWorkspaceRef: opts?.activeWorkspaceRef ?? null,
    }),
  });

  const activeWorkspaceRefFn = opts?.activeWorkspaceRefFn;
  const dynamicActiveModule: IntentModule | null = activeWorkspaceRefFn
    ? {
        name: "test",
        hooks: {
          [GET_ACTIVE_WORKSPACE_OPERATION_ID]: {
            get: {
              handler: async (): Promise<HookOutput<GetActiveWorkspaceHookResult>> => ({
                result: { workspaceRef: activeWorkspaceRefFn() },
              }),
            },
          },
        },
      }
    : null;

  const switchViewModule: IntentModule = {
    name: "test",
    hooks: {
      [SWITCH_WORKSPACE_OPERATION_ID]: {
        activate: {
          handler: async (ctx: HookContext): Promise<HookOutput<SwitchWorkspaceHookResult>> => {
            const { workspaceRef } = ctx as ActivateHookInput;
            return { result: workspaceRef === null ? {} : { resolvedRef: workspaceRef } };
          },
        },
      },
    },
  };

  // WorktreeModule: "create" hook — returns CreateHookResult
  const worktreeModule: IntentModule = {
    name: "test",
    hooks: {
      [OPEN_WORKSPACE_OPERATION_ID]: {
        create: {
          handler: async (ctx: HookContext): Promise<HookOutput<CreateHookResult>> => {
            const intent = ctx.intent as OpenWorkspaceIntent;
            const { projectPath } = ctx as CreateHookInput;

            // Existing workspace path: return context from existing data
            if (intent.payload.existingWorkspace) {
              const existing = intent.payload.existingWorkspace;
              opened.set(existing.path, {
                projectPath,
                workspaceName: existing.name as WorkspaceName,
              });
              return {
                result: {
                  workspacePath: existing.path,
                  ...descriptionOf(existing),
                  metadata: existing.metadata,
                },
              };
            }

            if (opts?.throwOnCreate) {
              throw new Error("Worktree creation failed");
            }

            const workspace = await provider.createWorkspace(
              intent.payload.workspaceName!,
              intent.payload.options?.["base"] as string
            );

            opened.set(wsPath(workspace.path.toString()), {
              projectPath,
              workspaceName: intent.payload.workspaceName as WorkspaceName,
            });
            return {
              result: {
                workspacePath: wsPath(workspace.path.toString()),
                ...(workspace.branch !== null && { subtitle: workspace.branch }),
                details: { base: intent.payload.options?.["base"] as string },
                metadata: workspace.metadata,
              },
            };
          },
        },
      },
    },
  };

  // A "setup" handler that only records what it was handed, standing in for
  // any module that does work on a new worktree.
  const setupHandlerModule: IntentModule = {
    name: "test",
    hooks: {
      [OPEN_WORKSPACE_OPERATION_ID]: {
        setup: {
          handler: async (ctx: HookContext): Promise<HookOutput<SetupHookResult>> => {
            const { projectPath, workspacePath } = ctx as SetupHookInput;
            setupCalls.push({ projectPath, workspacePath });
            return { result: {} };
          },
        },
      },
    },
  };

  // AgentModule: "setup" hook (fatal — no try/catch)
  const agentModule: IntentModule = {
    name: "test",
    hooks: {
      [OPEN_WORKSPACE_OPERATION_ID]: {
        setup: {
          handler: async (ctx: HookContext): Promise<HookOutput<SetupHookResult>> => {
            const setupCtx = ctx as SetupHookInput;
            const intent = ctx.intent as OpenWorkspaceIntent;

            await serverManager.startServer(setupCtx.workspacePath);

            if (intent.payload.agent?.prompt && serverManager.setInitialPrompt) {
              await serverManager.setInitialPrompt(setupCtx.workspacePath, {
                prompt: intent.payload.agent.prompt,
              });
            }

            return { result: { envVars } };
          },
        },
      },
    },
  };

  // Failing setup hook: simulates a setup handler that throws without
  // internal try/catch. With collect(), the error is returned in the errors
  // array, and the operation throws on any setup error (fatal).
  // Only registered when setupThrows is true.
  const failingSetupModule: IntentModule | null = opts?.setupThrows
    ? {
        name: "test",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            setup: {
              handler: async () => {
                throw new Error("Setup handler failed");
              },
            },
          },
        },
      }
    : null;

  // IdeServerModule: "finalize" hook — returns workspaceUrl as its result
  const ideServerModule: IntentModule = {
    name: "test",
    hooks: {
      [OPEN_WORKSPACE_OPERATION_ID]: {
        finalize: {
          handler: async (ctx: HookContext): Promise<HookOutput<FinalizeHookResult>> => {
            void (ctx as FinalizeHookInput).envVars;
            return { result: { workspaceUrl } };
          },
        },
      },
    },
  };

  const modules: IntentModule[] = [
    switchViewModule,
    worktreeModule,
    setupHandlerModule,
    agentModule,
    ideServerModule,
  ];
  if (dynamicActiveModule) {
    modules.push(dynamicActiveModule);
  }
  if (failingSetupModule) {
    // Insert before setupHandlerModule so the failing handler runs first on the "setup" hook
    modules.splice(modules.indexOf(worktreeModule) + 1, 0, failingSetupModule);
  }
  for (const m of modules) dispatcher.registerModule(m);

  return { dispatcher, projectId, setupCalls, knownProjectPaths };
}

// =============================================================================
// Helpers
// =============================================================================

function createIntent(overrides?: Partial<OpenWorkspacePayload>): OpenWorkspaceIntent {
  return {
    type: INTENT_OPEN_WORKSPACE,
    payload: {
      projectRef: PROJECT_REF,
      workspaceName: "feature-x",
      options: { base: "main" },
      ...overrides,
    },
  };
}

// =============================================================================
// Tests
// =============================================================================

describe("OpenWorkspace Operation", () => {
  describe("creates workspace with correct return value (#1)", () => {
    let setup: TestSetup;

    beforeEach(() => {
      setup = createTestSetup();
    });

    it("returns Workspace with correct path, branch, metadata", async () => {
      const result = await setup.dispatcher.dispatch(createIntent());

      expect(result).toBeDefined();
      const workspace = result as Workspace;
      expect(workspace.path).toBe(WORKSPACE_PATH);
      expect(workspace.subtitle).toBe(WORKSPACE_BRANCH);
      expect(workspace.metadata).toEqual(WORKSPACE_METADATA);
      expect(workspace.projectId).toBe(setup.projectId);
      expect(workspace.name).toBe("feature-x");
    });
  });

  describe("emits workspace:created event with full payload (#2)", () => {
    let setup: TestSetup;

    beforeEach(() => {
      setup = createTestSetup();
    });

    it("emits event with all required fields", async () => {
      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(createIntent());

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.type).toBe(EVENT_WORKSPACE_CREATED);
      expect(event.payload.projectId).toBe(setup.projectId);
      expect(event.payload.workspaceName).toBe("feature-x");
      expect(event.payload.workspaceRef).toBe(makeWorkspaceRef(PROJECT_REF, "feature-x"));
      expect(event.payload.projectRef).toBe(PROJECT_REF);
      expect(event.payload.subtitle).toBe(WORKSPACE_BRANCH);
      expect(event.payload.details).toEqual({ base: "main" });
      expect(event.payload.metadata).toEqual(WORKSPACE_METADATA);
      expect(event.payload.workspaceUrl).toBe(WORKSPACE_URL);
      expect(event.payload.fresh).toBe(true);
    });

    it("carries none of the type's options in the event", async () => {
      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(
        createIntent({ options: { base: "main", tracking: "origin/feature-login" } })
      );

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload).not.toHaveProperty("tracking");
      expect(event.payload).not.toHaveProperty("options");
    });
  });

  describe("project type options", () => {
    it("hands the create hook the options the project's type declares", async () => {
      const setup = createTestSetup();
      const seen: unknown[] = [];
      setup.dispatcher.registerModule({
        name: "options-probe",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            create: {
              handler: async (ctx: HookContext) => {
                seen.push((ctx.intent as OpenWorkspaceIntent).payload.options);
                return {};
              },
            },
          },
        },
      });

      await setup.dispatcher.dispatch(
        createIntent({ options: { base: "main", tracking: "origin/feature-login" } })
      );

      expect(seen).toEqual([{ base: "main", tracking: "origin/feature-login" }]);
    });

    it("fails a creation with an option the project's type does not declare, as usage", async () => {
      const setup = createTestSetup();
      const loading: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_LOADING, (event) => {
        loading.push(event);
      });

      const failure = await setup.dispatcher
        .dispatch(createIntent({ options: { template: "readme" } }))
        .then(
          () => undefined,
          (error: unknown) => error
        );

      // The fake type's option, sent to a git project: the caller's mistake,
      // reported before the loading row.
      expect(failure).toBeInstanceOf(ApiError);
      expect((failure as ApiError).category).toBe("usage");
      expect((failure as ApiError).message).toMatch(/"template" is not a create option of git/);
      expect(loading).toHaveLength(0);
    });

    it("fails a value its declaration rejects, as usage", async () => {
      const setup = createTestSetup();

      await expect(
        setup.dispatcher.dispatch(createIntent({ options: { base: true } }))
      ).rejects.toMatchObject({ category: "usage" });
    });
  });

  describe("emits workspace:loading with creation context", () => {
    let setup: TestSetup;

    beforeEach(() => {
      setup = createTestSetup();
    });

    it("carries workspaceName and projectRef, and none of the type's options", async () => {
      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_LOADING, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(createIntent());

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceLoadingEvent;
      expect(event.payload).toEqual({
        workspaceName: "feature-x",
        projectRef: PROJECT_REF,
      });
    });

    it("is emitted for a background creation, carrying stealFocus", async () => {
      // The row must appear when the creation starts whether or not it takes
      // the view; stealFocus rides along so the presenter can show the
      // placeholder without activating it.
      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_LOADING, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(createIntent({ stealFocus: false }));

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceLoadingEvent;
      expect(event.payload).toEqual({
        workspaceName: "feature-x",
        projectRef: PROJECT_REF,
        stealFocus: false,
      });
    });

    it("is suppressed for a reopen (wake / startup re-discovery)", async () => {
      // existingWorkspace means the worktree is already there and its row
      // already exists — nothing is being created, so nothing is "loading".
      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_LOADING, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(
        createIntent({
          stealFocus: false,
          existingWorkspace: {
            path: WORKSPACE_PATH,
            name: "feature-x",
            subtitle: WORKSPACE_BRANCH,
            metadata: {},
          } satisfies ExistingWorkspaceData,
        })
      );

      expect(receivedEvents).toHaveLength(0);
    });
  });

  describe("worktree creation failure propagates error (#3)", () => {
    it("throws error and does not emit event", async () => {
      const setup = createTestSetup({ throwOnCreate: true });

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await expect(setup.dispatcher.dispatch(createIntent())).rejects.toThrow(
        "Worktree creation failed"
      );

      expect(receivedEvents).toHaveLength(0);
    });
  });

  describe("agent server failure fails workspace creation (#4)", () => {
    it("throws error and does not emit event when agent fails", async () => {
      const setup = createTestSetup({
        serverManager: createMockServerManager({ throwOnStart: true }),
        envVars: {},
      });

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await expect(setup.dispatcher.dispatch(createIntent())).rejects.toThrow(
        "Agent server failed to start"
      );

      expect(receivedEvents).toHaveLength(0);
    });
  });

  describe("setup handler failure fails workspace creation (#5)", () => {
    it("throws error and does not emit event when a setup handler throws", async () => {
      const setup = createTestSetup({ setupThrows: true });

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await expect(setup.dispatcher.dispatch(createIntent())).rejects.toThrow(
        "Setup handler failed"
      );

      expect(receivedEvents).toHaveLength(0);
    });
  });

  describe("unknown project throws (#6)", () => {
    it("throws Project not found error", async () => {
      const setup = createTestSetup();

      const intent: OpenWorkspaceIntent = {
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          projectRef: gitProjectRef(projPath("/nonexistent/project")),
          workspaceName: "feature-x",
          options: { base: "main" },
        },
      };

      await expect(setup.dispatcher.dispatch(intent)).rejects.toThrow(
        `Project not found: ${gitProjectRef(projPath("/nonexistent/project"))}`
      );
    });
  });

  describe("agent spec included in event payload (#7)", () => {
    it("passes the typed agent spec through to the event", async () => {
      const setup = createTestSetup();

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(
        createIntent({
          agent: { type: "opencode", prompt: "Implement login", agentName: "build" },
        })
      );

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.agent).toEqual({
        type: "opencode",
        prompt: "Implement login",
        agentName: "build",
      });
    });

    it("passes the default (prompt-only) arm through to the event", async () => {
      const setup = createTestSetup();

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(
        createIntent({
          agent: { type: "default", prompt: "Fix the bug" },
        })
      );

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.agent).toEqual({
        type: "default",
        prompt: "Fix the bug",
      });
    });
  });

  describe("stealFocus flag included in event payload (#8)", () => {
    it("includes stealFocus in event when false", async () => {
      const setup = createTestSetup({
        activeWorkspaceRef: {
          ref: makeWorkspaceRef(PROJECT_REF, "other"),
          projectId: PROJECT_ID,
          workspaceName: "other" as WorkspaceName,
        },
      });

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(createIntent({ stealFocus: false }));

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.stealFocus).toBe(false);
    });

    it("does not include stealFocus when not specified", async () => {
      const setup = createTestSetup();

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      await setup.dispatcher.dispatch(createIntent());

      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.stealFocus).toBeUndefined();
    });
  });

  describe("interceptor cancels creation (#9)", () => {
    it("returns undefined and emits no events", async () => {
      const setup = createTestSetup();

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      const cancelInterceptor: IntentInterceptor = {
        id: "cancel-all",
        async before(): Promise<Intent | null> {
          return null;
        },
      };
      setup.dispatcher.addInterceptor(cancelInterceptor);

      const result = await setup.dispatcher.dispatch(createIntent());

      expect(result).toBeUndefined();
      expect(receivedEvents).toHaveLength(0);
    });
  });

  describe("a setup handler runs after worktree creation (#10)", () => {
    it("hands the handler the project and workspace paths", async () => {
      const setup = createTestSetup();

      await setup.dispatcher.dispatch(createIntent());

      expect(setup.setupCalls).toEqual([
        { projectPath: PROJECT_ROOT, workspacePath: WORKSPACE_PATH },
      ]);
    });
  });

  describe("no setup-hook side effects when worktree creation fails (#12)", () => {
    it("does not invoke the setup handler when the create hook throws", async () => {
      const setup = createTestSetup({ throwOnCreate: true });

      await expect(setup.dispatcher.dispatch(createIntent())).rejects.toThrow(
        "Worktree creation failed"
      );

      expect(setup.setupCalls).toHaveLength(0);
    });
  });

  describe("existingWorkspace skips worktree creation (#15)", () => {
    it("registers workspace with existing path/branch, no new worktree", async () => {
      const setup = createTestSetup();

      const existingWorkspace: ExistingWorkspaceData = {
        path: wsPath("/existing/workspace/feature-y"),
        name: "feature-y",
        subtitle: "feature-y",
        metadata: { base: "main" },
      };

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      const intent: OpenWorkspaceIntent = {
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          workspaceName: "feature-y",
          options: { base: "main" },
          existingWorkspace,
          projectRef: PROJECT_REF,
        },
      };

      const result = await setup.dispatcher.dispatch(intent);

      expect(result).toBeDefined();
      const workspace = result as Workspace;
      expect(workspace.path).toBe(testPath("/existing/workspace/feature-y").toString());
      expect(workspace.subtitle).toBe("feature-y");
      expect(workspace.metadata).toEqual({ base: "main" });

      // Event emitted with existing workspace data
      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.workspaceRef).toBe(makeWorkspaceRef(PROJECT_REF, "feature-y"));
      expect(event.payload.projectRef).toBe(PROJECT_REF);
    });
  });

  describe("existingWorkspace uses projectPath directly (#16)", () => {
    it("populates context without projectId resolution", async () => {
      const setup = createTestSetup();
      // Branded like PROJECT_ROOT: the resolver is asked with the normalized
      // path, so a raw native one would never be found in the known set.
      const customProjectPath = projPath("/custom/project/path");
      setup.knownProjectPaths.add(customProjectPath);

      const existingWorkspace: ExistingWorkspaceData = {
        path: wsPath("/custom/workspace/my-ws"),
        name: "my-ws",
        metadata: { base: "develop" },
      };

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      const intent: OpenWorkspaceIntent = {
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          workspaceName: "my-ws",
          options: { base: "develop" },
          existingWorkspace,
          projectRef: gitProjectRef(customProjectPath),
        },
      };

      const result = await setup.dispatcher.dispatch(intent);

      expect(result).toBeDefined();
      const workspace = result as Workspace;
      // A detached HEAD stays null — never the workspace name standing in for it
      expect(workspace).not.toHaveProperty("subtitle");

      // Event names the provided project
      expect(receivedEvents).toHaveLength(1);
      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.projectRef).toBe(gitProjectRef(customProjectPath));
    });
  });

  describe("workspace name preserves payload case, not path basename", () => {
    // Regression: the create hook returns a normalized Path string, which is
    // lowercased on Windows. Deriving the name from it broke the renderer's
    // case-sensitive name matching for uppercase workspace names.
    it("uses the requested name for new workspaces", async () => {
      const setup = createTestSetup();

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      // Mock provider returns WORKSPACE_PATH regardless of the requested name,
      // so the path basename ("feature-x") differs from the requested name.
      const result = await setup.dispatcher.dispatch(createIntent({ workspaceName: "SDK-214" }));

      const workspace = result as Workspace;
      expect(workspace.name).toBe("SDK-214");

      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.workspaceName).toBe("SDK-214");
    });

    it("uses existingWorkspace.name when the stored path differs in case", async () => {
      const setup = createTestSetup();

      const existingWorkspace: ExistingWorkspaceData = {
        path: wsPath("/existing/workspace/sdk-214"), // lowercased by Path on Windows
        name: "SDK-214",
        subtitle: "SDK-214",
        metadata: { base: "main" },
      };

      const receivedEvents: DomainEvent[] = [];
      setup.dispatcher.subscribe(EVENT_WORKSPACE_CREATED, (event) => {
        receivedEvents.push(event);
      });

      const intent: OpenWorkspaceIntent = {
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          workspaceName: "SDK-214",
          options: { base: "main" },
          existingWorkspace,
          projectRef: PROJECT_REF,
        },
      };

      const result = await setup.dispatcher.dispatch(intent);

      const workspace = result as Workspace;
      expect(workspace.name).toBe("SDK-214");

      const event = receivedEvents[0] as WorkspaceCreatedEvent;
      expect(event.payload.workspaceName).toBe("SDK-214");
      expect(event.payload.fresh).toBe(false);
    });
  });

  describe("fresh and workspaceName are decided once, for every hook point", () => {
    const HOOK_POINTS = ["create", "provision", "prepare", "setup", "finalize"] as const;

    function recordContexts(dispatcher: TestSetup["dispatcher"]): Map<string, HookContext> {
      const seen = new Map<string, HookContext>();
      dispatcher.registerModule({
        name: "context-recorder",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: Object.fromEntries(
            HOOK_POINTS.map((point) => [
              point,
              {
                handler: async (ctx: HookContext): Promise<void> => {
                  seen.set(point, ctx);
                },
              },
            ])
          ),
        },
      });
      return seen;
    }

    it("hands a fresh creation fresh: true and the requested name", async () => {
      const setup = createTestSetup();
      const seen = recordContexts(setup.dispatcher);

      await setup.dispatcher.dispatch(createIntent({ workspaceName: "SDK-214" }));

      for (const point of HOOK_POINTS) {
        expect(seen.get(point), point).toMatchObject({ fresh: true, workspaceName: "SDK-214" });
      }
    });

    it("hands a reopen fresh: false and the existing workspace's name", async () => {
      const setup = createTestSetup();
      const seen = recordContexts(setup.dispatcher);

      await setup.dispatcher.dispatch({
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          workspaceName: "ignored",
          existingWorkspace: {
            path: wsPath("/existing/workspace/sdk-214"),
            name: "SDK-214",
            subtitle: "SDK-214",
            metadata: {},
          },
          projectRef: PROJECT_REF,
        },
      } satisfies OpenWorkspaceIntent);

      for (const point of HOOK_POINTS) {
        expect(seen.get(point), point).toMatchObject({ fresh: false, workspaceName: "SDK-214" });
      }
    });
  });

  describe("project:resolve failure propagates error (#18)", () => {
    it("throws when project:resolve finds no project for path", async () => {
      const setup = createTestSetup();

      const intent: OpenWorkspaceIntent = {
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          projectRef: gitProjectRef(projPath("/nonexistent/project")),
          workspaceName: "feature-x",
          options: { base: "main" },
        },
      };

      await expect(setup.dispatcher.dispatch(intent)).rejects.toThrow(
        `Project not found: ${gitProjectRef(projPath("/nonexistent/project"))}`
      );
    });
  });

  describe("env var accumulation from multiple setup modules (#19)", () => {
    beforeEach(() => {
      vi.stubEnv("GIT_OPTIONAL_LOCKS", undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("merges envVars from multiple setup hooks", async () => {
      // Add a second setup module that contributes additional env vars
      const extraEnvModule: IntentModule = {
        name: "test",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            setup: {
              handler: async (): Promise<HookOutput<SetupHookResult>> => {
                return { result: { envVars: { BRIDGE_PORT: "15000" } } };
              },
            },
          },
        },
      };

      // Re-create setup with the extra module
      const dispatcher = createMockDispatcher();

      dispatcher.registerOperation(new OpenWorkspaceOperation(testProjectTypes()));

      registerTestInfrastructure(dispatcher, {
        workspaces: Object.assign(
          (wsPath: WorkspacePath) => ({
            projectPath: PROJECT_ROOT,
            workspaceName: wsPath.slice(wsPath.lastIndexOf("/") + 1) as WorkspaceName,
          }),
          { paths: () => [WORKSPACE_PATH] }
        ),
        projects: () => ({ projectId: PROJECT_ID, projectName: "test" }),
        activeWorkspaceRef: null,
      });

      const switchViewModule: IntentModule = {
        name: "test",
        hooks: {
          [SWITCH_WORKSPACE_OPERATION_ID]: {
            activate: {
              handler: async (ctx: HookContext): Promise<HookOutput<SwitchWorkspaceHookResult>> => {
                const { workspaceRef } = ctx as ActivateHookInput;
                return { result: workspaceRef === null ? {} : { resolvedRef: workspaceRef } };
              },
            },
          },
        },
      };
      const worktreeModule: IntentModule = {
        name: "test",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            create: {
              handler: async (): Promise<HookOutput<CreateHookResult>> => ({
                result: {
                  workspacePath: WORKSPACE_PATH,
                  subtitle: WORKSPACE_BRANCH,
                  metadata: WORKSPACE_METADATA,
                },
              }),
            },
          },
        },
      };
      // Agent module contributes AGENT_PORT
      const agentModule: IntentModule = {
        name: "test",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            setup: {
              handler: async (): Promise<HookOutput<SetupHookResult>> => {
                return { result: { envVars: { AGENT_PORT: "9090" } } };
              },
            },
          },
        },
      };
      // Finalize module captures envVars for verification
      let capturedEnvVars: Record<string, string> = {};
      const ideServerModule: IntentModule = {
        name: "test",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            finalize: {
              handler: async (ctx: HookContext): Promise<HookOutput<FinalizeHookResult>> => {
                capturedEnvVars = (ctx as FinalizeHookInput).envVars;
                return { result: { workspaceUrl: WORKSPACE_URL } };
              },
            },
          },
        },
      };

      dispatcher.registerModule(switchViewModule);
      dispatcher.registerModule(worktreeModule);
      dispatcher.registerModule(agentModule);
      dispatcher.registerModule(extraEnvModule);
      dispatcher.registerModule(ideServerModule);

      await dispatcher.dispatch(createIntent());

      // Both modules' envVars should be merged over the workspace environment
      expect(capturedEnvVars).toEqual({
        ...WORKSPACE_ENV_DEFAULTS,
        ...REF_ENV,
        AGENT_PORT: "9090",
        BRIDGE_PORT: "15000",
      });
    });
  });

  describe("workspace environment defaults", () => {
    interface CapturedEnv {
      setup: Record<string, string>;
      finalize: Record<string, string>;
      agentTerminal: Record<string, string>;
    }

    /** Opens a workspace whose "prepare" hook returns `hookEnv`; captures what each consumer got. */
    async function openWithHookEnv(hookEnv?: Record<string, string>): Promise<CapturedEnv> {
      const setup = createTestSetup();
      const captured: CapturedEnv = { setup: {}, finalize: {}, agentTerminal: {} };
      setup.dispatcher.registerModule({
        name: "test",
        hooks: {
          [OPEN_WORKSPACE_OPERATION_ID]: {
            prepare: {
              handler: async (): Promise<HookOutput<PrepareHookResult>> => ({
                result: hookEnv === undefined ? {} : { env: hookEnv },
              }),
            },
            setup: {
              handler: async (ctx: HookContext): Promise<HookOutput<SetupHookResult>> => {
                captured.setup = (ctx as SetupHookInput).workspaceEnv;
                return { result: {} };
              },
            },
            finalize: {
              handler: async (ctx: HookContext): Promise<HookOutput<FinalizeHookResult>> => {
                const finalizeCtx = ctx as FinalizeHookInput;
                captured.finalize = finalizeCtx.workspaceEnv;
                captured.agentTerminal = finalizeCtx.envVars;
                return { result: {} };
              },
            },
          },
        },
      });
      await setup.dispatcher.dispatch(createIntent());
      return captured;
    }

    beforeEach(() => {
      vi.stubEnv("GIT_OPTIONAL_LOCKS", undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("turns off git's optional locks for the agent, its server and the editor", async () => {
      const captured = await openWithHookEnv();

      // setup starts the agent server; finalize hands the editor its terminal env
      expect(captured.setup).toEqual({ GIT_OPTIONAL_LOCKS: "0", ...REF_ENV });
      expect(captured.finalize).toEqual({ GIT_OPTIONAL_LOCKS: "0", ...REF_ENV });
      expect(captured.agentTerminal).toMatchObject({ GIT_OPTIONAL_LOCKS: "0" });
    });

    it("lets the repository hook override a default", async () => {
      const captured = await openWithHookEnv({ GIT_OPTIONAL_LOCKS: "1", DATABASE_URL: "x" });

      expect(captured.setup).toEqual({ GIT_OPTIONAL_LOCKS: "1", DATABASE_URL: "x", ...REF_ENV });
      expect(captured.agentTerminal).toMatchObject({ GIT_OPTIONAL_LOCKS: "1" });
    });

    it("names the workspace in every terminal's environment, over any hook", async () => {
      const captured = await openWithHookEnv({ [WORKSPACE_REF_ENV_VAR]: "spoofed" });

      // finalize's workspaceEnv is what sidekick applies to every terminal
      expect(captured.finalize).toMatchObject(REF_ENV);
      expect(captured.agentTerminal).toMatchObject(REF_ENV);
    });

    it("leaves out a default the app's own environment already sets", async () => {
      vi.stubEnv("GIT_OPTIONAL_LOCKS", "1");

      const captured = await openWithHookEnv();

      // Absent, so the inherited value reaches the agent and editor unchanged
      expect(captured.setup).toEqual(REF_ENV);
      expect(captured.finalize).toEqual(REF_ENV);
    });
  });

  describe("workspace:open never switches: the presenter lands (#21)", () => {
    it("does not switch for a new worktree or a reopen, with nothing active", async () => {
      const setup = createTestSetup({ activeWorkspaceRefFn: () => null });
      const switched: DomainEvent[] = [];
      setup.dispatcher.subscribe("workspace:switched", (event) => {
        switched.push(event);
      });

      await setup.dispatcher.dispatch(createIntent());
      await setup.dispatcher.dispatch(
        createIntent({
          workspaceName: "reopened",
          existingWorkspace: {
            path: WORKSPACE_PATH,
            name: "reopened",
            subtitle: WORKSPACE_BRANCH,
            metadata: {},
          } satisfies ExistingWorkspaceData,
        })
      );

      expect(switched).toHaveLength(0);
    });

    it("does not switch when another workspace is active", async () => {
      const setup = createTestSetup({
        activeWorkspaceRef: {
          ref: makeWorkspaceRef(PROJECT_REF, "other-ws"),
          projectId: PROJECT_ID,
          workspaceName: "other-ws" as WorkspaceName,
        },
      });

      const switchedIntents: DomainEvent[] = [];
      setup.dispatcher.subscribe("workspace:switched", (event) => {
        switchedIntents.push(event);
      });

      const result = await setup.dispatcher.dispatch(createIntent({ stealFocus: false }));

      // Operation succeeds
      expect(result).toBeDefined();
      const workspace = result as Workspace;
      expect(workspace.path).toBe(WORKSPACE_PATH);

      // No switch dispatched
      expect(switchedIntents).toHaveLength(0);
    });
  });
});

// ===========================================================================
// Project references
// ===========================================================================

describe("OpenWorkspaceOperation project references", () => {
  /**
   * Stand-ins for project:list and project:open, so the reference paths can be
   * driven without a real project module.
   */
  /** Dispatch open-workspace, letting the contract check the payload. */
  async function open(dispatcher: Dispatcher, payload: OpenWorkspacePayload): Promise<Workspace> {
    return (await dispatcher.dispatch<OpenWorkspaceIntent>({
      type: INTENT_OPEN_WORKSPACE,
      payload,
    })) as Workspace;
  }

  function withProjectOps(
    dispatcher: Dispatcher,
    options: {
      open: readonly { name: string; path: string; ref: string }[];
      opened?: { path: string; ref: string } | null;
      onOpen?: (payload: { path?: string; git?: string }) => void;
    }
  ) {
    dispatcher.registerOperation({
      id: "list-projects",
      schemas: { type: INTENT_LIST_PROJECTS, payload: z.unknown(), result: z.unknown() },
      execute: async () => options.open,
    } as never);
    dispatcher.registerOperation({
      id: "open-project",
      schemas: { type: INTENT_OPEN_PROJECT, payload: z.unknown(), result: z.unknown() },
      execute: async (ctx: { intent: { payload: { path?: string; git?: string } } }) => {
        options.onOpen?.(ctx.intent.payload);
        return options.opened === undefined
          ? { path: PROJECT_ROOT, ref: PROJECT_REF }
          : options.opened;
      },
    } as never);
  }

  it("uses an open project matched by name, without opening anything", async () => {
    const { dispatcher } = createTestSetup();
    let openedWith: unknown;
    withProjectOps(dispatcher, {
      open: [{ name: "test", path: PROJECT_ROOT, ref: PROJECT_REF }],
      onOpen: (payload) => (openedWith = payload),
    });

    const result = await open(dispatcher, {
      project: "test",
      workspaceName: "by-name",
      options: { base: "main" },
    });

    expect(result.name).toBe("by-name");
    expect(openedWith, "an already-open project must not be reopened").toBeUndefined();
  });

  it("opens a project given by path when it is not open yet", async () => {
    const { dispatcher } = createTestSetup();
    let openedWith: { path?: string; git?: string } | undefined;
    withProjectOps(dispatcher, { open: [], onOpen: (payload) => (openedWith = payload) });

    await open(dispatcher, {
      project: PROJECT_ROOT,
      workspaceName: "by-path",
      options: { base: "main" },
    });

    expect(openedWith).toEqual({ path: PROJECT_ROOT });
  });

  it("clones a project given as a git url", async () => {
    // The point of resolving here rather than per-adapter: creating a workspace
    // against a repository CodeHydra has never seen works from every surface.
    const { dispatcher } = createTestSetup();
    let openedWith: { path?: string; git?: string } | undefined;
    withProjectOps(dispatcher, { open: [], onOpen: (payload) => (openedWith = payload) });

    await open(dispatcher, {
      project: "https://github.com/org/repo",
      workspaceName: "from-url",
      options: { base: "main" },
    });

    expect(openedWith).toEqual({ git: "https://github.com/org/repo" });
  });

  it("fails when the project cannot be opened", async () => {
    const { dispatcher } = createTestSetup();
    withProjectOps(dispatcher, { open: [], opened: null });

    await expect(
      open(dispatcher, {
        project: "https://github.com/org/nope",
        workspaceName: "doomed",
        options: { base: "main" },
      })
    ).rejects.toThrow(/Could not open project/);
  });

  it("still accepts an explicit projectRef, and resolves nothing", async () => {
    const { dispatcher } = createTestSetup();
    let listed = false;
    dispatcher.registerOperation({
      id: "list-projects",
      schemas: { type: INTENT_LIST_PROJECTS, payload: z.unknown(), result: z.unknown() },
      execute: async () => {
        listed = true;
        return [];
      },
    } as never);

    const result = await open(dispatcher, {
      projectRef: PROJECT_REF,
      workspaceName: "explicit",
      options: { base: "main" },
    });

    expect(result.name).toBe("explicit");
    expect(listed, "a caller holding a ref has already resolved it").toBe(false);
  });
});

describe("OpenWorkspaceOperation hidden workspaces", () => {
  const REF = makeWorkspaceRef(PROJECT_REF, "feature-x");

  /** The test setup, plus what a hidden open and its showing open leave behind. */
  function hiddenSetup() {
    const setup = createTestSetup();
    const events: DomainEvent[] = [];
    for (const type of [
      EVENT_WORKSPACE_LOADING,
      EVENT_WORKSPACE_CREATED,
      EVENT_WORKSPACE_PREPARED,
    ]) {
      setup.dispatcher.subscribe(type, (event) => {
        events.push(event);
      });
    }
    const shown: string[] = [];
    const deleted: unknown[] = [];
    setup.dispatcher.registerModule({
      name: "test-show",
      hooks: {
        [OPEN_WORKSPACE_OPERATION_ID]: {
          show: {
            handler: async (ctx: HookContext): Promise<HookOutput<Record<string, never>>> => {
              shown.push((ctx as ShowHookInput).workspaceName);
              return { result: {} };
            },
          },
        },
      },
    });
    setup.dispatcher.registerOperation({
      id: "get-metadata",
      schemas: { type: INTENT_GET_METADATA, payload: z.unknown(), result: z.unknown(), hooks: {} },
      execute: async () => ({ title: "What is a monad?" }),
    });
    setup.dispatcher.registerOperation({
      id: "delete-workspace",
      schemas: {
        type: INTENT_DELETE_WORKSPACE,
        payload: z.unknown(),
        result: z.unknown(),
        hooks: {},
      },
      execute: async (ctx) => {
        deleted.push(ctx.intent.payload);
        return { started: true };
      },
    });
    const types = () => events.map((event) => event.type);
    return { ...setup, events, types, shown, deleted };
  }

  it("runs the pipeline without a row: workspace:prepared, no loading or created", async () => {
    const setup = hiddenSetup();

    const workspace = await setup.dispatcher.dispatch(createIntent({ hidden: true }));

    expect(workspace.url).toBe(WORKSPACE_URL);
    expect(setup.setupCalls).toHaveLength(1);
    expect(setup.types()).toEqual([EVENT_WORKSPACE_PREPARED]);
    expect(setup.events[0]!.payload).toEqual({
      workspaceRef: REF,
      projectRef: PROJECT_REF,
      workspaceUrl: WORKSPACE_URL,
    });
  });

  it("shows it on a later open of its name, without running the pipeline again", async () => {
    const setup = hiddenSetup();
    await setup.dispatcher.dispatch(createIntent({ hidden: true }));

    const workspace = await setup.dispatcher.dispatch(
      createIntent({ agent: { type: "default", prompt: "What is a monad?" }, stealFocus: true })
    );

    expect(setup.setupCalls, "the pipeline ran once, for the hidden open").toHaveLength(1);
    expect(setup.shown).toEqual(["feature-x"]);
    expect(setup.types()).toEqual([
      EVENT_WORKSPACE_PREPARED,
      EVENT_WORKSPACE_LOADING,
      EVENT_WORKSPACE_CREATED,
    ]);
    const created = setup.events[2] as WorkspaceCreatedEvent;
    expect(created.payload).toMatchObject({
      workspaceRef: REF,
      workspaceUrl: WORKSPACE_URL,
      fresh: true,
      stealFocus: true,
      agent: { type: "default", prompt: "What is a monad?" },
      // Read back after "show": what its handlers wrote.
      metadata: { title: "What is a monad?" },
    });
    expect(workspace.metadata).toEqual({ title: "What is a monad?" });
  });

  it("waits for a hidden open still under way, behind the loading row", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const setup = hiddenSetup();
    setup.dispatcher.registerModule({
      name: "test-slow-setup",
      hooks: {
        [OPEN_WORKSPACE_OPERATION_ID]: {
          setup: {
            handler: async (): Promise<HookOutput<SetupHookResult>> => {
              await gate;
              return { result: {} };
            },
          },
        },
      },
    });

    const hidden = setup.dispatcher.dispatch(createIntent({ hidden: true }));
    const showing = setup.dispatcher.dispatch(createIntent());
    await vi.waitFor(() => expect(setup.types()).toContain(EVENT_WORKSPACE_LOADING));
    expect(setup.types()).not.toContain(EVENT_WORKSPACE_CREATED);

    release();
    await hidden;
    const workspace = await showing;

    expect(workspace.ref).toBe(REF);
    expect(setup.setupCalls).toHaveLength(1);
  });

  it("deletes it and opens a workspace of its own for another agent or launch options", async () => {
    const setup = hiddenSetup();
    await setup.dispatcher.dispatch(createIntent({ hidden: true }));

    await setup.dispatcher.dispatch(
      createIntent({ agent: { type: "claude", permissionMode: "plan" } })
    );

    expect(setup.deleted).toEqual([
      { workspaceRef: REF, removeWorktree: true, force: true, skipSwitch: true },
    ]);
    expect(setup.shown).toEqual([]);
    expect(setup.setupCalls, "a second pipeline ran, for the new workspace").toHaveLength(2);
  });

  it("refuses to open a name hidden twice", async () => {
    const setup = hiddenSetup();
    await setup.dispatcher.dispatch(createIntent({ hidden: true }));

    await expect(setup.dispatcher.dispatch(createIntent({ hidden: true }))).rejects.toThrow(
      ApiError
    );
  });

  it("refuses to open an existing workspace hidden", async () => {
    const setup = hiddenSetup();

    await expect(
      setup.dispatcher.dispatch(
        createIntent({
          hidden: true,
          existingWorkspace: {
            path: WORKSPACE_PATH,
            name: "feature-x",
            subtitle: WORKSPACE_BRANCH,
            metadata: {},
          },
        })
      )
    ).rejects.toThrow(ApiError);
  });
});
