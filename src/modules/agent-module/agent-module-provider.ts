/**
 * Unified agent provider interface for the generic module factory.
 *
 * Each agent implementation (Claude, OpenCode) provides one of these.
 * The generic module factory delegates all agent-specific behavior to this interface,
 * keeping the module itself a thin adapter between the intent system and the provider.
 */

import type { WorkspaceRef } from "../../intents/contract";
import type { AgentType, AgentLifecycleEvent } from "../../shared/api-protocol";
import type { AggregatedAgentStatus } from "../../shared/ipc";
import type { Path } from "../../utils/path/path";
import type {
  AgentMessage,
  AgentMessageOptions,
  AgentSessionInfo,
  McpConfig,
  StopServerResult,
  RestartServerResult,
  AgentPromptConfig,
} from "./types";
import type { BinaryType } from "../../utils/binary-resolution/types";
import type { ModalSource } from "../../intents/vscode-modal-changed";
import type { DownloadProgressCallback } from "../../utils/binary-download";

/**
 * Options for starting a workspace.
 */
export interface WorkspaceStartOptions {
  readonly initialPrompt?: AgentPromptConfig;
  /**
   * Called once the agent has taken `initialPrompt` over — from then on the
   * agent session holds it, so it no longer needs to outlive a restart.
   */
  readonly onInitialPromptDelivered?: () => void;
  readonly isNewWorkspace?: boolean;
  /**
   * The permission mode the workspace's agent last ran in, to start it in again
   * (Claude; ignored by agents without permission modes). `initialPrompt`'s own
   * mode, when it has one, takes precedence.
   */
  readonly permissionMode?: string;
  /**
   * Called when the agent reports running in a new permission mode, so it can
   * be persisted and handed back as `permissionMode` at the next start.
   */
  readonly onPermissionModeChange?: (mode: string) => void;
  /**
   * The workspace environment (from the repository's `before-workspace-opened`
   * hook). An agent whose tools run in a process CodeHydra spawns — OpenCode's
   * server — starts that process with it; Claude's tools run in the agent
   * terminal, which gets it through the sidekick instead.
   */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Result of starting a workspace.
 */
export interface WorkspaceStartResult {
  readonly envVars: Record<string, string>;
}

/**
 * Launch options the agent contributes to the creation form (e.g. Claude
 * permission modes). Empty arrays mean "nothing to offer beyond the default".
 */
export interface AgentLaunchOptions {
  readonly permissionModes: readonly string[];
}

/**
 * Unified agent provider interface for the generic module factory.
 *
 * Each agent implementation (Claude, OpenCode) provides one of these.
 * The generic module factory delegates all agent-specific behavior to this interface,
 * keeping the module itself a thin adapter between the intent system and the provider.
 */
export interface AgentModuleProvider {
  // --- Identity ---

  /** Agent type identifier (e.g., "claude", "opencode") */
  readonly type: AgentType;

  /** Config key used for version overrides (e.g., "version.claude") */
  readonly configKey: string;

  /** Human-readable display name (e.g., "Claude Code") */
  readonly displayName: string;

  /** Icon name for UI display */
  readonly icon: string;

  /** MCP server name registered by this agent */
  readonly serverName: string;

  /** Script filenames to copy into workspaces */
  readonly scripts: readonly string[];

  // --- Binary ---

  /** Binary type for download management */
  readonly binaryType: BinaryType;

  /** Check if binary is available, returns whether download is needed */
  preflight(): Promise<{ success: boolean; needsDownload: boolean }>;

  /** Download the agent binary */
  downloadBinary(onProgress?: DownloadProgressCallback): Promise<void>;

  /**
   * Download the configured version (or the default channel) regardless of a
   * system install, for `--download-binaries`. Returns the version.
   */
  seedBinary(onProgress?: DownloadProgressCallback): Promise<string>;

  /**
   * Bundle version directories to keep (in use or downloading); null until this
   * launch has resolved its binary.
   */
  bundleVersionsInUse(): readonly string[] | null;

  // --- Lifecycle ---

  /** Initialize the agent with optional MCP configuration */
  initialize(mcpConfig: McpConfig | null): void;

  /** Dispose the agent, releasing all resources */
  dispose(): Promise<void>;

  // --- Per-workspace ---
  //
  // Workspaces are named by ref throughout. The agent learns its workspace's ref
  // as `_CH_WORKSPACE` (its MCP server and every `ch` it runs name their
  // workspace by it), and its hooks report by it. The path is given once, at
  // start, for what runs in the workspace's directory.

  /** Start agent for a workspace, returns environment variables for the view */
  startWorkspace(
    workspaceRef: WorkspaceRef,
    workspacePath: Path,
    options?: WorkspaceStartOptions
  ): Promise<WorkspaceStartResult>;

  /** Stop agent for a workspace */
  stopWorkspace(workspaceRef: WorkspaceRef): Promise<StopServerResult>;

  /** Restart agent for a workspace */
  restartWorkspace(workspaceRef: WorkspaceRef): Promise<RestartServerResult>;

  /**
   * Apply an agent terminal lifecycle transition (reported by the sidekick).
   * - "open": agent terminal created → WrapperStart (Claude) / markActive (OpenCode).
   * - "close": agent terminal closed → WrapperEnd (Claude) / TUI detach (OpenCode).
   *
   * Replaces the wrapper-synthesized WrapperStart/WrapperEnd POSTs. Idempotent and
   * a no-op for unknown/untracked workspaces.
   */
  applyTerminalLifecycle(workspaceRef: WorkspaceRef, event: AgentLifecycleEvent): void;

  /**
   * Keep the workspace busy when the agent's turn ends while `[bg]` sub-agents
   * (Claude: or workflows, and their shells) still run, until the next prompt:
   * the agent ends its turn to wait on them (`ch ws status set busy`). With no
   * `[bg]` work left at the turn's end, it goes idle as usual. With `notify`
   * (`--notify`), the turn's end goes idle while background work (`[bg]` or
   * not) still runs, so the user is told, and {@link noticeSeen} turns it busy.
   * A no-op for unknown workspaces.
   */
  holdBusy(workspaceRef: WorkspaceRef, notify: boolean): void;

  /**
   * The user saw the workspace idle and moved on to another one. An idle left
   * by a notifying hold turns busy until the next prompt; any other stays. A
   * no-op for unknown workspaces.
   */
  noticeSeen(workspaceRef: WorkspaceRef): void;

  /**
   * Record whether a question from `source` is open: a modal in the workspace's
   * editor, or a sidebar card attached to it that waits for an answer. While any
   * is, the workspace reports "idle" whatever the agent is doing (even with no
   * agent session): it is blocked on the user. Every call re-reports the
   * workspace's effective status, so a nudge from `agent.status.set` is
   * corrected on the next edge.
   */
  setModalOpen(workspaceRef: WorkspaceRef, source: ModalSource, open: boolean): void;

  // --- Query ---

  /**
   * Launch options this agent offers the creation form (e.g. Claude permission
   * modes). Optional — agents without dynamic options omit it.
   */
  getLaunchOptions?(): Promise<AgentLaunchOptions>;

  /** Get aggregated status for a workspace (with the open-modal overlay applied) */
  getStatus(workspaceRef: WorkspaceRef): AggregatedAgentStatus;

  /** Get session info for TUI attachment */
  getSession(workspaceRef: WorkspaceRef): AgentSessionInfo | null;

  // --- Messages ---

  /**
   * Deliver a message into the workspace's running agent (see
   * {@link AgentProvider.sendMessage}). Rejects when the workspace has no agent
   * of this type, or it is not reachable within `options.waitMs`.
   */
  sendMessage(
    workspaceRef: WorkspaceRef,
    message: AgentMessage,
    options: AgentMessageOptions
  ): Promise<void>;

  /**
   * Record that the workspace's agent is being started for a message (`true`),
   * or that the message is not coming after all (`false`). While a message is
   * expected, an agent that reads idle reports busy instead: it has work it has
   * not been handed yet. The expectation ends when the next
   * {@link sendMessage} fails, when the agent's turn on the message starts
   * (it reads busy on its own), or when the agent does not take it up — started
   * but not reachable for a minute (a dialog blocks its start), or handed the
   * message but no turn within 30 seconds (it holds the message for its user).
   * Each of those leaves the workspace reading idle: it waits on the user.
   */
  expectMessage(workspaceRef: WorkspaceRef, expecting: boolean): void;

  // --- Events ---

  /** Subscribe to status changes across all workspaces */
  onStatusChange(
    callback: (workspaceRef: WorkspaceRef, status: AggregatedAgentStatus) => void
  ): () => void;

  /**
   * Subscribe to session title changes across all workspaces (see
   * {@link AgentProvider.onTitleChange}).
   */
  onTitleChange(callback: (workspaceRef: WorkspaceRef, title: string) => void): () => void;

  // --- Cleanup ---

  /** Remove all tracking state for a workspace */
  clearWorkspaceTracking(workspaceRef: WorkspaceRef): void;
}
