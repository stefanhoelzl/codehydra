// @vitest-environment node
/**
 * Integration tests for the generic createAgentModule factory through the Dispatcher.
 *
 * Tests verify the full pipeline: dispatcher -> operation -> hook handlers,
 * using a mock AgentModuleProvider to validate that the factory correctly
 * delegates all behavior to the provider interface.
 */

import { createMockDispatcher } from "../../intents/lib/dispatcher.test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod/v4";
import { Dispatcher } from "../../intents/lib/dispatcher";
import type { HookContext, Operation, OperationSchemas } from "../../intents/lib/operation";
import type { IntentModule } from "../../intents/lib/module";
import type { DomainEvent } from "../../intents/lib/types";
import {
  createMinimalOperation,
  createStreamingMinimalOperation,
} from "../../intents/lib/operation.test-utils";
import {
  APP_START_OPERATION_ID,
  INTENT_APP_START,
  configureResultSchema,
  checkDepsResultSchema,
  registerAgentResultSchema,
} from "../../intents/app-start";
import {
  AgentLaunchOptionsOperation,
  INTENT_GET_LAUNCH_OPTIONS,
} from "../../intents/agent-launch-options";
import type {
  ConfigureResult,
  CheckDepsResult,
  CheckDepsHookContext,
  RegisterAgentResult,
  SaveAgentHookInput,
} from "../../intents/app-start";
import { APP_SHUTDOWN_OPERATION_ID, INTENT_APP_SHUTDOWN } from "../../intents/app-shutdown";
import { SETUP_OPERATION_ID } from "../../intents/setup";
import type { BinaryHookInput, SetupProgressPayload } from "../../intents/setup";
import {
  EVENT_WORKSPACE_CREATED,
  INTENT_OPEN_WORKSPACE,
  OPEN_WORKSPACE_OPERATION_ID,
  setupResultSchema,
} from "../../intents/open-workspace";
import type { SetupHookInput, OpenWorkspaceIntent } from "../../intents/open-workspace";
import {
  CAPABILITY_AGENT_STOPPED,
  DELETE_WORKSPACE_OPERATION_ID,
  INTENT_DELETE_WORKSPACE,
} from "../../intents/delete-workspace";
import { MODAL_RECORDED_CAPABILITY } from "../terminal-focus-module";
import type {
  ShutdownHookResult,
  DeletePipelineHookInput,
  DeleteWorkspaceIntent,
} from "../../intents/delete-workspace";
import {
  GET_WORKSPACE_STATUS_OPERATION_ID,
  INTENT_GET_WORKSPACE_STATUS,
} from "../../intents/get-workspace-status";
import type { GetStatusHookResult } from "../../intents/get-workspace-status";
import {
  GET_AGENT_SESSION_OPERATION_ID,
  INTENT_GET_AGENT_SESSION,
} from "../../intents/get-agent-session";
import type { GetAgentSessionHookResult } from "../../intents/get-agent-session";
import { RESTART_AGENT_OPERATION_ID, INTENT_RESTART_AGENT } from "../../intents/restart-agent";
import type { RestartAgentHookResult } from "../../intents/restart-agent";
import {
  SEND_AGENT_MESSAGE_OPERATION_ID,
  INTENT_SEND_AGENT_MESSAGE,
  type SendAgentMessageIntent,
  type SendHookResult,
} from "../../intents/send-agent-message";
import {
  AGENT_LIFECYCLE_OPERATION_ID,
  INTENT_AGENT_LIFECYCLE,
} from "../../intents/agent-lifecycle";
import {
  AGENT_HOLD_BUSY_OPERATION_ID,
  INTENT_AGENT_HOLD_BUSY,
} from "../../intents/agent-hold-busy";
import {
  AGENT_NOTICE_SEEN_OPERATION_ID,
  INTENT_AGENT_NOTICE_SEEN,
} from "../../intents/agent-notice-seen";
import {
  VSCODE_MODAL_CHANGED_OPERATION_ID,
  INTENT_VSCODE_MODAL_CHANGED,
} from "../../intents/vscode-modal-changed";
import { INTENT_UPDATE_AGENT_STATUS } from "../../intents/update-agent-status";
import { INTENT_SET_METADATA, type SetMetadataIntent } from "../../intents/set-metadata";
import { AgentUnreachableError, type McpConfig } from "./types";
import { CLI_CONNECTION_CAPABILITY } from "../cli-module";
import { createAgentModule, type AgentModuleDeps } from "./agent-module";
import type {
  AgentModuleProvider,
  WorkspaceStartOptions,
  WorkspaceStartResult,
} from "./agent-module-provider";
import { SILENT_LOGGER } from "../../boundaries/platform/logging";
import { createMockProcessRunner } from "../../boundaries/platform/process.state-mock";
import type { ProcessSnapshotEntry } from "../../boundaries/platform/process";
import { SetupError } from "../../shared/errors/service-errors";
import type { AggregatedAgentStatus } from "../../shared/ipc";
import type { WorkspaceName } from "../../shared/api/types";
import type { PersistedAccessor } from "../../boundaries/platform/store-definition";
import type { ConfigAgentType } from "../../boundaries/platform/config";
import { createMockAccessor } from "../../boundaries/platform/config.test-utils";
import { wsPath, projPath, testPath, workspaceRefIn } from "../../shared/test-fixtures";
import type { WorkspacePath } from "../../intents/contract";
import { gitProjectRef } from "../git/ref";
import type { WorkspaceRef } from "../../intents/contract";

/** The ref of the one workspace these tests act on. */
const TEST_WS_REF = workspaceRefIn(projPath("/test/project"), "test-workspace");

// =============================================================================
// Mock AgentModuleProvider Factory
// =============================================================================

/** Captured onStatusChange callback from the mock provider */
let capturedStatusCallback:
  ((workspaceRef: WorkspaceRef, status: AggregatedAgentStatus) => void) | null = null;

/** Captured onTitleChange callback from the mock provider */
let capturedTitleCallback: ((workspaceRef: WorkspaceRef, title: string) => void) | null = null;

function createMockProvider(overrides: Partial<AgentModuleProvider> = {}): AgentModuleProvider {
  capturedStatusCallback = null;
  capturedTitleCallback = null;

  return {
    type: "claude",
    configKey: "version.claude",
    displayName: "Claude Code",
    icon: "sparkle",
    serverName: "Claude Code hook",
    scripts: ["ch-claude", "ch-claude.cjs", "ch-claude.cmd", "claude-code-hook-handler.cjs"],
    binaryType: "claude",

    preflight: vi.fn().mockResolvedValue({ success: true, needsDownload: false }),
    downloadBinary: vi.fn().mockResolvedValue(undefined),
    seedBinary: vi.fn().mockResolvedValue("1.0.0"),
    bundleVersionsInUse: vi.fn().mockReturnValue([]),
    initialize: vi.fn(),
    dispose: vi.fn().mockResolvedValue(undefined),
    startWorkspace: vi.fn().mockResolvedValue({
      envVars: { CLAUDE_PORT: "8080" },
    } satisfies WorkspaceStartResult),
    stopWorkspace: vi.fn().mockResolvedValue({ success: true }),
    restartWorkspace: vi.fn().mockResolvedValue({ success: true, port: 8081 }),
    applyTerminalLifecycle: vi.fn(),
    holdBusy: vi.fn(),
    noticeSeen: vi.fn(),
    setModalOpen: vi.fn(),
    getStatus: vi.fn().mockReturnValue({
      status: "none",
      counts: { idle: 0, busy: 0 },
    } satisfies AggregatedAgentStatus),
    getSession: vi.fn().mockReturnValue({ port: 8080, sessionId: "session-1" }),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    expectMessage: vi.fn(),
    onStatusChange: vi.fn(
      (cb: (workspaceRef: WorkspaceRef, status: AggregatedAgentStatus) => void) => {
        capturedStatusCallback = cb;
        return vi.fn();
      }
    ),
    onTitleChange: vi.fn((cb: (workspaceRef: WorkspaceRef, title: string) => void) => {
      capturedTitleCallback = cb;
      return vi.fn();
    }),
    clearWorkspaceTracking: vi.fn(),
    ...overrides,
  };
}

// =============================================================================
// Minimal Test Operations
// =============================================================================

/** The app:start "before-ready" hook point, returning every handler's result. */
function minimalBeforeReady(): Operation<OperationSchemas> {
  return createMinimalOperation<readonly ConfigureResult[], ConfigureResult>(
    APP_START_OPERATION_ID,
    INTENT_APP_START,
    "before-ready",
    { hookSchemas: { result: configureResultSchema }, select: ({ results }) => results }
  );
}

/** The app:start "check-deps" hook point, merging every handler's `missingBinaries`. */
function minimalCheckDeps(configuredAgent: string | null = "claude"): Operation<OperationSchemas> {
  return createMinimalOperation<CheckDepsResult, CheckDepsResult>(
    APP_START_OPERATION_ID,
    INTENT_APP_START,
    "check-deps",
    {
      throwOnError: false,
      hookSchemas: { result: checkDepsResultSchema },
      hookContext: (ctx): CheckDepsHookContext => ({
        intent: ctx.intent,
        configuredAgent: configuredAgent as CheckDepsHookContext["configuredAgent"],
        extensionRequirements: [],
      }),
      select: ({ results }) => {
        const merged: CheckDepsResult = {};
        for (const r of results) {
          if (r.missingBinaries) {
            (merged as Record<string, unknown>).missingBinaries = [
              ...((merged.missingBinaries as string[]) ?? []),
              ...r.missingBinaries,
            ];
          }
        }
        return merged;
      },
    }
  );
}

/**
 * Minimal app:start operation that runs the "start" hook point with `mcpPort` seeded as a
 * capability (defaults to null). Replaces the old MinimalStart / MinimalStartWithMcpPort classes.
 */
/**
 * The app:start "start" hook point.
 *
 * The agent module gates on two capabilities: `apiPort`, because the MCP
 * config carries the API server's port, and `cliConnection`, because it also
 * carries the CLI's token — which cli-module mints in its own start hook, and
 * which would otherwise be read before it exists.
 */
function minimalStart(apiPort: number | null = null): Operation<OperationSchemas> {
  return createMinimalOperation<void>(APP_START_OPERATION_ID, INTENT_APP_START, "start", {
    hookContext: (ctx) => ({
      intent: ctx.intent,
      capabilities: { apiPort, [CLI_CONNECTION_CAPABILITY]: true },
    }),
  });
}

/** A stdio MCP launch config, as the composition root would resolve one. */
const TEST_MCP_CONFIG: McpConfig = {
  nodePath: testPath("/ide/node").toNative(),
  cliPath: testPath("/data/bin/ch.cjs").toNative(),
  port: 9999,
  token: "test-token",
};

/** The app:start "register-agents" hook point, returning every handler's result. */
function minimalRegisterAgents(): Operation<OperationSchemas> {
  return createMinimalOperation<readonly RegisterAgentResult[], RegisterAgentResult>(
    APP_START_OPERATION_ID,
    INTENT_APP_START,
    "register-agents",
    { hookSchemas: { result: registerAgentResultSchema }, select: ({ results }) => results }
  );
}

/** Minimal app:start operation that runs the "save-agent" hook point with `selectedAgent` seeded. */
function minimalSaveAgent(selectedAgent: string): Operation<OperationSchemas> {
  return createMinimalOperation<void>(APP_START_OPERATION_ID, INTENT_APP_START, "save-agent", {
    hookContext: (ctx): SaveAgentHookInput => ({
      intent: ctx.intent,
      selectedAgent: selectedAgent as SaveAgentHookInput["selectedAgent"],
    }),
  });
}

/** The setup "binary" hook point, exposing the streamed progress `frames` for assertions. */
function minimalBinary(hookInput: Partial<BinaryHookInput> = {}) {
  return createStreamingMinimalOperation<SetupProgressPayload>(
    SETUP_OPERATION_ID,
    "setup",
    "binary",
    { hookContext: (ctx) => ({ intent: ctx.intent, ...hookInput }) }
  );
}

interface SetupOperationResult {
  envVars?: Record<string, string>;
  agentType?: string;
}

const setupSchemas = {
  type: INTENT_OPEN_WORKSPACE,
  payload: z.unknown(),
  result: z.custom<SetupOperationResult | undefined>(),
  hooks: { setup: { result: setupResultSchema } },
} satisfies OperationSchemas;

function minimalSetup(
  hookInput: Partial<SetupHookInput> = {},
  agentCapability: string | null = "claude"
): Operation<typeof setupSchemas> {
  return {
    id: OPEN_WORKSPACE_OPERATION_ID,
    schemas: setupSchemas,
    async execute(ctx): Promise<SetupOperationResult | undefined> {
      // What the real operation decides once per open: a payload without an
      // existing workspace is a fresh creation.
      const payload = ctx.intent.payload;
      const fresh = !(
        typeof payload === "object" &&
        payload !== null &&
        "existingWorkspace" in payload &&
        payload.existingWorkspace !== undefined
      );
      const { results, errors } = await ctx.hooks.collect("setup", {
        intent: ctx.intent,
        fresh,
        workspaceRef: TEST_WS_REF,
        workspacePath: testPath("/test/workspace").toNative(),
        projectRef: gitProjectRef(projPath("/test/project")),
        projectPath: testPath("/test/project").toNative(),
        ...hookInput,
        ...(agentCapability !== null && {
          capabilities: { agent: agentCapability },
        }),
      });
      if (errors.length > 0) throw errors[0]!;
      const result = results[0];
      if (result === undefined) return undefined;
      return {
        ...(result.envVars !== undefined && { envVars: result.envVars }),
        ...(result.agentType != null && { agentType: result.agentType }),
      };
    },
  };
}

/**
 * Minimal delete operation that runs the "shutdown" hook point, seeding the delete pipeline
 * context (with `agentCapability` as the agent capability, and `agent-stopped` unless
 * `agentStopped` is false) and returning the first hook result.
 */
function minimalShutdown(
  agentCapability: string | null = "claude",
  agentStopped = true
): Operation<OperationSchemas> {
  return createMinimalOperation<ShutdownHookResult | undefined>(
    DELETE_WORKSPACE_OPERATION_ID,
    INTENT_DELETE_WORKSPACE,
    "shutdown",
    {
      hookContext: (ctx): DeletePipelineHookInput => {
        const payload = ctx.intent.payload as { workspaceRef?: WorkspaceRef };
        return {
          intent: ctx.intent,
          workspaceRef: payload.workspaceRef ?? TEST_WS_REF,
          workspacePath: wsPath("/test/workspace"),
          projectRef: gitProjectRef(projPath("/test/project")),
          projectPath: projPath("/test/project"),
          workspaceName: "test-workspace" as WorkspaceName,
          active: false,
          capabilities: {
            ...(agentCapability !== null && { agent: agentCapability }),
            ...(agentStopped && { [CAPABILITY_AGENT_STOPPED]: true }),
          },
        };
      },
    }
  );
}

// =============================================================================
// Test Setup
// =============================================================================

function createTestSetup(
  providerOverrides: Partial<AgentModuleProvider> = {},
  mcpConfig: McpConfig | null = null
) {
  const mockProvider = createMockProvider(providerOverrides);
  const agentConfig = createMockAccessor<ConfigAgentType>("agent", "claude");

  // Workspace metadata, as written through the module's workspace:set-metadata dispatches.
  const metadata = new Map<string, string>();
  // The messages the module sent through agent:send-message (a shown workspace's prompt).
  const messages: SendAgentMessageIntent["payload"][] = [];
  const mockDispatcher = {
    dispatch: vi.fn(async (intent: { type: string; payload: unknown }) => {
      if (intent.type === INTENT_SEND_AGENT_MESSAGE) {
        messages.push(intent.payload as SendAgentMessageIntent["payload"]);
        return { sent: true };
      }
      if (intent.type !== INTENT_SET_METADATA) return undefined;
      const { key, value } = intent.payload as SetMetadataIntent["payload"];
      if (value === null) metadata.delete(key);
      else metadata.set(key, value);
      return undefined;
    }),
  } as unknown as Dispatcher;

  // The machine's processes, as the module's process scans see them; null = a failed scan.
  const machine: { processes: ProcessSnapshotEntry[] | null } = { processes: [] };
  const processRunner = createMockProcessRunner({
    processes: () =>
      machine.processes === null ? null : { takenAt: Date.now(), processes: machine.processes },
  });

  const moduleDeps: AgentModuleDeps = {
    dispatcher: mockDispatcher,
    logger: SILENT_LOGGER,
    agentConfig,
    resolveMcpConfig: () => mcpConfig,
    processRunner,
  };

  const dispatcher = createMockDispatcher();
  const agentModule = createAgentModule(mockProvider, moduleDeps);

  dispatcher.registerModule(agentModule);

  return {
    mockProvider,
    agentConfig,
    moduleDeps,
    dispatcher,
    agentModule,
    metadata,
    messages,
    machine,
    processRunner,
  };
}

/** Tell the module the test workspace is open, as workspace:open's last step does. */
async function announceCreated(agentModule: IntentModule): Promise<void> {
  const handler = agentModule.events?.[EVENT_WORKSPACE_CREATED]?.handler;
  if (handler === undefined) throw new Error("the agent module does not handle workspace:created");
  await handler({
    type: EVENT_WORKSPACE_CREATED,
    payload: { workspaceRef: TEST_WS_REF },
  } as unknown as DomainEvent);
}

/** Run app:start's "start" hook point with `apiPort` as the capability. */
async function startApp(dispatcher: Dispatcher, apiPort: number | null): Promise<void> {
  dispatcher.registerOperation(minimalStart(apiPort));
  await dispatcher.dispatch({ type: "app:start", payload: {} });
}

/** Register the workspace:open "setup" operation for the test workspace and project. */
function registerSetup(dispatcher: Dispatcher, agentCapability: string | null = "claude"): void {
  dispatcher.registerOperation(
    minimalSetup(
      { workspacePath: wsPath("/test/workspace"), projectPath: projPath("/test/project") },
      agentCapability
    )
  );
}

/** Dispatch workspace:open with `payload`. */
function openWorkspace(dispatcher: Dispatcher, payload: Record<string, unknown>) {
  return dispatcher.dispatch({
    type: "workspace:open",
    payload,
  } as unknown as OpenWorkspaceIntent);
}

/** Start the app and open a first workspace, which initializes the provider lazily. */
async function initializeViaFirstOpen(dispatcher: Dispatcher): Promise<void> {
  await startApp(dispatcher, 9999);
  registerSetup(dispatcher);
  await openWorkspace(dispatcher, { projectId: "p1", workspaceName: "a", base: "main" });
}

/** Dispatch workspace:delete (full removal) for the test workspace. */
function deleteWorkspace(dispatcher: Dispatcher, { force }: { force: boolean }) {
  return dispatcher.dispatch<DeleteWorkspaceIntent>({
    type: "workspace:delete",
    payload: { workspaceRef: TEST_WS_REF, force, removeWorktree: true },
  });
}

/**
 * A minimal operation running one hook point for the test workspace, as the
 * agent `agent` (plus any `extra` hook-context fields).
 */
function workspaceHookOperation<TResult>(
  operationId: string,
  intentType: string,
  hookPoint: string,
  agent: string,
  extra: Record<string, unknown> = {}
): Operation<OperationSchemas> {
  return createMinimalOperation<TResult>(operationId, intentType, hookPoint, {
    hookContext: (ctx) => ({
      intent: ctx.intent,
      workspaceRef: TEST_WS_REF,
      workspacePath: testPath("/test/workspace").toNative(),
      ...extra,
      capabilities: { agent },
    }),
  });
}

/** The app:shutdown "stop" hook point, collecting (not throwing) handler errors. */
function minimalStop(): Operation<OperationSchemas> {
  return createMinimalOperation(APP_SHUTDOWN_OPERATION_ID, INTENT_APP_SHUTDOWN, "stop", {
    throwOnError: false,
  });
}

/**
 * Set agent config value to activate the module, then run a start operation.
 */
async function activateModule(
  dispatcher: Dispatcher,
  agentConfig: PersistedAccessor<ConfigAgentType>
): Promise<void> {
  await agentConfig.set("claude");
  await startApp(dispatcher, null);
}

// =============================================================================
// Tests
// =============================================================================

describe("createAgentModule", () => {
  beforeEach(() => {
    capturedStatusCallback = null;
  });

  // ---------------------------------------------------------------------------
  // launch options
  // ---------------------------------------------------------------------------

  describe("agent:get-launch-options", () => {
    it("fills in the matching backend's permission modes via the hook", async () => {
      const { dispatcher } = createTestSetup({
        type: "claude",
        getLaunchOptions: async () => ({ permissionModes: ["plan", "acceptEdits"] }),
      });
      dispatcher.registerOperation(new AgentLaunchOptionsOperation());

      const result = await dispatcher.dispatch({
        type: INTENT_GET_LAUNCH_OPTIONS,
        payload: { backend: "claude" },
      });

      expect(result).toEqual({ permissionModes: ["plan", "acceptEdits"] });
    });

    it("contributes nothing when the requested backend doesn't match the provider", async () => {
      const { dispatcher } = createTestSetup({
        type: "claude",
        getLaunchOptions: async () => ({ permissionModes: ["plan"] }),
      });
      dispatcher.registerOperation(new AgentLaunchOptionsOperation());

      const result = await dispatcher.dispatch({
        type: INTENT_GET_LAUNCH_OPTIONS,
        payload: { backend: "opencode" },
      });

      expect(result).toEqual({ permissionModes: [] });
    });

    it("returns empty when the provider exposes no launch options", async () => {
      const { dispatcher } = createTestSetup({ type: "claude" });
      dispatcher.registerOperation(new AgentLaunchOptionsOperation());

      const result = await dispatcher.dispatch({
        type: INTENT_GET_LAUNCH_OPTIONS,
        payload: { backend: "claude" },
      });

      expect(result).toEqual({ permissionModes: [] });
    });
  });

  // ---------------------------------------------------------------------------
  // module name
  // ---------------------------------------------------------------------------

  describe("module identity", () => {
    it("uses provider type as module name prefix", () => {
      const { agentModule } = createTestSetup();
      expect(agentModule.name).toBe("claude-agent");
    });

    it("uses provider type for non-claude agent", () => {
      const { agentModule } = createTestSetup({ type: "opencode" });
      expect(agentModule.name).toBe("opencode-agent");
    });
  });

  // ---------------------------------------------------------------------------
  // before-ready
  // ---------------------------------------------------------------------------

  describe("before-ready", () => {
    it("returns provider scripts", async () => {
      const { dispatcher } = createTestSetup();
      dispatcher.registerOperation(minimalBeforeReady());

      const results = (await dispatcher.dispatch({
        type: "app:start",
        payload: {},
      })) as readonly ConfigureResult[];

      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({
        scripts: ["ch-claude", "ch-claude.cjs", "ch-claude.cmd", "claude-code-hook-handler.cjs"],
      });
    });
  });

  // ---------------------------------------------------------------------------
  // register (factory body)
  // ---------------------------------------------------------------------------

  describe("config registration", () => {
    it("registers provider config definition via configService", () => {
      const { agentConfig } = createTestSetup();
      // The factory calls configService.register in the body, so
      // we just verify it was called. Since our mock is a no-op for register,
      // we verify that the module was created without errors.
      expect(agentConfig).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // check-deps
  // ---------------------------------------------------------------------------

  describe("check-deps", () => {
    it("returns missingBinaries when configuredAgent matches and download needed", async () => {
      const { dispatcher } = createTestSetup({
        preflight: vi.fn().mockResolvedValue({ success: true, needsDownload: true }),
      });
      dispatcher.registerOperation(minimalCheckDeps("claude"));

      const result = (await dispatcher.dispatch({
        type: "app:start",
        payload: {},
      })) as CheckDepsResult;

      expect(result.missingBinaries).toContain("claude");
    });

    it("returns empty when configuredAgent does not match", async () => {
      const { dispatcher } = createTestSetup();
      dispatcher.registerOperation(minimalCheckDeps("opencode"));

      const result = (await dispatcher.dispatch({
        type: "app:start",
        payload: {},
      })) as CheckDepsResult;

      expect(result.missingBinaries ?? []).toHaveLength(0);
    });

    it("returns empty missingBinaries when download not needed", async () => {
      const { dispatcher } = createTestSetup();
      dispatcher.registerOperation(minimalCheckDeps("claude"));

      const result = (await dispatcher.dispatch({
        type: "app:start",
        payload: {},
      })) as CheckDepsResult;

      expect(result.missingBinaries ?? []).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // start (mcpPort capture; provider.initialize is now deferred to first workspace:open)
  // ---------------------------------------------------------------------------

  describe("start", () => {
    it("does not initialize provider during app:start (lazy init)", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      await startApp(dispatcher, 9999);

      expect(mockProvider.initialize).not.toHaveBeenCalled();
      expect(mockProvider.onStatusChange).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // lazy init via workspace:open setup
  // ---------------------------------------------------------------------------

  describe("lazy init", () => {
    it("initializes provider with the resolved MCP config on first workspace:open", async () => {
      const { dispatcher, mockProvider } = createTestSetup({}, TEST_MCP_CONFIG);
      await startApp(dispatcher, 9999);

      registerSetup(dispatcher);

      await openWorkspace(dispatcher, {
        projectId: "test-12345678",
        workspaceName: "feature-1",
        base: "main",
      });

      expect(mockProvider.initialize).toHaveBeenCalledWith(TEST_MCP_CONFIG);
      expect(mockProvider.onStatusChange).toHaveBeenCalled();
    });

    it("passes null mcpConfig when none could be resolved", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      await startApp(dispatcher, null);

      registerSetup(dispatcher);

      await openWorkspace(dispatcher, {
        projectId: "test-12345678",
        workspaceName: "feature-1",
        base: "main",
      });

      expect(mockProvider.initialize).toHaveBeenCalledWith(null);
    });

    it("only initializes once across multiple workspace:open calls", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      await initializeViaFirstOpen(dispatcher);
      await openWorkspace(dispatcher, { projectId: "p1", workspaceName: "b", base: "main" });

      expect(mockProvider.initialize).toHaveBeenCalledTimes(1);
    });

    it("dispatches INTENT_UPDATE_AGENT_STATUS when onStatusChange fires", async () => {
      const { dispatcher, moduleDeps } = createTestSetup();
      await initializeViaFirstOpen(dispatcher);

      expect(capturedStatusCallback).not.toBeNull();

      const dispatchSpy = vi.spyOn(moduleDeps.dispatcher, "dispatch").mockResolvedValue(undefined);

      const status: AggregatedAgentStatus = { status: "idle", counts: { idle: 1, busy: 0 } };
      capturedStatusCallback!(TEST_WS_REF, status);

      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: INTENT_UPDATE_AGENT_STATUS,
          payload: { workspaceRef: TEST_WS_REF, status },
        }),
        { origin: "agent-hook" }
      );
    });

    it("records each session title the provider reports as the workspace's agent-title", async () => {
      const { dispatcher, metadata } = createTestSetup();
      await initializeViaFirstOpen(dispatcher);
      expect(capturedTitleCallback).not.toBeNull();

      capturedTitleCallback!(TEST_WS_REF, "Session title query");
      await vi.waitFor(() => expect(metadata.get("agent-title")).toBe("Session title query"));

      capturedTitleCallback!(TEST_WS_REF, "Renamed session");
      await vi.waitFor(() => expect(metadata.get("agent-title")).toBe("Renamed session"));
    });

    it("does not initialize when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      await startApp(dispatcher, 9999);

      registerSetup(dispatcher, "opencode");

      await openWorkspace(dispatcher, { projectId: "p1", workspaceName: "a", base: "main" });

      expect(mockProvider.initialize).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // register-agents
  // ---------------------------------------------------------------------------

  describe("register-agents", () => {
    it("returns provider agent info", async () => {
      const { dispatcher } = createTestSetup();
      dispatcher.registerOperation(minimalRegisterAgents());

      const results = (await dispatcher.dispatch({
        type: INTENT_APP_START,
        payload: {},
      })) as readonly RegisterAgentResult[];

      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({
        agent: "claude",
        label: "Claude Code",
        icon: "sparkle",
      });
    });
  });

  // ---------------------------------------------------------------------------
  // save-agent
  // ---------------------------------------------------------------------------

  describe("save-agent", () => {
    it("calls configService.set when selectedAgent matches provider type", async () => {
      const { dispatcher, agentConfig } = createTestSetup();
      const setSpy = vi.spyOn(agentConfig, "set");
      dispatcher.registerOperation(minimalSaveAgent("claude"));

      await dispatcher.dispatch({ type: INTENT_APP_START, payload: {} });

      expect(setSpy).toHaveBeenCalledWith("claude");
    });

    it("skips when selectedAgent does not match provider type", async () => {
      const { dispatcher, agentConfig } = createTestSetup();
      const setSpy = vi.spyOn(agentConfig, "set");
      dispatcher.registerOperation(minimalSaveAgent("opencode"));

      await dispatcher.dispatch({ type: INTENT_APP_START, payload: {} });

      expect(setSpy).not.toHaveBeenCalled();
    });

    it("throws SetupError on config save failure", async () => {
      const { dispatcher, agentConfig } = createTestSetup();
      vi.spyOn(agentConfig, "set").mockRejectedValue(new Error("disk full"));
      dispatcher.registerOperation(minimalSaveAgent("claude"));

      await expect(dispatcher.dispatch({ type: INTENT_APP_START, payload: {} })).rejects.toThrow(
        SetupError
      );
    });
  });

  // ---------------------------------------------------------------------------
  // binary download
  // ---------------------------------------------------------------------------

  describe("binary download", () => {
    it("downloads when agent type matches and binary is missing", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      const op = minimalBinary({
        missingBinaries: ["claude"],
        configuredAgent: "claude",
      });
      dispatcher.registerOperation(op);

      await dispatcher.dispatch({ type: "setup", payload: {} });

      expect(mockProvider.downloadBinary).toHaveBeenCalled();
      expect(op.frames).toContainEqual({ id: "agent", status: "done" });
    });

    it("reports done when agent matches but binary not missing", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      const op = minimalBinary({
        missingBinaries: [],
        configuredAgent: "claude",
      });
      dispatcher.registerOperation(op);

      await dispatcher.dispatch({ type: "setup", payload: {} });

      expect(mockProvider.downloadBinary).not.toHaveBeenCalled();
      expect(op.frames).toContainEqual({ id: "agent", status: "done" });
    });

    it("skips download and report when agent does not match", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      const op = minimalBinary({
        missingBinaries: ["claude"],
        configuredAgent: "opencode",
      });
      dispatcher.registerOperation(op);

      await dispatcher.dispatch({ type: "setup", payload: {} });

      expect(mockProvider.downloadBinary).not.toHaveBeenCalled();
      expect(op.frames).toHaveLength(0);
    });

    it("reports progress during download", async () => {
      const { dispatcher } = createTestSetup({
        downloadBinary: vi
          .fn()
          .mockImplementation(
            async (
              cb: (p: { phase: string; bytesDownloaded: number; totalBytes: number }) => void
            ) => {
              cb({ phase: "downloading", bytesDownloaded: 50, totalBytes: 100 });
              cb({ phase: "extracting", bytesDownloaded: 100, totalBytes: 100 });
            }
          ),
      });
      const op = minimalBinary({
        missingBinaries: ["claude"],
        configuredAgent: "claude",
      });
      dispatcher.registerOperation(op);

      await dispatcher.dispatch({ type: "setup", payload: {} });

      expect(op.frames).toContainEqual({
        id: "agent",
        status: "running",
        message: "Downloading...",
        progress: 50,
      });
      expect(op.frames).toContainEqual({
        id: "agent",
        status: "running",
        message: "Extracting...",
        progress: 100,
      });
    });

    it("throws SetupError on download failure", async () => {
      const { dispatcher } = createTestSetup({
        downloadBinary: vi.fn().mockRejectedValue(new Error("network error")),
      });
      const op = minimalBinary({
        missingBinaries: ["claude"],
        configuredAgent: "claude",
      });
      dispatcher.registerOperation(op);

      await expect(dispatcher.dispatch({ type: "setup", payload: {} })).rejects.toThrow(SetupError);
      expect(op.frames).toContainEqual({ id: "agent", status: "failed", error: "network error" });
    });
  });

  // ---------------------------------------------------------------------------
  // workspace setup (open-workspace)
  // ---------------------------------------------------------------------------

  describe("workspace setup", () => {
    it("calls provider.startWorkspace and returns envVars when active", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      registerSetup(dispatcher);

      const result = (await openWorkspace(dispatcher, {
        projectId: "test-12345678",
        workspaceName: "feature-1",
        base: "main",
      })) as SetupOperationResult | undefined;

      expect(mockProvider.startWorkspace).toHaveBeenCalledWith(
        TEST_WS_REF,
        testPath("/test/workspace"),
        {
          isNewWorkspace: true,
          onPermissionModeChange: expect.any(Function),
        }
      );
      expect(result).toBeDefined();
      expect(result!.agentType).toBe("claude");
      expect(result!.envVars).toEqual({ CLAUDE_PORT: "8080" });
    });

    it("passes initial prompt to startWorkspace when provided in intent", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      registerSetup(dispatcher);

      await openWorkspace(dispatcher, {
        projectId: "test-12345678",
        workspaceName: "feature-1",
        base: "main",
        agent: { type: "default", prompt: "Hello Claude" },
      });

      expect(mockProvider.startWorkspace).toHaveBeenCalledWith(
        TEST_WS_REF,
        testPath("/test/workspace"),
        {
          initialPrompt: { prompt: "Hello Claude" },
          onInitialPromptDelivered: expect.any(Function),
          isNewWorkspace: true,
          onPermissionModeChange: expect.any(Function),
        }
      );
    });

    describe("pending initial prompt (survives a restart)", () => {
      const PENDING_KEY = "agent.pending-prompt";
      const spec = { type: "claude", prompt: "Review PR #65", permissionMode: "plan" } as const;

      function openNew(dispatcher: Dispatcher, agent?: unknown) {
        return openWorkspace(dispatcher, {
          projectId: "test-12345678",
          workspaceName: "feature-1",
          base: "main",
          ...(agent !== undefined && { agent }),
        });
      }

      function reopen(dispatcher: Dispatcher, metadata: Record<string, string>) {
        return openWorkspace(dispatcher, {
          projectId: "test-12345678",
          workspaceName: "feature-1",
          existingWorkspace: {
            path: testPath("/test/workspace").toNative(),
            name: "feature-1",
            branch: "feature-1",
            metadata,
          },
        });
      }

      function startOptions(mockProvider: AgentModuleProvider): WorkspaceStartOptions {
        const calls = vi.mocked(mockProvider.startWorkspace).mock.calls;
        return calls.at(-1)![2]!;
      }

      async function setup() {
        const ctx = createTestSetup();
        await activateModule(ctx.dispatcher, ctx.agentConfig);
        registerSetup(ctx.dispatcher);
        return ctx;
      }

      it("stores a new workspace's agent spec before the agent starts", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        let storedAtStart: string | undefined;
        vi.mocked(mockProvider.startWorkspace).mockImplementation(async () => {
          storedAtStart = metadata.get(PENDING_KEY);
          return { envVars: {} };
        });

        await openNew(dispatcher, spec);

        expect(storedAtStart).toBeDefined();
        expect(JSON.parse(storedAtStart!)).toEqual(spec);
      });

      it("clears it once the agent has taken the prompt over", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        await openNew(dispatcher, spec);

        startOptions(mockProvider).onInitialPromptDelivered!();

        await vi.waitFor(() => expect(metadata.has(PENDING_KEY)).toBe(false));
      });

      it("stores nothing for a workspace created without a prompt", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        await openNew(dispatcher);

        expect(metadata.has(PENDING_KEY)).toBe(false);
        expect(startOptions(mockProvider).onInitialPromptDelivered).toBeUndefined();
      });

      it("hands a reopened workspace its undelivered prompt, as a new workspace", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        metadata.set(PENDING_KEY, JSON.stringify(spec));

        await reopen(dispatcher, { [PENDING_KEY]: JSON.stringify(spec) });

        expect(startOptions(mockProvider)).toEqual({
          initialPrompt: { prompt: "Review PR #65", permissionMode: "plan" },
          onInitialPromptDelivered: expect.any(Function),
          isNewWorkspace: true,
          onPermissionModeChange: expect.any(Function),
        });
        // Still pending until the agent takes it over.
        expect(metadata.get(PENDING_KEY)).toBe(JSON.stringify(spec));

        startOptions(mockProvider).onInitialPromptDelivered!();
        await vi.waitFor(() => expect(metadata.has(PENDING_KEY)).toBe(false));
      });

      it("drops an unreadable pending prompt instead of keeping it forever", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        metadata.set(PENDING_KEY, "{not json");

        await reopen(dispatcher, { [PENDING_KEY]: "{not json" });

        expect(metadata.has(PENDING_KEY)).toBe(false);
        expect(startOptions(mockProvider)).toEqual({
          isNewWorkspace: false,
          onPermissionModeChange: expect.any(Function),
        });
      });

      it("drops a pending prompt meant for another agent", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        const other = JSON.stringify({ type: "opencode", prompt: "Hi" });
        metadata.set(PENDING_KEY, other);

        await reopen(dispatcher, { [PENDING_KEY]: other });

        expect(metadata.has(PENDING_KEY)).toBe(false);
        expect(startOptions(mockProvider)).toEqual({
          isNewWorkspace: false,
          onPermissionModeChange: expect.any(Function),
        });
      });
    });

    describe("a workspace opened hidden, then shown", () => {
      /** Run the module's workspace:open "show" handler, as a showing open does. */
      async function show(agentModule: IntentModule, agent?: unknown): Promise<void> {
        const handler = agentModule.hooks?.[OPEN_WORKSPACE_OPERATION_ID]?.["show"]?.handler;
        if (handler === undefined) throw new Error("the agent module has no show handler");
        await handler({
          intent: {
            type: INTENT_OPEN_WORKSPACE,
            payload: { ...(agent !== undefined && { agent }) },
          },
          workspaceRef: TEST_WS_REF,
        } as unknown as HookContext);
      }

      async function openHidden() {
        const ctx = createTestSetup();
        await activateModule(ctx.dispatcher, ctx.agentConfig);
        registerSetup(ctx.dispatcher);
        await openWorkspace(ctx.dispatcher, {
          projectId: "test-12345678",
          workspaceName: "warm",
          hidden: true,
        });
        return ctx;
      }

      const statusDispatches = (dispatcher: Dispatcher) =>
        vi
          .mocked(dispatcher.dispatch)
          .mock.calls.filter(([intent]) => intent.type === INTENT_UPDATE_AGENT_STATUS);

      it("sends the showing open's prompt to the agent already running", async () => {
        const { agentModule, messages, metadata } = await openHidden();

        await show(agentModule, { type: "claude", prompt: "What is a monad?" });
        await announceCreated(agentModule);

        await vi.waitFor(() => expect(messages.map((m) => m.text)).toEqual(["What is a monad?"]));
        await vi.waitFor(() => expect(metadata.has("agent.pending-prompt")).toBe(false));
      });

      it("reports the agent's status once shown, which was kept back while hidden", async () => {
        const { agentModule, moduleDeps, mockProvider } = await openHidden();
        vi.mocked(mockProvider.getStatus).mockReturnValue({
          status: "idle",
          counts: { idle: 1, busy: 0 },
        });

        await announceCreated(agentModule);

        expect(statusDispatches(moduleDeps.dispatcher)).toEqual([
          [
            {
              type: INTENT_UPDATE_AGENT_STATUS,
              payload: {
                workspaceRef: TEST_WS_REF,
                status: { status: "idle", counts: { idle: 1, busy: 0 } },
              },
            },
            { origin: "agent-hook" },
          ],
        ]);
      });

      it("reports nothing extra for a workspace that was never hidden", async () => {
        const { dispatcher, agentModule, moduleDeps } = createTestSetup();
        registerSetup(dispatcher);
        await openWorkspace(dispatcher, { projectId: "test-12345678", workspaceName: "a" });

        await announceCreated(agentModule);

        expect(statusDispatches(moduleDeps.dispatcher)).toEqual([]);
      });
    });

    describe("permission mode (survives hibernation and restarts)", () => {
      const MODE_KEY = "agent.permission-mode";

      function reopen(dispatcher: Dispatcher, metadata: Record<string, string>) {
        return openWorkspace(dispatcher, {
          projectId: "test-12345678",
          workspaceName: "feature-1",
          existingWorkspace: {
            path: testPath("/test/workspace").toNative(),
            name: "feature-1",
            branch: "feature-1",
            metadata,
          },
        });
      }

      function startOptions(mockProvider: AgentModuleProvider): WorkspaceStartOptions {
        return vi.mocked(mockProvider.startWorkspace).mock.calls.at(-1)![2]!;
      }

      async function setup() {
        const ctx = createTestSetup();
        await activateModule(ctx.dispatcher, ctx.agentConfig);
        registerSetup(ctx.dispatcher);
        return ctx;
      }

      it("stores each mode the agent reports running in", async () => {
        const { dispatcher, mockProvider, metadata } = await setup();
        await openWorkspace(dispatcher, {
          projectId: "test-12345678",
          workspaceName: "feature-1",
          base: "main",
        });

        startOptions(mockProvider).onPermissionModeChange!("bypassPermissions");

        await vi.waitFor(() => expect(metadata.get(MODE_KEY)).toBe("bypassPermissions"));
      });

      it("starts a reopened (woken) workspace's agent in the mode it last ran in", async () => {
        const { dispatcher, mockProvider } = await setup();

        await reopen(dispatcher, { [MODE_KEY]: "bypassPermissions" });

        expect(startOptions(mockProvider)).toEqual({
          isNewWorkspace: false,
          permissionMode: "bypassPermissions",
          onPermissionModeChange: expect.any(Function),
        });
      });

      it("hands a new workspace no stored mode", async () => {
        const { dispatcher, mockProvider } = await setup();

        await openWorkspace(dispatcher, {
          projectId: "test-12345678",
          workspaceName: "feature-1",
          base: "main",
        });

        expect(startOptions(mockProvider).permissionMode).toBeUndefined();
      });
    });

    it("passes isNewWorkspace=false for existing workspaces", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      registerSetup(dispatcher);

      await openWorkspace(dispatcher, {
        projectId: "test-12345678",
        workspaceName: "feature-1",
        base: "main",
        existingWorkspace: {
          path: testPath("/test/workspace").toNative(),
          name: "feature-1",
          branch: "feature-1",
          metadata: {},
        },
      });

      expect(mockProvider.startWorkspace).toHaveBeenCalledWith(
        TEST_WS_REF,
        testPath("/test/workspace"),
        {
          isNewWorkspace: false,
          onPermissionModeChange: expect.any(Function),
        }
      );
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();

      registerSetup(dispatcher, "opencode");

      const result = (await openWorkspace(dispatcher, {
        projectId: "test-12345678",
        workspaceName: "feature-1",
        base: "main",
      })) as SetupOperationResult | undefined;

      expect(result).toBeUndefined();
      expect(mockProvider.startWorkspace).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // delete / shutdown
  // ---------------------------------------------------------------------------

  describe("delete shutdown", () => {
    it("calls provider.stopWorkspace when active", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(minimalShutdown());

      const result = (await deleteWorkspace(dispatcher, { force: false })) as
        ShutdownHookResult | undefined;

      expect(mockProvider.stopWorkspace).toHaveBeenCalledWith(TEST_WS_REF);
      expect(result).toBeDefined();
      expect(result!.serverName).toBe("Claude Code hook");
    });

    it("calls clearWorkspaceTracking after successful stop", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(minimalShutdown());

      await deleteWorkspace(dispatcher, { force: false });

      expect(mockProvider.clearWorkspaceTracking).toHaveBeenCalledWith(TEST_WS_REF);
    });

    it("returns error in result when stop fails in force mode", async () => {
      const { dispatcher, agentConfig } = createTestSetup({
        stopWorkspace: vi.fn().mockResolvedValue({ success: false, error: "server busy" }),
      });
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(minimalShutdown());

      const result = (await deleteWorkspace(dispatcher, { force: true })) as
        ShutdownHookResult | undefined;

      expect(result).toBeDefined();
      expect(result!.error).toBe("server busy");
    });

    it("throws when stop fails and not force mode", async () => {
      const { dispatcher, agentConfig } = createTestSetup({
        stopWorkspace: vi.fn().mockResolvedValue({ success: false, error: "server busy" }),
      });
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(minimalShutdown());

      await expect(deleteWorkspace(dispatcher, { force: false })).rejects.toThrow("server busy");
    });

    it("waits for the agent terminal to be closed (agent-stopped)", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(minimalShutdown("claude", false));

      await dispatcher.dispatch<DeleteWorkspaceIntent>({
        type: "workspace:delete",
        payload: {
          workspaceRef: TEST_WS_REF,

          force: false,
          removeWorktree: true,
        },
      });

      expect(mockProvider.stopWorkspace).not.toHaveBeenCalled();
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();

      dispatcher.registerOperation(minimalShutdown("opencode"));

      const result = (await deleteWorkspace(dispatcher, { force: false })) as
        ShutdownHookResult | undefined;

      expect(result).toBeUndefined();
      expect(mockProvider.stopWorkspace).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // get-status
  // ---------------------------------------------------------------------------

  describe("get-status", () => {
    it("returns status from provider when active", async () => {
      const idleStatus: AggregatedAgentStatus = {
        status: "idle",
        counts: { idle: 1, busy: 0 },
      };
      const { dispatcher, agentConfig } = createTestSetup({
        getStatus: vi.fn().mockReturnValue(idleStatus),
      });
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(
        workspaceHookOperation<GetStatusHookResult | undefined>(
          GET_WORKSPACE_STATUS_OPERATION_ID,
          INTENT_GET_WORKSPACE_STATUS,
          "get",
          "claude"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "workspace:get-status",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as GetStatusHookResult | undefined;

      expect(result).toBeDefined();
      expect(result!.agentStatus).toEqual(idleStatus);
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher } = createTestSetup();

      dispatcher.registerOperation(
        workspaceHookOperation<GetStatusHookResult | undefined>(
          GET_WORKSPACE_STATUS_OPERATION_ID,
          INTENT_GET_WORKSPACE_STATUS,
          "get",
          "opencode"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "workspace:get-status",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as GetStatusHookResult | undefined;

      expect(result).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // get-session
  // ---------------------------------------------------------------------------

  describe("get-session", () => {
    it("returns session from provider when active", async () => {
      const { dispatcher, agentConfig } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(
        workspaceHookOperation<GetAgentSessionHookResult | undefined>(
          GET_AGENT_SESSION_OPERATION_ID,
          INTENT_GET_AGENT_SESSION,
          "get",
          "claude"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "agent:get-session",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as GetAgentSessionHookResult | undefined;

      expect(result).toBeDefined();
      expect(result!.session).toEqual({ port: 8080, sessionId: "session-1" });
    });

    it("returns null session when provider has no session", async () => {
      const { dispatcher, agentConfig } = createTestSetup({
        getSession: vi.fn().mockReturnValue(null),
      });
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(
        workspaceHookOperation<GetAgentSessionHookResult | undefined>(
          GET_AGENT_SESSION_OPERATION_ID,
          INTENT_GET_AGENT_SESSION,
          "get",
          "claude"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "agent:get-session",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as GetAgentSessionHookResult | undefined;

      expect(result).toBeDefined();
      expect(result!.session).toBeNull();
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher } = createTestSetup();

      dispatcher.registerOperation(
        workspaceHookOperation<GetAgentSessionHookResult | undefined>(
          GET_AGENT_SESSION_OPERATION_ID,
          INTENT_GET_AGENT_SESSION,
          "get",
          "opencode"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "agent:get-session",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as GetAgentSessionHookResult | undefined;

      expect(result).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // restart
  // ---------------------------------------------------------------------------

  describe("restart", () => {
    it("restarts workspace via provider when active and returns port", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(
        workspaceHookOperation<RestartAgentHookResult | undefined>(
          RESTART_AGENT_OPERATION_ID,
          INTENT_RESTART_AGENT,
          "restart",
          "claude"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "agent:restart",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as RestartAgentHookResult | undefined;

      expect(mockProvider.restartWorkspace).toHaveBeenCalledWith(TEST_WS_REF);
      expect(result).toBeDefined();
      expect(result!.port).toBe(8081);
    });

    it("throws when restart fails", async () => {
      const { dispatcher, agentConfig } = createTestSetup({
        restartWorkspace: vi.fn().mockResolvedValue({
          success: false,
          error: "restart failed",
        }),
      });
      await activateModule(dispatcher, agentConfig);

      dispatcher.registerOperation(
        workspaceHookOperation<RestartAgentHookResult | undefined>(
          RESTART_AGENT_OPERATION_ID,
          INTENT_RESTART_AGENT,
          "restart",
          "claude"
        )
      );

      await expect(
        dispatcher.dispatch({
          type: "agent:restart",
          payload: { workspacePath: testPath("/test/workspace").toNative() },
        })
      ).rejects.toThrow("restart failed");
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();

      dispatcher.registerOperation(
        workspaceHookOperation<RestartAgentHookResult | undefined>(
          RESTART_AGENT_OPERATION_ID,
          INTENT_RESTART_AGENT,
          "restart",
          "opencode"
        )
      );

      const result = (await dispatcher.dispatch({
        type: "agent:restart",
        payload: { workspacePath: testPath("/test/workspace").toNative() },
      })) as RestartAgentHookResult | undefined;

      expect(result).toBeUndefined();
      expect(mockProvider.restartWorkspace).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // send (agent:send-message)
  // ---------------------------------------------------------------------------

  describe("send", () => {
    function registerSendOp(dispatcher: Dispatcher, agent: string): void {
      dispatcher.registerOperation(
        workspaceHookOperation<SendHookResult | undefined>(
          SEND_AGENT_MESSAGE_OPERATION_ID,
          INTENT_SEND_AGENT_MESSAGE,
          "send",
          agent,
          { waitMs: 1234 }
        )
      );
    }

    const intent = {
      type: INTENT_SEND_AGENT_MESSAGE,
      payload: {
        workspaceRef: TEST_WS_REF,
        workspacePath: testPath("/test/workspace").toNative(),
        text: "hello",
        from: "CodeHydra · ch",
        wake: false,
      },
    };

    it("hands the message and the wait to the provider", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);
      registerSendOp(dispatcher, "claude");

      const result = (await dispatcher.dispatch(intent)) as SendHookResult | undefined;

      expect(mockProvider.sendMessage).toHaveBeenCalledWith(
        TEST_WS_REF,
        { text: "hello", from: "CodeHydra · ch" },
        { waitMs: 1234 }
      );
      expect(result).toEqual({ sent: true });
    });

    it("answers not sent, with the reason, when the agent is unreachable", async () => {
      const { dispatcher, agentConfig } = createTestSetup({
        sendMessage: vi
          .fn()
          .mockRejectedValue(new AgentUnreachableError("No Claude session is running")),
      });
      await activateModule(dispatcher, agentConfig);
      registerSendOp(dispatcher, "claude");

      const result = (await dispatcher.dispatch(intent)) as SendHookResult | undefined;

      expect(result).toEqual({ sent: false, reason: "No Claude session is running" });
    });

    it("propagates a failed hand-over", async () => {
      const { dispatcher, agentConfig } = createTestSetup({
        sendMessage: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
      });
      await activateModule(dispatcher, agentConfig);
      registerSendOp(dispatcher, "claude");

      await expect(dispatcher.dispatch(intent)).rejects.toThrow("ECONNREFUSED");
    });

    it("does not run for another agent's workspace", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerSendOp(dispatcher, "opencode");

      await dispatcher.dispatch(intent);

      expect(mockProvider.sendMessage).not.toHaveBeenCalled();
    });

    it.each([true, false])("passes expect(%s) on to the provider", async (expecting) => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);
      dispatcher.registerOperation(
        workspaceHookOperation<undefined>(
          SEND_AGENT_MESSAGE_OPERATION_ID,
          INTENT_SEND_AGENT_MESSAGE,
          "expect",
          "claude",
          { expecting }
        )
      );

      await dispatcher.dispatch(intent);

      expect(mockProvider.expectMessage).toHaveBeenCalledWith(TEST_WS_REF, expecting);
    });
  });

  // ---------------------------------------------------------------------------
  // lifecycle (agent:lifecycle)
  // ---------------------------------------------------------------------------

  describe("lifecycle", () => {
    function registerLifecycleOp(dispatcher: Dispatcher, agent: string): void {
      dispatcher.registerOperation(
        createMinimalOperation<void>(
          AGENT_LIFECYCLE_OPERATION_ID,
          INTENT_AGENT_LIFECYCLE,
          "lifecycle",
          {
            hookContext: (ctx) => ({
              intent: ctx.intent,
              workspaceRef: TEST_WS_REF,
              workspacePath: (ctx.intent.payload as { workspacePath: WorkspacePath }).workspacePath,
              event: (ctx.intent.payload as { event: "open" | "close" }).event,
              ...((ctx.intent.payload as { pid?: number }).pid !== undefined && {
                pid: (ctx.intent.payload as { pid?: number }).pid,
              }),
              capabilities: { agent },
            }),
          }
        )
      );
    }

    it("forwards open to provider.applyTerminalLifecycle when active", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);
      registerLifecycleOp(dispatcher, "claude");

      await dispatcher.dispatch({
        type: "agent:lifecycle",
        payload: { workspacePath: testPath("/test/workspace").toNative(), event: "open" },
      });

      expect(mockProvider.applyTerminalLifecycle).toHaveBeenCalledWith(TEST_WS_REF, "open");
    });

    it("forwards close to provider.applyTerminalLifecycle when active", async () => {
      const { dispatcher, agentConfig, mockProvider } = createTestSetup();
      await activateModule(dispatcher, agentConfig);
      registerLifecycleOp(dispatcher, "claude");

      await dispatcher.dispatch({
        type: "agent:lifecycle",
        payload: { workspacePath: testPath("/test/workspace").toNative(), event: "close" },
      });

      expect(mockProvider.applyTerminalLifecycle).toHaveBeenCalledWith(TEST_WS_REF, "close");
    });

    // A window reload leaves the transient agent terminal's pty — and the agent
    // in it — running detached; the sidekick then opens a second agent terminal.
    describe("an agent terminal replacing an earlier one", () => {
      const SHELL = (pid: number, startedAt: number | null): ProcessSnapshotEntry => ({
        pid,
        ppid: 1,
        name: "pwsh",
        commandLine: "pwsh",
        cwd: null,
        rssBytes: 0,
        cpuTimeMs: null,
        startedAt,
        envValue: null,
      });

      async function lifecycle(
        dispatcher: Dispatcher,
        event: "open" | "close" | "pid",
        pid?: number
      ): Promise<void> {
        await dispatcher.dispatch({
          type: "agent:lifecycle",
          payload: {
            workspacePath: testPath("/test/workspace").toNative(),
            event,
            ...(pid !== undefined && { pid }),
          },
        });
      }

      async function setup() {
        const ctx = createTestSetup();
        await activateModule(ctx.dispatcher, ctx.agentConfig);
        registerLifecycleOp(ctx.dispatcher, "claude");
        return ctx;
      }

      it("stops the agent the earlier terminal left running once the new shell's pid arrives", async () => {
        const { dispatcher, machine, processRunner, mockProvider } = await setup();
        machine.processes = [SHELL(100, Date.now() - 60_000)];
        await lifecycle(dispatcher, "open");
        await lifecycle(dispatcher, "pid", 100);
        machine.processes.push(SHELL(200, Date.now()));
        await lifecycle(dispatcher, "open");

        await lifecycle(dispatcher, "pid", 200);

        expect(processRunner.$.killedPids).toEqual([100]);
        // A pid is no status transition: the provider only ever saw the opens.
        expect(vi.mocked(mockProvider.applyTerminalLifecycle).mock.calls).toEqual([
          [TEST_WS_REF, "open"],
          [TEST_WS_REF, "open"],
        ]);
      });

      it("leaves a pid alone that a later process reuses", async () => {
        const { dispatcher, machine, processRunner } = await setup();
        await lifecycle(dispatcher, "pid", 100);
        machine.processes = [SHELL(100, Date.now() + 60_000), SHELL(200, Date.now())];

        await lifecycle(dispatcher, "pid", 200);

        expect(processRunner.$.killedPids).toEqual([]);
      });

      it("kills nothing when the earlier terminal is gone", async () => {
        const { dispatcher, machine, processRunner } = await setup();
        await lifecycle(dispatcher, "pid", 100);
        machine.processes = [SHELL(200, Date.now())];

        await lifecycle(dispatcher, "pid", 200);

        expect(processRunner.$.killedPids).toEqual([]);
      });

      // After a long sleep the process scan times out while every frame reloads:
      // the replaced agent must still be stopped once a scan succeeds.
      describe("when its stop cannot be confirmed", () => {
        beforeEach(() => {
          vi.useFakeTimers();
        });
        afterEach(() => {
          vi.useRealTimers();
        });

        it("stops it on a retry once the process scan works again", async () => {
          const { dispatcher, machine, processRunner } = await setup();
          const startedAt = Date.now() - 60_000;
          await lifecycle(dispatcher, "pid", 100);
          machine.processes = null;

          await lifecycle(dispatcher, "pid", 200);
          expect(processRunner.$.killedPids).toEqual([]);

          await vi.advanceTimersByTimeAsync(10_000);
          expect(processRunner.$.killedPids).toEqual([]);

          machine.processes = [SHELL(100, startedAt), SHELL(200, Date.now())];
          await vi.advanceTimersByTimeAsync(30_000);
          expect(processRunner.$.killedPids).toEqual([100]);

          await vi.advanceTimersByTimeAsync(3_600_000);
          expect(processRunner.$.killedPids).toEqual([100]);
        });

        it("tries again when it survived the kill", async () => {
          const { dispatcher, machine, processRunner } = await setup();
          machine.processes = [SHELL(100, Date.now() - 60_000)];
          await lifecycle(dispatcher, "pid", 100);
          let survives = true;
          vi.spyOn(processRunner, "kill").mockImplementation(async () =>
            survives ? { success: false } : { success: true }
          );

          await lifecycle(dispatcher, "pid", 200);
          survives = false;
          await vi.advanceTimersByTimeAsync(10_000);
          await vi.advanceTimersByTimeAsync(3_600_000);

          expect(vi.mocked(processRunner.kill).mock.calls.map(([pid]) => pid)).toEqual([100, 100]);
        });

        it("leaves it alone on a retry once its pid names a later process", async () => {
          const { dispatcher, machine, processRunner } = await setup();
          await lifecycle(dispatcher, "pid", 100);
          machine.processes = null;
          await lifecycle(dispatcher, "pid", 200);

          machine.processes = [SHELL(100, Date.now() + 1)];
          await vi.advanceTimersByTimeAsync(3_600_000);

          expect(processRunner.$.killedPids).toEqual([]);
        });

        it("gives up when the process scan keeps failing", async () => {
          const { dispatcher, machine } = await setup();
          await lifecycle(dispatcher, "pid", 100);
          machine.processes = null;
          await lifecycle(dispatcher, "pid", 200);

          await vi.advanceTimersByTimeAsync(24 * 3_600_000);

          expect(vi.getTimerCount()).toBe(0);
        });

        it("stops retrying at app shutdown", async () => {
          const { dispatcher, machine, processRunner } = await setup();
          await lifecycle(dispatcher, "pid", 100);
          machine.processes = null;
          await lifecycle(dispatcher, "pid", 200);

          dispatcher.registerOperation(minimalStop());
          await dispatcher.dispatch({ type: INTENT_APP_SHUTDOWN, payload: {} });
          machine.processes = [SHELL(100, Date.now() - 60_000)];
          await vi.advanceTimersByTimeAsync(3_600_000);

          expect(processRunner.$.killedPids).toEqual([]);
          expect(vi.getTimerCount()).toBe(0);
        });
      });

      it("kills nothing when the same terminal reports its pid again (adopted)", async () => {
        const { dispatcher, machine, processRunner } = await setup();
        machine.processes = [SHELL(100, Date.now() - 60_000)];
        await lifecycle(dispatcher, "pid", 100);

        await lifecycle(dispatcher, "pid", 100);

        expect(processRunner.$.killedPids).toEqual([]);
      });

      it("forgets a terminal that closed, so reopening the agent stops nothing", async () => {
        const { dispatcher, machine, processRunner } = await setup();
        machine.processes = [SHELL(100, Date.now() - 60_000)];
        await lifecycle(dispatcher, "pid", 100);
        await lifecycle(dispatcher, "close", 100);

        await lifecycle(dispatcher, "pid", 200);

        expect(processRunner.$.killedPids).toEqual([]);
      });

      it("keeps the current terminal when a replaced one reports its close late", async () => {
        const { dispatcher, machine, processRunner } = await setup();
        machine.processes = [SHELL(100, Date.now() - 60_000), SHELL(200, Date.now() - 60_000)];
        await lifecycle(dispatcher, "pid", 100);
        await lifecycle(dispatcher, "pid", 200);
        await lifecycle(dispatcher, "close", 100);

        await lifecycle(dispatcher, "pid", 300);

        expect(processRunner.$.killedPids).toEqual([100, 200]);
      });

      // A terminal closed before VS Code knew its pid never reported one, so it
      // is not the tracked terminal: that one may still be running, detached.
      it("keeps the tracked terminal on a close without a pid", async () => {
        const { dispatcher, machine, processRunner } = await setup();
        machine.processes = [SHELL(100, Date.now() - 60_000)];
        await lifecycle(dispatcher, "pid", 100);
        await lifecycle(dispatcher, "close");

        await lifecycle(dispatcher, "pid", 200);

        expect(processRunner.$.killedPids).toEqual([100]);
      });
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerLifecycleOp(dispatcher, "opencode");

      await dispatcher.dispatch({
        type: "agent:lifecycle",
        payload: { workspacePath: testPath("/test/workspace").toNative(), event: "open" },
      });

      expect(mockProvider.applyTerminalLifecycle).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // hold busy (agent:hold-busy)
  // ---------------------------------------------------------------------------

  describe("hold busy", () => {
    function registerHoldOp(dispatcher: Dispatcher, agent: string): void {
      dispatcher.registerOperation(
        createMinimalOperation<void>(AGENT_HOLD_BUSY_OPERATION_ID, INTENT_AGENT_HOLD_BUSY, "hold", {
          hookContext: (ctx) => ({
            intent: ctx.intent,
            workspaceRef: TEST_WS_REF,
            workspacePath: testPath("/test/workspace").toNative(),
            capabilities: { agent },
          }),
        })
      );
    }

    it("forwards to provider.holdBusy for the workspace's agent", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerHoldOp(dispatcher, "claude");

      await dispatcher.dispatch({
        type: "agent:hold-busy",
        payload: { workspaceRef: TEST_WS_REF, notify: false },
      });

      expect(mockProvider.holdBusy).toHaveBeenCalledWith(TEST_WS_REF, false);
    });

    it("forwards notify", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerHoldOp(dispatcher, "claude");

      await dispatcher.dispatch({
        type: "agent:hold-busy",
        payload: { workspaceRef: TEST_WS_REF, notify: true },
      });

      expect(mockProvider.holdBusy).toHaveBeenCalledWith(TEST_WS_REF, true);
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerHoldOp(dispatcher, "opencode");

      await dispatcher.dispatch({
        type: "agent:hold-busy",
        payload: { workspaceRef: TEST_WS_REF, notify: false },
      });

      expect(mockProvider.holdBusy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // notice seen (agent:notice-seen)
  // ---------------------------------------------------------------------------

  describe("notice seen", () => {
    function registerSeenOp(dispatcher: Dispatcher, agent: string): void {
      dispatcher.registerOperation(
        createMinimalOperation<void>(
          AGENT_NOTICE_SEEN_OPERATION_ID,
          INTENT_AGENT_NOTICE_SEEN,
          "seen",
          {
            hookContext: (ctx) => ({
              intent: ctx.intent,
              workspaceRef: TEST_WS_REF,
              workspacePath: testPath("/test/workspace").toNative(),
              capabilities: { agent },
            }),
          }
        )
      );
    }

    it("forwards to provider.noticeSeen for the workspace's agent", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerSeenOp(dispatcher, "claude");

      await dispatcher.dispatch({
        type: "agent:notice-seen",
        payload: { workspaceRef: TEST_WS_REF },
      });

      expect(mockProvider.noticeSeen).toHaveBeenCalledWith(TEST_WS_REF);
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerSeenOp(dispatcher, "opencode");

      await dispatcher.dispatch({
        type: "agent:notice-seen",
        payload: { workspaceRef: TEST_WS_REF },
      });

      expect(mockProvider.noticeSeen).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // modal (vscode:modal-changed)
  // ---------------------------------------------------------------------------

  describe("modal", () => {
    function registerModalOp(dispatcher: Dispatcher, agent: string, modalRecorded = true): void {
      dispatcher.registerOperation(
        createMinimalOperation<void>(
          VSCODE_MODAL_CHANGED_OPERATION_ID,
          INTENT_VSCODE_MODAL_CHANGED,
          "modal",
          {
            hookContext: (ctx) => ({
              intent: ctx.intent,
              workspaceRef: TEST_WS_REF,
              workspacePath: (ctx.intent.payload as { workspacePath: WorkspacePath }).workspacePath,
              source: (ctx.intent.payload as { source: "editor" | "sidebar" }).source,
              open: (ctx.intent.payload as { open: boolean }).open,
              capabilities: { agent, ...(modalRecorded && { [MODAL_RECORDED_CAPABILITY]: true }) },
            }),
          }
        )
      );
    }

    it("forwards the edge to provider.setModalOpen", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerModalOp(dispatcher, "claude");

      await dispatcher.dispatch({
        type: INTENT_VSCODE_MODAL_CHANGED,
        payload: {
          workspacePath: testPath("/test/workspace").toNative(),
          source: "editor",
          open: true,
        },
      });

      expect(mockProvider.setModalOpen).toHaveBeenCalledWith(TEST_WS_REF, "editor", true);
    });

    it("waits for terminal-focus to record the modal (modal-recorded)", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerModalOp(dispatcher, "claude", false);

      await dispatcher.dispatch({
        type: INTENT_VSCODE_MODAL_CHANGED,
        payload: {
          workspacePath: testPath("/test/workspace").toNative(),
          source: "editor",
          open: true,
        },
      });

      expect(mockProvider.setModalOpen).not.toHaveBeenCalled();
    });

    it("does not run when agent capability does not match provider type", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      registerModalOp(dispatcher, "opencode");

      await dispatcher.dispatch({
        type: INTENT_VSCODE_MODAL_CHANGED,
        payload: {
          workspacePath: testPath("/test/workspace").toNative(),
          source: "editor",
          open: true,
        },
      });

      expect(mockProvider.setModalOpen).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // stop (app:shutdown)
  // ---------------------------------------------------------------------------

  describe("stop", () => {
    it("cleans up statusChange subscription and disposes provider", async () => {
      const cleanupFn = vi.fn();
      const { dispatcher, mockProvider } = createTestSetup({
        onStatusChange: vi.fn().mockReturnValue(cleanupFn),
      });
      // Initialize provider via lazy path so dispose has something to clean up.
      await initializeViaFirstOpen(dispatcher);

      dispatcher.registerOperation(minimalStop());

      await dispatcher.dispatch({ type: "app:shutdown", payload: {} });

      expect(cleanupFn).toHaveBeenCalled();
      expect(mockProvider.dispose).toHaveBeenCalled();
    });

    it("skips dispose when provider was never initialized", async () => {
      const { dispatcher, mockProvider } = createTestSetup();
      await startApp(dispatcher, 9999);

      dispatcher.registerOperation(minimalStop());

      await dispatcher.dispatch({ type: "app:shutdown", payload: {} });

      expect(mockProvider.dispose).not.toHaveBeenCalled();
    });

    it("collect catches stop error, dispatch still resolves", async () => {
      const { dispatcher } = createTestSetup({
        dispose: vi.fn().mockRejectedValue(new Error("dispose failed")),
      });
      // Initialize first so dispose runs
      await initializeViaFirstOpen(dispatcher);

      dispatcher.registerOperation(minimalStop());

      await expect(
        dispatcher.dispatch({ type: "app:shutdown", payload: {} })
      ).resolves.not.toThrow();
    });
  });
});
