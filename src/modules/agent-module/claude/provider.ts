/**
 * Claude Code Provider - manages status tracking for a single workspace.
 *
 * Unlike OpenCodeProvider which creates its own SDK client, ClaudeCodeProvider:
 * - Subscribes to ServerManager for status changes
 * - Simpler because user interacts with Claude directly (not through us)
 * - Returns environment variables for sidekick to set in terminal
 *
 * The provider bridges between:
 * - ServerManager (receives hook notifications, tracks status)
 * - AgentModule (aggregates status across workspaces)
 */

import type {
  AgentMessage,
  AgentMessageOptions,
  AgentProvider,
  AgentSessionInfo,
  StatusCallback,
} from "../types";
import type { ClaudeCodeServerManager } from "./server-manager";
import type { Logger } from "../../../boundaries/platform/logging";
import type { WorkspaceRef } from "../../../intents/contract";

/**
 * Dependencies for ClaudeCodeProvider.
 */
export interface ClaudeCodeProviderDeps {
  readonly serverManager: ClaudeCodeServerManager;
  readonly workspaceRef: WorkspaceRef;
  readonly logger: Logger;
}

/**
 * Claude Code Provider implementation.
 *
 * Key differences from OpenCodeProvider:
 * - No SDK client (user runs Claude CLI directly)
 * - Subscribes to ServerManager for status updates
 * - Environment variables tell sidekick how to configure Claude CLI
 */
export class ClaudeCodeProvider implements AgentProvider {
  private readonly serverManager: ClaudeCodeServerManager;
  private readonly workspaceRef: WorkspaceRef;
  private readonly logger: Logger;

  /** Port of the bridge server (set during connect) */
  private port: number | null = null;

  /** Status change callbacks */
  private readonly statusCallbacks = new Set<StatusCallback>();

  /** Session title callbacks */
  private readonly titleCallbacks = new Set<(title: string) => void>();

  /** Unsubscribe function for ServerManager status changes */
  private unsubscribe: (() => void) | null = null;

  constructor(deps: ClaudeCodeProviderDeps) {
    this.serverManager = deps.serverManager;
    this.workspaceRef = deps.workspaceRef;
    // Everything this provider logs is about its one workspace.
    this.logger = deps.logger.scoped({ workspace: deps.workspaceRef });
  }

  /**
   * Connect to the bridge server at the given port.
   * Subscribes to ServerManager status changes for this workspace.
   */
  async connect(port: number): Promise<void> {
    if (this.unsubscribe) {
      // Already connected
      return;
    }

    this.port = port;

    this.subscribe();

    this.logger.info("Provider connected", { port: this.port });
  }

  /**
   * Disconnect from status updates.
   * Preserves port for reconnection.
   */
  disconnect(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    // Keep port for reconnect

    this.logger.info("Provider disconnected");
  }

  /**
   * Reconnect after server restart.
   * Re-subscribes to ServerManager status changes.
   */
  async reconnect(): Promise<void> {
    if (this.port === null) {
      this.logger.warn("Cannot reconnect: no port stored");
      return;
    }

    this.subscribe();

    this.logger.info("Provider reconnected", { port: this.port });
  }

  /** Subscribe to the ServerManager's status and title changes for this workspace. */
  private subscribe(): void {
    const unsubscribeStatus = this.serverManager.onStatusChange(this.workspaceRef, (...change) => {
      for (const callback of this.statusCallbacks) callback(...change);
    });
    const unsubscribeTitle = this.serverManager.onTitleChange(this.workspaceRef, (title) => {
      for (const callback of this.titleCallbacks) {
        callback(title);
      }
    });
    this.unsubscribe = () => {
      unsubscribeStatus();
      unsubscribeTitle();
    };
  }

  /**
   * Subscribe to status changes.
   * Returns an unsubscribe function.
   */
  onStatusChange(callback: StatusCallback): () => void {
    this.statusCallbacks.add(callback);
    return () => this.statusCallbacks.delete(callback);
  }

  /** Subscribe to the session's title, read from its transcript by the ServerManager. */
  onTitleChange(callback: (title: string) => void): () => void {
    this.titleCallbacks.add(callback);
    return () => this.titleCallbacks.delete(callback);
  }

  /**
   * Get session info for this workspace.
   * Returns port and sessionId (from ServerManager).
   */
  getSession(): AgentSessionInfo | null {
    if (this.port === null) {
      return null;
    }

    const sessionId = this.serverManager.getSessionId(this.workspaceRef);
    if (!sessionId) {
      // Session not started yet
      return null;
    }

    return {
      port: this.port,
      sessionId,
    };
  }

  /**
   * Get environment variables needed for terminal integration.
   * These are set by the sidekick extension for all new terminals.
   */
  getEnvironmentVariables(): Record<string, string> {
    if (this.port === null) {
      return {};
    }

    const mcpConfig = this.serverManager.getMcpConfig();
    const hooksConfigPath = this.serverManager.getHooksConfigPath(this.workspaceRef);
    const mcpConfigPath = this.serverManager.getMcpConfigPath(this.workspaceRef);
    const initialPromptPath = this.serverManager.getInitialPromptPath(this.workspaceRef);

    const envVars: Record<string, string> = {
      _CH_CLAUDE_SETTINGS: hooksConfigPath.toNative(),
      _CH_CLAUDE_MCP_CONFIG: mcpConfigPath.toNative(),
      _CH_CLAUDE_SYSTEM_PROMPT: this.serverManager.getSystemPromptPath().toNative(),
      _CH_BRIDGE_PORT: String(this.port),
      // The mode the wrapper starts a resumed `claude` in (present once known).
      _CH_CLAUDE_PERMISSION_MODE_FILE: this.serverManager
        .getPermissionModePath(this.workspaceRef)
        .toNative(),
      // The API server port and token let `ch` in this terminal reach CodeHydra
      // without reading state.json. The MCP server no longer has a port of its
      // own: it is a stdio subprocess the agent launches from its config.
      _CH_API_TOKEN: mcpConfig?.token ?? "",
    };
    // The workspace's ref, for every `ch` the agent runs. Also how the sidekick
    // recognises a running agent terminal after an extension host restart
    // (findRunningAgentTerminal) — keep it set.
    envVars._CH_WORKSPACE = this.workspaceRef;

    // Only include initial prompt file path if it was set
    if (initialPromptPath !== undefined) {
      envVars._CH_INITIAL_PROMPT_FILE = initialPromptPath.toNative();
    }

    // Include no-session marker path if set (new workspaces only)
    const noSessionMarkerPath = this.serverManager.getNoSessionMarkerPath(this.workspaceRef);
    if (noSessionMarkerPath !== undefined) {
      envVars._CH_CLAUDE_NO_SESSION_MARKER_PATH = noSessionMarkerPath.toNative();
    }

    return envVars;
  }

  /**
   * Mark agent as active.
   * No-op for Claude Code: status comes entirely from ServerManager hooks.
   */
  markActive(): void {
    // Intentionally empty (interface conformance)
  }

  /**
   * Deliver a message into the running Claude session (see
   * {@link ClaudeCodeServerManager.sendMessage}).
   */
  sendMessage(message: AgentMessage, options: AgentMessageOptions): Promise<void> {
    return this.serverManager.sendMessage(this.workspaceRef, message, options);
  }

  /**
   * Dispose the provider completely.
   * Clears all state.
   */
  dispose(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    this.port = null;
    this.statusCallbacks.clear();
    this.titleCallbacks.clear();

    this.logger.info("Provider disposed");
  }
}
