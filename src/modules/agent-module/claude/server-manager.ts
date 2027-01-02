/**
 * Claude Code Server Manager - manages a single HTTP bridge server for all workspaces.
 *
 * Unlike OpenCode (one server per workspace), Claude Code uses one HTTP server
 * for all workspaces. The server receives hook notifications from Claude CLI
 * and routes them to the correct workspace based on the workspaceRef in the payload.
 *
 * The HTTP server:
 * - Listens for POST /hook/:hookName requests: Claude's own HTTP hooks, and
 *   SessionStart's command hook (hook-handler.js)
 * - Routes status updates to the correct workspace: the `X-CH-Workspace` header
 *   of an HTTP hook, or the `workspaceRef` the hook handler adds to the body
 * - Updates workspace status according to HOOK_STATUS_MAP
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "http";
import type { LocalSocketClient, PortManager } from "../../../boundaries/platform/network";
import type { PathProvider } from "../../../boundaries/platform/path-provider";
import type { FileSystemBoundary } from "../../../boundaries/platform/filesystem";
import type { Logger } from "../../../boundaries/platform/logging";
import type {
  AgentServerManager,
  StopServerResult,
  RestartServerResult,
  AgentActivity,
  StatusCallback,
  McpConfig,
  AgentPromptConfig,
  AgentMessage,
  AgentMessageOptions,
} from "../types";
import { AgentUnreachableError } from "../types";
import { errorCode, getErrorMessage, toError } from "../../../shared/error-utils";
import { asWorkspaceRef, workspaceNameOf } from "../../../utils/ref";
import { ConditionWaiters } from "../wait-until";
import { inboxPayload } from "./inbox-message";
import { scanTranscriptTitles, sessionTitle } from "./transcript-title";
import { Path } from "../../../utils/path/path";
import type { WorkspaceRef } from "../../../intents/contract";
import {
  type ClaudeCodeHookName,
  type ClaudeCodeBridgePayload,
  isValidHookName,
  WRAPPER_HOOK_NAMES,
  registeredHooks,
} from "./types";
import {
  deriveNoticeSeen,
  deriveStatus,
  countWorkingAgents,
  INITIAL_BACKGROUND_OWNERS,
  INITIAL_HOOK_FLAGS,
  INITIAL_WORKING_AGENTS,
  trackBackgroundOwners,
  trackWorkingAgents,
  type BackgroundOwners,
  type WorkingAgents,
  type HookFlags,
} from "./hook-status";

/** Node reports ERR_SERVER_NOT_RUNNING when close() is called on a server that is already down. */
function isServerNotRunning(error: Error): boolean {
  return errorCode(error) === "ERR_SERVER_NOT_RUNNING";
}

/**
 * One hook registration, in Claude's *exec form*.
 *
 * `args` is what selects exec form: Claude spawns `command` directly with this
 * argument vector and no shell at all. Shell form — a single command string —
 * cannot be written portably here, because Claude picks the shell per platform:
 * `sh` on macOS and Linux, Git Bash on Windows, PowerShell when Git Bash is
 * absent. A quoted path works in the first two and PowerShell reads a leading
 * quoted token as a string literal rather than a command, so it would need a
 * `&` prefix that the others would then choke on. Exec form has no such
 * problem: every element is one argument exactly as written, spaces and
 * backslashes included.
 */
interface ClaudeHookCommand {
  readonly type: "command";
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * One hook registration as an *HTTP hook*: Claude POSTs the hook's payload to
 * `url` itself, so no process is spawned. The headers are static strings — no
 * `$VAR` in them, so nothing is interpolated from Claude's environment.
 */
interface ClaudeHookHttp {
  readonly type: "http";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** One registration under a hook name, optionally scoped by matcher. */
interface ClaudeHookMatcher {
  readonly matcher?: string;
  readonly hooks: readonly (ClaudeHookCommand | ClaudeHookHttp)[];
}

/**
 * The header an HTTP hook names its workspace by. The bridge serves every
 * workspace and Claude's payload carries no ref, so the settings file — one per
 * workspace — writes it here.
 */
export const WORKSPACE_HEADER = "X-CH-Workspace";

/**
 * The hooks still registered as a command (the hook handler under node) rather
 * than as an HTTP hook.
 *
 * Only SessionStart, and not by choice: Claude drops HTTP hooks for
 * SessionStart ("HTTP hooks are not supported for SessionStart"). It is also the
 * one hook that needs a process — the session's inbox
 * (`CLAUDE_CODE_MESSAGING_SOCKET`/`_TOKEN`) is exported only to Claude's
 * children, and Claude never interpolates a credential into an HTTP header. It
 * fires once per session, so its node start costs nothing that matters; the
 * hooks that fire on every tool call spawn nothing.
 */
const COMMAND_HOOKS: ReadonlySet<ClaudeCodeHookName> = new Set(["SessionStart"]);

/** What the generated settings file points Claude's hooks at. */
export interface HookTargets {
  /** The hook handler script, run by {@link HookTargets.interpreter} for the command hooks. */
  readonly handlerPath: string;
  /** The interpreter the command hooks run under. */
  readonly interpreter: string;
  /** The port the HTTP hooks POST to. */
  readonly port: number;
  /** The workspace the hooks report for. */
  readonly workspaceRef: string;
}

/**
 * The file handed to `claude --settings`. Claude merges it with the user's own
 * settings, so it carries only what CodeHydra needs.
 */
export interface ClaudeSettingsFile {
  readonly hooks: Readonly<Record<string, readonly ClaudeHookMatcher[]>>;
  /**
   * How many days Claude keeps session transcripts before its startup sweep
   * deletes them. Set only to keep a hibernated workspace's session resumable
   * (see session-retention-module.ts); absent, the user's own value applies.
   */
  readonly cleanupPeriodDays?: number;
}

/** One stdio MCP server entry. */
interface ClaudeMcpServer {
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The file handed to `claude --mcp-config`. Merged with the user's own, like
 * the settings file.
 */
export interface ClaudeMcpConfigFile {
  readonly mcpServers: Readonly<Record<string, ClaudeMcpServer>>;
}

/**
 * Build Claude's settings file: one registration per hook we want sent.
 *
 * Every hook but those in {@link COMMAND_HOOKS} is an HTTP hook: Claude POSTs
 * to the bridge directly, where a command hook started a node process per hook
 * — two for every tool call. Claude Code supports HTTP hooks since 2.1.63.
 *
 * The command hooks use exec form, so a path is never handed to a shell to re-split. An install
 * directory containing a space (`C:\Users\Jane Doe\...`, `/home/jane doe/...`)
 * used to break every hook silently; as an argv element it needs no quoting at
 * all.
 *
 * Built here rather than substituted into a checked-in JSON template. A
 * template meant pasting values into already-serialized text, which is how a
 * native Windows path put an invalid `\U` escape inside a JSON string and made
 * the file unparseable. Returning an object and letting `JSON.stringify` see
 * the real values makes escaping structural instead of something each value has
 * to be safe for.
 */
export function buildSettingsFile(
  targets: HookTargets,
  cleanupPeriodDays?: number
): ClaudeSettingsFile {
  const hooks: Record<string, ClaudeHookMatcher[]> = {};
  for (const [name, register] of registeredHooks()) {
    const hook: ClaudeHookCommand | ClaudeHookHttp = COMMAND_HOOKS.has(name)
      ? { type: "command", command: targets.interpreter, args: [targets.handlerPath, name] }
      : {
          type: "http",
          url: `http://127.0.0.1:${targets.port}/hook/${name}`,
          headers: { [WORKSPACE_HEADER]: targets.workspaceRef },
        };
    hooks[name] = [
      {
        ...(register.matcher !== undefined && { matcher: register.matcher }),
        hooks: [hook],
      },
    ];
  }
  return { hooks, ...(cleanupPeriodDays !== undefined && { cleanupPeriodDays }) };
}

/**
 * The interpreter the hook command runs under.
 *
 * The MCP entry passes the bundled interpreter explicitly so `ch mcp` "needs
 * nothing on PATH" — but the hook command used a bare `node`, and the bin
 * directory ships no node, so hooks quietly depended on the user having one
 * installed. Same generated file, opposite assumptions. Prefer the bundled
 * interpreter and fall back only when there is none to offer.
 */
function hookInterpreter(mcpConfig: McpConfig | null, logger: Logger): string {
  if (mcpConfig !== null) return mcpConfig.nodePath;
  logger.warn(
    "No MCP config yet; hook commands will use `node` from PATH, which CodeHydra does not ship"
  );
  return "node";
}

/**
 * Build Claude's MCP config: the one stdio server that reaches CodeHydra.
 *
 * `ch mcp` is given everything explicitly at launch — interpreter, bundle, port
 * and token — so the shim reads no state file and needs nothing on PATH.
 *
 * With no config the server is omitted rather than written with empty strings:
 * the template used to emit `command: ""`, so an agent started before the
 * API server bound was handed an MCP server whose launch command was the
 * empty string. The file itself is still written — the wrapper refuses to
 * launch without `_CH_CLAUDE_MCP_CONFIG` pointing at one — and Claude merges an
 * empty `mcpServers` harmlessly.
 */
export function buildMcpConfigFile(
  workspaceRef: string,
  mcpConfig: McpConfig | null
): ClaudeMcpConfigFile {
  if (mcpConfig === null) return { mcpServers: {} };
  return {
    mcpServers: {
      codehydra: {
        type: "stdio",
        command: mcpConfig.nodePath,
        args: [mcpConfig.cliPath, "mcp"],
        env: {
          _CH_WORKSPACE: workspaceRef,
          _CH_API_PORT: String(mcpConfig.port),
          _CH_API_TOKEN: mcpConfig.token,
        },
      },
    },
  };
}

/**
 * A safe directory name for a workspace's generated files: its name for
 * readability (anything outside `[A-Za-z0-9._-]` replaced), plus a hash of the
 * whole ref for uniqueness and to keep the path short.
 */
export function configDirName(workspaceRef: WorkspaceRef): string {
  let hash = 0;
  for (let i = 0; i < workspaceRef.length; i++) {
    hash = (hash << 5) - hash + workspaceRef.charCodeAt(i);
    hash = hash & hash; // Convert to 32bit integer
  }
  const name = workspaceNameOf(workspaceRef).replace(/[^A-Za-z0-9._-]/g, "_");
  return `${name}-${Math.abs(hash).toString(16)}`;
}

/**
 * Per-workspace state tracked by the server manager.
 */
export interface WorkspaceState {
  /** Current agent status */
  status: AgentActivity;
  /** Current session ID (from SessionStart hook) */
  sessionId?: string;
  /**
   * The running session's inbox (from SessionStart), cleared when the session
   * or its terminal ends. Present exactly when a message can be delivered.
   */
  inbox?: { readonly socketPath: string; readonly token: string | undefined };
  /**
   * The flags the hook rules keep (see hook-status.ts). `terminalOpen` without
   * an inbox means `claude` is still starting: it reads idle already, and a
   * message sent now waits for SessionStart rather than failing.
   */
  flags: HookFlags;
  /** Which background shells `[bg]` sub-agents started (see hook-status.ts). */
  backgroundOwners: BackgroundOwners;
  /** Which agents work (see hook-status.ts). */
  workingAgents: WorkingAgents;
  /** Callbacks for status changes */
  statusCallbacks: Set<StatusCallback>;
  /** Callbacks for session title changes */
  titleCallbacks: Set<(title: string) => void>;
  /** The session title last reported to {@link titleCallbacks}. */
  reportedTitle?: string;
  /** The transcript the session's title is read from (see {@link TranscriptTracking}). */
  transcript?: TranscriptTracking;
  /** Path to the initial prompt file (for getInitialPromptPath) */
  initialPromptPath?: Path;
  /** Path to the no-session marker file (for getNoSessionMarkerPath) */
  noSessionMarkerPath?: Path;
  /**
   * Armed when WrapperStart reads busy for an initial prompt, cleared by
   * SessionStart. Firing means `claude` is waiting on the user before its
   * session starts (the folder trust dialog), so the workspace goes idle.
   */
  startupTimer?: ReturnType<typeof setTimeout>;
  /**
   * Armed when a Stop turns the workspace idle: `status` is idle already, but the
   * subscribers still see busy until it fires (see {@link IDLE_SETTLE_MS}).
   */
  idleTimer?: ReturnType<typeof setTimeout>;
  /**
   * Called by the first SessionStart after the initial prompt file was written:
   * the session the wrapper launched with the prompt is up.
   */
  onInitialPromptDelivered?: () => void;
  /**
   * The permission mode the session last reported (every hook carries it), or
   * the one the workspace last ran in, restored at start. Mirrored to the
   * permission-mode file the wrapper starts `claude` in.
   */
  permissionMode?: string;
  /** Called when the session reports a permission mode other than `permissionMode`. */
  onPermissionModeChange?: (mode: string) => void;
}

/**
 * Where reading a session's transcript for its titles has got to. The
 * transcript only grows, so each read takes the bytes appended since the last.
 */
export interface TranscriptTracking {
  /** The transcript file (`transcript_path`); a new one starts a new tracking. */
  readonly path: string;
  /** The byte the next read starts at; undefined before the first read. */
  offset: number | undefined;
  /** The last `custom-title` read ("" cleared it). */
  customTitle: string | undefined;
  /** The last `ai-title` read. */
  aiTitle: string | undefined;
  /** The read in flight, if any: reads of one transcript run one at a time. */
  reading: Promise<void>;
  /** How many more times to look for a title not written yet; a turn's end refills it. */
  recheckAttemptsLeft: number;
  /** The next such look, if one is due. */
  recheckTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Claude generates a session's title beside its first turn, so a short turn can
 * end before the title is in the transcript, and no hook tells when it is.
 * While a session has none, its transcript is read again this often after a
 * turn's end, this many times (30s in all).
 */
const TITLE_RECHECK_INTERVAL_MS = 500;
const TITLE_RECHECK_ATTEMPTS = 60;

/**
 * How far back from its end a transcript is first read. A resumed session's
 * transcript can be hundreds of MB; Claude writes its titles again at a
 * session's end and after every prompt, so the tail holds them.
 */
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;

/**
 * The most one read takes. A turn that appended more (huge tool output) has
 * its start skipped, with the titles Claude wrote there; the next turn's are
 * read again, and until then the title already known stands.
 */
const TRANSCRIPT_READ_MAX_BYTES = 8 * 1024 * 1024;

/** The size of each ranged read within one read. */
const TRANSCRIPT_CHUNK_BYTES = 1024 * 1024;

/**
 * Callback for server started events.
 */
export type ServerStartedCallback = (workspaceRef: WorkspaceRef, port: number) => void;

/**
 * Callback for server stopped events.
 */
export type ServerStoppedCallback = (workspaceRef: WorkspaceRef, isRestart: boolean) => void;

/**
 * Configuration for ClaudeCodeServerManager.
 */
export interface ClaudeCodeServerManagerConfig {
  /** Path to the hook-handler.js script */
  readonly hookHandlerPath?: string;
  /**
   * The port the generated HTTP hooks POST to, when it is not the bridge's own.
   * The boundary tests put a recording proxy in front of the bridge.
   */
  readonly hookPort?: number;
  /**
   * Overrides {@link IDLE_SETTLE_MS}; 0 reports a Stop's idle at once. For tests
   * that look at the status right after a Stop.
   */
  readonly idleSettleMs?: number;
}

/**
 * Dependencies for ClaudeCodeServerManager.
 */
export interface ClaudeCodeServerManagerDeps {
  readonly portManager: PortManager;
  /** Writes messages into a session's inbox socket. */
  readonly localSocketClient: LocalSocketClient;
  readonly pathProvider: PathProvider;
  readonly fileSystem: FileSystemBoundary;
  readonly logger: Logger;
  readonly config?: ClaudeCodeServerManagerConfig;
}

/**
 * How long a message waits for a `claude` whose terminal is open but which has
 * not yet announced its inbox (SessionStart): the TUI is booting.
 */
const STARTING_AGENT_WAIT_MS = 30_000;

/**
 * How long a workspace with an initial prompt reads busy before its session
 * starts. Claude fires no hook while a dialog blocks its startup (folder trust),
 * so past this the workspace goes idle: it is waiting on the user.
 */
const STARTUP_BUSY_TIMEOUT_MS = 60_000;

/**
 * How long a Stop's idle is held back from the subscribers. A background task
 * that finishes just before the turn ends is no longer in the Stop's
 * background_tasks, but its notification is queued and starts the next turn at
 * once: UserPromptSubmit followed within 0.5 s in every case seen. Reporting
 * idle in between would chime for a workspace that is busy again.
 */
const IDLE_SETTLE_MS = 1_000;

/**
 * Claude Code Server Manager implementation.
 *
 * Key differences from OpenCode:
 * - Single HTTP server for ALL workspaces
 * - Hooks include workspaceRef to route to correct workspace
 * - Status changes come from hooks, not SSE events
 */
export class ClaudeCodeServerManager implements AgentServerManager {
  private readonly portManager: PortManager;
  private readonly localSocketClient: LocalSocketClient;
  private readonly pathProvider: PathProvider;
  private readonly fileSystem: FileSystemBoundary;
  private readonly logger: Logger;
  private readonly hookHandlerPath: string;
  private readonly hookPort: number | undefined;
  private readonly idleSettleMs: number;

  /** Single HTTP server for all workspaces */
  private httpServer: Server | null = null;
  /** Port the server is listening on */
  private port: number | null = null;

  /** Per-workspace state */
  private readonly workspaces = new Map<WorkspaceRef, WorkspaceState>();

  /** Permission-mode file writes still in flight (see writePermissionModeFile). */
  private readonly permissionModeWrites = new Map<WorkspaceRef, Promise<void>>();

  /** Senders waiting for a workspace's session inbox to appear. */
  private readonly inboxWaiters = new ConditionWaiters();

  /** Callbacks for lifecycle events */
  private readonly startedCallbacks = new Set<ServerStartedCallback>();
  private readonly stoppedCallbacks = new Set<ServerStoppedCallback>();

  /** Handler called when workspace becomes active (first idle) */
  private markActiveHandler: ((workspaceRef: WorkspaceRef) => void) | null = null;

  /** MCP configuration (set before starting servers) */
  private mcpConfig: McpConfig | null = null;

  /** `cleanupPeriodDays` for the settings file; undefined leaves Claude's own. */
  private cleanupPeriodDays: number | undefined = undefined;

  constructor(deps: ClaudeCodeServerManagerDeps) {
    this.portManager = deps.portManager;
    this.localSocketClient = deps.localSocketClient;
    this.pathProvider = deps.pathProvider;
    this.fileSystem = deps.fileSystem;
    this.logger = deps.logger;
    this.idleSettleMs = deps.config?.idleSettleMs ?? IDLE_SETTLE_MS;

    // Default hook handler path uses runtime dir (outside ASAR in production).
    // Native, not POSIX: the command that carries it is quoted, so backslashes
    // are safe, and the shell is handed the path the OS actually uses.
    this.hookHandlerPath =
      deps.config?.hookHandlerPath ??
      this.pathProvider.runtimePath("bin/claude-code-hook-handler.cjs").toNative();
    this.hookPort = deps.config?.hookPort;
  }

  /**
   * Start tracking a workspace.
   * Starts the HTTP server if this is the first workspace.
   *
   * Needs no path: Claude runs in the agent terminal, not in a process spawned
   * here, and the files generated for it are named after the ref.
   *
   * @param workspaceRef - The workspace's ref, which its agent and hooks name it by
   * @returns Port number of the bridge server
   */
  async startServer(workspaceRef: WorkspaceRef): Promise<number> {
    // Check if workspace is already registered
    if (this.workspaces.has(workspaceRef)) {
      if (this.port === null) {
        throw new Error("Workspace registered but server not running - invalid state");
      }
      return this.port;
    }

    // Start HTTP server if this is the first workspace
    if (this.httpServer === null) {
      await this.startHttpServer();
    }

    // Register workspace
    this.workspaces.set(workspaceRef, {
      status: "none",
      flags: INITIAL_HOOK_FLAGS,
      backgroundOwners: INITIAL_BACKGROUND_OWNERS,
      workingAgents: INITIAL_WORKING_AGENTS,
      statusCallbacks: new Set(),
      titleCallbacks: new Set(),
    });

    // Generate config files for this workspace
    await this.generateConfigFiles(workspaceRef);

    this.logger.scoped({ workspace: workspaceRef }).info("Workspace registered", {
      port: this.port,
    });

    // Fire started callback
    for (const callback of this.startedCallbacks) {
      callback(workspaceRef, this.port!);
    }

    return this.port!;
  }

  /**
   * Stop tracking a workspace.
   * Stops the HTTP server if this is the last workspace.
   *
   * @param workspaceRef - The workspace
   * @param isRestart - True if this is part of a restart operation
   * @returns StopServerResult
   */
  async stopServer(workspaceRef: WorkspaceRef, isRestart = false): Promise<StopServerResult> {
    const state = this.workspaces.get(workspaceRef);
    if (state === undefined) {
      return { success: true };
    }

    // Remove workspace
    clearTimeout(state.startupTimer);
    clearTimeout(state.idleTimer);
    clearTimeout(state.transcript?.recheckTimer);
    this.workspaces.delete(workspaceRef);
    this.inboxWaiters.notify();

    // Fire stopped callback
    for (const callback of this.stoppedCallbacks) {
      callback(workspaceRef, isRestart);
    }

    this.logger.scoped({ workspace: workspaceRef }).info("Workspace unregistered", { isRestart });

    // Stop HTTP server if no more workspaces
    if (this.workspaces.size === 0 && this.httpServer !== null) {
      await this.stopHttpServer();
    }

    return { success: true };
  }

  /**
   * Restart tracking for a workspace.
   * Regenerates config files.
   *
   * @param workspaceRef - The workspace
   * @returns RestartServerResult
   */
  async restartServer(workspaceRef: WorkspaceRef): Promise<RestartServerResult> {
    const state = this.workspaces.get(workspaceRef);
    if (state === undefined) {
      return {
        success: false,
        error: "Workspace not registered",
      };
    }

    // Stop and restart the workspace (preserving status callbacks). A restart
    // leaves a running `claude` alone, so its inbox is still the one to use.
    const savedCallbacks = state.statusCallbacks;
    const savedInbox = state.inbox;
    const { permissionMode, onPermissionModeChange } = state;
    clearTimeout(state.startupTimer);
    // The reset below drops the held-back idle, so report it now.
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      this.reportSettledIdle(workspaceRef, state);
    }

    // Fire stopped callback with isRestart=true
    for (const callback of this.stoppedCallbacks) {
      callback(workspaceRef, true);
    }

    // Reset state but preserve callbacks. The running `claude` keeps its
    // session, and with it its title and transcript.
    this.workspaces.set(workspaceRef, {
      status: "none",
      flags: { ...INITIAL_HOOK_FLAGS, terminalOpen: state.flags.terminalOpen },
      backgroundOwners: INITIAL_BACKGROUND_OWNERS,
      workingAgents: state.workingAgents,
      statusCallbacks: savedCallbacks,
      titleCallbacks: state.titleCallbacks,
      ...(savedInbox !== undefined && { inbox: savedInbox }),
      ...(state.reportedTitle !== undefined && { reportedTitle: state.reportedTitle }),
      ...(state.transcript !== undefined && { transcript: state.transcript }),
      ...(permissionMode !== undefined && { permissionMode }),
      ...(onPermissionModeChange !== undefined && { onPermissionModeChange }),
    });

    // Regenerate config files
    await this.generateConfigFiles(workspaceRef);
    if (permissionMode !== undefined) {
      await this.writePermissionModeFile(workspaceRef, permissionMode);
    }

    // Fire started callback
    for (const callback of this.startedCallbacks) {
      callback(workspaceRef, this.port!);
    }

    this.logger.scoped({ workspace: workspaceRef }).info("Workspace restarted", {
      port: this.port,
    });

    return { success: true, port: this.port! };
  }

  /**
   * Subscribe to server started events.
   */
  onServerStarted(callback: ServerStartedCallback): () => void {
    this.startedCallbacks.add(callback);
    return () => this.startedCallbacks.delete(callback);
  }

  /**
   * Subscribe to server stopped events.
   */
  onServerStopped(callback: ServerStoppedCallback): () => void {
    this.stoppedCallbacks.add(callback);
    return () => this.stoppedCallbacks.delete(callback);
  }

  /**
   * Set handler called when workspace becomes active (first idle).
   */
  setMarkActiveHandler(handler: (workspaceRef: WorkspaceRef) => void): void {
    this.markActiveHandler = handler;
  }

  /**
   * Subscribe to status changes for a specific workspace, and while it is busy
   * to changes of how many agents work.
   *
   * @param workspaceRef - The workspace
   * @param callback - Callback invoked on status change
   * @returns Unsubscribe function
   */
  onStatusChange(workspaceRef: WorkspaceRef, callback: StatusCallback): () => void {
    const state = this.workspaces.get(workspaceRef);

    if (!state) {
      // Return no-op if workspace not registered
      return () => {};
    }

    state.statusCallbacks.add(callback);
    return () => state.statusCallbacks.delete(callback);
  }

  /**
   * Subscribe to the title of a workspace's Claude session (see
   * `AgentProvider.onTitleChange`). A no-op for unknown workspaces.
   */
  onTitleChange(workspaceRef: WorkspaceRef, callback: (title: string) => void): () => void {
    const state = this.workspaces.get(workspaceRef);
    if (!state) return () => {};
    state.titleCallbacks.add(callback);
    return () => state.titleCallbacks.delete(callback);
  }

  /**
   * Get the session ID for a workspace.
   *
   * @param workspaceRef - The workspace
   * @returns Session ID or undefined
   */
  getSessionId(workspaceRef: WorkspaceRef): string | undefined {
    return this.workspaces.get(workspaceRef)?.sessionId;
  }

  /**
   * Deliver a message into the workspace's running Claude session, through the
   * inbox socket its SessionStart hook announced.
   *
   * Waits up to `options.waitMs` for a session to announce one (after a wake,
   * or reopening the agent terminal) — and, whatever `waitMs` says, for a
   * `claude` whose terminal is open but which has not announced one yet: it is
   * starting, not absent. Resolves once the socket has taken the message —
   * whether Claude hands it to the model or holds it for its user's approval is
   * Claude's inbound policy, not ours.
   *
   * @throws AgentUnreachableError when no session is reachable in time
   * @throws when the socket write fails
   */
  async sendMessage(
    workspaceRef: WorkspaceRef,
    message: AgentMessage,
    options: AgentMessageOptions
  ): Promise<void> {
    const stateOf = () => this.workspaces.get(workspaceRef);
    // A caller that asked to wait has just (re)started the agent, whose terminal
    // may not even report open yet. Otherwise wait only for one already
    // starting, and give up the moment its terminal closes.
    const asked = options.waitMs > 0;
    const starting = !asked && stateOf()?.flags.terminalOpen === true;
    const waitMs = asked ? options.waitMs : starting ? STARTING_AGENT_WAIT_MS : 0;

    const reachable = await this.inboxWaiters.waitUntil(() => {
      const state = stateOf();
      if (state === undefined || state.inbox !== undefined) return true;
      return starting && !state.flags.terminalOpen;
    }, waitMs);
    const inbox = stateOf()?.inbox;
    if (!reachable || inbox === undefined) {
      throw new AgentUnreachableError(
        "No Claude session is running in this workspace (its agent terminal is closed, " +
          "or the agent has not started yet)."
      );
    }

    await this.localSocketClient.send(inbox.socketPath, inboxPayload(message, inbox.token));
    this.logger.scoped({ workspace: workspaceRef }).info("Message delivered to Claude inbox", {
      from: message.from ?? "(the user)",
      length: message.text.length,
    });
  }

  /**
   * Set the MCP configuration.
   * Must be called before starting servers for MCP integration.
   *
   * @param config - MCP configuration
   */
  setMcpConfig(config: McpConfig): void {
    this.mcpConfig = config;
    this.logger.debug("MCP config set", { port: config.port });
  }

  /**
   * Get the current MCP configuration.
   */
  getMcpConfig(): McpConfig | null {
    return this.mcpConfig;
  }

  /**
   * Set the initial prompt for a workspace.
   * Creates a temp directory and writes the prompt config to a JSON file.
   * The wrapper script will read and delete this file on first invocation.
   *
   * @param workspaceRef - The workspace
   * @param config - Resolved agent launch configuration
   * @param onDelivered - Called on the first SessionStart after the file is written
   */
  async setInitialPrompt(
    workspaceRef: WorkspaceRef,
    config: AgentPromptConfig,
    onDelivered?: () => void
  ): Promise<void> {
    const log = this.logger.scoped({ workspace: workspaceRef });
    const state = this.workspaces.get(workspaceRef);

    if (!state) {
      log.warn("setInitialPrompt called for unknown workspace");
      return;
    }

    try {
      // Create temp directory for the initial prompt file
      const tempDir = await this.fileSystem.mkdtemp("codehydra-initial-prompt-");

      // Build JSON content - extract modelID from model if present
      const jsonContent: {
        prompt: string;
        model?: string;
        permissionMode?: string;
        agentName?: string;
      } = {
        prompt: config.prompt ?? "",
      };
      if (config.model !== undefined) {
        jsonContent.model = config.model.modelID;
      }
      if (config.permissionMode !== undefined) {
        jsonContent.permissionMode = config.permissionMode;
      }
      if (config.agentName !== undefined) {
        jsonContent.agentName = config.agentName;
      }

      // Write the initial prompt file
      const promptFilePath = new Path(tempDir, "initial-prompt.json");
      await this.fileSystem.writeFile(promptFilePath, JSON.stringify(jsonContent, null, 2));

      // Store the path for later retrieval
      state.initialPromptPath = promptFilePath;

      // Show "busy" on the first WrapperStart only when there is a prompt for
      // the agent to process. Permission mode is irrelevant (even plan mode
      // works on the prompt); an empty prompt (e.g. only an agent or permission
      // mode was chosen) has nothing to run, so it starts "idle".
      state.flags = { ...state.flags, busyOnWrapperStart: (config.prompt ?? "").trim() !== "" };

      if (onDelivered !== undefined) {
        state.onInitialPromptDelivered = onDelivered;
      }

      log.info("Initial prompt file created", { path: promptFilePath.toString() });
    } catch (error) {
      log.error("Failed to create initial prompt file", undefined, toError(error));
      // Don't throw - initial prompt is optional, workspace should still work
    }
  }

  /**
   * Get the path to the initial prompt file for a workspace.
   * Returns undefined if no initial prompt was set.
   *
   * @param workspaceRef - The workspace
   * @returns Path to the initial prompt file, or undefined
   */
  getInitialPromptPath(workspaceRef: WorkspaceRef): Path | undefined {
    return this.workspaces.get(workspaceRef)?.initialPromptPath;
  }

  /**
   * Create a no-session marker file for a new workspace.
   * The marker tells the wrapper to skip --continue on first launch.
   * It is deleted by the wrapper on first invocation so subsequent runs
   * will attempt session resume.
   *
   * @param workspaceRef - The workspace
   */
  async setNoSessionMarker(workspaceRef: WorkspaceRef): Promise<void> {
    const log = this.logger.scoped({ workspace: workspaceRef });
    const state = this.workspaces.get(workspaceRef);

    if (!state) {
      log.warn("setNoSessionMarker called for unknown workspace");
      return;
    }

    try {
      const markerDir = this.pathProvider.tempPath("claude/no-session");
      await this.fileSystem.mkdir(markerDir);

      const markerPath = new Path(markerDir, configDirName(workspaceRef));
      await this.fileSystem.writeFile(markerPath, "");

      state.noSessionMarkerPath = markerPath;

      log.debug("No-session marker created", { path: markerPath.toString() });
    } catch (error) {
      log.error("Failed to create no-session marker", undefined, toError(error));
    }
  }

  /**
   * Get the path to the no-session marker file for a workspace.
   * Returns undefined if no marker was set.
   *
   * @param workspaceRef - The workspace
   * @returns Path to the marker file, or undefined
   */
  getNoSessionMarkerPath(workspaceRef: WorkspaceRef): Path | undefined {
    return this.workspaces.get(workspaceRef)?.noSessionMarkerPath;
  }

  /**
   * Track a workspace's permission mode across `claude` launches.
   *
   * `mode` is the one it last ran in (persisted by the caller), written to the
   * permission-mode file so the next `claude` the wrapper starts begins in it.
   * From then on every hook reports the session's mode; a change is written to
   * the file and passed to `onChange`, so the caller can persist it.
   *
   * @param workspaceRef - The workspace
   * @param mode - The mode to start in, or undefined to leave it to Claude
   * @param onChange - Called with each new mode the session reports
   */
  async trackPermissionMode(
    workspaceRef: WorkspaceRef,
    mode: string | undefined,
    onChange: ((mode: string) => void) | undefined
  ): Promise<void> {
    const state = this.workspaces.get(workspaceRef);
    if (state === undefined) {
      this.logger
        .scoped({ workspace: workspaceRef })
        .warn("trackPermissionMode called for unknown workspace");
      return;
    }
    if (onChange !== undefined) state.onPermissionModeChange = onChange;
    if (mode === undefined) return;
    state.permissionMode = mode;
    await this.writePermissionModeFile(workspaceRef, mode);
  }

  /**
   * The file holding the permission mode the wrapper starts `claude` in. It
   * exists only once a mode is known (restored or reported).
   */
  getPermissionModePath(workspaceRef: WorkspaceRef): Path {
    return this.configFilePath(workspaceRef, "permission-mode");
  }

  /**
   * Write the permission-mode file, after any write still pending for the
   * workspace, so the file ends up holding the latest mode. Best-effort: a
   * failure only loses the restore.
   */
  private writePermissionModeFile(workspaceRef: WorkspaceRef, mode: string): Promise<void> {
    const write = async (): Promise<void> => {
      try {
        await this.fileSystem.writeFile(this.getPermissionModePath(workspaceRef), mode);
      } catch (error) {
        this.logger
          .scoped({ workspace: workspaceRef })
          .warn("Failed to write permission mode file", { error: getErrorMessage(error) });
      }
    };
    const next = (this.permissionModeWrites.get(workspaceRef) ?? Promise.resolve()).then(write);
    this.permissionModeWrites.set(workspaceRef, next);
    void next.then(() => {
      if (this.permissionModeWrites.get(workspaceRef) === next) {
        this.permissionModeWrites.delete(workspaceRef);
      }
    });
    return next;
  }

  /**
   * Record the permission mode a main-agent hook reports, when it changed.
   * Sub-agent hooks (with `agent_id`) are left out: the mode to restore is the
   * session's own.
   */
  private notePermissionMode(
    workspaceRef: WorkspaceRef,
    state: WorkspaceState,
    payload: ClaudeCodeBridgePayload
  ): void {
    const mode = payload.permission_mode;
    if (typeof mode !== "string" || mode === "" || payload.agent_id !== undefined) return;
    if (mode === state.permissionMode) return;
    state.permissionMode = mode;
    this.logger.scoped({ workspace: workspaceRef }).debug("Permission mode changed", { mode });
    void this.writePermissionModeFile(workspaceRef, mode);
    state.onPermissionModeChange?.(mode);
  }

  /**
   * Dispose the server manager, stopping all workspaces and the HTTP server.
   */
  async dispose(): Promise<void> {
    // Stop all workspaces
    const workspaces = [...this.workspaces.keys()];
    await Promise.all(workspaces.map((workspaceRef) => this.stopServer(workspaceRef)));

    // Stop HTTP server if still running
    if (this.httpServer !== null) {
      await this.stopHttpServer();
    }

    // Clear callbacks
    this.startedCallbacks.clear();
    this.stoppedCallbacks.clear();
    this.markActiveHandler = null;
  }

  /**
   * Start the HTTP bridge server.
   */
  private async startHttpServer(): Promise<void> {
    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });

    // Bind and discover the port in one step. Asking for a free port first and
    // binding it afterwards loses the port between the two: the probe socket is
    // still being torn down by the kernel, so listen() can fail with EADDRINUSE.
    try {
      this.port = await this.portManager.listenOnFreePort(server, "127.0.0.1");
    } catch (error) {
      // Leave no half-started server behind: dispose() would later call close()
      // on a handle-less server and reject with ERR_SERVER_NOT_RUNNING.
      this.httpServer = null;
      this.port = null;
      throw error;
    }

    this.httpServer = server;
    this.logger.info("Bridge server started", { port: this.port });
  }

  /**
   * Stop the HTTP bridge server.
   */
  private async stopHttpServer(): Promise<void> {
    const server = this.httpServer;
    if (server === null) {
      return;
    }

    const port = this.port;
    // Drop the references first: whatever happens below, this manager must not
    // keep pointing at a server it has already closed.
    this.httpServer = null;
    this.port = null;

    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        // A server that is already down is the state we wanted anyway.
        if (err && !isServerNotRunning(err)) {
          this.logger.warn("Error closing bridge server", { error: err.message });
          reject(err);
        } else {
          resolve();
        }
      });
    });

    this.logger.info("Bridge server stopped", { port });
  }

  /**
   * Handle an incoming HTTP request.
   */
  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // Only accept POST requests
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    // Parse URL to get hook name
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const pathMatch = url.pathname.match(/^\/hook\/([^/]+)$/);

    if (!pathMatch) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const hookName = pathMatch[1]!;

    // Validate hook name
    if (!isValidHookName(hookName)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Unknown hook: ${hookName}` }));
      return;
    }

    // WrapperStart/WrapperEnd are no longer accepted over HTTP — they are driven
    // by the sidekick via triggerWrapperLifecycle(). Reject stray POSTs.
    if (WRAPPER_HOOK_NAMES.has(hookName)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Hook not accepted over HTTP: ${hookName}` }));
      return;
    }

    // Read request body
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });

    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as ClaudeCodeBridgePayload;
        // An HTTP hook names its workspace in a header; the hook handler
        // (SessionStart) puts it in the body.
        const headerRef = req.headers[WORKSPACE_HEADER.toLowerCase()];
        const payload =
          typeof headerRef === "string" ? { ...parsed, workspaceRef: headerRef } : parsed;
        this.handleHook(hookName, payload);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true }));
      } catch (error) {
        this.logger.warn("Failed to parse hook payload", {
          hookName,
          error: getErrorMessage(error),
        });
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON body" }));
      }
    });

    req.on("error", (error) => {
      this.logger.warn("Request error", { hookName, error: error.message });
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal error" }));
    });
  }

  /**
   * Trigger a wrapper lifecycle transition for a workspace.
   *
   * Replaces the wrapper's HTTP POST of WrapperStart/WrapperEnd: invoked via the
   * agent:lifecycle intent when the sidekick reports the agent terminal opening
   * ("WrapperStart") or closing ("WrapperEnd"). Routes through the same state
   * machine as all other hooks (status, markActive, subagent cleanup).
   * Idempotent and a no-op for unknown workspaces.
   */
  triggerWrapperLifecycle(
    workspaceRef: WorkspaceRef,
    hookName: "WrapperStart" | "WrapperEnd"
  ): void {
    this.handleHook(hookName, { workspaceRef });
  }

  /**
   * Hold the workspace busy across the main agent's coming Stop while `[bg]`
   * work still runs (`ch ws status set busy`; see `holdBusy` in hook-status.ts).
   * With `notify`, that Stop goes idle as a notice first, and the workspace
   * turns busy once the user has seen it ({@link noticeSeen}). A no-op for
   * unknown workspaces.
   */
  holdBusy(workspaceRef: WorkspaceRef, notify: boolean): void {
    const state = this.workspaces.get(workspaceRef);
    if (state === undefined) return;
    state.flags = { ...state.flags, holdBusy: true, holdNotify: notify };
    this.logger
      .scoped({ workspace: workspaceRef })
      .debug(
        notify
          ? "Holding busy after a notice until the next prompt"
          : "Holding busy until the next prompt"
      );
  }

  /**
   * The user saw the workspace idle and moved on. A pending notice (see
   * `deriveNoticeSeen` in hook-status.ts) turns it busy; any other idle stays.
   * A no-op for unknown workspaces.
   */
  noticeSeen(workspaceRef: WorkspaceRef): void {
    const state = this.workspaces.get(workspaceRef);
    // An idle still held back was not seen: the user left just before it showed.
    if (state === undefined || state.idleTimer !== undefined) return;
    const result = deriveNoticeSeen(state.flags);
    if (result === null) return;
    state.flags = result.flags;
    this.logger
      .scoped({ workspace: workspaceRef })
      .debug("Notice seen; busy until the next prompt");
    if (result.status !== state.status) {
      this.changeStatus(workspaceRef, state, result.status, "NoticeSeen");
    }
  }

  /**
   * Handle a hook notification.
   */
  private handleHook(hookName: ClaudeCodeHookName, payload: ClaudeCodeBridgePayload): void {
    this.logger.silly("Hook payload received", { hookName, payload: JSON.stringify(payload) });

    const { session_id } = payload;

    // A hook names its workspace by ref (the `X-CH-Workspace` header of an HTTP
    // hook, or `_CH_WORKSPACE` added by the hook handler). A ref that is not
    // tracked here is not routed anywhere; one from before project types is read
    // as the git ref it names.
    const workspaceRef = asWorkspaceRef(payload.workspaceRef ?? "");
    const state = workspaceRef === null ? undefined : this.workspaces.get(workspaceRef);
    if (workspaceRef === null || state === undefined) {
      this.logger.silly("Hook received for unknown workspace", {
        hookName,
        workspaceRef: payload.workspaceRef ?? null,
      });
      return;
    }

    // Update session ID if present
    if (session_id) {
      state.sessionId = session_id;
    }
    this.notePermissionMode(workspaceRef, state, payload);

    // A session's titles are in its transcript: read where a session starts
    // (a resumed one has its title already) and where each turn ends (a new
    // one gets it during its first turn, or shortly after a short one). Stop is
    // the main agent's alone.
    if ((hookName === "SessionStart" || hookName === "Stop") && payload.transcript_path) {
      const transcript = this.trackTranscript(state, payload.transcript_path);
      if (hookName === "Stop") transcript.recheckAttemptsLeft = TITLE_RECHECK_ATTEMPTS;
      this.queueTranscriptRead(workspaceRef, transcript);
    }

    // Track the session's inbox: announced by SessionStart (every start,
    // resume, /clear and compaction), gone with the session or its terminal.
    if (hookName === "SessionStart" && payload._ch_messaging?.socket) {
      state.inbox = {
        socketPath: payload._ch_messaging.socket,
        token: payload._ch_messaging.token,
      };
      this.inboxWaiters.notify();
    } else if (hookName === "SessionEnd" || hookName === "WrapperEnd") {
      delete state.inbox;
    }
    if (hookName === "SessionStart" && state.onInitialPromptDelivered !== undefined) {
      const onDelivered = state.onInitialPromptDelivered;
      delete state.onInitialPromptDelivered;
      onDelivered();
    }
    // Before deriveStatus: ownership is learned from sub-agent hooks it ignores.
    state.backgroundOwners = trackBackgroundOwners(state.backgroundOwners, hookName, payload);
    const agentsBefore = countWorkingAgents(state.workingAgents, state.flags);
    state.workingAgents = trackWorkingAgents(state.workingAgents, hookName, payload);
    const result = deriveStatus(
      {
        flags: state.flags,
        status: state.status,
        startupTimerArmed: state.startupTimer !== undefined,
        optedOutShells: state.backgroundOwners.optedOutShells,
      },
      hookName,
      payload
    );
    const log = this.logger.scoped({ workspace: workspaceRef });
    if (result.kind === "ignored") {
      log.silly(
        result.reason === "subagent-stop"
          ? "Ignoring sub-agent Stop for main status"
          : result.reason === "subagent-pre-tool-use"
            ? "Ignoring sub-agent PreToolUse for main status"
            : "Ignoring [bg] sub-agent hook while idle",
        {
          hookName,
          agentId: payload.agent_id ?? null,
          ...(hookName === "PreToolUse" && { toolName: payload.tool_name ?? null }),
        }
      );
      return;
    }

    state.flags = result.flags;
    const agentsChanged = countWorkingAgents(state.workingAgents, state.flags) !== agentsBefore;
    // A closed terminal ends any wait for a `claude` that was still starting.
    if (hookName === "WrapperEnd") this.inboxWaiters.notify();
    if (result.startupTimer === "arm") {
      state.startupTimer = setTimeout(
        () => this.handleStartupTimeout(workspaceRef, state),
        STARTUP_BUSY_TIMEOUT_MS
      );
    } else if (result.startupTimer === "clear") {
      clearTimeout(state.startupTimer);
      delete state.startupTimer;
    }
    for (const suppression of result.suppressed) {
      if (suppression.reason === "background-tasks") {
        log.debug(
          "Idle suppressed for background tasks",
          suppression.tasks !== undefined ? { tasks: suppression.tasks } : undefined
        );
      } else if (suppression.reason === "notice") {
        log.debug("Idle as a notice beside background tasks (status set busy --notify)", {
          tasks: suppression.tasks,
        });
      } else if (suppression.reason === "held-busy") {
        log.debug("Idle held off beside [bg] tasks (status set busy)", {
          tasks: suppression.tasks,
        });
      } else {
        log.debug("Busy suppressed while parked on AskUserQuestion", { hookName });
      }
    }

    const newStatus = result.status;
    log.debug("Hook received", {
      hookName,
      currentStatus: state.status,
      newStatus: newStatus ?? "(no change)",
    });

    if (newStatus !== null && newStatus !== state.status) {
      this.changeStatus(workspaceRef, state, newStatus, hookName);
    } else if (result.untrackedTurn && state.idleTimer === undefined) {
      // A turn ran that was never seen to start. Emit a synthetic busy→idle
      // edge so the "agent finished" signal (badge/chime) still fires — the
      // transition is what matters, not the dwell time, so this is a plain
      // synchronous edge rather than a timed flash.
      this.emitBusyIdleEdge(workspaceRef, state);
    } else if (agentsChanged && state.status === "busy") {
      this.notifyStatus(state);
    }
  }

  /** Tell the subscribers the status, and while busy how many agents work. */
  private notifyStatus(state: WorkspaceState): void {
    for (const callback of state.statusCallbacks) {
      if (state.status === "busy") {
        callback("busy", countWorkingAgents(state.workingAgents, state.flags));
      } else callback(state.status);
    }
  }

  /**
   * The tracking of the session's transcript. A transcript other than the one
   * tracked (a new session: `/clear`, `/resume`, a restart) starts over from
   * its tail; the title already reported stands until the new session has one.
   */
  private trackTranscript(state: WorkspaceState, transcriptPath: string): TranscriptTracking {
    if (state.transcript?.path !== transcriptPath) {
      clearTimeout(state.transcript?.recheckTimer);
      state.transcript = {
        path: transcriptPath,
        offset: undefined,
        customTitle: undefined,
        aiTitle: undefined,
        reading: Promise.resolve(),
        recheckAttemptsLeft: 0,
      };
    }
    return state.transcript;
  }

  /** Queue a read of a transcript for its titles, and look again later if it has none yet. */
  private queueTranscriptRead(workspaceRef: WorkspaceRef, transcript: TranscriptTracking): void {
    transcript.reading = transcript.reading.then(async () => {
      await this.readTranscriptChunks(workspaceRef, transcript);
      this.scheduleTitleRecheck(workspaceRef, transcript);
    });
  }

  /**
   * Read the transcript again shortly, while its session has no title and
   * attempts are left (see {@link TITLE_RECHECK_INTERVAL_MS}).
   */
  private scheduleTitleRecheck(workspaceRef: WorkspaceRef, transcript: TranscriptTracking): void {
    clearTimeout(transcript.recheckTimer);
    // The workspace may be gone, or on another session, by now.
    if (this.workspaces.get(workspaceRef)?.transcript !== transcript) return;
    if (sessionTitle(transcript.customTitle, transcript.aiTitle) !== undefined) return;
    if (transcript.recheckAttemptsLeft === 0) return;
    transcript.recheckTimer = setTimeout(() => {
      transcript.recheckAttemptsLeft--;
      this.queueTranscriptRead(workspaceRef, transcript);
    }, TITLE_RECHECK_INTERVAL_MS);
  }

  /**
   * Read what was appended to a transcript since the last read, and report the
   * session's title if it changed. Never throws: a transcript that cannot be
   * read (not written yet, deleted) leaves the title as it was.
   */
  private async readTranscriptChunks(
    workspaceRef: WorkspaceRef,
    transcript: TranscriptTracking
  ): Promise<void> {
    const path = new Path(transcript.path);
    try {
      const { size } = await this.fileSystem.stat(path);
      let offset = transcript.offset;
      if (offset === undefined || offset > size) {
        offset = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
      }
      offset = Math.max(offset, size - TRANSCRIPT_READ_MAX_BYTES);
      while (offset < size) {
        const length = Math.min(TRANSCRIPT_CHUNK_BYTES, size - offset);
        const chunk = await this.fileSystem.readFileRange(path, offset, length);
        if (chunk.length === 0) break;
        const scan = scanTranscriptTitles(chunk);
        if (scan.customTitle !== undefined) transcript.customTitle = scan.customTitle;
        if (scan.aiTitle !== undefined) transcript.aiTitle = scan.aiTitle;
        if (scan.consumed > 0) {
          offset += scan.consumed;
        } else if (chunk.length === TRANSCRIPT_CHUNK_BYTES) {
          // One line longer than a chunk (a huge tool result): skip it.
          offset += chunk.length;
        } else {
          // The last line is still being written: read it next time.
          break;
        }
      }
      transcript.offset = offset;
    } catch (error) {
      this.logger.scoped({ workspace: workspaceRef }).debug("Could not read session transcript", {
        error: getErrorMessage(error),
      });
      return;
    }

    // The workspace may be gone, or on another session, by now.
    const state = this.workspaces.get(workspaceRef);
    if (state?.transcript !== transcript) return;
    const title = sessionTitle(transcript.customTitle, transcript.aiTitle);
    if (title === undefined || title === state.reportedTitle) return;
    state.reportedTitle = title;
    this.logger.scoped({ workspace: workspaceRef }).debug("Session title changed");
    for (const callback of state.titleCallbacks) {
      callback(title);
    }
  }

  /**
   * Set a workspace's status and notify its subscribers.
   */
  private changeStatus(
    workspaceRef: WorkspaceRef,
    state: WorkspaceState,
    newStatus: AgentActivity,
    hookName: ClaudeCodeHookName | "StartupTimeout" | "NoticeSeen"
  ): void {
    const oldStatus = state.status;
    state.status = newStatus;

    this.logger
      .scoped({ workspace: workspaceRef })
      .info("Status changed", { from: oldStatus, to: newStatus, hookName });

    if (hookName === "Stop" && newStatus === "idle" && this.idleSettleMs > 0) {
      state.idleTimer = setTimeout(
        () => this.reportSettledIdle(workspaceRef, state),
        this.idleSettleMs
      );
      return;
    }
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      delete state.idleTimer;
      this.logger
        .scoped({ workspace: workspaceRef })
        .debug("Idle not reported, the agent went on", { hookName });
    }

    this.notifyStatus(state);

    // When status becomes idle, or WrapperStart fires (even if busy due to initial prompt),
    // mark the workspace active.
    if (hookName === "WrapperStart" || newStatus === "idle") {
      this.markActiveHandler?.(workspaceRef);
    }
  }

  /** Report the idle a Stop held back (see {@link IDLE_SETTLE_MS}). */
  private reportSettledIdle(workspaceRef: WorkspaceRef, state: WorkspaceState): void {
    delete state.idleTimer;
    this.notifyStatus(state);
    this.markActiveHandler?.(workspaceRef);
  }

  /**
   * The session of a workspace with an initial prompt has not started within
   * STARTUP_BUSY_TIMEOUT_MS of its terminal opening. Claude is blocked on the
   * user before its session starts (the folder trust dialog), so read idle.
   * `busyOnWrapperStart` stays set: once the user answers, SessionStart turns
   * the workspace busy again for the prompt it then runs.
   */
  private handleStartupTimeout(workspaceRef: WorkspaceRef, state: WorkspaceState): void {
    delete state.startupTimer;
    if (this.workspaces.get(workspaceRef) !== state || state.status !== "busy") {
      return;
    }
    this.logger
      .scoped({ workspace: workspaceRef })
      .info("Session not started, waiting on the user", { timeoutMs: STARTUP_BUSY_TIMEOUT_MS });
    this.changeStatus(workspaceRef, state, "idle", "StartupTimeout");
  }

  /**
   * Emit a synthetic busy→idle status edge (the workspace ends back at idle).
   * Used when a main-agent turn completes that we never saw start, so the
   * status-change consumers still see the "finished" edge. The status-cache
   * dedup layer treats each emission as a distinct edge, so no dwell time is
   * needed. Final status is idle, so a following real turn proceeds normally.
   */
  private emitBusyIdleEdge(workspaceRef: WorkspaceRef, state: WorkspaceState): void {
    this.logger
      .scoped({ workspace: workspaceRef })
      .info("Emitting busy→idle edge for untracked turn");
    state.status = "busy";
    this.notifyStatus(state);
    state.status = "idle";
    this.notifyStatus(state);
    this.markActiveHandler?.(workspaceRef);
  }

  /**
   * Generate config files for a workspace.
   * Creates both hooks.json and mcp.json in the workspace's config directory.
   */
  private async generateConfigFiles(workspaceRef: WorkspaceRef): Promise<void> {
    // Config directory is in the app temp dir, not in the workspace.
    // Temp, not data: the generated files bake in this launch's bridge port,
    // API server port and API token, so a file that outlives the launch is not
    // just garbage but actively wrong. temp-dir-module clears the temp root on
    // every app:start, which is exactly the lifetime these files want.
    const workspaceConfigDir = new Path(
      this.pathProvider.tempPath("claude/configs"),
      configDirName(workspaceRef)
    );

    // Ensure config directory exists
    await this.fileSystem.mkdir(workspaceConfigDir);

    // Generate the two files Claude is launched with.
    await this.writeSettingsFile(workspaceRef);
    await this.writeJsonFile(
      new Path(workspaceConfigDir, "codehydra-mcp.json"),
      buildMcpConfigFile(workspaceRef, this.mcpConfig ?? null)
    );

    this.logger
      .scoped({ workspace: workspaceRef })
      .debug("Config files generated", { configDir: workspaceConfigDir.toString() });
  }

  /**
   * Write the settings file (`claude --settings`) of a workspace.
   * Called after the bridge is up, so its port is known.
   */
  private async writeSettingsFile(workspaceRef: WorkspaceRef): Promise<void> {
    const port = this.hookPort ?? this.port;
    if (port === null) {
      throw new Error("Hook settings generated before the bridge server started");
    }
    await this.writeJsonFile(
      this.getHooksConfigPath(workspaceRef),
      buildSettingsFile(
        {
          handlerPath: this.hookHandlerPath,
          interpreter: hookInterpreter(this.mcpConfig ?? null, this.logger),
          port,
          workspaceRef,
        },
        this.cleanupPeriodDays
      )
    );
  }

  /**
   * Set the `cleanupPeriodDays` every workspace's settings file carries, and
   * rewrite the files of the workspaces already running so the next `claude`
   * started in any of them reads it. Undefined drops the key again.
   */
  async setCleanupPeriodDays(days: number | undefined): Promise<void> {
    if (days === this.cleanupPeriodDays) return;
    this.cleanupPeriodDays = days;
    this.logger.debug("Session retention changed", { cleanupPeriodDays: days ?? "default" });
    for (const workspaceRef of [...this.workspaces.keys()]) {
      await this.writeSettingsFile(workspaceRef);
    }
  }

  /**
   * Write one generated config file.
   *
   * The single place these objects are serialized, so the guarantee the agent
   * depends on — that a native path or a token survives into valid JSON — has
   * one home rather than one per call site.
   */
  private async writeJsonFile(targetPath: Path, value: unknown): Promise<void> {
    await this.fileSystem.writeFile(targetPath, JSON.stringify(value, null, 2));
  }

  /**
   * Get the path to a config file in the workspace's config directory.
   */
  private configFilePath(workspaceRef: WorkspaceRef, filename: string): Path {
    return new Path(
      this.pathProvider.tempPath("claude/configs"),
      configDirName(workspaceRef),
      filename
    );
  }

  /**
   * Get the path to the hooks config file for a workspace.
   * This is used by the Provider to set environment variables.
   */
  getHooksConfigPath(workspaceRef: WorkspaceRef): Path {
    return this.configFilePath(workspaceRef, "codehydra-hooks.json");
  }

  /**
   * Get the path to the MCP config file for a workspace.
   * This is used by the Provider to set environment variables.
   */
  getMcpConfigPath(workspaceRef: WorkspaceRef): Path {
    return this.configFilePath(workspaceRef, "codehydra-mcp.json");
  }

  /**
   * Get the path to the CodeHydra system prompt appended to every Claude session.
   *
   * Same resolution as the hook handler: the runtime dir, which is outside the
   * ASAR in production so claude (a separate process) can read it. The file is
   * identical for every workspace, so it is not generated per workspace — it is
   * composed at build time from resources/prompts (shared + the Claude appendix).
   */
  getSystemPromptPath(): Path {
    return this.pathProvider.runtimePath("bin/codehydra-prompt-claude.md");
  }
}
