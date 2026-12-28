/**
 * Pure status conversion helpers shared by the agent module providers.
 */

import type { AggregatedAgentStatus } from "../../shared/ipc";
import type { AgentActivity } from "./types";

/**
 * The "no agent" aggregated status.
 */
export function createNoneStatus(): AggregatedAgentStatus {
  return { status: "none", counts: { idle: 0, busy: 0 } };
}

/**
 * Convert a single-workspace agent status to its aggregated representation.
 * `workingAgents` only means something while busy.
 */
export function convertToAggregatedStatus(
  status: AgentActivity,
  workingAgents?: number
): AggregatedAgentStatus {
  switch (status) {
    case "none":
      return { status: "none", counts: { idle: 0, busy: 0 } };
    case "idle":
      return { status: "idle", counts: { idle: 1, busy: 0 } };
    case "busy":
      return {
        status: "busy",
        counts: { idle: 0, busy: 1 },
        ...(workingAgents !== undefined && { workingAgents }),
      };
  }
}

/** The three states `changedAt` tracks: busy and mixed are both working. */
function phaseOf(status: AggregatedAgentStatus): "none" | "idle" | "working" {
  return status.status === "busy" || status.status === "mixed" ? "working" : status.status;
}

/**
 * `next` with its `changedAt` set: `previous`'s when both are in the same
 * state (none, idle, working — busy ↔ mixed and count-only changes keep it),
 * `next`'s own when it carries one and the state changed, otherwise `now`.
 */
export function stampStatusChange(
  previous: AggregatedAgentStatus | undefined,
  next: AggregatedAgentStatus,
  now: () => string = () => new Date().toISOString()
): AggregatedAgentStatus {
  const changedAt =
    previous?.changedAt !== undefined && phaseOf(previous) === phaseOf(next)
      ? previous.changedAt
      : (next.changedAt ?? now());
  return next.changedAt === changedAt ? next : { ...next, changedAt };
}

/**
 * Detect the `[bg]` marker on a sub-agent's label.
 *
 * A background sub-agent keeps the workspace busy, unless the agent that spawned
 * it opted it out by starting its description with `[bg]` — the sub-agent
 * counterpart of `ch bg` for shells. Claude reports the description in the Stop
 * payload's background_tasks; OpenCode makes it the child session's title.
 * Prefix only and case-insensitive, so the token never fires on prose.
 */
export function isBackgroundAgentLabel(label: string | undefined): boolean {
  return /^\s*\[bg\]/i.test(label ?? "");
}

/**
 * Derive an agent status from idle/busy counts.
 */
export function countsToStatus(counts: { idle: number; busy: number }): AgentActivity {
  if (counts.idle === 0 && counts.busy === 0) {
    return "none";
  }
  if (counts.busy > 0) {
    return "busy";
  }
  return "idle";
}
