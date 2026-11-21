// @vitest-environment node
/**
 * Integration tests for ClaudeCodeServerManager.
 *
 * Tests the core functionality:
 * - Hook -> status mapping
 * - Multi-workspace routing
 * - Server lifecycle (start first workspace, stop last workspace)
 * - Config file generation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ClaudeCodeServerManager, configDirName } from "./server-manager";
import {
  createLocalSocketClientMock,
  type MockLocalSocketClient,
} from "../../../boundaries/platform/local-socket-client.state-mock";
import { registeredHooks } from "./types";
import { AgentUnreachableError } from "../types";
import {
  createPortManagerMock,
  type MockPortManager,
} from "../../../boundaries/platform/network.test-utils";
import { createMockPathProvider } from "../../../boundaries/platform/path-provider.test-utils";
import {
  createFileSystemMock,
  directory,
} from "../../../boundaries/platform/filesystem.state-mock";
import { SILENT_LOGGER } from "../../../boundaries/platform/logging";
import type { PathProvider } from "../../../boundaries/platform/path-provider";
import type { MockFileSystemBoundary } from "../../../boundaries/platform/filesystem.state-mock";
import type { AgentActivity } from "../types";
import type { WorkspaceRef } from "../../../intents/contract";
import { testPath, testWorkspaceRef as refOf, workspaceRefIn } from "../../../shared/test-fixtures";

/** The workspaces most tests run against. */
const FEATURE_A = refOf(testPath("/workspace/feature-a").toNative());
const FEATURE_B = refOf(testPath("/workspace/feature-b").toNative());

/**
 * Send a hook to the bridge server.
 */
async function sendHook(
  port: number,
  hookName: string,
  payload: Record<string, unknown>
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/hook/${hookName}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Connection: "close", // Close the socket with the response; no socket outlives its server
    },
    body: JSON.stringify(payload),
  });
}

/** Current status as observed through the public onStatusChange seam. */
function lastStatus(statusChanges: readonly AgentActivity[]): AgentActivity {
  return statusChanges.at(-1) ?? "none";
}

describe("ClaudeCodeServerManager integration", () => {
  let serverManager: ClaudeCodeServerManager;
  let mockSockets: MockLocalSocketClient;
  let mockPortManager: MockPortManager;
  let mockPathProvider: PathProvider;
  let mockFileSystem: MockFileSystemBoundary;

  beforeEach(() => {
    vi.clearAllMocks();

    // The manager binds the OS-assigned port its server actually listens on,
    // so tests never pin a fixed port (and never race each other for one).
    mockPortManager = createPortManagerMock();
    mockPathProvider = createMockPathProvider();
    mockFileSystem = createFileSystemMock({
      entries: {
        "/test/temp": directory(),
        "/test/temp/claude": directory(),
        "/test/temp/claude/configs": directory(),
      },
    });

    mockSockets = createLocalSocketClientMock();
    serverManager = new ClaudeCodeServerManager({
      localSocketClient: mockSockets,
      portManager: mockPortManager,
      pathProvider: mockPathProvider,
      fileSystem: mockFileSystem,
      logger: SILENT_LOGGER,
      config: {
        hookHandlerPath: testPath("/mock/hook-handler.js").toNative(),
      },
    });
  });

  afterEach(async () => {
    await serverManager.dispose();
  });

  /**
   * Record every status `workspace` reports through the public onStatusChange seam.
   * A repeated busy only tells another number of working agents, so it is left out.
   */
  function captureStatus(workspace: WorkspaceRef): AgentActivity[] {
    const statusChanges: AgentActivity[] = [];
    serverManager.onStatusChange(workspace, (status) => {
      if (status !== "busy" || statusChanges.at(-1) !== "busy") statusChanges.push(status);
    });
    return statusChanges;
  }

  /** Start `workspace`'s server, then record every status it reports. */
  async function startCapturing(
    workspace: WorkspaceRef
  ): Promise<{ port: number; statusChanges: AgentActivity[] }> {
    const port = await serverManager.startServer(workspace);
    return { port, statusChanges: captureStatus(workspace) };
  }

  describe("workspace lifecycle", () => {
    it("starts server on first workspace, returns same port for subsequent", async () => {
      const port1 = await serverManager.startServer(FEATURE_A);
      const port2 = await serverManager.startServer(FEATURE_B);

      // Both should get the same port (single server for all workspaces)
      expect(port1).toBeGreaterThan(0);
      expect(port2).toBe(port1);
    });

    it("returns existing port when starting same workspace twice", async () => {
      const port1 = await serverManager.startServer(FEATURE_A);
      const port2 = await serverManager.startServer(FEATURE_A);

      expect(port1).toBeGreaterThan(0);
      expect(port2).toBe(port1);
    });

    it("server stops only when last workspace is removed", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      await serverManager.startServer(FEATURE_B);

      // Stop first workspace - server still running, new workspaces reuse its port
      await serverManager.stopServer(FEATURE_A);
      expect(
        await serverManager.startServer(refOf(testPath("/workspace/feature-c").toNative()))
      ).toBe(port);

      // Stop remaining workspaces - the server is gone and the port stops answering
      await serverManager.stopServer(FEATURE_B);
      await serverManager.stopServer(refOf(testPath("/workspace/feature-c").toNative()));
      await expect(sendHook(port, "SessionStart", { workspaceRef: FEATURE_A })).rejects.toThrow();

      // A later start brings up a fresh, working server
      const newPort = await serverManager.startServer(
        refOf(testPath("/workspace/feature-d").toNative())
      );
      const response = await sendHook(newPort, "SessionStart", {
        workspaceRef: refOf(testPath("/workspace/feature-d").toNative()),
      });
      expect(response.status).toBe(200);
    });

    it("dispose leaves the port immediately rebindable", async () => {
      // Regression: dispose() used to resolve while the listening socket was
      // still being torn down, so the next bind raced it. Now that the manager
      // binds the socket it keeps, a fresh manager can come straight back up.
      await serverManager.startServer(FEATURE_A);
      await serverManager.dispose();

      for (let i = 0; i < 20; i++) {
        const port = await serverManager.startServer(FEATURE_A);
        expect(port).toBeGreaterThan(0);
        await serverManager.dispose();
      }
    });

    it("dispose is safe after a failed start and does not strand the server", async () => {
      // Regression: a failed listen() left `httpServer` set, so dispose() called
      // close() on a handle-less server and rejected with ERR_SERVER_NOT_RUNNING.
      const failing = new ClaudeCodeServerManager({
        localSocketClient: createLocalSocketClientMock(),
        portManager: {
          ...mockPortManager,
          listenOnFreePort: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" })
            ),
        },
        pathProvider: mockPathProvider,
        fileSystem: mockFileSystem,
        logger: SILENT_LOGGER,
        config: { hookHandlerPath: testPath("/mock/hook-handler.js").toNative() },
      });

      await expect(failing.startServer(FEATURE_A)).rejects.toThrow("EADDRINUSE");
      await expect(failing.dispose()).resolves.toBeUndefined();
    });
  });

  describe("messages", () => {
    const workspace = testPath("/workspace/feature-a").toNative();
    const message = { text: "the build is green", from: "CodeHydra · workspace other" };

    /** Announce a session inbox the way the hook handler forwards it. */
    async function startSession(port: number, socket: string, token?: string): Promise<void> {
      await sendHook(port, "SessionStart", {
        workspaceRef: refOf(workspace),
        session_id: "session-1",
        _ch_messaging: { socket, ...(token !== undefined && { token }) },
      });
    }

    it("writes the message to the inbox SessionStart announced", async () => {
      const port = await serverManager.startServer(refOf(workspace));
      await startSession(port, "/run/inbox-1.sock", "secret");

      await serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 });

      expect(mockSockets.$.sent).toHaveLength(1);
      const sent = mockSockets.$.sent[0]!;
      expect(sent.socketPath).toBe("/run/inbox-1.sock");
      const [auth, line] = sent.data.trimEnd().split("\n");
      expect(JSON.parse(auth!)).toEqual({ type: "auth", token: "secret" });
      expect(JSON.parse(line!)).toEqual({
        type: "user",
        message: {
          role: "user",
          content:
            '<cross-session-message from-name="CodeHydra · workspace other">\n' +
            "the build is green\n</cross-session-message>",
        },
      });
    });

    it("fails without waiting when no session has announced an inbox", async () => {
      await serverManager.startServer(refOf(workspace));

      await expect(
        serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 })
      ).rejects.toBeInstanceOf(AgentUnreachableError);
      expect(mockSockets.$.sent).toHaveLength(0);
    });

    it("waits for a claude that is starting in an open terminal, even unasked", async () => {
      // The sidebar reads idle from WrapperStart, before claude's SessionStart.
      const port = await serverManager.startServer(refOf(workspace));
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");

      const sending = serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 });
      await startSession(port, "/run/inbox-1.sock");
      await sending;

      expect(mockSockets.$.sent.map((entry) => entry.socketPath)).toEqual(["/run/inbox-1.sock"]);
    });

    it("stops waiting for a starting claude once its terminal closes", async () => {
      await serverManager.startServer(refOf(workspace));
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");

      const sending = serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 });
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperEnd");

      await expect(sending).rejects.toBeInstanceOf(AgentUnreachableError);
    });

    it("keeps waiting when asked to, although the terminal has not opened yet", async () => {
      // After --wake reopens the terminal: closed now, open in a moment.
      const port = await serverManager.startServer(refOf(workspace));
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperEnd");

      const sending = serverManager.sendMessage(refOf(workspace), message, { waitMs: 5000 });
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");
      await startSession(port, "/run/inbox-1.sock");
      await sending;

      expect(mockSockets.$.sent).toHaveLength(1);
    });

    it("fails for a workspace it does not track", async () => {
      await expect(
        serverManager.sendMessage(refOf(workspace), message, { waitMs: 50 })
      ).rejects.toThrow(/No Claude session is running/);
    });

    it("waits for the session to announce its inbox", async () => {
      const port = await serverManager.startServer(refOf(workspace));

      const sending = serverManager.sendMessage(refOf(workspace), message, { waitMs: 5000 });
      await startSession(port, "/run/inbox-1.sock");
      await sending;

      expect(mockSockets.$.sent.map((entry) => entry.socketPath)).toEqual(["/run/inbox-1.sock"]);
    });

    it("forgets the inbox when the session ends or its terminal closes", async () => {
      const port = await serverManager.startServer(refOf(workspace));
      await startSession(port, "/run/inbox-1.sock");
      await sendHook(port, "SessionEnd", { workspaceRef: refOf(workspace) });

      await expect(
        serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 })
      ).rejects.toThrow(/No Claude session is running/);

      await startSession(port, "/run/inbox-2.sock");
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperEnd");

      await expect(
        serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 })
      ).rejects.toThrow(/No Claude session is running/);
    });

    it("follows the session to a new inbox on the next SessionStart", async () => {
      const port = await serverManager.startServer(refOf(workspace));
      await startSession(port, "/run/inbox-1.sock");
      await startSession(port, "/run/inbox-2.sock");

      await serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 });

      expect(mockSockets.$.sent.map((entry) => entry.socketPath)).toEqual(["/run/inbox-2.sock"]);
    });

    it("keeps the inbox across a restart, which leaves claude running", async () => {
      const port = await serverManager.startServer(refOf(workspace));
      await startSession(port, "/run/inbox-1.sock");

      await serverManager.restartServer(refOf(workspace));
      await serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 });

      expect(mockSockets.$.sent).toHaveLength(1);
    });

    it("surfaces a failed socket write", async () => {
      const port = await serverManager.startServer(refOf(workspace));
      await startSession(port, "/run/inbox-1.sock");
      mockSockets.$.failWith(new Error("connect ECONNREFUSED"));

      await expect(
        serverManager.sendMessage(refOf(workspace), message, { waitMs: 0 })
      ).rejects.toThrow("ECONNREFUSED");
    });
  });

  describe("session title", () => {
    const TRANSCRIPT = testPath("/sessions/one.jsonl").toNative();
    const OTHER_TRANSCRIPT = testPath("/sessions/two.jsonl").toNative();

    const line = (entry: Record<string, unknown>): string => `${JSON.stringify(entry)}\n`;
    const aiTitle = (title: string): string => line({ type: "ai-title", aiTitle: title });
    const customTitle = (title: string): string =>
      line({ type: "custom-title", customTitle: title });
    const message = (text: string): string =>
      line({ type: "user", message: { role: "user", content: text } });

    let transcripts: Map<string, string>;

    beforeEach(async () => {
      transcripts = new Map();
      await mockFileSystem.mkdir(testPath("/sessions"));
    });

    async function append(path: string, text: string): Promise<void> {
      const content = (transcripts.get(path) ?? "") + text;
      transcripts.set(path, content);
      await mockFileSystem.writeFile(path, content);
    }

    /** Start FEATURE_A and record every title it reports. */
    async function startTitles(): Promise<{ port: number; titles: string[] }> {
      const port = await serverManager.startServer(FEATURE_A);
      const titles: string[] = [];
      serverManager.onTitleChange(FEATURE_A, (title) => titles.push(title));
      return { port, titles };
    }

    function hook(port: number, name: string, transcriptPath = TRANSCRIPT): Promise<Response> {
      return sendHook(port, name, { workspaceRef: FEATURE_A, transcript_path: transcriptPath });
    }

    it("reports the generated title once a turn has written it", async () => {
      const { port, titles } = await startTitles();
      await hook(port, "SessionStart");
      await append(TRANSCRIPT, message("Can we use the session title?"));
      await append(TRANSCRIPT, aiTitle("Session title query"));

      await hook(port, "Stop");

      await vi.waitFor(() => expect(titles).toEqual(["Session title query"]));
    });

    it("prefers a /rename title, and falls back when it is cleared", async () => {
      const { port, titles } = await startTitles();
      await append(TRANSCRIPT, aiTitle("Session title query"));
      await hook(port, "Stop");
      await vi.waitFor(() => expect(titles).toEqual(["Session title query"]));

      await append(TRANSCRIPT, customTitle("My name") + aiTitle("Session title query"));
      await hook(port, "Stop");
      await vi.waitFor(() => expect(titles.at(-1)).toBe("My name"));

      await append(TRANSCRIPT, customTitle("") + aiTitle("Session title query"));
      await hook(port, "Stop");
      await vi.waitFor(() => expect(titles.at(-1)).toBe("Session title query"));
      expect(titles).toEqual(["Session title query", "My name", "Session title query"]);
    });

    it("reports a title once, however often Claude writes it again", async () => {
      const { port, titles } = await startTitles();
      await append(TRANSCRIPT, aiTitle("Session title query"));
      await hook(port, "Stop");
      await append(TRANSCRIPT, message("next") + aiTitle("Session title query"));
      await hook(port, "Stop");
      await hook(port, "Stop");

      await vi.waitFor(() => expect(titles).toEqual(["Session title query"]));
    });

    it("follows a new session, keeping the old title until the new one has its own", async () => {
      const { port, titles } = await startTitles();
      await append(TRANSCRIPT, aiTitle("First session"));
      await hook(port, "Stop");
      await vi.waitFor(() => expect(titles).toEqual(["First session"]));

      // `/clear`: a new transcript, without a title yet.
      await append(OTHER_TRANSCRIPT, message("something else"));
      await hook(port, "SessionStart", OTHER_TRANSCRIPT);
      await hook(port, "Stop", OTHER_TRANSCRIPT);
      await append(OTHER_TRANSCRIPT, aiTitle("Second session"));
      await hook(port, "Stop", OTHER_TRANSCRIPT);

      await vi.waitFor(() => expect(titles).toEqual(["First session", "Second session"]));
    });

    it("reads a resumed session's title from its transcript's end", async () => {
      // Far more than is read on first sight; the title Claude wrote at its end counts.
      await append(TRANSCRIPT, aiTitle("Old title") + message("x".repeat(3 * 1024 * 1024)));
      await append(TRANSCRIPT, aiTitle("Resumed session"));
      const { port, titles } = await startTitles();

      await hook(port, "SessionStart");

      await vi.waitFor(() => expect(titles).toEqual(["Resumed session"]));
    });

    it("leaves a line still being written for the next read", async () => {
      const { port, titles } = await startTitles();
      const full = aiTitle("Session title query");
      await append(TRANSCRIPT, full.slice(0, 10));
      await hook(port, "Stop");
      await append(TRANSCRIPT, full.slice(10));
      await hook(port, "Stop");

      await vi.waitFor(() => expect(titles).toEqual(["Session title query"]));
    });

    it("reads a transcript that did not exist yet at the session's start", async () => {
      const { port, titles } = await startTitles();
      await hook(port, "SessionStart");
      await hook(port, "Stop");
      await append(TRANSCRIPT, aiTitle("Session title query"));
      await hook(port, "Stop");

      await vi.waitFor(() => expect(titles).toEqual(["Session title query"]));
    });

    describe("not written yet when the turn ends", () => {
      /** Longer than the bridge keeps looking for a title. */
      const PAST_RECHECKS_MS = 60_000;

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      /** End a turn whose transcript has no title, and wait until it was read. */
      async function endUntitledTurn(port: number): Promise<{ reads: () => number }> {
        await append(TRANSCRIPT, message("a short turn"));
        const stat = vi.spyOn(mockFileSystem, "stat");
        await hook(port, "Stop");
        await vi.waitFor(() => expect(stat).toHaveBeenCalled());
        return { reads: () => stat.mock.calls.length };
      }

      it("is reported once Claude writes it, without another hook", async () => {
        const { port, titles } = await startTitles();
        await endUntitledTurn(port);
        await append(TRANSCRIPT, aiTitle("Late title"));

        await vi.advanceTimersByTimeAsync(1_000);

        expect(titles).toEqual(["Late title"]);
      });

      it("is not looked for any more once it is found", async () => {
        const { port, titles } = await startTitles();
        const { reads } = await endUntitledTurn(port);
        await append(TRANSCRIPT, aiTitle("Late title"));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(titles).toEqual(["Late title"]);
        const found = reads();

        await vi.advanceTimersByTimeAsync(PAST_RECHECKS_MS);

        expect(reads()).toBe(found);
      });

      it("is given up on after a while, until the next turn ends", async () => {
        const { port, titles } = await startTitles();
        const { reads } = await endUntitledTurn(port);
        await vi.advanceTimersByTimeAsync(PAST_RECHECKS_MS);
        const givenUp = reads();
        expect(givenUp).toBeGreaterThan(1);
        await append(TRANSCRIPT, aiTitle("Late title"));
        await vi.advanceTimersByTimeAsync(PAST_RECHECKS_MS);
        expect(reads()).toBe(givenUp);
        expect(titles).toEqual([]);

        await hook(port, "Stop");

        await vi.waitFor(() => expect(titles).toEqual(["Late title"]));
      });

      it("is not looked for once a new session has started", async () => {
        const { port, titles } = await startTitles();
        await endUntitledTurn(port);
        await append(OTHER_TRANSCRIPT, message("something else"));
        await hook(port, "SessionStart", OTHER_TRANSCRIPT);
        await append(TRANSCRIPT, aiTitle("Late title"));

        await vi.advanceTimersByTimeAsync(PAST_RECHECKS_MS);

        expect(titles).toEqual([]);
      });

      it("is not looked for once the workspace is closed", async () => {
        const { port } = await startTitles();
        const { reads } = await endUntitledTurn(port);
        await serverManager.stopServer(FEATURE_A);
        const closed = reads();

        await vi.advanceTimersByTimeAsync(PAST_RECHECKS_MS);

        expect(reads()).toBe(closed);
      });
    });
  });

  describe("callback wiring", () => {
    it("onServerStarted fires for each workspace", async () => {
      const startedCallback = vi.fn();
      serverManager.onServerStarted(startedCallback);

      const port = await serverManager.startServer(FEATURE_A);
      await serverManager.startServer(FEATURE_B);

      expect(startedCallback).toHaveBeenCalledTimes(2);
      expect(startedCallback).toHaveBeenCalledWith(FEATURE_A, port);
      expect(startedCallback).toHaveBeenCalledWith(FEATURE_B, port);
    });

    it("onServerStopped fires for each workspace", async () => {
      const stoppedCallback = vi.fn();
      serverManager.onServerStopped(stoppedCallback);

      await serverManager.startServer(FEATURE_A);
      await serverManager.startServer(FEATURE_B);
      await serverManager.stopServer(FEATURE_A);
      await serverManager.stopServer(FEATURE_B);

      expect(stoppedCallback).toHaveBeenCalledTimes(2);
      expect(stoppedCallback).toHaveBeenCalledWith(FEATURE_A, false);
      expect(stoppedCallback).toHaveBeenCalledWith(FEATURE_B, false);
    });

    it("unsubscribe works", async () => {
      const startedCallback = vi.fn();
      const unsubscribe = serverManager.onServerStarted(startedCallback);

      await serverManager.startServer(FEATURE_A);
      expect(startedCallback).toHaveBeenCalledTimes(1);

      unsubscribe();
      await serverManager.startServer(FEATURE_B);
      expect(startedCallback).toHaveBeenCalledTimes(1);
    });

    it("markActiveHandler is called when status becomes idle", async () => {
      const markActiveHandler = vi.fn();
      serverManager.setMarkActiveHandler(markActiveHandler);

      const port = await serverManager.startServer(FEATURE_A);

      // WrapperStart sets status to idle, should trigger markActiveHandler
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");

      expect(markActiveHandler).toHaveBeenCalledWith(FEATURE_A);

      // Make busy then idle again
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A });

      expect(markActiveHandler).toHaveBeenCalledTimes(2);
    });
  });

  describe("hook handling", () => {
    it("routes hooks to correct workspace based on workspaceRef", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      await serverManager.startServer(FEATURE_B);

      const statusChangesA = captureStatus(FEATURE_A);
      const statusChangesB = captureStatus(FEATURE_B);

      // Send SessionStart to workspace A
      await sendHook(port, "SessionStart", {
        workspaceRef: FEATURE_A,
        session_id: "session-a",
      });

      // Send UserPromptSubmit to workspace B
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_B });

      expect(statusChangesA).toEqual(["idle"]);
      expect(statusChangesB).toEqual(["busy"]);
    });

    it("routes hooks by the workspace ref the hook handler sends", async () => {
      const a = testPath("/workspace/feature-a").toNative();
      const b = testPath("/workspace/feature-b").toNative();
      const port = await serverManager.startServer(refOf(a));
      await serverManager.startServer(refOf(b));

      const statusChangesA = captureStatus(refOf(a));
      const statusChangesB = captureStatus(refOf(b));

      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(b) });
      await sendHook(port, "UserPromptSubmit", {
        workspaceRef: "ch::local::git::/elsewhere::other",
      });

      expect(statusChangesA).toEqual([]);
      expect(statusChangesB).toEqual(["busy"]);
    });

    it("routes an HTTP hook by its X-CH-Workspace header", async () => {
      const a = testPath("/workspace/feature-a").toNative();
      const b = testPath("/workspace/feature-b").toNative();
      const port = await serverManager.startServer(refOf(a));
      await serverManager.startServer(refOf(b));

      const statusChangesA = captureStatus(refOf(a));
      const statusChangesB = captureStatus(refOf(b));

      // What Claude sends for an HTTP hook: its own payload, no ref in the
      // body, the ref the settings file wrote in a header.
      const res = await fetch(`http://127.0.0.1:${port}/hook/UserPromptSubmit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CH-Workspace": refOf(b),
          Connection: "close",
        },
        body: JSON.stringify({ session_id: "s1", hook_event_name: "UserPromptSubmit" }),
      });

      expect(res.status).toBe(200);
      expect(statusChangesA).toEqual([]);
      expect(statusChangesB).toEqual(["busy"]);
    });

    it.each([
      {
        hookName: "WrapperStart",
        setupHooks: [] as string[],
        extraPayload: {},
        expectedChanges: ["idle"],
        finalStatus: "idle",
      },
      {
        hookName: "WrapperEnd",
        setupHooks: ["SessionStart"],
        extraPayload: {},
        expectedChanges: ["idle", "none"],
        finalStatus: "none",
      },
      {
        hookName: "SessionStart",
        setupHooks: [] as string[],
        extraPayload: { session_id: "test-session" },
        expectedChanges: ["idle"],
        finalStatus: "idle",
      },
      {
        hookName: "UserPromptSubmit",
        setupHooks: ["SessionStart"],
        extraPayload: {},
        expectedChanges: ["idle", "busy"],
        finalStatus: "busy",
      },
      {
        hookName: "PermissionRequest",
        setupHooks: ["SessionStart", "UserPromptSubmit"],
        extraPayload: {},
        expectedChanges: ["idle", "busy", "idle"],
        finalStatus: "idle",
      },
      {
        hookName: "PreCompact",
        setupHooks: ["SessionStart"],
        extraPayload: {},
        expectedChanges: ["idle", "busy"],
        finalStatus: "busy",
      },
      {
        hookName: "Stop",
        setupHooks: ["SessionStart", "UserPromptSubmit"],
        extraPayload: {},
        expectedChanges: ["idle", "busy", "idle"],
        finalStatus: "idle",
      },
      {
        hookName: "StopFailure",
        setupHooks: ["SessionStart", "UserPromptSubmit"],
        extraPayload: {},
        expectedChanges: ["idle", "busy", "idle"],
        finalStatus: "idle",
      },
      {
        hookName: "SessionEnd",
        setupHooks: ["SessionStart"],
        extraPayload: {},
        expectedChanges: ["idle", "none"],
        finalStatus: "none",
      },
    ])(
      "$hookName -> $finalStatus",
      async ({ hookName, setupHooks, extraPayload, expectedChanges }) => {
        const { port, statusChanges } = await startCapturing(FEATURE_A);

        for (const hook of setupHooks) {
          await sendHook(port, hook, { workspaceRef: FEATURE_A });
        }
        if (hookName === "WrapperStart" || hookName === "WrapperEnd") {
          // Wrapper lifecycle hooks are no longer accepted over HTTP — they are
          // driven internally (via the sidekick's agent:lifecycle event).
          serverManager.triggerWrapperLifecycle(FEATURE_A, hookName);
        } else {
          await sendHook(port, hookName, {
            workspaceRef: FEATURE_A,
            ...extraPayload,
          });
        }

        expect(statusChanges).toEqual(expectedChanges);
        if (hookName === "SessionStart") {
          expect(serverManager.getSessionId(FEATURE_A)).toBe("test-session");
        }
      }
    );

    it("rejects WrapperStart/WrapperEnd over HTTP (driven internally only)", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      const startRes = await sendHook(port, "WrapperStart", { workspaceRef: FEATURE_A });
      const endRes = await sendHook(port, "WrapperEnd", { workspaceRef: FEATURE_A });

      expect(startRes.status).toBe(404);
      expect(endRes.status).toBe(404);
      // No status changes — the HTTP path must not drive wrapper lifecycle.
      expect(statusChanges).toEqual([]);
    });

    it("WrapperEnd is idempotent — a second call produces no extra transition", async () => {
      const { statusChanges } = await startCapturing(FEATURE_A);

      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperEnd");
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperEnd");

      expect(statusChanges).toEqual(["idle", "none"]);
    });

    it("SessionStart during automatic compaction stays busy", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Agent is working (busy)
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      // Automatic compaction mid-turn: PreCompact while busy sets flag
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });
      // SessionStart after compaction should stay busy (flag consumed)
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      // No false idle transition — status stays busy throughout
      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("Stop between PreCompact and SessionStart stays busy", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      // Automatic compaction mid-turn: PreCompact while busy sets flag
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });
      // Inner session ends (Stop) while compaction is in progress — must not go idle
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A });
      // Compaction continues with a fresh SessionStart, still busy
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("StopFailure between PreCompact and SessionStart stays busy", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });
      // Auto-compaction wrapper observes a non-zero exit during the swap
      await sendHook(port, "StopFailure", { workspaceRef: FEATURE_A });
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("manual compact: SessionStart goes idle normally", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Agent is idle (waiting for user), user runs /compact
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      // PreCompact while idle does NOT set flag
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });
      // SessionStart after compaction should go idle normally
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("compacting flag cleared after use", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Automatic compaction mid-turn
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      // Agent finishes, stops
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A });

      // Next SessionStart should go idle normally (flag was consumed)
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("WrapperEnd clears ignoreNextSessionStart flag", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Automatic compaction sets flag
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });

      // Claude exits before SessionStart (abnormal exit clears flag)
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperEnd");

      // New session should go idle (flag was defensively cleared)
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy", "none", "idle"]);
    });

    it("Notification(idle_prompt) recovers from failed compaction", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Automatic compaction: busy → PreCompact (stays busy, sets flag)
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });

      // Compaction fails — no SessionStart follows, only a Notification
      await sendHook(port, "Notification", {
        workspaceRef: FEATURE_A,
        notification_type: "idle_prompt",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("Notification(idle_prompt) clears ignoreNextSessionStart flag", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Automatic compaction sets flag
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "PreCompact", { workspaceRef: FEATURE_A });

      // idle_prompt clears the flag
      await sendHook(port, "Notification", {
        workspaceRef: FEATURE_A,
        notification_type: "idle_prompt",
      });

      // Next SessionStart should go idle normally (flag was cleared)
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy", "idle"]);
    });

    it("Notification(permission_prompt) transitions to idle", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      await sendHook(port, "Notification", {
        workspaceRef: FEATURE_A,
        notification_type: "permission_prompt",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("Notification(elicitation_dialog) transitions to idle", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      await sendHook(port, "Notification", {
        workspaceRef: FEATURE_A,
        notification_type: "elicitation_dialog",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("AskUserQuestion parks the workspace on idle until answered", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      // AskUserQuestion surfaces as a tool: PreToolUse parks on the user (idle),
      // PostToolUse (the answer) returns to busy.
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });
      expect(lastStatus(statusChanges)).toBe("idle");

      await sendHook(port, "PostToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("Notification(auth_success) does not change status", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      await sendHook(port, "Notification", {
        workspaceRef: FEATURE_A,
        notification_type: "auth_success",
      });

      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("Notification(idle_prompt) is no-op when already idle", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Get to idle state
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });

      // idle_prompt when already idle should not fire callback
      await sendHook(port, "Notification", {
        workspaceRef: FEATURE_A,
        notification_type: "idle_prompt",
      });

      expect(statusChanges).toEqual(["idle"]);
    });

    it("PreToolUse while busy does not change status", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Make busy
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      // PreToolUse mid-turn (already busy) should not change status
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });

      // Status should remain busy
      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("PreToolUse transitions to busy when idle without UserPromptSubmit (bash-mode turn)", async () => {
      // Claude Code's bash-mode ("!cmd") commands run a user-typed shell command
      // without emitting UserPromptSubmit, so the ensuing agent turn never flips
      // to busy. The first tool call the agent makes is our signal that it's
      // working — it must transition the idle workspace to busy.
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Session is idle, waiting for the user; no UserPromptSubmit is sent.
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      expect(lastStatus(statusChanges)).toBe("idle");

      // Agent runs a tool as part of a bash-mode-triggered turn.
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });

      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("PreToolUse transitions to busy after PermissionRequest", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Start session and make busy
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      // Permission request puts us in idle
      await sendHook(port, "PermissionRequest", { workspaceRef: FEATURE_A });

      expect(lastStatus(statusChanges)).toBe("idle");

      // PreToolUse after PermissionRequest should transition to busy
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("permission dialog: real hook ordering stays idle while pending, busy on approve", async () => {
      // Mirrors the real Claude Code ordering observed in the bridge logs, which
      // differs from the simplified test above:
      //   PreToolUse (busy, pre-dialog) → no change
      //   PermissionRequest             → idle  (dialog shown)
      //   PreToolUse (idle, on approve) → busy  (tool runs)
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      // Tool wants to run — PreToolUse fires first, while still busy (no change).
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });
      expect(lastStatus(statusChanges)).toBe("busy");

      // Dialog appears → idle while it waits for the user.
      await sendHook(port, "PermissionRequest", { workspaceRef: FEATURE_A });
      expect(lastStatus(statusChanges)).toBe("idle");

      // User approves → the tool runs, PreToolUse fires again → busy.
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("PreToolUse flag is cleared after use", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Start session and make busy
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      // Permission request
      await sendHook(port, "PermissionRequest", { workspaceRef: FEATURE_A });
      // First PreToolUse clears the flag
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });

      // Second PreToolUse should NOT change status (flag already cleared)
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "bash",
      });

      // Should only have 4 status changes, not 5
      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("ignores hooks for unknown workspaces", async () => {
      const port = await serverManager.startServer(FEATURE_A);

      // Send hook for unknown workspace - should not throw
      const response = await sendHook(port, "SessionStart", {
        workspaceRef: refOf(testPath("/unknown/workspace").toNative()),
      });

      expect(response.ok).toBe(true);
    });

    it("returns 400 for invalid hook name", async () => {
      const port = await serverManager.startServer(FEATURE_A);

      const response = await sendHook(port, "InvalidHook", { workspaceRef: FEATURE_A });

      expect(response.status).toBe(400);
    });

    it("returns 400 for invalid JSON body", async () => {
      const port = await serverManager.startServer(FEATURE_A);

      const response = await fetch(`http://127.0.0.1:${port}/hook/SessionStart`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Connection: "close" },
        body: "not json",
      });

      expect(response.status).toBe(400);
    });

    it("returns 405 for non-POST requests", async () => {
      const port = await serverManager.startServer(FEATURE_A);

      const response = await fetch(`http://127.0.0.1:${port}/hook/SessionStart`, {
        method: "GET",
        headers: { Connection: "close" },
      });

      expect(response.status).toBe(405);
    });
  });

  describe("restartServer", () => {
    it("restarts workspace and preserves port", async () => {
      const port = await serverManager.startServer(FEATURE_A);

      const result = await serverManager.restartServer(FEATURE_A);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.port).toBe(port);
      }
    });

    it("fires stop and start callbacks during restart", async () => {
      const startedCallback = vi.fn();
      const stoppedCallback = vi.fn();
      const callOrder: string[] = [];

      serverManager.onServerStarted(() => {
        callOrder.push("started");
        startedCallback();
      });
      serverManager.onServerStopped(() => {
        callOrder.push("stopped");
        stoppedCallback();
      });

      await serverManager.startServer(FEATURE_A);
      callOrder.length = 0; // Reset for restart test

      await serverManager.restartServer(FEATURE_A);

      expect(stoppedCallback).toHaveBeenCalled();
      expect(startedCallback).toHaveBeenCalledTimes(2); // Initial + restart
      expect(callOrder).toEqual(["stopped", "started"]);
    });

    it("stopped callback has isRestart=true during restart", async () => {
      const stoppedCallback = vi.fn();
      serverManager.onServerStopped(stoppedCallback);

      await serverManager.startServer(FEATURE_A);
      await serverManager.restartServer(FEATURE_A);

      expect(stoppedCallback).toHaveBeenCalledWith(FEATURE_A, true);
    });

    it("fails for unregistered workspace", async () => {
      const result = await serverManager.restartServer(
        refOf(testPath("/unknown/workspace").toNative())
      );

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain("not registered");
      }
    });

    it("preserves status callbacks across restart", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Make busy
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      expect(lastStatus(statusChanges)).toBe("busy");

      // Restart
      await serverManager.restartServer(FEATURE_A);

      // Callback should still work after restart
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      expect(statusChanges).toContain("idle");
    });
  });

  describe("config file generation", () => {
    /**
     * Read a generated config file back the way its consumer does — by parsing.
     *
     * `toContain` on the raw text passed happily while the file was invalid
     * JSON: the generator used to paste variables into already-serialized text,
     * so a native Windows path (`C:\data\bin\ch.cjs`) put `\d` — an invalid
     * escape — inside a JSON string and `claude --mcp-config` refused the file.
     * The `toContain` assertions these tests used to make could not see that;
     * parsing is what makes it a failure.
     */
    function readGeneratedConfig(filename: string): unknown {
      const entry = [...mockFileSystem.$.entries.entries()].find(([path]) =>
        path.includes(filename)
      )?.[1];
      expect(entry, `${filename} was not generated`).toBeDefined();
      expect(entry!.type).toBe("file");
      const content = (entry as { content: string | Buffer }).content;
      return JSON.parse(typeof content === "string" ? content : content.toString());
    }

    /** The command registered for one hook in the generated settings file. */
    function hookCommand(name: string): string {
      const settings = readGeneratedConfig("codehydra-hooks.json") as {
        hooks: Record<string, { hooks: { command: string }[] }[]>;
      };
      return settings.hooks[name]![0]!.hooks[0]!.command;
    }

    /** `cleanupPeriodDays` in the settings file of `workspace` (undefined when absent). */
    function cleanupPeriodDays(workspace: WorkspaceRef): number | undefined {
      const path = serverManager.getHooksConfigPath(workspace).toString();
      const entry = mockFileSystem.$.entries.get(path) as { content: string | Buffer };
      const content = typeof entry.content === "string" ? entry.content : entry.content.toString();
      return (JSON.parse(content) as { cleanupPeriodDays?: number }).cleanupPeriodDays;
    }

    it("leaves cleanupPeriodDays to Claude until a retention is set", async () => {
      await serverManager.startServer(FEATURE_A);

      expect(cleanupPeriodDays(FEATURE_A)).toBeUndefined();
    });

    it("writes a set retention into running and later workspaces, and drops it again", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.setCleanupPeriodDays(90);
      await serverManager.startServer(FEATURE_B);

      expect(cleanupPeriodDays(FEATURE_A)).toBe(90);
      expect(cleanupPeriodDays(FEATURE_B)).toBe(90);

      await serverManager.setCleanupPeriodDays(undefined);

      expect(cleanupPeriodDays(FEATURE_A)).toBeUndefined();
      expect(cleanupPeriodDays(FEATURE_B)).toBeUndefined();
    });

    it("registers every hook Claude is meant to send, and no wrapper hook", async () => {
      await serverManager.startServer(FEATURE_A);

      const settings = readGeneratedConfig("codehydra-hooks.json") as {
        hooks: Record<string, unknown>;
      };

      // Derived from the hook-name union, so this is the whole registered set —
      // not a sample. A name added to the union shows up here or fails to build.
      expect(new Set(Object.keys(settings.hooks))).toEqual(
        new Set(registeredHooks().map(([name]) => name))
      );
      expect(Object.keys(settings.hooks)).not.toContain("WrapperStart");
      expect(Object.keys(settings.hooks)).not.toContain("WrapperEnd");
    });

    it("registers SessionStart as a command and every other hook as an HTTP hook", async () => {
      const port = await serverManager.startServer(FEATURE_A);

      const settings = readGeneratedConfig("codehydra-hooks.json") as {
        hooks: Record<
          string,
          { hooks: { type: string; url?: string; headers?: Record<string, string> }[] }[]
        >;
      };

      expect(settings.hooks.SessionStart![0]!.hooks[0]!.type).toBe("command");
      for (const [name] of registeredHooks().filter(([name]) => name !== "SessionStart")) {
        // Claude POSTs to the bridge itself: no process per hook, and the
        // workspace travels in a header since Claude's payload has no ref.
        expect(settings.hooks[name]![0]!.hooks[0]).toEqual({
          type: "http",
          url: `http://127.0.0.1:${port}/hook/${name}`,
          headers: { "X-CH-Workspace": FEATURE_A },
        });
      }
    });

    it("keeps a spaced handler path as one argument, unquoted", async () => {
      const spaced = new ClaudeCodeServerManager({
        localSocketClient: createLocalSocketClientMock(),
        portManager: mockPortManager,
        pathProvider: mockPathProvider,
        fileSystem: mockFileSystem,
        logger: SILENT_LOGGER,
        config: { hookHandlerPath: testPath("/mock dir/hook handler.js").toNative() },
      });
      await spaced.startServer(FEATURE_A);

      const settings = [...mockFileSystem.$.entries.entries()].find(([path]) =>
        path.includes("codehydra-hooks.json")
      )![1] as { content: string };
      const entry = (
        JSON.parse(settings.content) as {
          hooks: Record<string, { hooks: { command: string; args: string[] }[] }[]>;
        }
      ).hooks.SessionStart![0]!.hooks[0]!;

      // Exec form, so the space is never handed to a shell to re-split.
      // hook-command.boundary.test.ts spawns this for real to prove it.
      expect(entry.args).toEqual([
        testPath("/mock dir/hook handler.js").toNative(),
        "SessionStart",
      ]);
      await spaced.dispose();
    });

    it("runs hooks under the bundled interpreter once MCP config is known", async () => {
      serverManager.setMcpConfig({
        nodePath: testPath("/ide/node").toNative(),
        cliPath: testPath("/data/bin/ch.cjs").toNative(),
        port: 9999,
        token: "test-token",
      });
      await serverManager.startServer(FEATURE_A);

      // The MCP entry always passed the interpreter explicitly; the hook command
      // used a bare `node`, which the bin directory does not ship.
      expect(hookCommand("SessionStart")).toBe(testPath("/ide/node").toNative());
    });

    it("falls back to PATH node before MCP config arrives, and says so", async () => {
      await serverManager.startServer(FEATURE_A);

      expect(hookCommand("SessionStart")).toBe("node");
    });

    it("generates an MCP config that parses, with the launch command claude will spawn", async () => {
      serverManager.setMcpConfig({
        nodePath: testPath("/ide/node").toNative(),
        cliPath: testPath("/data/bin/ch.cjs").toNative(),
        port: 9999,
        token: "test-token",
      });
      await serverManager.startServer(FEATURE_A);

      const mcp = readGeneratedConfig("codehydra-mcp.json") as {
        mcpServers: {
          codehydra: {
            command: string;
            args: string[];
            env: Record<string, string>;
          };
        };
      };

      // The interpreter and bundle are spawned, so they stay OS-native; the
      // workspace is named by the ref it was started with.
      const { command, args, env } = mcp.mcpServers.codehydra;
      expect(command).toBe(testPath("/ide/node").toNative());
      expect(args).toEqual([testPath("/data/bin/ch.cjs").toNative(), "mcp"]);
      expect(env._CH_WORKSPACE).toBe(FEATURE_A);
      expect(env._CH_WORKSPACE_PATH).toBeUndefined();
      expect(env._CH_API_PORT).toBe("9999");
      expect(env._CH_API_TOKEN).toBe("test-token");
    });

    it("omits the MCP server entirely when there is no config to give it", async () => {
      // Never called setMcpConfig: the API server has not bound yet.
      await serverManager.startServer(FEATURE_A);

      const mcp = readGeneratedConfig("codehydra-mcp.json") as {
        mcpServers: Record<string, unknown>;
      };

      // The file still exists — the wrapper refuses to launch without one — but
      // it advertises nothing. This used to emit `command: ""`, handing Claude a
      // server whose launch command was the empty string.
      expect(mcp.mcpServers).toEqual({});
    });

    it("escapes a value that would otherwise break the JSON", async () => {
      // A path is the realistic carrier (backslashes on Windows), but the
      // guarantee is about serialization, not paths: anything the variable
      // holds must survive a round-trip.
      serverManager.setMcpConfig({
        nodePath: "C:\\ide\\node.exe",
        cliPath: 'C:\\Program Files\\"ch"\\ch.cjs',
        port: 9999,
        token: 'tok"en\nwith\tcontrol',
      });
      await serverManager.startServer(FEATURE_A);

      const mcp = readGeneratedConfig("codehydra-mcp.json") as {
        mcpServers: { codehydra: { command: string; args: string[]; env: Record<string, string> } };
      };

      expect(mcp.mcpServers.codehydra.command).toBe("C:\\ide\\node.exe");
      expect(mcp.mcpServers.codehydra.args[0]).toBe('C:\\Program Files\\"ch"\\ch.cjs');
      expect(mcp.mcpServers.codehydra.env._CH_API_TOKEN).toBe('tok"en\nwith\tcontrol');
    });
  });

  describe("config path getters", () => {
    it("returns consistent paths for hooks config", async () => {
      await serverManager.startServer(FEATURE_A);

      const path1 = serverManager.getHooksConfigPath(FEATURE_A);
      const path2 = serverManager.getHooksConfigPath(FEATURE_A);

      expect(path1.toString()).toBe(path2.toString());
      expect(path1.toString()).toContain("codehydra-hooks.json");
    });

    it("returns consistent paths for MCP config", async () => {
      await serverManager.startServer(FEATURE_A);

      const path1 = serverManager.getMcpConfigPath(FEATURE_A);
      const path2 = serverManager.getMcpConfigPath(FEATURE_A);

      expect(path1.toString()).toBe(path2.toString());
      expect(path1.toString()).toContain("codehydra-mcp.json");
    });

    it("returns different paths for different workspaces", async () => {
      await serverManager.startServer(FEATURE_A);
      await serverManager.startServer(FEATURE_B);

      const pathA = serverManager.getHooksConfigPath(FEATURE_A);
      const pathB = serverManager.getHooksConfigPath(FEATURE_B);

      expect(pathA.toString()).not.toBe(pathB.toString());
    });

    it("names the config directory after the workspace, safely and uniquely per ref", () => {
      // A branch-named workspace may contain characters a directory name cannot.
      const nested = workspaceRefIn("/repo", "feature/x");
      expect(configDirName(nested)).toMatch(/^feature_x-[0-9a-f]+$/);
      // Same name, different project: still two directories.
      const other = workspaceRefIn("/other", "feature/x");
      expect(configDirName(other)).not.toBe(configDirName(nested));
      expect(configDirName(nested)).toBe(configDirName(nested));
    });

    it("generates configs under the temp root, not app data", async () => {
      // The generated files bake in this launch's bridge port, API server port and
      // API token, so one that outlives the launch is wrong, not merely
      // stale. temp-dir-module clears the temp root on every app:start; app
      // data is never cleared, which is how these accumulated forever.
      await serverManager.startServer(refOf("/workspace/feature-a"));

      const hooksPath = serverManager.getHooksConfigPath(refOf("/workspace/feature-a"));
      const mcpPath = serverManager.getMcpConfigPath(refOf("/workspace/feature-a"));

      expect(hooksPath.toString()).toContain("/test/temp/claude/configs/");
      expect(mcpPath.toString()).toContain("/test/temp/claude/configs/");
      expect(hooksPath.toString()).not.toContain("/test/app-data/");
      expect(mcpPath.toString()).not.toContain("/test/app-data/");
    });

    it("resolves the system prompt from the runtime dir, shared by all workspaces", () => {
      // Not per workspace and not generated: the same shipped file for everyone,
      // read by claude itself so it must sit outside the ASAR like the hook handler.
      const promptPath = serverManager.getSystemPromptPath();

      expect(promptPath.toString()).toContain("bin/codehydra-prompt-claude.md");
      expect(promptPath.toString()).not.toContain("claude/configs");
    });
  });

  describe("dispose", () => {
    it("stops all workspaces and server", async () => {
      const stoppedCallback = vi.fn();
      serverManager.onServerStopped(stoppedCallback);

      await serverManager.startServer(FEATURE_A);
      await serverManager.startServer(FEATURE_B);

      await serverManager.dispose();

      expect(stoppedCallback).toHaveBeenCalledWith(FEATURE_A, false);
      expect(stoppedCallback).toHaveBeenCalledWith(FEATURE_B, false);
    });

    it("is safe to call multiple times", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.dispose();
      await serverManager.dispose(); // Should not throw
    });
  });

  describe("initial prompt", () => {
    it("setInitialPrompt stores path retrievable via getInitialPromptPath", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "Hello, Claude!",
      });

      const path = serverManager.getInitialPromptPath(FEATURE_A);
      expect(path).toBeDefined();
      expect(path?.toString()).toContain("initial-prompt.json");
    });

    it("initial prompt file contains correct JSON structure", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "Test prompt",
        agentName: "coder",
        permissionMode: "plan",
        model: { providerID: "anthropic", modelID: "claude-sonnet" },
      });

      const path = serverManager.getInitialPromptPath(FEATURE_A);
      expect(path).toBeDefined();

      // Read file from mock filesystem
      const content = await mockFileSystem.readFile(path!);
      const parsed = JSON.parse(content);

      expect(parsed.prompt).toBe("Test prompt");
      expect(parsed.agentName).toBe("coder");
      expect(parsed.permissionMode).toBe("plan");
      expect(parsed.model).toBe("claude-sonnet"); // modelID only, not full object
    });

    it("getInitialPromptPath returns undefined when no prompt set", async () => {
      await serverManager.startServer(FEATURE_A);

      const path = serverManager.getInitialPromptPath(FEATURE_A);
      expect(path).toBeUndefined();
    });

    it("getInitialPromptPath returns undefined for unknown workspace", async () => {
      const path = serverManager.getInitialPromptPath(
        refOf(testPath("/workspace/unknown").toNative())
      );
      expect(path).toBeUndefined();
    });

    it("setInitialPrompt logs warning for unknown workspace", async () => {
      // Should not throw, just log warning and return
      await expect(
        serverManager.setInitialPrompt(refOf(testPath("/workspace/unknown").toNative()), {
          prompt: "Test",
        })
      ).resolves.not.toThrow();
    });

    it("WrapperStart with non-plan initial prompt sets status to busy", async () => {
      const { statusChanges } = await startCapturing(FEATURE_A);

      const markActiveHandler = vi.fn();
      serverManager.setMarkActiveHandler(markActiveHandler);

      // Set initial prompt without plan agent (agent undefined → non-plan)
      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "Build a feature",
      });

      // WrapperStart should set status to busy instead of idle
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");

      expect(statusChanges).toEqual(["busy"]);
      expect(markActiveHandler).toHaveBeenCalledWith(FEATURE_A);
    });

    it("SessionStart stays busy with non-plan initial prompt", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "Build a feature",
      });

      // Full startup sequence: WrapperStart → SessionStart → UserPromptSubmit
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      // Should stay busy throughout — no idle blip
      expect(statusChanges).toEqual(["busy"]);
    });

    describe("session not starting (folder trust dialog)", () => {
      const workspace = testPath("/workspace/feature-a").toNative();
      let port: number;
      let statusChanges: AgentActivity[];

      beforeEach(async () => {
        ({ port, statusChanges } = await startCapturing(refOf(workspace)));
        await serverManager.setInitialPrompt(refOf(workspace), { prompt: "Build a feature" });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("goes idle after a minute without SessionStart, busy again once the session starts", async () => {
        const markActiveHandler = vi.fn();
        serverManager.setMarkActiveHandler(markActiveHandler);

        serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");
        vi.advanceTimersByTime(59_999);
        expect(statusChanges).toEqual(["busy"]);

        vi.advanceTimersByTime(1);
        expect(statusChanges).toEqual(["busy", "idle"]);
        expect(markActiveHandler).toHaveBeenCalledTimes(2);

        // The user accepts the dialog: the session starts and runs the prompt.
        await sendHook(port, "SessionStart", { workspaceRef: refOf(workspace) });
        await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(workspace) });
        expect(statusChanges).toEqual(["busy", "idle", "busy"]);
      });

      it("stays busy when the session starts in time", async () => {
        serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");
        await sendHook(port, "SessionStart", { workspaceRef: refOf(workspace) });
        vi.advanceTimersByTime(60_000);

        expect(statusChanges).toEqual(["busy"]);
      });

      it("does not go idle after the terminal closed", () => {
        serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");
        serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperEnd");
        vi.advanceTimersByTime(60_000);

        expect(statusChanges).toEqual(["busy", "none"]);
      });

      it("does not fire for a workspace that was stopped", async () => {
        serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");
        await serverManager.stopServer(refOf(workspace));
        vi.advanceTimersByTime(60_000);

        expect(statusChanges).toEqual(["busy"]);
      });
    });

    it("WrapperStart with a plan-mode prompt still sets status to busy (mode is irrelevant)", async () => {
      const { statusChanges } = await startCapturing(FEATURE_A);

      const markActiveHandler = vi.fn();
      serverManager.setMarkActiveHandler(markActiveHandler);

      // A prompt is given — the agent works on it regardless of permission mode.
      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "Plan a feature",
        permissionMode: "plan",
      });

      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");

      expect(statusChanges).toEqual(["busy"]);
    });

    it("WrapperStart with an agent/mode-only prompt (empty text) sets status to idle", async () => {
      const { statusChanges } = await startCapturing(FEATURE_A);

      // Only an agent name was chosen — no prompt text to process.
      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "",
        agentName: "reviewer",
      });

      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");

      expect(statusChanges).toEqual(["idle"]);
    });

    it("WrapperStart without initial prompt sets status to idle", async () => {
      const { statusChanges } = await startCapturing(FEATURE_A);

      // No setInitialPrompt called

      // WrapperStart should set status to idle (normal behavior)
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");

      expect(statusChanges).toEqual(["idle"]);
    });

    it("flag consumed on SessionStart, subsequent session goes idle", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await serverManager.setInitialPrompt(FEATURE_A, {
        prompt: "Build a feature",
      });

      // First session: flag consumed on SessionStart
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A });
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperEnd");

      // Second session: normal idle behavior
      serverManager.triggerWrapperLifecycle(FEATURE_A, "WrapperStart");

      expect(statusChanges).toEqual(["busy", "idle", "none", "idle"]);
    });

    it("reports the prompt delivered on the first SessionStart only", async () => {
      const workspace = testPath("/workspace/feature-a").toNative();
      const port = await serverManager.startServer(refOf(workspace));
      const onDelivered = vi.fn();

      await serverManager.setInitialPrompt(
        refOf(workspace),
        { prompt: "Build a feature" },
        onDelivered
      );

      // The terminal opening is not enough: the app could still quit before claude runs.
      serverManager.triggerWrapperLifecycle(refOf(workspace), "WrapperStart");
      expect(onDelivered).not.toHaveBeenCalled();

      await sendHook(port, "SessionStart", { workspaceRef: refOf(workspace) });
      await sendHook(port, "SessionStart", { workspaceRef: refOf(workspace) });
      expect(onDelivered).toHaveBeenCalledTimes(1);
    });

    it("setInitialPrompt handles mkdtemp failure gracefully", async () => {
      await serverManager.startServer(FEATURE_A);

      // Make mkdtemp throw an error
      mockFileSystem.$.mkdtempShouldFail = true;

      // Should not throw - logs error and continues
      await expect(
        serverManager.setInitialPrompt(FEATURE_A, {
          prompt: "Test",
        })
      ).resolves.not.toThrow();

      // Path should not be set since mkdtemp failed
      const path = serverManager.getInitialPromptPath(FEATURE_A);
      expect(path).toBeUndefined();

      // Reset for other tests
      mockFileSystem.$.mkdtempShouldFail = false;
    });
  });

  describe("no-session marker", () => {
    it("setNoSessionMarker stores path retrievable via getNoSessionMarkerPath", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.setNoSessionMarker(FEATURE_A);

      const path = serverManager.getNoSessionMarkerPath(FEATURE_A);
      expect(path).toBeDefined();
      expect(path?.toString()).toContain("claude/no-session/");
    });

    it("getNoSessionMarkerPath returns undefined when no marker set", async () => {
      await serverManager.startServer(FEATURE_A);

      const path = serverManager.getNoSessionMarkerPath(FEATURE_A);
      expect(path).toBeUndefined();
    });

    it("getNoSessionMarkerPath returns undefined for unknown workspace", () => {
      const path = serverManager.getNoSessionMarkerPath(
        refOf(testPath("/workspace/unknown").toNative())
      );
      expect(path).toBeUndefined();
    });

    it("setNoSessionMarker logs warning for unknown workspace", async () => {
      await expect(
        serverManager.setNoSessionMarker(refOf(testPath("/workspace/unknown").toNative()))
      ).resolves.not.toThrow();
    });

    it("marker file is created as empty file", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.setNoSessionMarker(FEATURE_A);

      const path = serverManager.getNoSessionMarkerPath(FEATURE_A);
      expect(path).toBeDefined();

      const content = await mockFileSystem.readFile(path!);
      expect(content).toBe("");
    });
  });

  describe("permission mode", () => {
    /** The permission-mode file's content, once a write has landed. */
    async function modeFile(workspace: WorkspaceRef): Promise<string> {
      return vi.waitFor(() =>
        mockFileSystem.readFile(serverManager.getPermissionModePath(workspace))
      );
    }

    it("writes a restored mode to the file the wrapper reads", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.trackPermissionMode(FEATURE_A, "bypassPermissions", undefined);

      expect(await mockFileSystem.readFile(serverManager.getPermissionModePath(FEATURE_A))).toBe(
        "bypassPermissions"
      );
    });

    it("writes no file while no mode is known", async () => {
      await serverManager.startServer(FEATURE_A);

      await serverManager.trackPermissionMode(FEATURE_A, undefined, vi.fn());

      await expect(
        mockFileSystem.readFile(serverManager.getPermissionModePath(FEATURE_A))
      ).rejects.toThrow();
    });

    it("records a mode a hook reports and passes it on", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      const onChange = vi.fn();
      await serverManager.trackPermissionMode(FEATURE_A, undefined, onChange);

      await sendHook(port, "UserPromptSubmit", {
        workspaceRef: FEATURE_A,
        permission_mode: "plan",
      });

      expect(onChange).toHaveBeenCalledWith("plan");
      expect(await modeFile(FEATURE_A)).toBe("plan");
    });

    it("follows a switch to another mode (Shift+Tab), the last one winning", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      const onChange = vi.fn();
      await serverManager.trackPermissionMode(FEATURE_A, "bypassPermissions", onChange);

      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        permission_mode: "acceptEdits",
      });
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A, permission_mode: "plan" });

      expect(onChange.mock.calls).toEqual([["acceptEdits"], ["plan"]]);
      await vi.waitFor(async () => expect(await modeFile(FEATURE_A)).toBe("plan"));
    });

    it("passes on only a change: the restored mode reported again is not one", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      const onChange = vi.fn();
      await serverManager.trackPermissionMode(FEATURE_A, "bypassPermissions", onChange);

      await sendHook(port, "UserPromptSubmit", {
        workspaceRef: FEATURE_A,
        permission_mode: "bypassPermissions",
      });

      expect(onChange).not.toHaveBeenCalled();
    });

    it("ignores the mode a sub-agent's hook reports", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      const onChange = vi.fn();
      await serverManager.trackPermissionMode(FEATURE_A, "bypassPermissions", onChange);

      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        agent_id: "sub-1",
        permission_mode: "plan",
      });

      expect(onChange).not.toHaveBeenCalled();
      expect(await modeFile(FEATURE_A)).toBe("bypassPermissions");
    });

    it("keeps tracking the mode across restartServer", async () => {
      const port = await serverManager.startServer(FEATURE_A);
      const onChange = vi.fn();
      await serverManager.trackPermissionMode(FEATURE_A, "plan", onChange);

      await serverManager.restartServer(FEATURE_A);
      await sendHook(port, "UserPromptSubmit", {
        workspaceRef: FEATURE_A,
        permission_mode: "plan",
      });
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A, permission_mode: "default" });

      expect(onChange.mock.calls).toEqual([["default"]]);
      await vi.waitFor(async () => expect(await modeFile(FEATURE_A)).toBe("default"));
    });
  });

  describe("background sub-agents (via Stop.background_tasks)", () => {
    const WS = testPath("/workspace/feature-a").toNative();

    /** Background sub-agent entry as carried by the Stop payload (Claude Code 2.1.202). */
    function subagentTask(id = "sub-1"): Record<string, unknown> {
      return {
        id,
        type: "subagent",
        status: "running",
        description: "work",
        agent_type: "general-purpose",
      };
    }
    /** Stop payload carrying the given still-running background tasks. */
    function stopWith(tasks: Record<string, unknown>[]): Record<string, unknown> {
      return { workspaceRef: refOf(WS), background_tasks: tasks };
    }
    async function start(): Promise<{ port: number; statusChanges: AgentActivity[] }> {
      const { port, statusChanges } = await startCapturing(refOf(WS));
      await sendHook(port, "SessionStart", { workspaceRef: refOf(WS) });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      return { port, statusChanges };
    }

    it("Stop with a running background sub-agent stays busy", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("a background sub-agent keeps busy unconditionally (no ch-bg escape hatch)", async () => {
      // Sub-agents are unconditional agent work: unlike shells they cannot be
      // opted out via the ch-bg wrapper, so a running sub-agent always suppresses idle.
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      expect(lastStatus(statusChanges)).toBe("busy");
    });

    it("a notifying hold goes idle at the Stop, then busy once the user has seen it", async () => {
      const { port, statusChanges } = await start();
      serverManager.holdBusy(refOf(WS), true);
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);

      serverManager.noticeSeen(refOf(WS));
      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("seeing a plain idle changes nothing", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([]));
      serverManager.noticeSeen(refOf(WS));
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("StopFailure surfaces idle even with a sub-agent running (main agent errored)", async () => {
      // StopFailure carries no background_tasks; the main agent hit an API error
      // and needs the user, so surface idle regardless of background work.
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      await sendHook(port, "StopFailure", { workspaceRef: refOf(WS) });
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("StopFailure without sub-agents transitions to idle", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "StopFailure", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("reports how many agents work while busy, and again when that changes", async () => {
      const { port } = await start();
      const reports: (readonly [AgentActivity, number | undefined])[] = [];
      serverManager.onStatusChange(refOf(WS), (status, agents) => reports.push([status, agents]));
      const sub = (id: string) => ({ workspaceRef: refOf(WS), agent_id: id });

      await sendHook(port, "SubagentStart", sub("sub-1"));
      await sendHook(port, "SubagentStart", sub("sub-2"));
      await sendHook(port, "PostToolUse", sub("sub-2"));
      await sendHook(port, "SubagentStop", sub("sub-1"));
      await sendHook(port, "SubagentStop", sub("sub-2"));
      await sendHook(port, "Stop", stopWith([]));
      expect(reports).toEqual([
        ["busy", 2],
        ["busy", 3],
        ["busy", 2],
        ["busy", 1],
        ["idle", undefined],
      ]);
    });

    it("reports no agent working while only a background shell keeps it busy", async () => {
      const { port } = await start();
      const reports: (readonly [AgentActivity, number | undefined])[] = [];
      serverManager.onStatusChange(refOf(WS), (status, agents) => reports.push([status, agents]));
      const shell = { id: "sh-1", type: "shell", status: "running", command: "pnpm test" };

      await sendHook(port, "Stop", stopWith([shell]));
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", stopWith([]));
      expect(reports).toEqual([
        ["busy", 0],
        ["busy", 1],
        ["idle", undefined],
      ]);
    });

    it("SubagentStart/SubagentStop do not drive status", async () => {
      const { port, statusChanges } = await start();
      // The sub-agent lifecycle hooks no longer move status; busy-ness is derived
      // from the Stop payload instead.
      await sendHook(port, "SubagentStart", { workspaceRef: refOf(WS), agent_id: "sub-1" });
      await sendHook(port, "SubagentStop", { workspaceRef: refOf(WS), agent_id: "sub-1" });
      expect(statusChanges).toEqual(["idle", "busy"]);

      // A subsequent empty Stop goes idle normally.
      await sendHook(port, "Stop", stopWith([]));
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("SubagentStop without prior SubagentStart is a safe no-op", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      // SubagentStop for unknown agent — should not crash or change status
      await sendHook(port, "SubagentStop", {
        workspaceRef: FEATURE_A,
        agent_id: "unknown-agent",
      });

      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("SubagentStart without agent_id is ignored", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });

      // SubagentStart without agent_id — no tracking
      await sendHook(port, "SubagentStart", { workspaceRef: FEATURE_A });

      // Stop should go idle normally (no sub-agents tracked)
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("full cycle: Stop(sub-agent running) → resume → Stop([]) → single idle", async () => {
      // Matches the real trace: the first Stop carries the still-running sub-agent
      // (suppressed → busy); once it finishes, the agent resumes (UserPromptSubmit)
      // and the next Stop carries no tasks → the one true idle.
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", stopWith([]));

      // Only one idle transition — no false idle blip while the sub-agent ran.
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("WrapperEnd clears the background-task stash", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()])); // suppressed → busy

      // WrapperEnd — clears background-task state
      serverManager.triggerWrapperLifecycle(refOf(WS), "WrapperEnd");
      expect(statusChanges).toEqual(["idle", "busy", "none"]);

      // New session: an empty Stop goes idle normally (stash was cleared).
      serverManager.triggerWrapperLifecycle(refOf(WS), "WrapperStart");
      await sendHook(port, "SessionStart", { workspaceRef: refOf(WS) });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", stopWith([]));

      expect(statusChanges).toEqual(["idle", "busy", "none", "idle", "busy", "idle"]);
    });

    it("SessionEnd clears the background-task stash", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()])); // suppressed → busy
      await sendHook(port, "SessionEnd", { workspaceRef: refOf(WS) });

      expect(statusChanges).toEqual(["idle", "busy", "none"]);
    });

    it("no leak: a later empty Stop goes idle even without a SubagentStop", async () => {
      // The old ID-set model needed defensive cleanup for a sub-agent that crashed
      // without emitting SubagentStop. The Stop snapshot can't leak: the next
      // empty Stop is ground truth, so no orphan can pin the workspace busy.
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()])); // busy
      // No SubagentStop ever arrives; the agent resumes and stops with no tasks.
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", stopWith([]));

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("mixed tasks: a shell (config off) is ignored but a co-running sub-agent keeps busy", async () => {
      // Default manager has the shell toggle off, so the shell alone wouldn't
      // suppress — but the sub-agent is unconditional, so the workspace stays busy.
      const { port, statusChanges } = await start();
      await sendHook(
        port,
        "Stop",
        stopWith([
          {
            id: "sh",
            type: "shell",
            status: "running",
            description: "dev",
            command: "npm run dev",
          },
          subagentTask(),
        ])
      );
      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("idle_prompt after a suppressed Stop (sub-agent running) stays busy", async () => {
      // Claude Code fires idle_prompt ~60s after the main thread goes quiet; while
      // a background sub-agent runs it's just the lagging echo of the suppressed
      // Stop and must not blip to idle.
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      await sendHook(port, "Notification", {
        workspaceRef: refOf(WS),
        notification_type: "idle_prompt",
      });
      expect(lastStatus(statusChanges)).toBe("busy");

      // Sub-agent finishes, main agent resumes and finishes → single idle transition.
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", stopWith([]));
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("AskUserQuestion idle survives concurrent sub-agent tool activity", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // Real trace: the main agent dispatches background sub-agents, then asks the
      // user a question. While the question is open, the sub-agents' own tool
      // calls emit PostToolUse (→busy) on this same workspace bridge — which used
      // to stomp the ask-user idle. They must now be suppressed so the workspace
      // stays idle until the user actually answers.
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "SubagentStart", {
        workspaceRef: FEATURE_A,
        agent_id: "sub-1",
      });
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });
      expect(lastStatus(statusChanges)).toBe("idle");

      // Concurrent sub-agent tool traffic — none of this may flip us to busy.
      await sendHook(port, "PostToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "Agent",
      });
      await sendHook(port, "PostToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "WebSearch",
      });
      expect(lastStatus(statusChanges)).toBe("idle");

      // The user answers → PostToolUse(AskUserQuestion) returns to busy.
      await sendHook(port, "PostToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("AskUserQuestion idle is not resolved by a concurrent sub-agent PreToolUse", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      // AskUserQuestion also fires its own PermissionRequest. The generic
      // permission flow would let the *next* PreToolUse (here a sub-agent's)
      // resolve it back to busy — that must not happen while parked.
      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "SubagentStart", {
        workspaceRef: FEATURE_A,
        agent_id: "sub-1",
      });
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });
      await sendHook(port, "PermissionRequest", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });
      // A sub-agent starts a tool while the question is open.
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "Bash",
      });
      expect(lastStatus(statusChanges)).toBe("idle");

      await sendHook(port, "PostToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("AskUserQuestion unparks (→busy) on PostToolUseFailure so the flag can't stick", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "PreToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });
      expect(lastStatus(statusChanges)).toBe("idle");

      // The question is cancelled/errors → PostToolUseFailure must clear the park.
      await sendHook(port, "PostToolUseFailure", {
        workspaceRef: FEATURE_A,
        tool_name: "AskUserQuestion",
      });
      expect(lastStatus(statusChanges)).toBe("busy");

      // Subsequent normal work is no longer suppressed to idle.
      await sendHook(port, "PostToolUse", {
        workspaceRef: FEATURE_A,
        tool_name: "Bash",
      });

      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    // The prompt-suggestion fork: after every interactive turn Claude forks a
    // hidden agent that runs the session's hooks with an agent_id of its own,
    // and tools it tries are denied after PreToolUse with nothing following.
    // Payload shape as captured from 2.1.280.
    const FORK = "a3a67cfd1366e79fc";

    it("a fork's AskUserQuestion does not park a workspace kept busy by a sub-agent", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", stopWith([subagentTask()]));
      await sendHook(port, "PreToolUse", {
        workspaceRef: refOf(WS),
        agent_id: FORK,
        tool_name: "AskUserQuestion",
      });
      expect(lastStatus(statusChanges)).toBe("busy");

      // Nor is anything swallowed afterwards: the sub-agent's work still counts.
      await sendHook(port, "PostToolUse", { workspaceRef: refOf(WS), tool_name: "WebFetch" });
      await sendHook(port, "Notification", {
        workspaceRef: refOf(WS),
        notification_type: "idle_prompt",
      });
      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("a fork's AskUserQuestion after an idle Stop leaves the workspace idle", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", { workspaceRef: refOf(WS) });
      await sendHook(port, "PreToolUse", {
        workspaceRef: refOf(WS),
        agent_id: FORK,
        tool_name: "AskUserQuestion",
      });
      // The next real prompt still starts a turn: no park is left behind.
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("a fork's tool call after an idle Stop does not flip the workspace busy", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "Stop", { workspaceRef: refOf(WS) });
      // "PreToolUse while idle → busy" is for the main agent's untracked turns;
      // no Stop would ever follow the fork's call to end that busy.
      await sendHook(port, "PreToolUse", {
        workspaceRef: refOf(WS),
        agent_id: FORK,
        tool_name: "Read",
      });
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("a sub-agent's PostToolUse(AskUserQuestion) does not lift the main agent's park", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "PreToolUse", { workspaceRef: refOf(WS), tool_name: "AskUserQuestion" });
      await sendHook(port, "PostToolUse", {
        workspaceRef: refOf(WS),
        agent_id: "sub-1",
        tool_name: "AskUserQuestion",
      });
      expect(lastStatus(statusChanges)).toBe("idle");

      await sendHook(port, "PostToolUse", {
        workspaceRef: refOf(WS),
        tool_name: "AskUserQuestion",
      });
      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy"]);
    });

    it("the main agent's Stop lifts a dropped AskUserQuestion park while sub-agents run", async () => {
      // Real trace: a message arriving mid-tool started a second turn branch that
      // asked a question; the first branch then ended the turn and the question
      // vanished with no PostToolUse. The Stop must unpark, and the still-running
      // sub-agents keep the workspace busy instead of their activity being
      // suppressed to idle.
      const { port, statusChanges } = await start();
      await sendHook(port, "PreToolUse", { workspaceRef: refOf(WS), tool_name: "AskUserQuestion" });
      expect(lastStatus(statusChanges)).toBe("idle");

      await sendHook(port, "Stop", stopWith([subagentTask()]));
      expect(lastStatus(statusChanges)).toBe("busy");

      // The idle_prompt echo stays suppressed; the sub-agents' end still goes idle.
      await sendHook(port, "Notification", {
        workspaceRef: refOf(WS),
        notification_type: "idle_prompt",
      });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", stopWith([]));
      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy", "idle"]);
    });

    it("the main agent's Stop lifts a dropped park with nothing running (stays idle)", async () => {
      const { port, statusChanges } = await start();
      await sendHook(port, "PreToolUse", { workspaceRef: refOf(WS), tool_name: "AskUserQuestion" });
      await sendHook(port, "Stop", stopWith([]));
      expect(lastStatus(statusChanges)).toBe("idle");

      // No park is left behind: a later sub-agent-free tool call is not suppressed.
      await sendHook(port, "PreToolUse", { workspaceRef: refOf(WS), tool_name: "Bash" });
      expect(lastStatus(statusChanges)).toBe("busy");
    });

    it("Stop without sub-agents still transitions to idle normally", async () => {
      const { port, statusChanges } = await startCapturing(FEATURE_A);

      await sendHook(port, "SessionStart", { workspaceRef: FEATURE_A });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: FEATURE_A });
      await sendHook(port, "Stop", { workspaceRef: FEATURE_A });

      // Normal flow — no sub-agents, Stop goes idle
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });
  });

  describe("busy→idle edge for untracked (bash-mode) turns", () => {
    const WS = testPath("/workspace/feature-a").toNative();
    async function startIdle(): Promise<{ port: number; statusChanges: AgentActivity[] }> {
      const { port, statusChanges } = await startCapturing(refOf(WS));
      await sendHook(port, "SessionStart", { workspaceRef: refOf(WS) }); // → idle
      return { port, statusChanges };
    }

    it("main-agent Stop while idle emits a synthetic busy→idle edge", async () => {
      const { port, statusChanges } = await startIdle();
      // Bash-mode turn: only a Stop fires, and the workspace is already idle.
      await sendHook(port, "Stop", { workspaceRef: refOf(WS) });
      // Synchronous edge — the busy→idle transition (which fires the done signal).
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("two bash-mode turns emit two edges", async () => {
      const { port, statusChanges } = await startIdle();
      await sendHook(port, "Stop", { workspaceRef: refOf(WS) });
      await sendHook(port, "Stop", { workspaceRef: refOf(WS) });
      expect(statusChanges).toEqual(["idle", "busy", "idle", "busy", "idle"]);
    });

    it("a sub-agent Stop (carries agent_id) while idle is ignored (no edge)", async () => {
      const { port, statusChanges } = await startIdle();
      await sendHook(port, "Stop", { workspaceRef: refOf(WS), agent_id: "sub-1" });
      expect(statusChanges).toEqual(["idle"]);
    });

    it("a normal turn (UserPromptSubmit → Stop) emits a single edge, not a synthetic one", async () => {
      const { port, statusChanges } = await startIdle();
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WS) }); // busy
      await sendHook(port, "Stop", { workspaceRef: refOf(WS) }); // busy → idle (real)
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });
  });

  describe("background shell handling (ch-bg wrapper)", () => {
    const WORKSPACE = testPath("/workspace/feature-a").toNative();

    /** Background task entry as carried by the Stop payload (Claude Code 2.1.170). */
    function shellTask(command: string): Record<string, unknown> {
      return { id: "task-1", type: "shell", status: "running", description: command, command };
    }

    /** Stop payload with the given still-running background tasks. */
    function stopWithTasks(tasks: Record<string, unknown>[]): Record<string, unknown> {
      return { workspaceRef: refOf(WORKSPACE), background_tasks: tasks };
    }

    function createManager(): ClaudeCodeServerManager {
      return new ClaudeCodeServerManager({
        localSocketClient: createLocalSocketClientMock(),
        portManager: mockPortManager,
        pathProvider: mockPathProvider,
        fileSystem: mockFileSystem,
        logger: SILENT_LOGGER,
        config: { hookHandlerPath: testPath("/mock/hook-handler.js").toNative() },
      });
    }

    async function startBusyWorkspace(manager: ClaudeCodeServerManager): Promise<{
      port: number;
      statusChanges: AgentActivity[];
    }> {
      const port = await manager.startServer(refOf(WORKSPACE));
      const statusChanges: AgentActivity[] = [];
      manager.onStatusChange(refOf(WORKSPACE), (status) => {
        // A busy repeated only says that another number of agents works.
        if (status === "busy" && statusChanges.at(-1) === "busy") return;
        statusChanges.push(status);
      });
      await sendHook(port, "SessionStart", { workspaceRef: refOf(WORKSPACE) });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WORKSPACE) });
      return { port, statusChanges };
    }

    it("unwrapped running background shell stays busy by default", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([shellTask("npx tsx ship-wait.ts 512")]));

      expect(statusChanges).toEqual(["idle", "busy"]);
    });

    it("Stop with no background tasks goes idle", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([]));

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("Stop without a background_tasks field goes idle", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", { workspaceRef: refOf(WORKSPACE) });

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("idle_prompt Notification after a suppressed Stop stays busy", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([shellTask("npx tsx ship-wait.ts 512")]));
      // ~60s after Stop, Claude Code sends an idle_prompt notification
      await sendHook(port, "Notification", {
        workspaceRef: refOf(WORKSPACE),
        notification_type: "idle_prompt",
      });

      expect(lastStatus(statusChanges)).toBe("busy");
    });

    it("full cycle — resume after shell exit, final Stop goes idle", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([shellTask("npx tsx ship-wait.ts 512")]));
      // Shell exits → harness re-invokes the agent with the task notification
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WORKSPACE) });
      await sendHook(port, "Stop", stopWithTasks([]));

      // Exactly one idle transition — no false idle while waiting
      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("ch-bg: a wrapped background shell (dev server) goes idle", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([shellTask("ch-bg npm run serve")]));

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("ch-bg: the marker is detected inside a bash -c invocation", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(
        port,
        "Stop",
        stopWithTasks([shellTask('bash -c "ch-bg python3 -m http.server 8000"')])
      );

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("ch-bg: one unwrapped shell among wrapped ones still keeps busy", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(
        port,
        "Stop",
        stopWithTasks([shellTask("ch-bg npm run serve"), shellTask("npx tsx ship-wait.ts 512")])
      );

      expect(lastStatus(statusChanges)).toBe("busy");
    });

    it("non-shell task types do not keep busy", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(
        port,
        "Stop",
        stopWithTasks([{ id: "agent-1", type: "agent", status: "running" }])
      );

      expect(statusChanges).toEqual(["idle", "busy", "idle"]);
    });

    it("real user prompt clears the stash — idle_prompt then goes idle", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([shellTask("pnpm dev")]));
      expect(lastStatus(statusChanges)).toBe("busy");

      // User re-engages; agent goes busy, then the turn ends at its idle prompt
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WORKSPACE) });
      await sendHook(port, "Notification", {
        workspaceRef: refOf(WORKSPACE),
        notification_type: "idle_prompt",
      });

      expect(lastStatus(statusChanges)).toBe("idle");
    });

    it("StopFailure goes idle even with a running background shell (API error needs the user)", async () => {
      // StopFailure is an API error and carries no background_tasks in practice;
      // even if one is present it must not suppress — the stuck main agent needs
      // the user, so we surface idle regardless of background work.
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "StopFailure", stopWithTasks([shellTask("npx tsx ship-wait.ts 512")]));

      expect(lastStatus(statusChanges)).toBe("idle");
    });

    it("WrapperEnd clears the stash", async () => {
      serverManager = createManager();
      const { port, statusChanges } = await startBusyWorkspace(serverManager);

      await sendHook(port, "Stop", stopWithTasks([shellTask("pnpm dev")]));
      serverManager.triggerWrapperLifecycle(refOf(WORKSPACE), "WrapperEnd");

      // New session: idle_prompt is not suppressed by the stale stash
      serverManager.triggerWrapperLifecycle(refOf(WORKSPACE), "WrapperStart");
      await sendHook(port, "SessionStart", { workspaceRef: refOf(WORKSPACE) });
      await sendHook(port, "UserPromptSubmit", { workspaceRef: refOf(WORKSPACE) });
      await sendHook(port, "Stop", { workspaceRef: refOf(WORKSPACE) });

      expect(statusChanges).toEqual(["idle", "busy", "none", "idle", "busy", "idle"]);
    });
  });
});
