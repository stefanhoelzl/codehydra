/**
 * The Claude hook state machine, as a pure reducer.
 *
 * Every hook the bridge receives — and the WrapperStart/WrapperEnd lifecycle the
 * sidekick reports — goes through {@link deriveStatus}: given the workspace's
 * flags and current status, it decides the status the hook leads to and the
 * flags it leaves behind. The server manager applies the result (status
 * callbacks, timers, logging); nothing here has side effects.
 *
 * The rules are order-dependent — a later rule may override an earlier one's
 * status (AskUserQuestion's park wins over "PreToolUse while idle", the park's
 * suppression runs last) — so they stay one sequential pass, in this order.
 */

import type { AgentActivity } from "../types";
import { isBackgroundAgentLabel } from "../status-utils";
import {
  getStatusChangeForHook,
  isOptedOutShell,
  isOptedOutSubagent,
  isOptedOutWorkflow,
  isRunning,
  taskKeepsBusy,
  type ClaudeCodeBackgroundTask,
  type ClaudeCodeBridgePayload,
  type ClaudeCodeHookName,
} from "./types";

/** The per-workspace flags the hook rules read and write. */
export interface HookFlags {
  /**
   * The first WrapperStart (and the SessionStart after it) should read busy:
   * there is a non-empty initial prompt for the agent to process.
   */
  readonly busyOnWrapperStart: boolean;
  /**
   * Parked on an AskUserQuestion (the main agent is blocked on the user). Set by
   * PreToolUse(AskUserQuestion), cleared by its PostToolUse. While set, busy
   * transitions from concurrent sub-agent tool activity on this shared workspace
   * bridge are suppressed so the workspace stays idle until the user answers.
   */
  readonly awaitingUserInputResolution: boolean;
  /** PreCompact arrived while busy (compaction mid-turn); cleared on SessionStart. */
  readonly ignoreNextSessionStart: boolean;
  /**
   * The last Stop was suppressed because background tasks keep the workspace
   * busy — running shells and/or background sub-agents, read from the Stop
   * payload's background_tasks. Also suppresses the ~60s-lagging idle_prompt.
   */
  readonly busyForBackgroundTasks: boolean;
  /**
   * The last Stop went idle while background sub-agents opted out with `[bg]`
   * keep working. Their hooks (which carry an agent_id) are ignored until the
   * main agent starts a turn again, so their tool activity cannot flip the
   * workspace back to busy while it waits on the user.
   */
  readonly idleBesideBackgroundAgents: boolean;
  /**
   * `ch ws status set busy` asked the coming Stop to stay busy: the main agent
   * ends its turn to wait on a `[bg]` sub-agent or workflow. The main agent's
   * Stop consumes it — busy while `[bg]` work still runs, idle as usual when
   * none does — and a prompt (the result arriving, or the user's) drops it.
   */
  readonly holdBusy: boolean;
  /**
   * The hold asks to tell the user first (`ch ws status set busy --notify`):
   * the Stop that consumes it goes idle — chime, halo — while background work
   * still runs, and leaves {@link HookFlags.noticePending} behind. Armed and
   * dropped with holdBusy.
   */
  readonly holdNotify: boolean;
  /**
   * The last Stop went idle as a notice: an update for the user while
   * background work (`[bg]` or not) runs on. Once the user has seen it and
   * moved on ({@link deriveNoticeSeen}), the workspace turns busy until the
   * next prompt. Like idleBesideBackgroundAgents, the sub-agents' hooks are
   * ignored meanwhile. Dropped by the main agent working again.
   */
  readonly noticePending: boolean;
  /**
   * The agent terminal is open (WrapperStart, until WrapperEnd). Open without an
   * inbox means `claude` is still starting.
   */
  readonly terminalOpen: boolean;
}

/** Flags of a workspace no hook has touched yet. */
export const INITIAL_HOOK_FLAGS: HookFlags = {
  busyOnWrapperStart: false,
  awaitingUserInputResolution: false,
  ignoreNextSessionStart: false,
  busyForBackgroundTasks: false,
  idleBesideBackgroundAgents: false,
  holdBusy: false,
  holdNotify: false,
  noticePending: false,
  terminalOpen: false,
};

/**
 * Which background shells `[bg]` sub-agents started, so those shells are opted
 * out with them. The Stop payload names no shell's owner, and by the time the
 * main agent's turn ends the sub-agent has often finished already, leaving only
 * its shell in background_tasks — so ownership is learned as it happens, from
 * the PostToolUse that launched each.
 *
 * Tracked apart from {@link HookFlags} because it learns from sub-agent hooks
 * {@link deriveStatus} ignores: a sub-agent's shell often starts after the
 * workspace went idle beside it.
 */
export interface BackgroundOwners {
  /** Agent ids of the background sub-agents launched with a `[bg]` description. */
  readonly optedOutAgents: ReadonlySet<string>;
  /** Task ids of the background shells those sub-agents (or workflow agents) started, still running. */
  readonly optedOutShells: ReadonlySet<string>;
}

/** Owners of a session that has started nothing yet. */
export const INITIAL_BACKGROUND_OWNERS: BackgroundOwners = {
  optedOutAgents: new Set(),
  optedOutShells: new Set(),
};

/**
 * Learn from a hook who started which background task.
 *
 * - The main agent's PostToolUse for an `Agent` call in the background answers
 *   the sub-agent's `agentId`; a `[bg]` description opts it out. Every
 *   background_tasks list names running `[bg]` sub-agents too, should that
 *   PostToolUse arrive late (each hook is a process of its own).
 * - A `[bg]` sub-agent's PostToolUse for a `Bash` call in the background
 *   answers the shell's `backgroundTaskId`, its id in background_tasks; a
 *   `Monitor` call its `taskId`.
 * - So does a workflow agent's, and its shell is opted out whatever the
 *   workflow: see {@link isWorkflowAgentShell}.
 * - The main agent's Stop lists every running shell, so a shell it does not
 *   list has exited and is forgotten. Sub-agent ids are kept for the session:
 *   a `[bg]` sub-agent waiting on its shell resumes when it exits, and may start
 *   another.
 */
export function trackBackgroundOwners(
  owners: BackgroundOwners,
  hookName: ClaudeCodeHookName,
  payload: ClaudeCodeBridgePayload
): BackgroundOwners {
  if (hookName === "SessionEnd" || hookName === "WrapperEnd") {
    return INITIAL_BACKGROUND_OWNERS;
  }
  let { optedOutAgents, optedOutShells } = owners;
  const tasks = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
  for (const task of tasks) {
    if (task.id !== undefined && isOptedOutSubagent(task) && !optedOutAgents.has(task.id)) {
      optedOutAgents = new Set([...optedOutAgents, task.id]);
    }
  }
  if (hookName === "PostToolUse") {
    const response = readRecord(payload.tool_response);
    const launchedAgent = response?.agentId;
    if (
      payload.agent_id === undefined &&
      typeof launchedAgent === "string" &&
      isBackgroundAgentLabel(readString(readRecord(payload.tool_input)?.description))
    ) {
      optedOutAgents = new Set([...optedOutAgents, launchedAgent]);
    }
    const launchedShell =
      payload.tool_name === "Monitor" ? response?.taskId : response?.backgroundTaskId;
    if (
      payload.agent_id !== undefined &&
      (optedOutAgents.has(payload.agent_id) || isWorkflowAgentShell(payload, response)) &&
      typeof launchedShell === "string"
    ) {
      optedOutShells = new Set([...optedOutShells, launchedShell]);
    }
  }
  if (hookName === "Stop" && payload.agent_id === undefined && optedOutShells.size > 0) {
    const listed = new Set(tasks.map((task) => task.id));
    optedOutShells = new Set([...optedOutShells].filter((id) => listed.has(id)));
  }
  return optedOutAgents === owners.optedOutAgents && optedOutShells === owners.optedOutShells
    ? owners
    : { optedOutAgents, optedOutShells };
}

/**
 * A background shell a workflow's agent launched, bound to end with that agent.
 *
 * Its hooks name no workflow (only the late SubagentStop's transcript path
 * does), so a shell cannot be traced to a `[bg]` workflow — and need not be: a
 * shell launched with `backgroundEndsWithFinalResponse` dies with its agent
 * (checked on 2.1.319), so it only runs while its workflow does, and the
 * workflow alone decides (`taskKeepsBusy`). Opting every such shell out leaves
 * an unmarked workflow busy and lets a `[bg]` one go idle with its shells.
 * Without the flag the shell could outlive the workflow, so it keeps busy.
 */
function isWorkflowAgentShell(
  payload: ClaudeCodeBridgePayload,
  response: Record<string, unknown> | undefined
): boolean {
  return (
    payload.agent_type === WORKFLOW_AGENT_TYPE && response?.backgroundEndsWithFinalResponse === true
  );
}

/**
 * Which agents of a workspace are working, for the statistics. Does not drive the
 * status: {@link deriveStatus} decides whether the workspace is busy at all.
 */
export interface WorkingAgents {
  /** The main agent's turn runs. */
  readonly main: boolean;
  /** The running sub-agents, by agent id, with their `agent_type`. */
  readonly subagents: ReadonlyMap<string, string | undefined>;
}

/** No agent of a session works yet. */
export const INITIAL_WORKING_AGENTS: WorkingAgents = { main: false, subagents: new Map() };

/** `agent_type` of an agent a workflow started. */
const WORKFLOW_AGENT_TYPE = "workflow-subagent";

/**
 * Follow which agents work.
 *
 * SubagentStart and SubagentStop bracket every sub-agent, in the foreground and
 * the background (checked on a turn with 22 background ones, where the count
 * matched background_tasks at every Stop). The main agent's Stop puts right what
 * they missed — a sub-agent that was interrupted, or resumed without a new start:
 * no foreground one outlives the turn, and background_tasks lists the others.
 * Workflow agents are not listed, only their workflow, so they stay while one runs.
 *
 * Only a prompt or the main agent's own PreToolUse starts its turn here: a
 * PostToolUse is a request of its own and may land after the Stop.
 */
export function trackWorkingAgents(
  agents: WorkingAgents,
  hookName: ClaudeCodeHookName,
  payload: ClaudeCodeBridgePayload
): WorkingAgents {
  const { main, subagents } = agents;
  const { agent_id: agentId } = payload;
  switch (hookName) {
    case "WrapperStart":
    case "WrapperEnd":
    case "SessionEnd":
      return INITIAL_WORKING_AGENTS;
    case "UserPromptSubmit":
    case "PreToolUse":
      return agentId !== undefined || main ? agents : { main: true, subagents };
    case "SubagentStart":
      if (agentId === undefined) return agents;
      return { main, subagents: new Map(subagents).set(agentId, payload.agent_type) };
    case "SubagentStop": {
      if (agentId === undefined || !subagents.has(agentId)) return agents;
      const left = new Map(subagents);
      left.delete(agentId);
      return { main, subagents: left };
    }
    case "StopFailure":
      return agentId === undefined ? { main: false, subagents } : agents;
    case "Stop": {
      if (agentId !== undefined) return agents;
      const running = (
        Array.isArray(payload.background_tasks) ? payload.background_tasks : []
      ).filter(isRunning);
      const left = new Map<string, string | undefined>();
      if (running.some((task) => task.type === "workflow")) {
        for (const [id, type] of subagents) if (type === WORKFLOW_AGENT_TYPE) left.set(id, type);
      }
      for (const task of running) {
        if (task.type === "subagent" && task.id !== undefined) left.set(task.id, task.agent_type);
      }
      return { main: false, subagents: left };
    }
    default:
      return agents;
  }
}

/**
 * How many agents work in a busy workspace. 0 when only background tasks (a shell,
 * a monitor) keep it busy after the main agent's turn. Anything else that does
 * (starting up, a compaction) counts as the main agent's work.
 */
export function countWorkingAgents(
  { main, subagents }: WorkingAgents,
  flags: Pick<HookFlags, "busyForBackgroundTasks" | "ignoreNextSessionStart">
): number {
  const waiting = flags.busyForBackgroundTasks && !flags.ignoreNextSessionStart;
  return Math.max(waiting ? 0 : 1, (main ? 1 : 0) + subagents.size);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** What the reducer needs to know about the workspace besides the hook. */
export interface HookStatusInput {
  readonly flags: HookFlags;
  /** The workspace's current status. */
  readonly status: AgentActivity;
  /** Whether the startup timer (initial prompt waiting on its session) is armed. */
  readonly startupTimerArmed: boolean;
  /** Background shells `[bg]` sub-agents started (see {@link BackgroundOwners}). */
  readonly optedOutShells: ReadonlySet<string>;
}

/** Why a status the rules computed was dropped, for the log. */
export type HookSuppression =
  | {
      readonly reason: "background-tasks";
      /** The tasks keeping the workspace busy (Stop only; idle_prompt names none). */
      readonly tasks?: string;
    }
  | { readonly reason: "ask-user-question" }
  /** The Stop stayed busy for `ch ws status set busy`, beside these `[bg]` tasks. */
  | { readonly reason: "held-busy"; readonly tasks: string }
  /** The Stop went idle as a notice (`--notify`) beside these background tasks. */
  | { readonly reason: "notice"; readonly tasks: string };

/** A hook that does not drive the main status at all. */
export interface IgnoredHook {
  readonly kind: "ignored";
  /**
   * A sub-agent's Stop/StopFailure, a sub-agent's (or prompt-suggestion fork's)
   * PreToolUse, or any sub-agent hook while idle beside `[bg]` sub-agents.
   */
  readonly reason: "subagent-stop" | "subagent-pre-tool-use" | "background-subagent";
}

/** The outcome of a hook that went through the status rules. */
export interface DerivedStatus {
  readonly kind: "derived";
  readonly flags: HookFlags;
  /** The status the hook leads to; null = no change. May equal the current status. */
  readonly status: AgentActivity | null;
  /** Arm or clear the startup timer; null leaves it as it is. */
  readonly startupTimer: "arm" | "clear" | null;
  /**
   * The main agent's Stop landed on an already-idle workspace: a turn ran that
   * was never seen to start. The caller emits a synthetic busy→idle edge.
   */
  readonly untrackedTurn: boolean;
  /** Statuses the rules dropped, in the order they were dropped. */
  readonly suppressed: readonly HookSuppression[];
}

export type HookStatusResult = IgnoredHook | DerivedStatus;

/** A background task as the log names it. */
function describeTask(task: ClaudeCodeBackgroundTask): string {
  return task.command ?? task.agent_type ?? task.type ?? "unknown";
}

/** Notification types that mean the agent is waiting for the user. */
const WAITING_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  // idle_prompt: agent is at its idle prompt (recovers from failed compaction).
  "idle_prompt",
  // permission_prompt: agent is waiting for permission (redundant with PermissionRequest).
  "permission_prompt",
  // elicitation_dialog: agent is waiting for MCP elicitation input.
  "elicitation_dialog",
]);

/**
 * Decide what a hook does to a workspace's status and flags.
 */
export function deriveStatus(
  input: HookStatusInput,
  hookName: ClaudeCodeHookName,
  payload: ClaudeCodeBridgePayload
): HookStatusResult {
  // A Stop/StopFailure carrying an agent_id is a *sub-agent's* turn end, not the
  // main agent's (the main agent's Stop has no agent_id). Sub-agent turn-ends
  // must not drive the workspace status — the main agent's own Stop does that,
  // and background sub-agents are already reflected in that Stop's
  // background_tasks. Ignore it entirely.
  if ((hookName === "Stop" || hookName === "StopFailure") && payload.agent_id) {
    return { kind: "ignored", reason: "subagent-stop" };
  }

  // Likewise a PreToolUse carrying an agent_id is not the main agent starting
  // a tool. Besides sub-agents, it comes from the hidden agent Claude forks
  // after every interactive turn to suggest the user's next prompt (checked on
  // 2.1.280): the fork runs the session's hooks, denies every tool it tries,
  // and emits nothing after PreToolUse. Letting it through would either park
  // the workspace on an AskUserQuestion nobody sees — idle for as long as
  // background sub-agents keep working, their busy signals suppressed by the
  // park — or, after an idle Stop, trip "PreToolUse while idle → busy" with
  // no Stop ever to follow. A sub-agent's tool activity reaches the status
  // through PostToolUse; its PreToolUse has nothing to add.
  if (hookName === "PreToolUse" && payload.agent_id) {
    return { kind: "ignored", reason: "subagent-pre-tool-use" };
  }

  // The workspace went idle beside `[bg]` sub-agents: the main agent's turn is
  // over, and every task still running was opted out, so any hook carrying an
  // agent_id comes from them. Their tool calls (PostToolUse → busy) would
  // otherwise pull the workspace back to busy while it waits on the user.
  if (input.flags.idleBesideBackgroundAgents && payload.agent_id) {
    return { kind: "ignored", reason: "background-subagent" };
  }

  const current = input.status;
  let {
    busyOnWrapperStart,
    awaitingUserInputResolution,
    ignoreNextSessionStart,
    busyForBackgroundTasks,
    idleBesideBackgroundAgents,
    holdBusy,
    holdNotify,
    noticePending,
    terminalOpen,
  } = input.flags;
  let startupTimer: DerivedStatus["startupTimer"] = null;
  const suppressed: HookSuppression[] = [];

  if (hookName === "WrapperStart") terminalOpen = true;
  else if (hookName === "WrapperEnd") terminalOpen = false;

  let status = getStatusChangeForHook(hookName);

  // When a workspace has a non-empty initial prompt, override WrapperStart and
  // SessionStart to busy so there is no idle blip before UserPromptSubmit.
  if (busyOnWrapperStart && (hookName === "WrapperStart" || hookName === "SessionStart")) {
    status = "busy";
    if (hookName === "SessionStart") {
      busyOnWrapperStart = false;
    } else if (!input.startupTimerArmed) {
      startupTimer = "arm";
    }
  }
  if (hookName === "SessionStart" || hookName === "WrapperEnd") {
    startupTimer = "clear";
  }

  // A tool starting while the workspace reads idle means the agent is
  // actually working — flip to busy. Two paths reach here:
  //  1. Permission resolution: PermissionRequest transitioned us to idle
  //     (waiting for the user); once approved, the tool runs.
  //  2. Bash-mode ("!cmd") turns: Claude Code runs a user-typed shell command
  //     without emitting UserPromptSubmit, so the ensuing agent turn never
  //     flipped to busy. The first tool call is the earliest reliable signal
  //     that the agent is working. (A text-only reply has no hook and can't
  //     be caught here.)
  // PreToolUse while already busy (normal mid-turn tool use) is a no-op.
  if (hookName === "PreToolUse" && current === "idle") {
    status = "busy";
  }

  // AskUserQuestion parks the workspace on the user: the main agent is blocked
  // until the user answers. It surfaces as a normal tool
  // (PreToolUse → PermissionRequest → PostToolUse, all tool_name
  // "AskUserQuestion"), but the generic handling above can't cope when
  // sub-agents run concurrently:
  //  - the "PreToolUse while idle → busy" rule would un-park us the moment a
  //    *sub-agent's* tool call fires, not the user's answer;
  //  - concurrent sub-agent tool calls emit PostToolUse (→busy) on this same
  //    workspace bridge, which would immediately overwrite the idle.
  // So we bracket it explicitly: PreToolUse(AskUserQuestion) parks (→idle),
  // PostToolUse(AskUserQuestion) unparks (→busy); while parked, every busy
  // transition is suppressed (the last rule below). This rule runs after the
  // generalized PreToolUse rule so the park wins.
  if (hookName === "PreToolUse" && payload.tool_name === "AskUserQuestion") {
    awaitingUserInputResolution = true;
    status = "idle";
  } else if (
    (hookName === "PostToolUse" || hookName === "PostToolUseFailure") &&
    payload.tool_name === "AskUserQuestion" &&
    !payload.agent_id
  ) {
    // The main agent's answer only: the park is the main agent's (sub-agent
    // PreToolUse never reaches it, above), so no one else's Post may lift it.
    // Unpark on either outcome (answered or cancelled/errored) so the flag can
    // never get stuck and keep the workspace suppressed to idle.
    awaitingUserInputResolution = false;
    status = "busy";
  }

  // Compaction:
  // PreCompact while busy sets the flag (automatic compaction mid-turn).
  // Stop/StopFailure between PreCompact and SessionStart is suppressed so the
  // workspace doesn't blip to idle while compaction is running.
  // SessionStart during compaction stays busy instead of going idle.
  // Manual /compact starts from idle, so the flag is NOT set and SessionStart goes idle normally.
  // Terminal hooks (WrapperEnd, SessionEnd) clear the flag as defensive cleanup.
  if (hookName === "PreCompact" && current === "busy") {
    ignoreNextSessionStart = true;
  } else if ((hookName === "Stop" || hookName === "StopFailure") && ignoreNextSessionStart) {
    status = null;
  } else if (hookName === "SessionStart" && ignoreNextSessionStart) {
    ignoreNextSessionStart = false;
    status = "busy";
  } else if ((hookName === "WrapperEnd" || hookName === "SessionEnd") && ignoreNextSessionStart) {
    ignoreNextSessionStart = false;
  }

  if (
    hookName === "Notification" &&
    payload.notification_type !== undefined &&
    WAITING_NOTIFICATION_TYPES.has(payload.notification_type)
  ) {
    // idle_prompt fires ~60s after the main thread goes quiet — which also
    // happens while the main agent waits on background tasks (a running shell
    // or a background sub-agent). When the preceding Stop was suppressed for
    // that reason (busyForBackgroundTasks), this idle_prompt is just its
    // lagging echo, so suppress it too and stay busy. The other two types
    // genuinely need the user, so they still transition to idle.
    if (payload.notification_type === "idle_prompt" && busyForBackgroundTasks) {
      status = null;
      suppressed.push({ reason: "background-tasks" });
    } else {
      status = "idle";
      ignoreNextSessionStart = false;
    }
  }

  // Sub-agent status is derived from the Stop payload's background_tasks below
  // (background sub-agents surface there as type "subagent"), so SubagentStart/
  // SubagentStop do not drive status, only the count of working agents
  // (trackWorkingAgents).
  // A synchronous sub-agent runs nested inside its parent Agent tool call, so
  // no Stop fires while it runs and the workspace stays busy from the tool.

  // Background tasks: the Stop payload carries background_tasks — the live list
  // of still-running background work (shells, background sub-agents and
  // workflows). taskKeepsBusy() decides which keep the workspace busy:
  // sub-agents and workflows do unless their description starts with `[bg]`
  // (a workflow's is its script's `meta.description`); shells do by default, unless invoked
  // through the `ch-bg` wrapper (its marker in the command opts the shell out)
  // or started by a `[bg]` sub-agent (input.optedOutShells). A monitor (the
  // `Monitor` tool's, a plugin's or an MCP one) counts as a shell.
  // When none qualifies but `[bg]` sub-agents, workflows or shells run on, the
  // workspace goes idle and sub-agent hooks are ignored until the main agent's
  // next turn — a `[bg]` sub-agent resumes when its shell exits
  // (idleBesideBackgroundAgents). When any qualifies, the idle
  // transition is suppressed and the decision is stashed so the ~60s-later
  // idle_prompt Notification (handled above) stays suppressed too. When a task
  // finishes, Claude Code re-invokes the agent (UserPromptSubmit), which clears
  // the stash — the next Stop re-evaluates from fresh ground truth.
  // PermissionRequest is deliberately NOT suppressed.
  //
  // StopFailure carries no background_tasks (it's an API error — rate limit,
  // auth, max-tokens — and the payload omits the field), so it always goes idle
  // to surface the stuck main agent regardless of background work; clear the
  // stash there.
  //
  // The main agent's Stop also ends any AskUserQuestion park: its turn is over,
  // so no question of its own can still be open. Claude can drop a question
  // without a PostToolUse (seen when a message arriving mid-tool started a
  // second turn branch that asked it, and the first branch then ended the
  // turn), and a park left behind would suppress every busy signal from the
  // still-running background tasks. So a Stop that lifts a park while tasks
  // keep the workspace busy goes busy rather than staying parked idle.
  if (hookName === "Stop") {
    const tasks = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
    const busyTasks = tasks.filter((task) => taskKeepsBusy(task, input.optedOutShells));
    const wasParked = awaitingUserInputResolution;
    awaitingUserInputResolution = false;
    busyForBackgroundTasks = busyTasks.length > 0;
    // `[bg]` sub-agents, workflows or their shells still at work.
    const optedOutTasks = tasks.filter(
      (task) =>
        isOptedOutSubagent(task) ||
        isOptedOutWorkflow(task) ||
        isOptedOutShell(task, input.optedOutShells)
    );
    // Idle beside them (a Stop held back by compaction does not go idle, so it
    // does not count).
    idleBesideBackgroundAgents =
      busyTasks.length === 0 && !ignoreNextSessionStart && optedOutTasks.length > 0;
    const backgroundTasks = [...busyTasks, ...optedOutTasks];
    noticePending = holdBusy && holdNotify && !ignoreNextSessionStart && backgroundTasks.length > 0;
    if (noticePending) {
      // `ch ws status set busy --notify`: the turn ended on an update for the
      // user while work runs on, unmarked or `[bg]`. Go idle so the update
      // notifies like any finished turn; the user seeing it and moving on
      // turns the workspace busy (deriveNoticeSeen). Until then it waits on
      // the user, so every sub-agent's hooks are ignored as beside `[bg]` work.
      busyForBackgroundTasks = false;
      idleBesideBackgroundAgents = true;
      status = "idle";
      suppressed.push({ reason: "notice", tasks: backgroundTasks.map(describeTask).join(", ") });
    } else if (busyTasks.length > 0) {
      status = wasParked ? "busy" : null;
      suppressed.push({
        reason: "background-tasks",
        tasks: busyTasks.map(describeTask).join(", "),
      });
    } else if (idleBesideBackgroundAgents && holdBusy) {
      // The agent ended its turn to wait on its `[bg]` work (`ch ws status set
      // busy`): stay busy as for any other background task until the next
      // prompt, which clears busyForBackgroundTasks so the next Stop decides
      // afresh. Not idle beside them, so their hooks count again.
      busyForBackgroundTasks = true;
      idleBesideBackgroundAgents = false;
      status = "busy";
      suppressed.push({ reason: "held-busy", tasks: optedOutTasks.map(describeTask).join(", ") });
    }
    // This Stop consumes the hold, unless compaction holds the Stop back.
    if (!ignoreNextSessionStart) {
      holdBusy = false;
      holdNotify = false;
    }
  } else if (hookName === "StopFailure") {
    busyForBackgroundTasks = false;
    idleBesideBackgroundAgents = false;
    holdBusy = false;
    holdNotify = false;
    noticePending = false;
  }
  if (hookName === "UserPromptSubmit") {
    busyForBackgroundTasks = false;
    awaitingUserInputResolution = false;
    holdBusy = false;
    holdNotify = false;
  }

  // The main agent working again ends the idle beside `[bg]` sub-agents — a
  // prompt (the user's, or the wake-up a finished sub-agent sends), a tool of
  // its own (sub-agent PreToolUse never gets here), a compaction or a new
  // session. The next Stop decides afresh from its background_tasks.
  if (
    hookName === "UserPromptSubmit" ||
    hookName === "PreToolUse" ||
    hookName === "PreCompact" ||
    hookName === "SessionStart"
  ) {
    idleBesideBackgroundAgents = false;
    noticePending = false;
  }

  // Terminal hooks clear background-task state as defensive cleanup.
  if (hookName === "WrapperEnd" || hookName === "SessionEnd") {
    busyForBackgroundTasks = false;
    awaitingUserInputResolution = false;
    idleBesideBackgroundAgents = false;
    holdBusy = false;
    holdNotify = false;
    noticePending = false;
  }

  // While parked on an AskUserQuestion the main agent is blocked on the user;
  // any "busy" computed above comes from concurrent sub-agent tool activity on
  // this shared workspace bridge, not real main-agent progress. Suppress it so
  // the workspace stays idle. The AskUserQuestion PostToolUse clears the flag
  // above before reaching here, so the user's answer still returns us to busy.
  if (awaitingUserInputResolution && status === "busy") {
    status = null;
    suppressed.push({ reason: "ask-user-question" });
  }

  // The main agent's Stop landed on an already-idle workspace — a turn ran
  // that we never saw start. Bash-mode ("!cmd") turns emit only a Stop (no
  // UserPromptSubmit, no PreToolUse), so a text-only reply never flipped the
  // workspace to busy.
  const untrackedTurn =
    hookName === "Stop" && status === "idle" && current === "idle" && !awaitingUserInputResolution;

  return {
    kind: "derived",
    flags: {
      busyOnWrapperStart,
      awaitingUserInputResolution,
      ignoreNextSessionStart,
      busyForBackgroundTasks,
      idleBesideBackgroundAgents,
      holdBusy,
      holdNotify,
      noticePending,
      terminalOpen,
    },
    status,
    startupTimer,
    untrackedTurn,
    suppressed,
  };
}

/**
 * The user saw a notice (`ch ws status set busy --notify`) and moved on: the
 * workspace turns busy for the background work still running, as a held Stop
 * would have, until the next prompt. Null when no notice is pending — the
 * idle was a plain one, or the agent has worked since.
 */
export function deriveNoticeSeen(
  flags: HookFlags
): { readonly flags: HookFlags; readonly status: AgentActivity } | null {
  if (!flags.noticePending) return null;
  return {
    flags: {
      ...flags,
      noticePending: false,
      idleBesideBackgroundAgents: false,
      busyForBackgroundTasks: true,
    },
    status: "busy",
  };
}
