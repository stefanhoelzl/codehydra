// @vitest-environment node
/**
 * Integration tests for createClaudeModuleProvider.
 *
 * Tests the AgentModuleProvider implementation for Claude Code:
 * - Server callback wiring and MCP config initialization
 * - Provider lifecycle (create, connect, reconnect, dispose)
 * - Status tracking and deduplication
 * - Per-workspace operations (start, stop, restart)
 * - Query methods (getStatus, getSession)
 * - Cleanup and disposal
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createClaudeModuleProvider } from "./module-provider";
import type { ClaudeCodeServerManager } from "./server-manager";
import type { AgentProvider, StatusCallback } from "../types";
import type { AggregatedAgentStatus } from "../../../shared/ipc";
import { Path } from "../../../utils/path/path";
import { SILENT_LOGGER } from "../../../boundaries/platform/logging";
import {
  createFakeBinaryResolver,
  createMockServerManager as createServerManagerBase,
  type FakeBinaryResolver,
} from "../module-provider.test-utils";
import type { ResolvedAgentBinary } from "../binary-resolver";
import {
  createMockProcessRunner,
  type MockProcessRunner,
} from "../../../boundaries/platform/process.state-mock";
import { testPath } from "../../../shared/test-fixtures";
import { workspaceRefSchema, type WorkspaceRef } from "../../../intents/contract";

// =============================================================================
// Mock ClaudeCodeProvider via vi.mock
// =============================================================================

/** Captured status callback from the latest mock provider's onStatusChange. */
let capturedStatusCallback: StatusCallback | null = null;

/** Captured title callback from the latest mock provider's onTitleChange. */
let capturedTitleCallback: ((title: string) => void) | null = null;

/** Reference to the latest mock provider instance for assertions. */
let latestMockProvider: AgentProvider;

vi.mock("./provider", () => ({
  ClaudeCodeProvider: class MockClaudeCodeProvider {
    connect = vi.fn().mockResolvedValue(undefined);
    disconnect = vi.fn();
    reconnect = vi.fn().mockResolvedValue(undefined);
    dispose = vi.fn();
    onStatusChange = vi.fn((cb: StatusCallback) => {
      capturedStatusCallback = cb;
      return vi.fn();
    });
    onTitleChange = vi.fn((cb: (title: string) => void) => {
      capturedTitleCallback = cb;
      return vi.fn();
    });
    getSession = vi.fn().mockReturnValue({ port: 8080, sessionId: "s1" });
    getEnvironmentVariables = vi.fn().mockReturnValue({ CLAUDE_PORT: "8080" });
    sendMessage = vi.fn().mockResolvedValue(undefined);
    constructor() {
      capturedStatusCallback = null;
      capturedTitleCallback = null;
      latestMockProvider = this as unknown as AgentProvider;
    }
  },
}));

// =============================================================================
// Mock factories
// =============================================================================

function createMockServerManager(): ClaudeCodeServerManager {
  return createServerManagerBase({
    setInitialPrompt: vi.fn().mockResolvedValue(undefined),
    setNoSessionMarker: vi.fn().mockResolvedValue(undefined),
    trackPermissionMode: vi.fn().mockResolvedValue(undefined),
  }) as unknown as ClaudeCodeServerManager;
}

const WS_PATH = testPath("/workspace/feature-a").toNative();
const WS_REF = workspaceRefSchema.parse("ch::local::git::/test::ws");
const WS_REF_B = workspaceRefSchema.parse("ch::local::git::/test::ws-b");

// =============================================================================
// Tests
// =============================================================================

describe("createClaudeModuleProvider", () => {
  let mockServerManager: ClaudeCodeServerManager;
  let binary: FakeBinaryResolver;
  let processRunner: MockProcessRunner;
  let stopBgShellsOnLowMemory: boolean;

  const SYSTEM_CLAUDE: ResolvedAgentBinary = {
    path: "/usr/local/bin/claude",
    source: "system",
    version: null,
  };
  const DOWNLOADED_CLAUDE: ResolvedAgentBinary = {
    path: "/bundles/claude/2.1.274/claude",
    source: "download",
    version: "2.1.274",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    capturedStatusCallback = null;
    mockServerManager = createMockServerManager();
    binary = createFakeBinaryResolver({ binary: SYSTEM_CLAUDE });
    stopBgShellsOnLowMemory = true;
  });

  function createProvider(
    helpStdout = '--permission-mode <mode>  mode (choices: "plan", "acceptEdits")'
  ) {
    processRunner = createMockProcessRunner({ defaultResult: { stdout: helpStdout } });
    return createClaudeModuleProvider({
      serverManager: mockServerManager,
      binary,
      platform: "linux",
      logger: SILENT_LOGGER,
      processRunner,
      stopBgShellsOnLowMemory: { get: () => stopBgShellsOnLowMemory },
    });
  }

  /** A provider initialized with an MCP config, as at app start. */
  function createInitializedProvider() {
    const provider = createProvider();
    provider.initialize({
      nodePath: testPath("/ide/node").toNative(),
      cliPath: testPath("/data/bin/ch.cjs").toNative(),
      port: 9999,
      token: "test-token",
    });
    return provider;
  }

  /** The callback the provider registered with the server manager's onServerStarted. */
  function serverStartedCallback(): (workspaceRef: WorkspaceRef, port: number) => void {
    return (mockServerManager.onServerStarted as ReturnType<typeof vi.fn>).mock.calls[0]![0] as (
      workspaceRef: WorkspaceRef,
      port: number
    ) => void;
  }

  /** The callback the provider registered with the server manager's onServerStopped. */
  function serverStoppedCallback(): (workspaceRef: WorkspaceRef, isRestart: boolean) => void {
    return (mockServerManager.onServerStopped as ReturnType<typeof vi.fn>).mock.calls[0]![0] as (
      workspaceRef: WorkspaceRef,
      isRestart: boolean
    ) => void;
  }

  /** Make startServer report WS_REF's server started on 8080, as the real manager does. */
  function startServerFiresStarted(): void {
    (mockServerManager.startServer as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await serverStartedCallback()(WS_REF, 8080);
      return 8080;
    });
  }

  // ---------------------------------------------------------------------------
  // Identity constants
  // ---------------------------------------------------------------------------

  describe("identity", () => {
    it("returns correct type, configKey, displayName, icon, and serverName", () => {
      const provider = createProvider();

      expect(provider.type).toBe("claude");
      expect(provider.configKey).toBe("version.claude");
      expect(provider.displayName).toBe("Claude Code");
      expect(provider.icon).toBe("sparkle");
      expect(provider.serverName).toBe("Claude Code hook");
    });

    it("returns expected scripts list", () => {
      const provider = createProvider();

      expect(provider.scripts).toEqual(["claude-code-hook-handler.cjs", "ch-bg", "ch-bg.cmd"]);
    });
  });

  // ---------------------------------------------------------------------------
  // Binary delegation
  // ---------------------------------------------------------------------------

  describe("launch options", () => {
    it("parses permission modes from `claude --help`", async () => {
      const provider = createProvider();

      expect(await provider.getLaunchOptions?.()).toEqual({
        permissionModes: ["plan", "acceptEdits"],
      });
    });

    it("parses a multi-line choices list", async () => {
      const help = [
        "  --permission-mode <mode>  Permission mode to use",
        '                            (choices: "acceptEdits", "auto",',
        '                            "bypassPermissions", "default", "plan")',
      ].join("\n");
      const provider = createProvider(help);

      expect(await provider.getLaunchOptions?.()).toEqual({
        permissionModes: ["acceptEdits", "auto", "bypassPermissions", "default", "plan"],
      });
    });

    it("reports no modes when the help output has no choices list", async () => {
      const provider = createProvider("usage: claude [options]");

      expect(await provider.getLaunchOptions?.()).toEqual({ permissionModes: [] });
    });

    it("asks the binary workspaces run, not whatever is on PATH", async () => {
      binary = createFakeBinaryResolver({ binary: DOWNLOADED_CLAUDE });
      const provider = createProvider();

      await provider.getLaunchOptions?.();

      expect(processRunner).toHaveSpawned([
        { command: "/bundles/claude/2.1.274/claude", args: ["--help"] },
      ]);
    });

    it("offers only the default mode until the binary is known, then detects", async () => {
      binary = createFakeBinaryResolver({ needsDownload: true });
      const provider = createProvider();

      expect(await provider.getLaunchOptions?.()).toEqual({ permissionModes: [] });
      await provider.downloadBinary();
      expect(await provider.getLaunchOptions?.()).toEqual({
        permissionModes: ["plan", "acceptEdits"],
      });
    });
  });

  describe("binary management", () => {
    it("binaryType is claude", () => {
      const provider = createProvider();

      expect(provider.binaryType).toBe("claude");
    });

    it("preflight reports no download when the binary is resolved", async () => {
      const provider = createProvider();
      const result = await provider.preflight();

      expect(result).toEqual({ success: true, needsDownload: false });
    });

    it("preflight reports a download when nothing is installed, and downloadBinary fetches it", async () => {
      binary = createFakeBinaryResolver({ binary: DOWNLOADED_CLAUDE, needsDownload: true });
      const provider = createProvider();

      expect(await provider.preflight()).toEqual({ success: true, needsDownload: true });
      await provider.downloadBinary();

      expect(binary.downloads).toBe(1);
      expect(await provider.preflight()).toEqual({ success: true, needsDownload: false });
    });

    it("reports the version directories in use for cleanup", () => {
      binary = createFakeBinaryResolver({ binary: DOWNLOADED_CLAUDE });
      const provider = createProvider();

      expect(provider.bundleVersionsInUse()).toEqual(["2.1.274"]);
    });
  });

  // ---------------------------------------------------------------------------
  // Initialize
  // ---------------------------------------------------------------------------

  describe("initialize", () => {
    it("wires server callbacks and sets MCP config", () => {
      createInitializedProvider();

      expect(mockServerManager.onServerStarted).toHaveBeenCalled();
      expect(mockServerManager.onServerStopped).toHaveBeenCalled();
      expect(mockServerManager.setMcpConfig).toHaveBeenCalledWith({
        nodePath: testPath("/ide/node").toNative(),
        cliPath: testPath("/data/bin/ch.cjs").toNative(),
        port: 9999,
        token: "test-token",
      });
    });

    it("does not set MCP config when null", () => {
      const provider = createProvider();

      provider.initialize(null);

      expect(mockServerManager.onServerStarted).toHaveBeenCalled();
      expect(mockServerManager.onServerStopped).toHaveBeenCalled();
      expect(mockServerManager.setMcpConfig).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Server started -> provider creation
  // ---------------------------------------------------------------------------

  describe("server started callback", () => {
    it("creates provider on server started, connects it, and emits initial status", async () => {
      const provider = createInitializedProvider();

      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));

      // Get the captured onServerStarted callback
      const onStartedCb = serverStartedCallback();

      // Simulate server started
      await onStartedCb(WS_REF, 8080);

      // Provider should have been created and connected
      expect(latestMockProvider.connect).toHaveBeenCalledWith(8080);

      // Initial status should be emitted (none, since addProvider calls handleStatusUpdate with "none")
      expect(statusChanges).toHaveLength(1);
      expect(statusChanges[0]).toMatchObject({ status: "none", counts: { idle: 0, busy: 0 } });
    });

    it("forwards the provider's session titles with the workspace's ref", async () => {
      const provider = createInitializedProvider();
      const titles: Array<{ ref: string; title: string }> = [];
      provider.onTitleChange((ref, title) => titles.push({ ref, title }));

      await serverStartedCallback()(WS_REF, 8080);
      capturedTitleCallback!("Session title query");

      expect(titles).toEqual([{ ref: WS_REF, title: "Session title query" }]);
    });

    it("reconnects existing provider on restart (server started again)", async () => {
      createInitializedProvider();

      const onStartedCb = serverStartedCallback();

      // First start: creates provider
      await onStartedCb(WS_REF, 8080);
      const firstProvider = latestMockProvider;

      // Second start (restart): should reconnect existing provider, not create new
      await onStartedCb(WS_REF, 8080);

      expect(firstProvider.reconnect).toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Server stopped callback
  // ---------------------------------------------------------------------------

  describe("server stopped callback", () => {
    it("disconnects provider on restart (isRestart=true)", async () => {
      createInitializedProvider();

      const onStartedCb = serverStartedCallback();
      const onStoppedCb = serverStoppedCallback();

      // Create a provider
      await onStartedCb(WS_REF, 8080);
      const createdProvider = latestMockProvider;

      // Stop with restart flag
      onStoppedCb(WS_REF, true);

      expect(createdProvider.disconnect).toHaveBeenCalled();
      // Provider should still exist (not disposed) for reconnection
      expect(createdProvider.dispose).not.toHaveBeenCalled();
    });

    it("removes provider on full stop (isRestart=false)", async () => {
      const provider = createInitializedProvider();

      const statusChanges: Array<{ path: WorkspaceRef; status: AggregatedAgentStatus }> = [];
      provider.onStatusChange((wp, status) => statusChanges.push({ path: wp, status }));

      const onStartedCb = serverStartedCallback();
      const onStoppedCb = serverStoppedCallback();

      // Create a provider
      await onStartedCb(WS_REF, 8080);
      const createdProvider = latestMockProvider;
      statusChanges.length = 0; // Reset after initial status

      // Full stop
      onStoppedCb(WS_REF, false);

      expect(createdProvider.dispose).toHaveBeenCalled();

      // Should emit "none" status after removal
      expect(statusChanges).toHaveLength(1);
      expect(statusChanges[0]!.status).toMatchObject({
        status: "none",
        counts: { idle: 0, busy: 0 },
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Status tracking and deduplication
  // ---------------------------------------------------------------------------

  describe("status tracking", () => {
    it("forwards status changes from provider to registered callbacks", async () => {
      const provider = createInitializedProvider();

      const statusChanges: Array<{ path: WorkspaceRef; status: AggregatedAgentStatus }> = [];
      provider.onStatusChange((wp, status) => statusChanges.push({ path: wp, status }));

      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);
      statusChanges.length = 0; // Reset after initial "none"

      // Simulate provider status change to "busy"
      expect(capturedStatusCallback).not.toBeNull();
      capturedStatusCallback!("busy");

      expect(statusChanges).toHaveLength(1);
      expect(statusChanges[0]).toMatchObject({
        path: WS_REF,
        status: { status: "busy", counts: { idle: 0, busy: 1 } },
      });
    });

    it("forwards how many agents work, and reports busy again only when that changes", async () => {
      const provider = createInitializedProvider();
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));
      await serverStartedCallback()(WS_REF, 8080);
      statusChanges.length = 0;

      capturedStatusCallback!("busy", 1);
      capturedStatusCallback!("busy", 22);
      capturedStatusCallback!("busy", 22);
      capturedStatusCallback!("idle");

      expect(statusChanges).toMatchObject([
        { status: "busy", counts: { busy: 1 }, workingAgents: 1 },
        { status: "busy", counts: { busy: 1 }, workingAgents: 22 },
        { status: "idle" },
      ]);
      // Still the same spell of work, whatever the number.
      expect(statusChanges[1]!.changedAt).toBe(statusChanges[0]!.changedAt);
    });

    it("deduplicates status changes - same status not emitted twice", async () => {
      const provider = createInitializedProvider();

      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));

      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);
      statusChanges.length = 0; // Reset after initial "none"

      // Emit "idle" twice
      capturedStatusCallback!("idle");
      capturedStatusCallback!("idle");

      // Only one change should be emitted
      expect(statusChanges).toHaveLength(1);
      expect(statusChanges[0]).toMatchObject({ status: "idle", counts: { idle: 1, busy: 0 } });
    });

    it("emits when status changes from idle to busy", async () => {
      const provider = createInitializedProvider();

      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));

      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);
      statusChanges.length = 0;

      capturedStatusCallback!("idle");
      capturedStatusCallback!("busy");

      expect(statusChanges).toHaveLength(2);
      expect(statusChanges[0]!.status).toBe("idle");
      expect(statusChanges[1]!.status).toBe("busy");
    });

    it("unsubscribe removes the callback", async () => {
      const provider = createInitializedProvider();

      const statusChanges: AggregatedAgentStatus[] = [];
      const unsubscribe = provider.onStatusChange((_wp, status) => statusChanges.push(status));

      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);
      statusChanges.length = 0;

      unsubscribe();
      capturedStatusCallback!("busy");

      expect(statusChanges).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Open-modal overlay
  // ---------------------------------------------------------------------------

  describe("modal overlay", () => {
    const IDLE = { status: "idle", counts: { idle: 1, busy: 0 } };
    const BUSY = { status: "busy", counts: { idle: 0, busy: 1 } };
    const NONE = { status: "none", counts: { idle: 0, busy: 0 } };

    async function startedProvider() {
      const provider = createInitializedProvider();
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));
      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);
      statusChanges.length = 0;
      return { provider, statusChanges };
    }

    it("parks a busy workspace on idle until the modal closes", async () => {
      const { provider, statusChanges } = await startedProvider();
      capturedStatusCallback!("busy");

      provider.setModalOpen(WS_REF, "editor", true);
      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);

      provider.setModalOpen(WS_REF, "editor", false);
      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
      expect(statusChanges).toMatchObject([BUSY, IDLE, BUSY]);
    });

    it("records agent changes while parked without reporting them", async () => {
      const { provider, statusChanges } = await startedProvider();
      capturedStatusCallback!("busy");
      provider.setModalOpen(WS_REF, "editor", true);
      statusChanges.length = 0;

      capturedStatusCallback!("idle");
      capturedStatusCallback!("busy");
      expect(statusChanges).toMatchObject([]);

      provider.setModalOpen(WS_REF, "editor", false);
      expect(statusChanges).toMatchObject([BUSY]);
    });

    it("parks a workspace with no agent session, and returns it to none", async () => {
      const provider = createProvider();
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));

      provider.setModalOpen(WS_REF, "editor", true);
      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);

      provider.setModalOpen(WS_REF, "editor", false);
      expect(provider.getStatus(WS_REF)).toMatchObject(NONE);
      expect(statusChanges).toMatchObject([IDLE, NONE]);
    });

    it("re-reports on every edge, even when the status did not change", async () => {
      const { provider, statusChanges } = await startedProvider();
      capturedStatusCallback!("idle");
      statusChanges.length = 0;

      provider.setModalOpen(WS_REF, "editor", true);
      provider.setModalOpen(WS_REF, "editor", false);

      // An agent.status.set nudge bypasses the core, so the last report here is
      // not necessarily what the UI shows — each edge corrects it.
      expect(statusChanges).toMatchObject([IDLE, IDLE]);
    });

    it("stays parked when the provider is removed mid-modal", async () => {
      const { provider, statusChanges } = await startedProvider();
      capturedStatusCallback!("busy");
      provider.setModalOpen(WS_REF, "editor", true);
      statusChanges.length = 0;

      const onStoppedCb = serverStoppedCallback();
      onStoppedCb(WS_REF, false);

      expect(statusChanges).toMatchObject([IDLE]);
    });

    it("clearWorkspaceTracking drops the park", async () => {
      const { provider } = await startedProvider();
      capturedStatusCallback!("busy");
      provider.setModalOpen(WS_REF, "editor", true);

      provider.clearWorkspaceTracking(WS_REF);

      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
    });

    it("stays parked until every source has closed", async () => {
      const { provider, statusChanges } = await startedProvider();
      capturedStatusCallback!("busy");

      provider.setModalOpen(WS_REF, "editor", true);
      provider.setModalOpen(WS_REF, "sidebar", true);
      provider.setModalOpen(WS_REF, "editor", false);
      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);

      provider.setModalOpen(WS_REF, "sidebar", false);
      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
      expect(statusChanges).toMatchObject([BUSY, IDLE, IDLE, IDLE, BUSY]);
    });

    it("parks only the workspace showing the modal", async () => {
      const { provider } = await startedProvider();
      capturedStatusCallback!("busy");

      provider.setModalOpen(WS_REF_B, "editor", true);

      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
      expect(provider.getStatus(WS_REF_B)).toMatchObject(IDLE);
    });
  });

  // ---------------------------------------------------------------------------
  // Expected-message overlay
  // ---------------------------------------------------------------------------

  describe("expected message", () => {
    const IDLE = { status: "idle", counts: { idle: 1, busy: 0 } };
    const BUSY = { status: "busy", counts: { idle: 0, busy: 1 } };
    const NONE = { status: "none", counts: { idle: 0, busy: 0 } };
    const message = { text: "CI on #12 passed", from: "CodeHydra · wakeup" };

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A hibernated workspace being woken for a message: expected before its server starts. */
    async function wokenForMessage() {
      const provider = createInitializedProvider();
      const statusChanges: AggregatedAgentStatus[] = [];
      provider.onStatusChange((_wp, status) => statusChanges.push(status));
      provider.expectMessage(WS_REF, true);
      await serverStartedCallback()(WS_REF, 8080);
      return { provider, statusChanges };
    }

    it("reads busy from the agent's start until its turn on the message ends", async () => {
      const { provider, statusChanges } = await wokenForMessage();
      expect(provider.getStatus(WS_REF)).toMatchObject(NONE);

      capturedStatusCallback!("idle"); // the agent is up (WrapperStart, SessionStart)
      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);

      await provider.sendMessage(WS_REF, message, { waitMs: 90_000 });
      capturedStatusCallback!("busy"); // its turn on the message
      capturedStatusCallback!("idle"); // done

      expect(statusChanges).toMatchObject([NONE, NONE, BUSY, BUSY, IDLE]);
    });

    it("keeps reading busy while the turn has not started yet", async () => {
      const { provider } = await wokenForMessage();
      capturedStatusCallback!("idle");
      await provider.sendMessage(WS_REF, message, { waitMs: 90_000 });

      vi.advanceTimersByTime(29_000);

      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
    });

    it("reads idle once the message is handed over but no turn starts in 30s", async () => {
      const { provider, statusChanges } = await wokenForMessage();
      capturedStatusCallback!("idle");
      await provider.sendMessage(WS_REF, message, { waitMs: 90_000 });
      statusChanges.length = 0;

      vi.advanceTimersByTime(30_000);

      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);
      expect(statusChanges).toMatchObject([IDLE]);
    });

    it("reads idle at once when the message is not sent", async () => {
      const { provider, statusChanges } = await wokenForMessage();
      capturedStatusCallback!("idle");
      vi.mocked(latestMockProvider.sendMessage).mockRejectedValueOnce(new Error("unreachable"));
      statusChanges.length = 0;

      await expect(provider.sendMessage(WS_REF, message, { waitMs: 90_000 })).rejects.toThrow(
        "unreachable"
      );

      expect(statusChanges).toMatchObject([IDLE]);
    });

    it("reads idle when the agent is up but does not take the message for a minute", async () => {
      // Claude waits on its folder trust dialog: the terminal is open, no session.
      const { provider } = await wokenForMessage();
      capturedStatusCallback!("idle");

      vi.advanceTimersByTime(59_000);
      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
      vi.advanceTimersByTime(1_000);
      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);
    });

    it("does not count the minute before the agent is up", async () => {
      const { provider } = await wokenForMessage();

      vi.advanceTimersByTime(80_000); // the view loads, the terminal starts
      capturedStatusCallback!("idle");

      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
    });

    it("leaves a turn that started before the hand-over to the agent", async () => {
      const { provider } = await wokenForMessage();
      capturedStatusCallback!("busy");
      await provider.sendMessage(WS_REF, message, { waitMs: 90_000 });

      capturedStatusCallback!("idle");

      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);
    });

    it("reads idle when the expectation is taken back", async () => {
      const { provider, statusChanges } = await wokenForMessage();
      capturedStatusCallback!("idle");
      statusChanges.length = 0;

      provider.expectMessage(WS_REF, false);

      expect(statusChanges).toMatchObject([IDLE]);
    });

    it("turns an agent that is already up busy right away", async () => {
      const provider = createInitializedProvider();
      await serverStartedCallback()(WS_REF, 8080);
      capturedStatusCallback!("idle");

      provider.expectMessage(WS_REF, true);

      expect(provider.getStatus(WS_REF)).toMatchObject(BUSY);
    });

    it("yields to an open modal", async () => {
      const { provider } = await wokenForMessage();
      capturedStatusCallback!("idle");

      provider.setModalOpen(WS_REF, "editor", true);

      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);
    });

    it("clearWorkspaceTracking drops it", async () => {
      const { provider } = await wokenForMessage();
      capturedStatusCallback!("idle");

      provider.clearWorkspaceTracking(WS_REF);

      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);
    });

    it("leaves a send nobody expected alone", async () => {
      const provider = createInitializedProvider();
      await serverStartedCallback()(WS_REF, 8080);
      capturedStatusCallback!("idle");

      await provider.sendMessage(WS_REF, message, { waitMs: 0 });

      expect(provider.getStatus(WS_REF)).toMatchObject(IDLE);
    });
  });

  // ---------------------------------------------------------------------------
  // Query methods
  // ---------------------------------------------------------------------------

  describe("getStatus", () => {
    it("returns none for unknown workspace", () => {
      const provider = createProvider();
      const status = provider.getStatus(WS_REF);

      expect(status).toMatchObject({ status: "none", counts: { idle: 0, busy: 0 } });
    });

    it("returns cached status after provider emits", async () => {
      const provider = createInitializedProvider();

      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);

      capturedStatusCallback!("busy");

      expect(provider.getStatus(WS_REF)).toMatchObject({
        status: "busy",
        counts: { idle: 0, busy: 1 },
      });
    });
  });

  describe("changedAt", () => {
    const at = (minute: number): string =>
      new Date(Date.UTC(2026, 10, 5, 10, minute)).toISOString();

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(at(0)));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function startedProvider() {
      const provider = createInitializedProvider();
      const changes: Array<string | undefined> = [];
      provider.onStatusChange((_wp, status) => changes.push(status.changedAt));
      await serverStartedCallback()(WS_REF, 8080);
      return { provider, changes };
    }

    it("stamps the first status, then each move between none, idle and working", async () => {
      const { provider, changes } = await startedProvider();
      expect(provider.getStatus(WS_REF).changedAt).toBe(at(0));

      vi.setSystemTime(new Date(at(1)));
      capturedStatusCallback!("busy");
      vi.setSystemTime(new Date(at(7)));
      expect(provider.getStatus(WS_REF).changedAt).toBe(at(1));

      capturedStatusCallback!("idle");
      expect(provider.getStatus(WS_REF).changedAt).toBe(at(7));
      expect(changes).toEqual([at(0), at(1), at(7)]);
    });

    it("restarts the busy time when a modal parks the workspace on idle", async () => {
      const { provider } = await startedProvider();
      vi.setSystemTime(new Date(at(1)));
      capturedStatusCallback!("busy");

      vi.setSystemTime(new Date(at(2)));
      provider.setModalOpen(WS_REF, "editor", true);
      expect(provider.getStatus(WS_REF).changedAt).toBe(at(2));

      vi.setSystemTime(new Date(at(3)));
      provider.setModalOpen(WS_REF, "editor", false);
      expect(provider.getStatus(WS_REF)).toMatchObject({ status: "busy", changedAt: at(3) });
    });

    it("keeps the stamp when the same state is reported again", async () => {
      const { provider } = await startedProvider();
      vi.setSystemTime(new Date(at(1)));
      capturedStatusCallback!("busy");
      vi.setSystemTime(new Date(at(4)));
      provider.setModalOpen(WS_REF, "editor", false);
      expect(provider.getStatus(WS_REF).changedAt).toBe(at(1));
    });
  });

  describe("getSession", () => {
    it("returns null for unknown workspace", () => {
      const provider = createProvider();
      const session = provider.getSession(WS_REF);

      expect(session).toBeNull();
    });

    it("delegates to provider.getSession() when provider exists", async () => {
      const provider = createInitializedProvider();

      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);

      const session = provider.getSession(WS_REF);

      expect(session).toEqual({ port: 8080, sessionId: "s1" });
    });
  });

  describe("sendMessage", () => {
    const message = { text: "hello", from: "CodeHydra · ch" };

    it("fails for a workspace with no provider", async () => {
      const provider = createProvider();

      await expect(provider.sendMessage(WS_REF, message, { waitMs: 0 })).rejects.toThrow(
        "No Claude Code agent is running in this workspace."
      );
    });

    it("delegates to the workspace's provider", async () => {
      const provider = createProvider();
      provider.initialize(null);
      const onStartedCb = serverStartedCallback();
      onStartedCb(WS_REF, 8080);

      // Sent while the provider is still being registered: it waits for it.
      await provider.sendMessage(WS_REF, message, { waitMs: 500 });

      expect(latestMockProvider.sendMessage).toHaveBeenCalledWith(message, { waitMs: 500 });
    });
  });

  // ---------------------------------------------------------------------------
  // Per-workspace operations
  // ---------------------------------------------------------------------------

  describe("startWorkspace", () => {
    it("starts server and returns environment variables", async () => {
      const provider = createInitializedProvider();

      // Make startServer trigger the onServerStarted callback
      startServerFiresStarted();

      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(mockServerManager.startServer).toHaveBeenCalledWith(WS_REF);
      expect(result.envVars).toEqual({
        CLAUDE_PORT: "8080",
        _CH_CLAUDE_BIN: "/usr/local/bin/claude",
      });
    });

    it("points the terminal at a downloaded binary and turns off its self-update", async () => {
      binary = createFakeBinaryResolver({ binary: DOWNLOADED_CLAUDE });
      const provider = createProvider();

      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(result.envVars).toMatchObject({
        _CH_CLAUDE_BIN: "/bundles/claude/2.1.274/claude",
        DISABLE_AUTOUPDATER: "1",
      });
    });

    it("leaves a system install's self-update alone", async () => {
      const provider = createProvider();

      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(result.envVars).not.toHaveProperty("DISABLE_AUTOUPDATER");
    });

    it("leaves Claude's low-memory stopping of background shells on by default", async () => {
      const provider = createProvider();

      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(result.envVars).not.toHaveProperty("CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP");
    });

    it("turns Claude's low-memory stopping off when the setting is false, read at each start", async () => {
      const provider = createProvider();
      stopBgShellsOnLowMemory = false;

      const off = await provider.startWorkspace(WS_REF, new Path(WS_PATH));
      expect(off.envVars).toMatchObject({ CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP: "1" });

      stopBgShellsOnLowMemory = true;
      const on = await provider.startWorkspace(WS_REF, new Path(WS_PATH));
      expect(on.envVars).not.toHaveProperty("CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP");
    });

    it("calls setInitialPrompt when initialPrompt option is provided", async () => {
      const provider = createInitializedProvider();

      startServerFiresStarted();

      const initialPrompt = { prompt: "Hello" };
      const onInitialPromptDelivered = vi.fn();
      await provider.startWorkspace(WS_REF, new Path(WS_PATH), {
        initialPrompt,
        onInitialPromptDelivered,
      });

      expect(mockServerManager.setInitialPrompt).toHaveBeenCalledWith(
        WS_REF,
        initialPrompt,
        onInitialPromptDelivered
      );
    });

    it("calls setNoSessionMarker when isNewWorkspace option is true", async () => {
      const provider = createInitializedProvider();

      startServerFiresStarted();

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), { isNewWorkspace: true });

      expect(mockServerManager.setNoSessionMarker).toHaveBeenCalledWith(WS_REF);
    });

    it("tracks the permission mode with the one to restore and the change callback", async () => {
      const provider = createInitializedProvider();
      const onPermissionModeChange = vi.fn();

      startServerFiresStarted();

      await provider.startWorkspace(WS_REF, new Path(WS_PATH), {
        permissionMode: "bypassPermissions",
        onPermissionModeChange,
      });

      expect(mockServerManager.trackPermissionMode).toHaveBeenCalledWith(
        WS_REF,
        "bypassPermissions",
        onPermissionModeChange
      );
    });

    it("does not call setInitialPrompt or setNoSessionMarker without options", async () => {
      const provider = createInitializedProvider();

      startServerFiresStarted();

      await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(mockServerManager.setInitialPrompt).not.toHaveBeenCalled();
      expect(mockServerManager.setNoSessionMarker).not.toHaveBeenCalled();
    });

    it("returns only the binary path when provider does not exist", async () => {
      const provider = createInitializedProvider();

      // startServer does not trigger onServerStarted callback
      const result = await provider.startWorkspace(WS_REF, new Path(WS_PATH));

      expect(result.envVars).toEqual({ _CH_CLAUDE_BIN: "/usr/local/bin/claude" });
    });
  });

  describe("stopWorkspace", () => {
    it("delegates to server manager", async () => {
      const provider = createProvider();
      const result = await provider.stopWorkspace(WS_REF);

      expect(mockServerManager.stopServer).toHaveBeenCalledWith(WS_REF);
      expect(result).toEqual({ success: true });
    });
  });

  describe("restartWorkspace", () => {
    it("delegates to server manager", async () => {
      const provider = createProvider();
      const result = await provider.restartWorkspace(WS_REF);

      expect(mockServerManager.restartServer).toHaveBeenCalledWith(WS_REF);
      expect(result).toEqual({ success: true, port: 8080 });
    });
  });

  // ---------------------------------------------------------------------------
  // Dispose
  // ---------------------------------------------------------------------------

  describe("dispose", () => {
    it("cleans up server callbacks, disposes server manager, and all providers", async () => {
      const provider = createInitializedProvider();

      // Capture cleanup functions returned by onServerStarted/onServerStopped
      const startedCleanup = (mockServerManager.onServerStarted as ReturnType<typeof vi.fn>).mock
        .results[0]!.value as ReturnType<typeof vi.fn>;
      const stoppedCleanup = (mockServerManager.onServerStopped as ReturnType<typeof vi.fn>).mock
        .results[0]!.value as ReturnType<typeof vi.fn>;

      // Create a provider
      const onStartedCb = serverStartedCallback();
      await onStartedCb(WS_REF, 8080);
      const createdProvider = latestMockProvider;

      await provider.dispose();

      // Cleanup functions should have been called
      expect(startedCleanup).toHaveBeenCalled();
      expect(stoppedCleanup).toHaveBeenCalled();

      // Server manager should be disposed
      expect(mockServerManager.dispose).toHaveBeenCalled();

      // Provider should be disposed
      expect(createdProvider.dispose).toHaveBeenCalled();
    });

    it("can be called multiple times safely", async () => {
      const provider = createInitializedProvider();

      await provider.dispose();
      await provider.dispose();

      // Server manager dispose called only once per call
      expect(mockServerManager.dispose).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Multiple workspaces
  // ---------------------------------------------------------------------------

  describe("multiple workspaces", () => {
    it("tracks status independently per workspace", async () => {
      const provider = createInitializedProvider();

      const statusChanges: Array<{ path: WorkspaceRef; status: AggregatedAgentStatus }> = [];
      provider.onStatusChange((wp, status) => statusChanges.push({ path: wp, status }));

      const onStartedCb = serverStartedCallback();

      // Start workspace A
      await onStartedCb(WS_REF, 8080);
      const callbackA = capturedStatusCallback!;

      // Start workspace B
      await onStartedCb(WS_REF_B, 8081);
      const callbackB = capturedStatusCallback!;

      statusChanges.length = 0;

      // Change A to busy
      callbackA("busy");
      // Change B to idle
      callbackB("idle");

      expect(provider.getStatus(WS_REF)).toMatchObject({
        status: "busy",
        counts: { idle: 0, busy: 1 },
      });
      expect(provider.getStatus(WS_REF_B)).toMatchObject({
        status: "idle",
        counts: { idle: 1, busy: 0 },
      });

      // Verify both emitted separately
      expect(statusChanges).toHaveLength(2);
      expect(statusChanges[0]!.path).toBe(WS_REF);
      expect(statusChanges[1]!.path).toBe(WS_REF_B);
    });
  });
});
