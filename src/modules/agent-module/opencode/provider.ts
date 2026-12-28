/**
 * OpenCode Provider - manages a single OpenCode client connection per workspace.
 *
 * Each workspace has exactly one managed OpenCode server. The provider handles:
 * - Client connection lifecycle
 * - Session creation and tracking
 * - Status aggregation (idle/busy counts)
 * - Pending user request tracking (permissions, questions) for status display
 */

import type {
  AgentMessage,
  AgentMessageOptions,
  AgentProvider,
  AgentSessionInfo,
  StatusCallback,
} from "../types";
import type { IDisposable, Unsubscribe, ClientStatus, Result, Session } from "./types";
import { OpenCodeClient, type UserRequestEvent } from "./client";
import type { OpenCodeWireInfo } from "./server-manager";
import { OpenCodeError } from "../../../shared/errors/service-errors";
import { findMatchingSession, realSessionTitle } from "./session-utils";
import { err } from "./types";
import { countsToStatus } from "../status-utils";
import type { Logger } from "../../../boundaries/platform/logging";
import { AgentUnreachableError } from "../types";
import { ConditionWaiters } from "../wait-until";
import type { WorkspaceRef } from "../../../intents/contract";
import type { Path } from "../../../utils/path/path";
import { getErrorMessage } from "../../../shared/error-utils";

/**
 * Per-workspace provider that manages a single OpenCode client connection.
 * Each workspace has exactly one managed OpenCode server.
 *
 * Implements AgentProvider interface for use in the agent abstraction layer.
 */
export class OpenCodeProvider implements AgentProvider, IDisposable {
  private client: OpenCodeClient | null = null;
  private clientStatus: ClientStatus = "idle";
  private readonly logger: Logger;

  /**
   * Port of the OpenCode server for this workspace.
   * Set during connect(), preserved during restart.
   */
  private _port: number | null = null;

  /**
   * The wire the workspace's server speaks, captured at connect() and
   * preserved during restart. The server manager owns the truth; this is the
   * snapshot the client and the terminal environment were built from.
   */
  private _wire: OpenCodeWireInfo = { major: 1, password: undefined };

  /**
   * Primary session ID for this workspace.
   * Created or found during connect(), preserved during restart.
   */
  private _primarySessionId: string | null = null;

  /**
   * Whether TUI has attached (first MCP request received).
   * Used to determine when to show status vs "none".
   */
  private tuiAttached = false;

  /**
   * Session to port mapping for user request correlation.
   * Map<sessionId, port>
   */
  private readonly sessionToPort = new Map<string, number>();
  /**
   * Requests each session is waiting on the user for: a permission prompt or a
   * question from OpenCode's `question` tool.
   * Map<sessionId, Set<requestId>>
   * A session waiting on the user should display as idle (green indicator).
   */
  private readonly pendingRequests = new Map<string, Set<string>>();
  /**
   * Callbacks to notify when status changes.
   */
  private readonly statusChangeListeners = new Set<StatusCallback>();

  /** Session title subscribers, and the title last reported to them. */
  private readonly titleChangeListeners = new Set<(title: string) => void>();
  private reportedTitle: string | undefined;

  /** Senders waiting for the agent to become reachable (see {@link sendMessage}). */
  private readonly readyWaiters = new ConditionWaiters();

  /**
   * @param workspaceRef - The workspace, as the agent and every `ch` it runs name it
   * @param workspacePath - Its directory, which the server's sessions are matched against
   * @param getWireInfo - The server's wire and password, read when connecting
   */
  constructor(
    private readonly workspaceRef: WorkspaceRef,
    private readonly workspacePath: Path,
    logger: Logger,
    private readonly getWireInfo: () => OpenCodeWireInfo | undefined = () => undefined
  ) {
    // Everything this provider (and its wire client) logs is about its one workspace.
    this.logger = logger.scoped({ workspace: workspaceRef });
  }

  /**
   * Returns the primary session info for this workspace.
   * Returns null if not initialized or if session creation failed.
   */
  getSession(): AgentSessionInfo | null {
    if (this._port === null || this._primarySessionId === null) {
      return null;
    }
    return { port: this._port, sessionId: this._primarySessionId };
  }

  /**
   * Get environment variables needed for terminal integration.
   * These are set by the sidekick extension for all new terminals.
   */
  getEnvironmentVariables(): Record<string, string> {
    const session = this.getSession();
    if (!session) {
      return {};
    }
    const envVars: Record<string, string> = {
      _CH_OPENCODE_PORT: String(session.port),
      _CH_OPENCODE_SESSION_ID: session.sessionId,
      // Which wire the server speaks — `ch opencode` builds its arguments by
      // it (`attach` for 1.x, `--server` for 2.x).
      _CH_OPENCODE_MAJOR: String(this._wire.major),
      // The workspace's ref, for every `ch` the agent runs. Also how the sidekick
      // recognises a running agent terminal after an extension host restart
      // (findRunningAgentTerminal) — keep it set.
      _CH_WORKSPACE: this.workspaceRef,
    };
    // 2.x only: the server's password. The wrapper hands it to the spawned
    // opencode as OPENCODE_PASSWORD, the name the TUI reads. It keeps other
    // local processes off the server; it is no secret from the agent — this
    // terminal holds it, and the server's own tool commands inherit it.
    if (this._wire.password !== undefined) {
      envVars._CH_OPENCODE_PASSWORD = this._wire.password;
    }
    return envVars;
  }

  /**
   * Mark agent as active for this workspace.
   * Called when the first MCP request is received.
   */
  markActive(): void {
    if (!this.tuiAttached) {
      this.tuiAttached = true;
      this.notifyStatusChange();
      this.readyWaiters.notify();
    }
  }

  /**
   * Queue a message on the workspace's primary session.
   *
   * Reachable means what the user sees as a running agent: a connected server
   * with a session, and the TUI attached. The server outlives a closed agent
   * terminal, but a message sent then would run with nobody watching, so it
   * fails the same way as for Claude. The sender is named in a tag on the first
   * line — OpenCode has no envelope for it; the user's own words (an initial
   * prompt, no sender) go untagged. OpenCode applies a model and a named agent
   * per message, so the message carries them.
   */
  async sendMessage(message: AgentMessage, options: AgentMessageOptions): Promise<void> {
    const reachable = await this.readyWaiters.waitUntil(
      () => this.client !== null && this._primarySessionId !== null && this.tuiAttached,
      options.waitMs
    );
    const sessionId = this._primarySessionId;
    if (!reachable || this.client === null || sessionId === null) {
      throw new AgentUnreachableError(
        "No OpenCode session is running in this workspace (its agent terminal is closed, " +
          "or the agent has not started yet)."
      );
    }

    const result = await this.client.sendPromptAsync(
      sessionId,
      message.from === undefined ? message.text : `[from ${message.from}] ${message.text}`,
      {
        ...(message.agentName !== undefined && { agent: message.agentName }),
        ...(message.model !== undefined && { model: message.model }),
      }
    );
    if (!result.ok) throw result.error;
    this.logger.info("Message queued on OpenCode session", {
      sessionId,
      from: message.from ?? "(the user)",
      length: message.text.length,
    });
  }

  /**
   * Detach the TUI without stopping the SDK server.
   * Called when the agent terminal closes (sidekick "close" lifecycle): sets
   * tuiAttached=false so status reports "none", while keeping the SDK server and
   * session state alive so the user can re-attach. Idempotent.
   */
  detachTui(): void {
    if (this.tuiAttached) {
      this.tuiAttached = false;
      this.notifyStatusChange();
    }
  }

  /**
   * Hold the workspace busy across the root session's coming idle while `[bg]`
   * child sessions still run (`ch ws status set busy`); with `notify`, idle
   * first until the user has seen it. A no-op before the client exists.
   */
  holdBusy(notify: boolean): void {
    this.client?.holdBusy(notify);
  }

  /** The user saw the workspace idle and moved on (see the client's noticeSeen). */
  noticeSeen(): void {
    this.client?.noticeSeen();
  }

  /**
   * Get effective counts accounting for pending user requests.
   * A session waiting on the user counts as idle.
   * Returns { idle: 0, busy: 0 } if TUI has not attached yet (no MCP request received).
   */
  getEffectiveCounts(): { idle: number; busy: number } {
    // No client or TUI not attached yet - show "none"
    if (!this.client || !this.tuiAttached) {
      return { idle: 0, busy: 0 };
    }

    // TUI attached - show status based on client state
    // If no sessions yet, show as idle (ready to use)
    if (this.sessionToPort.size === 0) {
      return { idle: 1, busy: 0 };
    }

    // Check if any session is waiting on the user
    const hasRequestPending = [...this.sessionToPort.keys()].some((sessionId) =>
      this.pendingRequests.has(sessionId)
    );

    if (hasRequestPending) {
      return { idle: 1, busy: 0 };
    }

    if (this.clientStatus === "idle") {
      return { idle: 1, busy: 0 };
    }

    return { idle: 0, busy: 1 };
  }

  /**
   * Connect to the OpenCode server at the given port.
   * Creates OpenCodeClient, finds or creates a session, and connects to SSE.
   * Handles connection failures gracefully - client will still be created
   * but may not receive real-time updates.
   */
  async connect(port: number): Promise<void> {
    if (this.client) return;

    // Store the port and the wire the server speaks.
    this._port = port;
    this._wire = this.getWireInfo() ?? { major: 1, password: undefined };

    const client = this.createClient();
    this.client = client;

    try {
      // List existing sessions to find a matching one
      const sessionsResult = await client.listSessions();
      if (sessionsResult.ok) {
        const matchingSession = findMatchingSession(
          sessionsResult.value,
          this.workspacePath.toString()
        );
        if (matchingSession) {
          this._primarySessionId = matchingSession.id;
          client.addRootSession(matchingSession.id);
          this.handleTitle(realSessionTitle(matchingSession.title));
          this.logger.info("Found existing session", { sessionId: matchingSession.id });
        } else {
          // No matching session found, create a new one
          await this.createNewSession(client);
        }
      } else {
        // listSessions failed, try to create a new session instead
        this.logger.warn("Failed to list sessions, creating new session", {
          error: sessionsResult.error.message,
        });
        await this.createNewSession(client);
      }

      // Connect to the event stream for real-time updates
      await client.connect();
    } catch (error) {
      // Connection failed - client is still created but may not have real-time updates
      // This can happen if the server is not ready yet or network issues
      // The client can retry later or will receive updates when connection is established
      this.logger.warn("Failed to initialize client", {
        error: getErrorMessage(error),
      });
    }
    // The primary session may be what a waiting sender still lacked.
    this.readyWaiters.notify();
  }

  /**
   * Build a client for the stored port and wire, wired to this provider's
   * event handling. Callers own assigning it to {@link client}.
   */
  private createClient(): OpenCodeClient {
    if (this._port === null) {
      throw new Error("Cannot create a client before connect() stored a port");
    }
    const client = new OpenCodeClient(this._port, this.logger, {
      major: this._wire.major,
      ...(this._wire.password !== undefined && { password: this._wire.password }),
      ...(this._wire.mcpServer !== undefined && { mcpServer: this._wire.mcpServer }),
      directory: this.workspacePath.toString(),
    });

    // Subscribe to status changes from client
    client.onStatusChanged((status) => this.handleStatusChanged(status));
    client.onWorkingAgentsChanged(() => this.notifyStatusChange());
    client.onTitleChanged((title) => this.handleTitle(title));
    // Subscribe to session events for user request correlation
    client.onSessionEvent((event) => this.handleSessionEvent(this._port!, event));
    // Subscribe to user request events
    client.onUserRequestEvent((event) => this.handleUserRequestEvent(event));
    return client;
  }

  /**
   * Create a new session and store it as the primary session.
   * Logs the outcome; failures are non-fatal (provider works without a session).
   */
  private async createNewSession(client: OpenCodeClient): Promise<void> {
    const createResult = await client.createSession();
    if (createResult.ok) {
      this._primarySessionId = createResult.value.id;
      this.logger.info("Created new session", { sessionId: createResult.value.id });
    } else {
      this.logger.error("Failed to create session", { error: createResult.error.message });
    }
  }

  /**
   * Fetch initial status from the client.
   * Uses the getStatus() API that returns aggregated ClientStatus.
   */
  async fetchStatus(): Promise<void> {
    if (!this.client) {
      return;
    }

    const result = await this.client.getStatus();
    if (result.ok) {
      this.clientStatus = result.value;
    }
  }

  /**
   * Subscribe to status changes.
   * Callback receives computed status ("none" | "idle" | "busy"), and while busy
   * how many agents work.
   * Returns an unsubscribe function.
   */
  onStatusChange(callback: StatusCallback): Unsubscribe {
    this.statusChangeListeners.add(callback);
    return () => this.statusChangeListeners.delete(callback);
  }

  /**
   * Subscribe to the title of the workspace's sessions: the session found at
   * connect, and each real title a root session gets from then on. A
   * subscriber is told the current title at once: the session is found before
   * the provider is registered.
   */
  onTitleChange(callback: (title: string) => void): Unsubscribe {
    this.titleChangeListeners.add(callback);
    if (this.reportedTitle !== undefined) callback(this.reportedTitle);
    return () => this.titleChangeListeners.delete(callback);
  }

  /** Report a session title, unless it is none or the one reported last. */
  private handleTitle(title: string | undefined): void {
    if (title === undefined || title === this.reportedTitle) return;
    this.reportedTitle = title;
    for (const listener of this.titleChangeListeners) {
      listener(title);
    }
  }

  /**
   * Create a new session and store it as the primary session — the one the
   * TUI attaches to and messages are queued on.
   * The session is immediately tracked before SSE events arrive.
   *
   * @returns The full session object on success, or an error
   */
  async createSession(): Promise<Result<Session, OpenCodeError>> {
    if (!this.client) {
      return err(new OpenCodeError("Not connected", "NOT_CONNECTED"));
    }
    const result = await this.client.createSession();
    if (result.ok) {
      this._primarySessionId = result.value.id;
      // The primary session may be what a waiting sender still lacked.
      this.readyWaiters.notify();
    }
    return result;
  }

  /**
   * Send a prompt to an existing session.
   */
  async sendPrompt(
    sessionId: string,
    prompt: string,
    options?: { agent?: string; model?: { providerID: string; modelID: string } }
  ): Promise<Result<void, OpenCodeError>> {
    if (!this.client) {
      return err(new OpenCodeError("Not connected", "NOT_CONNECTED"));
    }
    return this.client.sendPrompt(sessionId, prompt, options);
  }

  /**
   * Queue a prompt on an existing session.
   *
   * Unlike {@link sendPrompt}, which resolves only when the turn it starts has
   * finished, this resolves as soon as the server has accepted the prompt.
   */
  async sendPromptAsync(
    sessionId: string,
    prompt: string,
    options?: { agent?: string; model?: { providerID: string; modelID: string } }
  ): Promise<Result<void, OpenCodeError>> {
    if (!this.client) {
      return err(new OpenCodeError("Not connected", "NOT_CONNECTED"));
    }
    return this.client.sendPromptAsync(sessionId, prompt, options);
  }

  /**
   * Disconnect from the OpenCode server for restart.
   * Disposes the client but keeps port and sessionId for reconnection.
   * Call reconnect() after the server has restarted.
   */
  disconnect(): void {
    this.logger.info("Disconnecting for restart");
    if (this.client) {
      this.client.dispose();
      this.client = null;
    }
    this.clientStatus = "idle";
    this.sessionToPort.clear();
    this.pendingRequests.clear();
    // Note: _port and _primarySessionId are preserved for reconnect
    // tuiAttached is preserved so we don't lose status visibility
  }

  /**
   * Reconnect to the OpenCode server after restart.
   * Creates a new client using the preserved port and sessionId.
   * Call disconnect() before server restart, then reconnect() after.
   */
  async reconnect(): Promise<void> {
    if (this._port === null) {
      this.logger.error("Cannot reconnect: no port stored");
      return;
    }

    this.logger.info("Reconnecting after restart", {
      port: this._port,
      sessionId: this._primarySessionId,
    });

    const client = this.createClient();
    this.client = client;

    try {
      // Connect to the event stream for real-time updates
      await client.connect();
    } catch (error) {
      this.logger.warn("Failed to reconnect", {
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Dispose the provider completely.
   * Clears all state including port and sessionId.
   * Use for workspace deletion, not server restart.
   */
  dispose(): void {
    if (this.client) {
      this.client.dispose();
      this.client = null;
    }
    this._port = null;
    this._primarySessionId = null;
    this.clientStatus = "idle";
    this.tuiAttached = false;
    this.sessionToPort.clear();
    this.pendingRequests.clear();
    this.statusChangeListeners.clear();
    this.titleChangeListeners.clear();
    this.reportedTitle = undefined;
    this.readyWaiters.notify();
  }

  /**
   * Handle status change from a client.
   */
  private handleStatusChanged(status: ClientStatus): void {
    this.clientStatus = status;
    this.notifyStatusChange();
  }

  /**
   * Handle session events from a client.
   * Updates sessionToPort mapping for user request correlation.
   * Notifies listeners on session add/delete as this affects getEffectiveCounts().
   */
  private handleSessionEvent(port: number, event: { type: string; sessionId: string }): void {
    if (event.type === "deleted") {
      this.sessionToPort.delete(event.sessionId);
      this.pendingRequests.delete(event.sessionId);
      // Notify: session count changed (could transition from "idle" to "none")
      this.notifyStatusChange();
    } else {
      // Map session to port for user request correlation
      this.sessionToPort.set(event.sessionId, port);
      // Notify: session count changed (could transition from "none" to "idle")
      this.notifyStatusChange();
    }
  }

  /**
   * Handle user request events from clients.
   * Tracks pending requests to override busy status.
   */
  private handleUserRequestEvent(event: UserRequestEvent): void {
    const sessionId = event.event.sessionID;
    if (event.type === "asked") {
      if (!this.pendingRequests.has(sessionId)) {
        this.pendingRequests.set(sessionId, new Set());
      }
      this.pendingRequests.get(sessionId)?.add(event.event.id);
    } else {
      const requests = this.pendingRequests.get(sessionId);
      if (requests) {
        requests.delete(event.event.requestID);
        if (requests.size === 0) {
          this.pendingRequests.delete(sessionId);
        }
      }
    }

    // Notify listeners that status may have changed
    this.notifyStatusChange();
  }

  /**
   * Notify status change listeners with the status derived from effective counts.
   */
  private notifyStatusChange(): void {
    const status = countsToStatus(this.getEffectiveCounts());
    const workingAgents = this.client?.workingAgents;
    for (const listener of this.statusChangeListeners) {
      if (status === "busy") listener(status, workingAgents);
      else listener(status);
    }
  }
}
