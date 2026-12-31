/**
 * The statistics — `ch stats summary` / `ch stats events`, MCP `stats_summary`
 * / `stats_events`.
 *
 * What is recorded and how it adds up lives in the stats module, reached
 * through `deps.stats`. Neither command is about the caller's workspace:
 * without a filter both cover everything recorded.
 */

import { z } from "zod/v4";
import { defineEntry } from "../types";
import type { AnyOperationEntry } from "../types";
import type { EntryDeps } from "./deps";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected a day as YYYY-MM-DD");

const filterFields = {
  from: day.optional().describe("First day, YYYY-MM-DD. Not together with range"),
  to: day.optional().describe("Last day, YYYY-MM-DD, inclusive (default: today)"),
  project: z
    .string()
    .min(1)
    .optional()
    .describe("Only this project: its name or ref. It may be closed"),
  workspace: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only this workspace: its name, <project>::<name>, ref or instance id. It may be deleted; " +
        "a name covers every workspace that had it"
    ),
};

const range = z.enum(["today", "7d", "30d", "90d", "1y", "all"]);

export function statsEntries(deps: EntryDeps): readonly AnyOperationEntry[] {
  const summary = defineEntry({
    name: "stats.summary",
    kind: "command",
    description: "Summarize time spent by the user and by agents, per project and workspace.",
    instructions:
      "activeMinutes is time the user was active: a workspace selected, CodeHydra's window " +
      "focused, and a key press, click or mouse move within the last 2 minutes. agentMinutes is " +
      "time agents worked, summed over every agent (sub-agents included); agentBusyMinutes is time at least one workspace " +
      "was busy; shellOnlyMinutes is time workspaces were busy with background shells or " +
      "monitors alone, no agent working, summed over workspaces (not part of agentMinutes). Covers every project and workspace, deleted ones included, unless filtered. " +
      "Approximate, and recorded on this machine only.",
    input: z.object({
      range: range.optional().describe("Time range: today, 7d, 30d, 90d, 1y or all (default 30d)"),
      ...filterFields,
      by: z
        .enum(["hour", "day", "week"])
        .optional()
        .describe(
          "What one row of series covers: hour, day or week (default: by the range's length)"
        ),
    }),
    requiresWorkspace: false,
    handler: async (_ctx, { by, ...filter }) => deps.stats.summary(filter, by),
  });

  const events = defineEntry({
    name: "stats.events",
    kind: "command",
    description: "List the recorded events the statistics are made of, oldest first.",
    instructions:
      "Types: user.active, user.inactive, agent.busy, agent.idle, workspace.created, " +
      "workspace.deleted, workspace.hibernated, workspace.woken. instance tells apart workspaces " +
      "that had the same name. agents, on agent.busy, is how many agents work from then on, " +
      "sub-agents included, 0 while only background shells or monitors keep the workspace busy; another agent.busy follows when only that changes. estimated marks a time that is a guess, made after a sleep or a " +
      "crash. Can be long: narrow it with range, project or workspace.",
    input: z.object({
      range: range
        .optional()
        .describe("Time range: today, 7d, 30d, 90d, 1y or all (default today)"),
      ...filterFields,
    }),
    requiresWorkspace: false,
    handler: async (_ctx, filter) => deps.stats.events(filter),
  });

  return [summary, events];
}
