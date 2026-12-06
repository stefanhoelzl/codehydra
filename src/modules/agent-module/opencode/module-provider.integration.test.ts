// @vitest-environment node
/**
 * Integration tests for OpenCode module provider.
 *
 * Tests the createOpenCodeModuleProvider factory and resulting AgentModuleProvider
 * implementation. Validates provider lifecycle, status tracking, workspace management,
 * and OpenCode-specific behaviors like pendingPrompt handling and getEffectiveCounts().
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createOpenCodeModuleProvider, type OpenCodeModuleProviderDeps } from "./module-provider";
import type { AgentModuleProvider } from "../agent-module-provider";
import type { AggregatedAgentStatus } from "../../../shared/ipc";
import { Path } from "../../../utils/path/path";
import type { OpenCodeServerManager } from "./server-manager";
import { SILENT_LOGGER } from "../../../boundaries/platform/logging";
import {
  createFakeBinaryResolver,
  createMockServerManager as createServerManagerBase,
  type FakeBinaryResolver,
} from "../module-provider.test-utils";
import type { ResolvedAgentBinary } from "../binary-resolver";
import { testPath } from "../../../shared/test-fixtures";
import { workspaceRefSchema, type WorkspaceRef } from "../../../intents/contract";

// =============================================================================
// Mock OpenCodeProvider via vi.mock + vi.hoisted
// =============================================================================

const {
  MockOpenCodeProvider,
  getLatestMockProvider,
  getCapturedStatusCallback,
  resetMockState,
  setNextInstanceOverrides,
} = vi.hoisted(() => {
  // Shared mutable state for the hoisted mock
  let statusCallback: ((status: string) => void) | null = null;
  let mockProvider: InstanceType<typeof MockOpenCodeProvider> | null = null;

  function setProvider(instance: InstanceType<typeof MockOpenCodeProvider>): void {
    mockProvider = instance;
  }

  /**
   * Per-method overrides applied to the next constructed instance.
   * Cleared after use.
   */
  let nextOverrides: Record<string, ReturnType<typeof vi.fn>> | null = null;

  class MockOpenCodeProvider {
    connect = vi.fn().mockResolvedValue(undefined);
    disconnect = vi.fn();
    reconnect = vi.fn().mockResolvedValue(undefined);
    dispose = vi.fn();
    onStatusChange = vi.fn((cb: (status: string) => void) => {
      statusCallback = cb;
      return vi.fn();
    });
    onTitleChange = vi.fn(() => vi.fn());
    getSession = vi.fn().mockReturnValue({ port: 8080, sessionId: "s1" });
    getEnvironmentVariables = vi.fn().mockReturnValue({ _CH_OPENCODE_PORT: "8080" });
    markActive = vi.fn();
    detachTui = vi.fn();
    fetchStatus = vi.fn().mockResolvedValue(undefined);
    getEffectiveCounts = vi.fn().mockReturnValue({ idle: 0, busy: 0 });
    createSession = vi.fn().mockResolvedValue({ ok: true, value: { id: "session-1" } });
    sendPrompt = vi.fn().mockResolvedValue({ ok: true, value: {} });
    sendPromptAsync = vi.fn().mockResolvedValue({ ok: true, value: {} });
    sendMessage = vi.fn().mockResolvedValue(undefined);

    constructor() {
      statusCallback = null;
      setProvider(this);

      // Apply any overrides queued for the next instance
      if (nextOverrides) {
        for (const [key, fn] of Object.entries(nextOverrides)) {
          (this as Record<string, unknown>)[key] = fn;
        }
        nextOverrides = null;
      }
    }
  }

  return {
    MockOpenCodeProvider,
    getLatestMockProvider: () => mockProvider!,
    getCapturedStatusCallback: () => statusCallback,
    resetMockState: () => {
      statusCallback = null;
      mockProvider = null;
      nextOverrides = null;
    },
    setNextInstanceOverrides: (overrides: Record<string, ReturnType<typeof vi.fn>>) => {
      nextOverrides = overrides;
    },
  };
});

vi.mock("./provider", () => ({
  OpenCodeProvider: MockOpenCodeProvider,
}));

// =============================================================================
// Helpers
// =============================================================================

const WS_PATH = testPath("/workspace/feature-a").toNative();
const WS_REF = workspaceRefSchema.parse("ch::local::git::/workspace::feature-a");
const WS_REF_B = workspaceRefSchema.parse("ch::local::git::/workspace::feature-b");

type ServerStartedHandler = (
  workspaceRef: WorkspaceRef,
  port: number,
  pendingPrompt: unknown
) => void;
type ServerStoppedHandler = (workspaceRef: WorkspaceRef, isRestart: boolean) => void;

/**
 * Create a mock OpenCodeServerManager with vi.fn() stubs.
 */
function createMockServerManager(): OpenCodeServerManager & {
  _triggerStarted: ServerStartedHandler;
  _triggerStopped: ServerStoppedHandler;
} {
  return createServerManagerBase({
    setMarkActiveHandler: vi.fn(),
    triggerWrapperStart: vi.fn(),
    getWorkspacePath: vi.fn(() => new Path(WS_PATH)),
  }) as unknown as OpenCodeServerManager & {
    _triggerStarted: ServerStartedHandler;
    _triggerStopped: ServerStoppedHandler;
  };
}

/**
 * Initialize the provider and trigger a server-started event so a mock
 * provider is created and registered. Returns the mock provider instance.
 */
async function initializeAndStart(
  moduleProvider: AgentModuleProvider,
  serverManager: ReturnType<typeof createMockServerManager>,
  workspaceRef: WorkspaceRef = WS_REF,
  port = 8080,
  pendingPrompt?: unknown
): Promise<InstanceType<typeof MockOpenCodeProvider>> {
  moduleProvider.initialize(null);
  serverManager._triggerStarted(workspaceRef, port, pendingPrompt);
  // Wait for the full handleServerStarted chain to settle.
  // addProvider is called after connect+fetchStatus, and it calls onStatusChange.
  await vi.waitFor(() => {
    expect(getLatestMockProvider().onStatusChange).toHaveBeenCalled();
  });
  // Give remaining microtasks (pendingPrompt handling) time to settle
  await new Promise((r) => setTimeout(r, 0));
  return getLatestMockProvider();
}

// =============================================================================
// Tests
// =============================================================================

describe("OpenCode module provider", () => {
  let serverManager: ReturnType<typeof createMockServerManager>;
  let binary: FakeBinaryResolver;
  let provider: AgentModuleProvider;

  const BINARY: ResolvedAgentBinary = {
    path: "/bundles/opencode/1.0.223/opencode",
    source: "download",
    version: "1.0.223",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetMockState();

    serverManager = createMockServerManager();
    binary = createFakeBinaryResolver({ binary: BINARY, needsDownload: true });

    const deps: OpenCodeModuleProviderDeps = {
      serverManager: serverManager as unknown as OpenCodeServerManager,
      binary,
      logger: SILENT_LOGGER,
    };
    provider = createOpenCodeModuleProvider(deps);
  });

  // ---------------------------------------------------------------------------
  // Identity
  // ---------------------------------------------------------------------------

  describe("identity constants", () => {
    it("has correct type", () => {
      expect(provider.type).toBe("opencode");
    });

    it("has correct configKey", () => {
      expect(provider.configKey).toBe("version.opencode");
    });

    it("has correct displayName", () => {
      expect(provider.displayName).toBe("OpenCode");
    });

    it("has correct icon", () => {
      expect(provider.icon).toBe("terminal");
    });

    it("has correct serverName", () => {
      expect(provider.serverName).toBe("OpenCode");
    });

    it("offers no launch options (no permission-mode axis)", () => {
      expect(provider.getLaunchOptions).toBeUndefined();
    });

    it("has correct scripts", () => {
      // No scripts of its own: `ch opencode` is inside the ch.cjs bundle that
      // cli-module declares, and the sidekick types that into the terminal.
      expect(provider.scripts).toEqual([]);
    });

    it("has correct binaryType", () => {
      expect(provider.binaryType).toBe("opencode");
    });
  });

  // ---------------------------------------------------------------------------
  // Preflight
  // ---------------------------------------------------------------------------

  describe("preflight", () => {
    it("returns needsDownload true when binary is not installed", async () => {
      const result = await provider.preflight();
      expect(result).toEqual({ success: true, needsDownload: true });
    });

    it("reports nothing to download once the binary has been downloaded", async () => {
      await provider.downloadBinary();

      expect(binary.downloads).toBe(1);
      expect(await provider.preflight()).toEqual({ success: true, needsDownload: false });
    });
  });

  // ---------------------------------------------------------------------------
  // Initialize
  // ---------------------------------------------------------------------------

  describe("initialize", () => {
    it("wires server callbacks", () => {
      provider.initialize(null);
      expect(serverManager.onServerStarted).toHaveBeenCalledOnce();
      expect(serverManager.onServerStopped).toHaveBeenCalledOnce();
      expect(serverManager.setMarkActiveHandler).toHaveBeenCalledOnce();
    });

    it("sets MCP config when provided", () => {
      provider.initialize({
        nodePath: testPath("/ide/node").toNative(),
        cliPath: testPath("/data/bin/ch.cjs").toNative(),
        port: 5555,
        token: "test-token",
      });
      expect(serverManager.setMcpConfig).toHaveBeenCalledWith({
        nodePath: testPath("/ide/node").toNative(),
        cliPath: testPath("/data/bin/ch.cjs").toNative(),
        port: 5555,
        token: "test-token",
      });
    });

    it("does not set MCP config when null", () => {
      provider.initialize(null);
      expect(serverManager.setMcpConfig).not.toHaveBeenCalled();
    });

    it("wires callbacks only once on repeated calls", () => {
      provider.initialize(null);
      provider.initialize(null);
      expect(serverManager.onServerStarted).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // handleServerStarted - basic provider creation
  // ---------------------------------------------------------------------------

  describe("handleServerStarted", () => {
    it("creates provider, connects, and fetches status", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);

      expect(mockProv.connect).toHaveBeenCalledWith(8080);
      expect(mockProv.fetchStatus).toHaveBeenCalledOnce();
    });

    it("registers onStatusChange listener on new provider", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);
      expect(mockProv.onStatusChange).toHaveBeenCalledOnce();
    });

    it("does not create duplicate provider for same workspace", async () => {
      const firstProvider = await initializeAndStart(provider, serverManager);

      // Trigger again for same path - should reconnect, not create new
      serverManager._triggerStarted(WS_REF, 8081, undefined);
      await vi.waitFor(() => {
        expect(firstProvider.reconnect).toHaveBeenCalled();
      });

      // Should be the same provider (reconnect on existing, not a new MockOpenCodeProvider)
      expect(firstProvider.reconnect).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // applyTerminalLifecycle (open/close)
  // ---------------------------------------------------------------------------

  describe("applyTerminalLifecycle", () => {
    it("open triggers wrapper-start (loading-screen clear + mark active)", async () => {
      await initializeAndStart(provider, serverManager);

      provider.applyTerminalLifecycle(WS_REF, "open");

      expect(serverManager.triggerWrapperStart).toHaveBeenCalledWith(WS_REF);
    });

    it("close detaches the TUI on the provider (status → none)", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);

      provider.applyTerminalLifecycle(WS_REF, "close");

      expect(mockProv.detachTui).toHaveBeenCalledOnce();
    });

    it("close is a no-op for an unknown workspace", async () => {
      await initializeAndStart(provider, serverManager);

      // Different workspace with no provider — must not throw.
      expect(() => provider.applyTerminalLifecycle(WS_REF_B, "close")).not.toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // handleServerStarted - pendingPrompt handling
  // ---------------------------------------------------------------------------

  describe("pendingPrompt handling", () => {
    it("queues prompt on the primary session when pendingPrompt is provided", async () => {
      const pendingPrompt = { prompt: "hello world" };
      const mockProv = await initializeAndStart(
        provider,
        serverManager,
        WS_REF,
        8080,
        pendingPrompt
      );

      // The regression: the prompt must be queued, never sent as a turn —
      // awaiting the turn held workspace:open in loading until it ended —
      // and it must land on the primary session, the one the TUI attaches
      // to, not on a session of its own nobody watches.
      expect(mockProv.sendPromptAsync).toHaveBeenCalledWith("s1", "hello world", {});
      expect(mockProv.sendPrompt).not.toHaveBeenCalled();
      expect(mockProv.createSession).not.toHaveBeenCalled();
    });

    it("queues prompt with agent and model options", async () => {
      const pendingPrompt = {
        prompt: "code review",
        agent: "coder",
        model: { providerID: "anthropic", modelID: "claude-4" },
      };
      const mockProv = await initializeAndStart(
        provider,
        serverManager,
        WS_REF,
        8080,
        pendingPrompt
      );

      expect(mockProv.sendPromptAsync).toHaveBeenCalledWith("s1", "code review", {
        agent: "coder",
        model: { providerID: "anthropic", modelID: "claude-4" },
      });
      expect(mockProv.sendPrompt).not.toHaveBeenCalled();
    });

    it("does not queue prompt when pendingPrompt is undefined", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);

      expect(mockProv.createSession).not.toHaveBeenCalled();
      expect(mockProv.sendPromptAsync).not.toHaveBeenCalled();
      expect(mockProv.sendPrompt).not.toHaveBeenCalled();
    });

    it("falls back to creating a session when there is no primary", async () => {
      setNextInstanceOverrides({ getSession: vi.fn().mockReturnValue(null) });
      const pendingPrompt = { prompt: "hello world" };

      const mockProv = await initializeAndStart(
        provider,
        serverManager,
        WS_REF,
        8080,
        pendingPrompt
      );

      expect(mockProv.createSession).toHaveBeenCalledOnce();
      expect(mockProv.sendPromptAsync).toHaveBeenCalledWith("session-1", "hello world", {});
    });

    it("logs error when the fallback session creation fails", async () => {
      setNextInstanceOverrides({
        getSession: vi.fn().mockReturnValue(null),
        createSession: vi.fn().mockResolvedValue({
          ok: false,
          error: { message: "session creation failed" },
        }),
      });
      const pendingPrompt = { prompt: "hello" };

      const mockProv = await initializeAndStart(
        provider,
        serverManager,
        WS_REF,
        8080,
        pendingPrompt
      );

      expect(mockProv.sendPromptAsync).not.toHaveBeenCalled();
    });

    it("logs error when the prompt queue is refused", async () => {
      const pendingPrompt = { prompt: "hello" };
      const sendPromptAsyncMock = vi.fn().mockResolvedValue({
        ok: false,
        error: { message: "send failed" },
      });

      setNextInstanceOverrides({ sendPromptAsync: sendPromptAsyncMock });

      await initializeAndStart(provider, serverManager, WS_REF, 8080, pendingPrompt);

      expect(sendPromptAsyncMock).toHaveBeenCalledOnce();
      // sendPromptAsync returned error - provider should not throw
    });
  });

  // ---------------------------------------------------------------------------
  // Status tracking via getEffectiveCounts
  // ---------------------------------------------------------------------------

  describe("status via getEffectiveCounts", () => {
    it("reports none when counts are both zero on addProvider", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);
      mockProv.getEffectiveCounts.mockReturnValue({ idle: 0, busy: 0 });

      // The status is set during addProvider which already ran
      const status = provider.getStatus(WS_REF);
      expect(status).toMatchObject({ status: "none", counts: { idle: 0, busy: 0 } });
    });

    it("reports idle when idle count is positive on addProvider", async () => {
      setNextInstanceOverrides({
        getEffectiveCounts: vi.fn().mockReturnValue({ idle: 1, busy: 0 }),
      });

      await initializeAndStart(provider, serverManager);

      const status = provider.getStatus(WS_REF);
      expect(status).toMatchObject({ status: "idle", counts: { idle: 1, busy: 0 } });
    });

    it("reports busy when busy count is positive on addProvider", async () => {
      setNextInstanceOverrides({
        getEffectiveCounts: vi.fn().mockReturnValue({ idle: 0, busy: 1 }),
      });

      await initializeAndStart(provider, serverManager);

      const status = provider.getStatus(WS_REF);
      expect(status).toMatchObject({ status: "busy", counts: { idle: 0, busy: 1 } });
    });

    it("reports status change via onStatusChange callback", async () => {
      const statusChanges: Array<{ path: WorkspaceRef; status: AggregatedAgentStatus }> = [];
      provider.onStatusChange((path, status) => {
        statusChanges.push({ path, status });
      });

      await initializeAndStart(provider, serverManager);

      // Simulate a status change from the provider
      expect(getCapturedStatusCallback()).not.toBeNull();
      getCapturedStatusCallback()!("busy");

      const busyChange = statusChanges.find((c) => c.status.status === "busy");
      expect(busyChange).toBeDefined();
      expect(busyChange!.path).toBe(WS_REF);
      expect(busyChange!.status).toMatchObject({ status: "busy", counts: { idle: 0, busy: 1 } });
    });

    it("deduplicates identical status updates", async () => {
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_path, status) => {
        statusChanges.push(status);
      });

      await initializeAndStart(provider, serverManager);

      // Fire the same status twice
      getCapturedStatusCallback()!("none");
      getCapturedStatusCallback()!("none");

      // Should not have added more than one "none" beyond initial
      const noneCount = statusChanges.filter((s) => s.status === "none").length;
      // At most 1 "none" notification total (from addProvider)
      expect(noneCount).toBeLessThanOrEqual(1);
    });

    it("reads busy from TUI attach until the turn on an expected message ends", async () => {
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_path, status) => statusChanges.push(status));

      provider.expectMessage(WS_REF, true);
      await initializeAndStart(provider, serverManager);
      getCapturedStatusCallback()!("idle"); // the TUI attached
      await provider.sendMessage(WS_REF, { text: "go", from: "CodeHydra · ch" }, { waitMs: 1 });
      getCapturedStatusCallback()!("busy"); // the queued prompt runs
      getCapturedStatusCallback()!("idle");

      expect(statusChanges.map((status) => status.status)).toEqual([
        "none",
        "none",
        "busy",
        "busy",
        "idle",
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // Status on reconnect
  // ---------------------------------------------------------------------------

  describe("reconnect status uses getEffectiveCounts", () => {
    it("reports status from getEffectiveCounts after reconnect", async () => {
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_path, status) => {
        statusChanges.push(status);
      });

      const mockProv = await initializeAndStart(provider, serverManager);

      // Simulate server restart: stop (disconnect) then start (reconnect)
      serverManager._triggerStopped(WS_REF, true);

      // Provider should be disconnected
      expect(mockProv.disconnect).toHaveBeenCalledOnce();

      // Now simulate restart completion - triggers reconnect on existing provider
      mockProv.getEffectiveCounts.mockReturnValue({ idle: 1, busy: 0 });
      serverManager._triggerStarted(WS_REF, 8080, undefined);

      await vi.waitFor(() => {
        expect(mockProv.reconnect).toHaveBeenCalled();
      });

      const lastStatus = statusChanges[statusChanges.length - 1];
      expect(lastStatus).toMatchObject({ status: "idle", counts: { idle: 1, busy: 0 } });
    });
  });

  // ---------------------------------------------------------------------------
  // startWorkspace
  // ---------------------------------------------------------------------------

  describe("startWorkspace", () => {
    beforeEach(async () => {
      await provider.downloadBinary();
    });

    it("refuses to start before the binary is known", async () => {
      provider = createOpenCodeModuleProvider({
        serverManager: serverManager as unknown as OpenCodeServerManager,
        binary: createFakeBinaryResolver({ needsDownload: true }),
        logger: SILENT_LOGGER,
      });

      await expect(provider.startWorkspace(WS_REF, new Path(WS_PATH))).rejects.toThrow(
        "No opencode binary"
      );
      expect(serverManager.startServer).not.toHaveBeenCalled();
    });

    it("passes initialPrompt to startServer options", async () => {
      provider.initialize(null);

      const initialPrompt = { prompt: "build feature X", agentName: "coder" };
      // startServer will trigger the callback
      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, undefined);
        return 8080;
      });

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), { initialPrompt });

      expect(serverManager.startServer).toHaveBeenCalledWith(WS_REF, new Path(WS_PATH), {
        initialPrompt,
        binary: BINARY,
      });
    });

    it("reports the prompt delivered once the server has accepted it", async () => {
      provider.initialize(null);
      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, { prompt: "build feature X" });
        return 8080;
      });
      const onInitialPromptDelivered = vi.fn(() => {
        expect(getLatestMockProvider().sendPromptAsync).toHaveBeenCalled();
      });

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), {
        initialPrompt: { prompt: "build feature X" },
        onInitialPromptDelivered,
      });

      expect(onInitialPromptDelivered).toHaveBeenCalledOnce();
    });

    it("does not report the prompt delivered when the queue is refused", async () => {
      // The regression: a refused or failed queue used to fire
      // onInitialPromptDelivered anyway, clearing the pending-prompt metadata
      // so the prompt was never delivered — on any later open either.
      provider.initialize(null);
      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, { prompt: "build feature X" });
        return 8080;
      });
      setNextInstanceOverrides({
        sendPromptAsync: vi.fn().mockResolvedValue({
          ok: false,
          error: { message: "send failed" },
        }),
      });
      const onInitialPromptDelivered = vi.fn();

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), {
        initialPrompt: { prompt: "build feature X" },
        onInitialPromptDelivered,
      });

      expect(onInitialPromptDelivered).not.toHaveBeenCalled();
    });

    it("does not count an acceptance left over from a start that never finished", async () => {
      provider.initialize(null);
      // A server start whose startWorkspace never reached afterProviderReady
      // (e.g. startServer threw after the callback) leaves an acceptance.
      serverManager._triggerStarted(WS_REF, 8080, { prompt: "build feature X" });
      await vi.waitFor(() => expect(getLatestMockProvider().sendPromptAsync).toHaveBeenCalled());
      serverManager._triggerStopped(WS_REF, false);

      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, undefined);
        return 8080;
      });
      const onInitialPromptDelivered = vi.fn();

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), { onInitialPromptDelivered });

      expect(onInitialPromptDelivered).not.toHaveBeenCalled();
    });

    it("does not report the prompt delivered when session creation fails", async () => {
      provider.initialize(null);
      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, { prompt: "build feature X" });
        return 8080;
      });
      setNextInstanceOverrides({
        getSession: vi.fn().mockReturnValue(null),
        createSession: vi.fn().mockResolvedValue({
          ok: false,
          error: { message: "session creation failed" },
        }),
      });
      const onInitialPromptDelivered = vi.fn();

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), {
        initialPrompt: { prompt: "build feature X" },
        onInitialPromptDelivered,
      });

      expect(onInitialPromptDelivered).not.toHaveBeenCalled();
    });

    it("calls startServer without a prompt when no initialPrompt", async () => {
      provider.initialize(null);

      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, undefined);
        return 8080;
      });

      await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(serverManager.startServer).toHaveBeenCalledWith(WS_REF, new Path(WS_PATH), {
        binary: BINARY,
      });
    });

    it("passes the workspace environment to the server", async () => {
      provider.initialize(null);

      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, undefined);
        return 8080;
      });

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), {
        env: { DATABASE_URL: "postgres://x" },
      });

      expect(serverManager.startServer).toHaveBeenCalledWith(WS_REF, new Path(WS_PATH), {
        env: { DATABASE_URL: "postgres://x" },
        binary: BINARY,
      });
    });

    it("returns environment variables from provider", async () => {
      provider.initialize(null);

      vi.mocked(serverManager.startServer).mockImplementation(async () => {
        serverManager._triggerStarted(WS_REF, 8080, undefined);
        return 8080;
      });

      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(result.envVars).toEqual({
        _CH_OPENCODE_PORT: "8080",
        _CH_OPENCODE_BIN: "/bundles/opencode/1.0.223/opencode",
      });
    });

    it("returns only the binary path when no provider available", async () => {
      provider.initialize(null);

      // startServer does not trigger callback
      vi.mocked(serverManager.startServer).mockResolvedValue(8080);

      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(result.envVars).toEqual({ _CH_OPENCODE_BIN: "/bundles/opencode/1.0.223/opencode" });
    });
  });

  // ---------------------------------------------------------------------------
  // stopWorkspace / restartWorkspace
  // ---------------------------------------------------------------------------

  describe("stopWorkspace", () => {
    it("delegates to serverManager.stopServer", async () => {
      const result = await provider.stopWorkspace(WS_REF);
      expect(serverManager.stopServer).toHaveBeenCalledWith(WS_REF);
      expect(result).toEqual({ success: true });
    });
  });

  describe("restartWorkspace", () => {
    it("delegates to serverManager.restartServer", async () => {
      const result = await provider.restartWorkspace(WS_REF);
      expect(serverManager.restartServer).toHaveBeenCalledWith(WS_REF);
      expect(result).toEqual({ success: true, port: 8080 });
    });
  });

  // ---------------------------------------------------------------------------
  // Server stopped handling
  // ---------------------------------------------------------------------------

  describe("server stopped", () => {
    it("disconnects provider on restart stop", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);

      serverManager._triggerStopped(WS_REF, true);

      expect(mockProv.disconnect).toHaveBeenCalledOnce();
      expect(mockProv.dispose).not.toHaveBeenCalled();
    });

    it("removes and disposes provider on full stop", async () => {
      const mockProv = await initializeAndStart(provider, serverManager);

      serverManager._triggerStopped(WS_REF, false);

      expect(mockProv.dispose).toHaveBeenCalledOnce();
    });

    it("emits none status on full stop", async () => {
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_path, status) => {
        statusChanges.push(status);
      });

      await initializeAndStart(provider, serverManager);
      serverManager._triggerStopped(WS_REF, false);

      const lastStatus = statusChanges[statusChanges.length - 1];
      expect(lastStatus).toMatchObject({ status: "none", counts: { idle: 0, busy: 0 } });
    });
  });

  // ---------------------------------------------------------------------------
  // getStatus / getSession
  // ---------------------------------------------------------------------------

  describe("getStatus", () => {
    it("returns none for unknown workspace", () => {
      const status = provider.getStatus(WS_REF);
      expect(status).toMatchObject({ status: "none", counts: { idle: 0, busy: 0 } });
    });
  });

  describe("getSession", () => {
    it("returns session info from provider", async () => {
      await initializeAndStart(provider, serverManager);

      const session = provider.getSession(WS_REF);
      expect(session).toEqual({ port: 8080, sessionId: "s1" });
    });

    it("returns null for unknown workspace", () => {
      const session = provider.getSession(WS_REF);
      expect(session).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // onStatusChange
  // ---------------------------------------------------------------------------

  describe("onStatusChange", () => {
    it("returns unsubscribe function that stops notifications", async () => {
      const changes: AggregatedAgentStatus[] = [];
      const unsubscribe = provider.onStatusChange((_path, status) => {
        changes.push(status);
      });

      await initializeAndStart(provider, serverManager);
      const countAfterInit = changes.length;

      unsubscribe();

      // Fire a status change after unsubscribe
      getCapturedStatusCallback()!("busy");
      expect(changes.length).toBe(countAfterInit);
    });
  });

  // ---------------------------------------------------------------------------
  // markActive / tuiAttachedWorkspaces
  // ---------------------------------------------------------------------------

  describe("markActive", () => {
    it("calls markActive on provider when markActiveHandler fires", async () => {
      provider.initialize(null);

      // Capture the handler passed to setMarkActiveHandler
      const markActiveHandler = vi.mocked(serverManager.setMarkActiveHandler).mock.calls[0]![0];

      await initializeAndStart(provider, serverManager);

      markActiveHandler(WS_REF);
      expect(getLatestMockProvider().markActive).toHaveBeenCalled();
    });

    it("marks provider active if workspace was already attached before provider creation", async () => {
      provider.initialize(null);

      // Mark active before provider exists
      const markActiveHandler = vi.mocked(serverManager.setMarkActiveHandler).mock.calls[0]![0];
      markActiveHandler(WS_REF);

      // Now create the provider - should be marked active immediately in addProvider
      serverManager._triggerStarted(WS_REF, 8080, undefined);
      await vi.waitFor(() => {
        expect(getLatestMockProvider().onStatusChange).toHaveBeenCalled();
      });

      expect(getLatestMockProvider().markActive).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // clearWorkspaceTracking
  // ---------------------------------------------------------------------------

  describe("clearWorkspaceTracking", () => {
    it("removes workspace from tuiAttachedWorkspaces", async () => {
      provider.initialize(null);

      // Mark active
      const markActiveHandler = vi.mocked(serverManager.setMarkActiveHandler).mock.calls[0]![0];
      markActiveHandler(WS_REF);

      // Clear tracking
      provider.clearWorkspaceTracking(WS_REF);

      // Now create a provider - should NOT be marked active
      serverManager._triggerStarted(WS_REF, 8080, undefined);
      await vi.waitFor(() => {
        expect(getLatestMockProvider().onStatusChange).toHaveBeenCalled();
      });

      expect(getLatestMockProvider().markActive).not.toHaveBeenCalled();
    });

    it("does not affect other workspace tracking", async () => {
      provider.initialize(null);

      const markActiveHandler = vi.mocked(serverManager.setMarkActiveHandler).mock.calls[0]![0];
      markActiveHandler(WS_REF);
      markActiveHandler(WS_REF_B);

      // Clear only WS_REF
      provider.clearWorkspaceTracking(WS_REF);

      // Start WS_REF_B - should still be marked active
      serverManager._triggerStarted(WS_REF_B, 8081, undefined);
      await vi.waitFor(() => {
        expect(getLatestMockProvider().onStatusChange).toHaveBeenCalled();
      });

      expect(getLatestMockProvider().markActive).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // dispose
  // ---------------------------------------------------------------------------

  describe("dispose", () => {
    it("disposes all providers and server manager", async () => {
      await initializeAndStart(provider, serverManager);
      const mockProv = getLatestMockProvider();

      await provider.dispose();

      expect(mockProv.dispose).toHaveBeenCalledOnce();
      expect(serverManager.dispose).toHaveBeenCalledOnce();
    });

    it("clears all internal state", async () => {
      await initializeAndStart(provider, serverManager);

      await provider.dispose();

      // After dispose, getStatus returns none
      const status = provider.getStatus(WS_REF);
      expect(status).toMatchObject({ status: "none", counts: { idle: 0, busy: 0 } });

      // After dispose, getSession returns null
      const session = provider.getSession(WS_REF);
      expect(session).toBeNull();
    });

    it("allows re-initialization after dispose", async () => {
      await initializeAndStart(provider, serverManager);
      await provider.dispose();

      // Re-initialize should wire callbacks again
      provider.initialize(null);
      expect(serverManager.onServerStarted).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Multiple workspaces
  // ---------------------------------------------------------------------------

  describe("multiple workspaces", () => {
    it("tracks status independently per workspace", async () => {
      provider.initialize(null);

      // Start workspace A
      serverManager._triggerStarted(WS_REF, 8080, undefined);
      await vi.waitFor(() => {
        expect(getLatestMockProvider().onStatusChange).toHaveBeenCalled();
      });
      const provA = getLatestMockProvider();
      // Capture A's status callback (set during addProvider's provider.onStatusChange call)
      const callbackA = getCapturedStatusCallback()!;
      expect(callbackA).not.toBeNull();

      // Start workspace B
      serverManager._triggerStarted(WS_REF_B, 8081, undefined);
      await vi.waitFor(() => {
        // Wait for B's onStatusChange (different instance than A)
        expect(getLatestMockProvider()).not.toBe(provA);
        expect(getLatestMockProvider().onStatusChange).toHaveBeenCalled();
      });

      // Change A to busy via the captured callback
      callbackA("busy");

      const statusA = provider.getStatus(WS_REF);
      const statusB = provider.getStatus(WS_REF_B);

      expect(statusA.status).toBe("busy");
      expect(statusB.status).toBe("none"); // B has default getEffectiveCounts: {idle:0, busy:0}
    });
  });
});
