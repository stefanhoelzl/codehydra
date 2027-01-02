/**
 * Types for Claude Code integration.
 * Defines hook payloads and status mapping for the Claude Code agent.
 */

import { isBackgroundAgentLabel } from "../status-utils";
import type { AgentActivity } from "../types";

/**
 * All Claude Code hook names.
 * These are the lifecycle events that Claude Code emits.
 *
 * WrapperStart/WrapperEnd are CodeHydra-specific hooks sent by the wrapper script
 * before/after spawning the Claude binary. They are not part of Claude's hook system.
 */
export type ClaudeCodeHookName =
  | "WrapperStart"
  | "WrapperEnd"
  | "SessionStart"
  | "SessionEnd"
  | "UserPromptSubmit"
  | "PermissionRequest"
  | "Stop"
  | "StopFailure"
  | "SubagentStop"
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "Notification"
  | "PreCompact"
  | "SubagentStart"
  | "TeammateIdle"
  | "TaskCompleted";

/**
 * Base hook payload that all hooks include.
 * Claude Code sends this via stdin to the hook command.
 */
export interface ClaudeCodeHookPayload {
  /** Session ID for the current conversation */
  readonly session_id?: string;
  /** Transcript of the conversation (may be present in some hooks) */
  readonly transcript?: unknown;
  /**
   * Absolute path of the session's transcript (JSONL), sent with every hook.
   * Where the session's titles are read from (see transcript-title.ts).
   */
  readonly transcript_path?: string;
  /** Tool name for PreToolUse/PostToolUse hooks */
  readonly tool_name?: string;
  /** Tool input for PreToolUse hook */
  readonly tool_input?: unknown;
  /** Tool result for PostToolUse hook */
  readonly tool_result?: unknown;
  /**
   * What the tool returned, for PostToolUse. Checked on 2.1.310: an `Agent`
   * call in the background answers `{agentId, description, …}`, a `Bash` call
   * in the background `{backgroundTaskId, …}` — that task's id in
   * background_tasks. A `Monitor` call answers `{taskId, …}`, likewise
   * (checked on 2.1.332).
   */
  readonly tool_response?: unknown;
  /**
   * What started the session, for SessionStart: `startup`, `resume`, `clear` or
   * `compact` (checked on 2.1.358).
   */
  readonly source?: string;
  /** What asked for the compaction, for PreCompact: `manual` or `auto` (checked on 2.1.358). */
  readonly trigger?: string;
  /** Notification type for Notification hook */
  readonly notification_type?: string;
  /** Sub-agent ID for SubagentStart/SubagentStop hooks */
  readonly agent_id?: string;
  /**
   * With `agent_id`: the sub-agent's kind — `general-purpose`, `Explore`, …,
   * or `workflow-subagent` for an agent a workflow started (checked on 2.1.319).
   */
  readonly agent_type?: string;
  /** Still-running background tasks, sent with Stop/StopFailure hooks */
  readonly background_tasks?: readonly ClaudeCodeBackgroundTask[];
  /**
   * The session's permission mode when the hook fired (`default`, `plan`,
   * `bypassPermissions`, …). Sent with every hook; checked on 2.1.330.
   */
  readonly permission_mode?: string;
}

/**
 * A background task entry from the Stop payload's background_tasks array.
 * (StopFailure omits background_tasks entirely.) Shape verified against Claude
 * Code 2.1.202:
 * - shell:    `{id, type: "shell", status: "running", description, command}`
 * - subagent: `{id, type: "subagent", status: "running", description, agent_type}`
 * - workflow: `{id, type: "workflow", status: "running", description, name}` —
 *   a `Workflow` tool call, which always runs in the background; `description`
 *   is the script's `meta.description` (checked on 2.1.319)
 * - monitor:  `{id, type: "monitor", status: "running", description, command}` —
 *   a background shell the `Monitor` tool or a Claude plugin started; an MCP
 *   monitor carries `server` and `tool` instead of `command`. Listed as "shell"
 *   before; as "monitor" on 2.1.332.
 * All fields optional — the payload is external input.
 */
export interface ClaudeCodeBackgroundTask {
  readonly id?: string;
  readonly type?: string;
  readonly status?: string;
  readonly description?: string;
  readonly command?: string;
  readonly agent_type?: string;
}

/**
 * Extended payload with the workspace ref the bridge routes by.
 * This is what the bridge server handles.
 */
export interface ClaudeCodeBridgePayload extends ClaudeCodeHookPayload {
  /**
   * Workspace ref: from an HTTP hook's `X-CH-Workspace` header, or added by
   * hook-handler (SessionStart) from `_CH_WORKSPACE`
   */
  readonly workspaceRef?: string;
  /**
   * The session's inbox (added by hook-handler to SessionStart only, from the
   * CLAUDE_CODE_MESSAGING_* variables Claude exports to hooks). Absent when the
   * session has no inbox.
   */
  readonly _ch_messaging?: {
    readonly socket?: string;
    readonly token?: string;
  };
}

/**
 * Status change resulting from a hook.
 * null means no status change should occur.
 */
export type HookStatusChange = AgentActivity | null;

/**
 * How a hook is registered in Claude's `--settings` file.
 *
 * `null` means it never is. The wrapper-synthesized hooks are triggered
 * internally (see {@link WRAPPER_HOOK_NAMES}), so telling Claude to send them
 * would only let a stray POST drive status out-of-band.
 */
export type HookRegistration = { readonly matcher?: "*" } | null;

/** Everything the app needs to know about one Claude Code hook. */
interface HookSpec {
  /** The status change the hook causes, or null for no change. */
  readonly status: HookStatusChange;
  /** How the hook is registered with Claude, or null if it never is. */
  readonly register: HookRegistration;
}

/**
 * Every hook name, in one exhaustive map.
 *
 * Exhaustive on purpose: `Record<ClaudeCodeHookName, ...>` means adding a name
 * to the union fails to compile until both questions about it are answered.
 * The settings file used to be a checked-in JSON template listing 15 of these
 * by hand, with nothing tying the two together — a new hook could be added to
 * the union and silently never registered.
 *
 * Status reflects when user intervention is needed:
 * - none: No session active
 * - idle: Waiting for user (submit prompt, answer permission, etc.)
 * - busy: Agent is working, no action needed
 *
 * Note: PreToolUse is handled specially in server-manager.ts — a tool starting
 * while the workspace reads idle transitions it to busy (covers permission
 * resolution and bash-mode "!cmd" turns that never emit UserPromptSubmit).
 */
const HOOK_SPEC: Readonly<Record<ClaudeCodeHookName, HookSpec>> = {
  // Wrapper started, Claude about to be spawned
  WrapperStart: { status: "idle", register: null },
  // Wrapper exited, Claude has closed
  WrapperEnd: { status: "none", register: null },
  // Session started, waiting for user prompt
  SessionStart: { status: "idle", register: {} },
  // Session ended
  SessionEnd: { status: "none", register: {} },
  // User submitted prompt, agent working
  UserPromptSubmit: { status: "busy", register: {} },
  // Waiting for user to answer permission
  PermissionRequest: { status: "idle", register: { matcher: "*" } },
  // Agent finished working, waiting for next prompt
  Stop: { status: "idle", register: {} },
  // Agent stopped due to API error (rate limit, auth failure), waiting for retry
  StopFailure: { status: "idle", register: {} },
  // Subagent done: no longer counted, main agent continues (no status change)
  SubagentStop: { status: null, register: {} },
  // Tool starting - handled specially: busy if workspace was idle (see server-manager.ts)
  PreToolUse: { status: null, register: { matcher: "*" } },
  // Tool done, back to busy (handles return from PermissionRequest idle state)
  PostToolUse: { status: "busy", register: { matcher: "*" } },
  // Tool failed, logged for analysis (no change)
  PostToolUseFailure: { status: null, register: {} },
  // Informational only (no change)
  Notification: { status: null, register: {} },
  // Compacting context, agent working (the user's /compact only, see hook-status.ts)
  PreCompact: { status: "busy", register: {} },
  // Subagent spawned: counted as working (no status change)
  SubagentStart: { status: null, register: {} },
  // Agent team teammate going idle, logged for analysis (no change)
  TeammateIdle: { status: null, register: {} },
  // Task marked completed, logged for analysis (no change)
  TaskCompleted: { status: null, register: {} },
};

/** Every hook name, in declaration order. */
export const ALL_HOOK_NAMES = Object.keys(HOOK_SPEC) as readonly ClaudeCodeHookName[];

/**
 * Get the status change for a given hook name.
 * Returns null if the hook doesn't cause a status change.
 */
export function getStatusChangeForHook(hookName: ClaudeCodeHookName): HookStatusChange {
  return HOOK_SPEC[hookName].status;
}

/**
 * The hooks Claude is told to send, paired with their registration options.
 *
 * Derived from {@link HOOK_SPEC} rather than listed, so the settings file and
 * the bridge's reject-list cannot disagree about which hooks exist.
 */
export function registeredHooks(): readonly (readonly [
  ClaudeCodeHookName,
  NonNullable<HookRegistration>,
])[] {
  return ALL_HOOK_NAMES.flatMap((name) => {
    const register = HOOK_SPEC[name].register;
    return register === null ? [] : [[name, register] as const];
  });
}

/**
 * Check if a string is a valid Claude Code hook name.
 */
export function isValidHookName(name: string): name is ClaudeCodeHookName {
  return name in HOOK_SPEC;
}

/**
 * Detect the background-wrapper marker in a shell command.
 *
 * A background shell invoked through the wrapper carries the marker in the
 * command string Claude Code reports, which excludes it from keeping the
 * workspace busy.
 *
 * Both spellings count. `ch bg npm run dev` is the canonical form — `bg` is a
 * subcommand of the `ch` CLI — and `ch-bg npm run dev` is the standalone alias,
 * which is still on PATH and still what most existing prompts and habits reach
 * for. Matching only one of them would silently make every wrapped shell keep
 * the workspace busy again.
 *
 * The word boundaries mean it fires for `ch-bg foo`, `bash -c "ch-bg foo"` and
 * `/path/to/ch-bg foo`, but not `xch-bg` or `ch-bgx`. The spaced form requires
 * real whitespace between the two words, so `ch bgfoo` does not qualify.
 */
export function isBackgroundWrapped(command: string): boolean {
  return /\bch-bg\b|\bch\s+bg\b/.test(command);
}

/**
 * Decide whether a running background task keeps the workspace busy.
 *
 * A background sub-agent (type "subagent") or workflow (type "workflow") keeps
 * the workspace busy unless its description starts with `[bg]` (see
 * isBackgroundAgentLabel). A background
 * shell (type "shell") or monitor (type "monitor") keeps it busy by default —
 * the exception is one invoked through the `ch-bg` wrapper, or started by a
 * `[bg]` sub-agent (its id in `optedOutShells`), which opt out. Non-running
 * tasks and other types never qualify.
 */
export function taskKeepsBusy(
  task: ClaudeCodeBackgroundTask,
  optedOutShells: ReadonlySet<string> = new Set()
): boolean {
  if (!isRunning(task)) {
    return false;
  }
  if (task.type === "subagent" || task.type === "workflow") {
    return !isBackgroundAgentLabel(task.description);
  }
  if (!isShellLike(task)) {
    return false;
  }
  return !isBackgroundWrapped(task.command ?? "") && !isOptedOutShell(task, optedOutShells);
}

/**
 * A running background sub-agent its spawner opted out with `[bg]`: it works on
 * while the workspace reads idle.
 */
export function isOptedOutSubagent(task: ClaudeCodeBackgroundTask): boolean {
  return isRunning(task) && task.type === "subagent" && isBackgroundAgentLabel(task.description);
}

/**
 * A running background workflow whose `meta.description` starts with `[bg]`:
 * like a `[bg]` sub-agent, its agents work on while the workspace reads idle.
 */
export function isOptedOutWorkflow(task: ClaudeCodeBackgroundTask): boolean {
  return isRunning(task) && task.type === "workflow" && isBackgroundAgentLabel(task.description);
}

/**
 * A running background shell (or monitor) a `[bg]` sub-agent started (its id
 * in `optedOutShells`): opted out with the sub-agent, and like it may wake that
 * sub-agent when it exits.
 */
export function isOptedOutShell(
  task: ClaudeCodeBackgroundTask,
  optedOutShells: ReadonlySet<string>
): boolean {
  return (
    isRunning(task) && isShellLike(task) && task.id !== undefined && optedOutShells.has(task.id)
  );
}

/** A background shell, or a monitor (Claude lists a `Monitor` shell as "monitor"). */
function isShellLike(task: ClaudeCodeBackgroundTask): boolean {
  return task.type === "shell" || task.type === "monitor";
}

export function isRunning(task: ClaudeCodeBackgroundTask): boolean {
  return task.status === undefined || task.status === "running";
}

/**
 * Wrapper-synthesized hooks. These are NOT POSTed over HTTP anymore — they are
 * triggered internally via ClaudeCodeServerManager.triggerWrapperLifecycle()
 * (driven by the sidekick's agent:lifecycle event). The bridge HTTP server
 * rejects them so a stray POST can't drive status out-of-band.
 *
 * Derived from {@link HOOK_SPEC}: a hook Claude is never told to send is
 * exactly a hook the bridge must not accept, so the two cannot drift.
 */
export const WRAPPER_HOOK_NAMES: ReadonlySet<ClaudeCodeHookName> = new Set(
  ALL_HOOK_NAMES.filter((name) => HOOK_SPEC[name].register === null)
);
