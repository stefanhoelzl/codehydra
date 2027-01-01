/**
 * Wakeup entries: set, clear and show what decides when a hibernated workspace
 * wakes (wakeup-module.ts) — a script, a timeout, or both.
 * `workspace.hibernate` takes the same fields, so a workspace can go to sleep
 * with its condition in one call.
 */

import { z } from "zod/v4";
import { ApiError } from "../errors";
import { defineEntry } from "../types";
import type { AnyOperationEntry, OperationContext } from "../types";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import type { WorkspaceRef } from "../../intents/contract";
import { asWorkspaceRef } from "../../utils/ref";
import type { EntryDeps, Wakeup, WakeupScript, WatchState, WorkspaceWatch } from "./deps";
import { DEFAULT_WAKEUP_TIMEOUT_SECONDS } from "./deps";
import { createReferenceResolver, createTargetResolver, targetFields } from "./target";
import { formatDuration, parseDuration } from "../../utils/duration";

/** An environment variable's name: what every shell accepts. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** CodeHydra's own variables, which a script may not override. */
const RESERVED_ENV_PREFIX = "_CH_";

/** A `timeout` field: seconds, or null for `never`. */
export function parseTimeout(text: string): number | null {
  if (text === "never") return null;
  const seconds = parseDuration(text);
  if (seconds === undefined) {
    throw new ApiError(
      "usage",
      `timeout "${text}" is not a duration like 10d, 12h, 30m, 90s, 2w, or never`
    );
  }
  return seconds;
}

export const WAKEUP_INSTRUCTIONS =
  "A hibernated workspace wakes when its wakeup script says so, and at the latest once its " +
  "timeout has passed since it hibernated " +
  `(default ${formatDuration(DEFAULT_WAKEUP_TIMEOUT_SECONDS)}; never with timeout "never"), ` +
  "so a condition that never comes cannot leave it asleep for good. While the workspace is " +
  "hibernated the script runs every poll tick (poll.interval, default 60 s) for its first " +
  "day asleep, then every 15 minutes, then every 2 hours after a week; it is killed after " +
  "poll.timeout (default 30 s), and runs in the worktree with `ch` on PATH. Bash runs it " +
  "with -eo pipefail: a failing command stops it, so catch the failures you expect. " +
  'It prints nothing or {"action":"keep"} to stay asleep, or ' +
  '{"action":"wake","message":"…"} to wake the workspace in place and send the message to its ' +
  "agent. A script that fails (a non-zero exit, output that is not that JSON) wakes the " +
  "workspace too, and its agent is told what went wrong; exit 75 (or a timeout) is a " +
  "temporary failure, retried until it has gone on for ten minutes. A blocking script " +
  "(hibernate --wakeup-blocking, wakeup set --blocking) instead runs once, from hibernation " +
  "(and again after an app restart) until it returns, with no poll.timeout: exit 0 wakes " +
  "the workspace with what it printed as the message (e.g. ch wait-until --deleted x), any " +
  "other exit wakes it with the failure, exit 75 starts it again next poll. There is no delete: to " +
  "have a workspace deleted, wake it with a message asking its agent to. Any wake clears " +
  "the wakeup.";

/** The fields that describe a wakeup, beside the script itself. */
export const wakeupOptionFields = {
  shell: z
    .enum(["bash", "powershell", "cmd"])
    .optional()
    .describe("Shell the script is written for (default bash; on Windows, Git Bash)"),
  env: z
    .array(z.string())
    .optional()
    .describe("Variables of the script's own, each KEY=VALUE (repeat the flag for several)"),
  timeout: z
    .string()
    .optional()
    .describe(
      "Wake at the latest this long after hibernating, as 10d, 12h, 30m, 90s or 2w; never " +
        `for no limit (default ${formatDuration(DEFAULT_WAKEUP_TIMEOUT_SECONDS)}). ` +
        "On its own, it wakes the workspace after that long."
    ),
};

/** Turn the input fields into a script, refusing a malformed variable. */
export function toWakeupScript(input: {
  readonly script: string;
  readonly shell?: "bash" | "powershell" | "cmd" | undefined;
  readonly env?: readonly string[] | undefined;
}): WakeupScript {
  if (input.script.trim() === "") throw new ApiError("usage", "The wakeup script is empty.");
  const env: Record<string, string> = {};
  for (const pair of input.env ?? []) {
    const equals = pair.indexOf("=");
    const name = equals === -1 ? pair : pair.slice(0, equals);
    if (equals === -1 || !ENV_NAME.test(name)) {
      throw new ApiError("usage", `env "${pair}" is not KEY=VALUE`);
    }
    if (name.startsWith(RESERVED_ENV_PREFIX)) {
      throw new ApiError(
        "usage",
        `env ${name}: variables starting ${RESERVED_ENV_PREFIX} are CodeHydra's`
      );
    }
    env[name] = pair.slice(equals + 1);
  }
  return { script: input.script, shell: input.shell ?? "bash", env };
}

/** The wakeup fields of an entry's input, after parsing. */
export interface WakeupInput {
  readonly script?: string | undefined;
  readonly blocking?: boolean | undefined;
  readonly shell?: "bash" | "powershell" | "cmd" | undefined;
  readonly env?: readonly string[] | undefined;
  readonly timeout?: string | undefined;
}

/** Whether the input gives any wakeup field: then it replaces the wakeup as a whole. */
export function hasWakeupFields(input: WakeupInput): boolean {
  return [input.script, input.blocking, input.shell, input.env, input.timeout].some(
    (value) => value !== undefined
  );
}

/** Build a wakeup from an entry's input, refusing one that could never wake anything. */
export function toWakeup(input: WakeupInput): Wakeup {
  if (
    input.script === undefined &&
    (input.shell !== undefined || input.env !== undefined || input.blocking === true)
  ) {
    throw new ApiError(
      "usage",
      "shell, env and blocking describe a wakeup script: pass the script too"
    );
  }
  const timeoutSeconds = input.timeout === undefined ? undefined : parseTimeout(input.timeout);
  if (input.script === undefined && typeof timeoutSeconds !== "number") {
    throw new ApiError("usage", "Nothing to wake on: give a script or a timeout.");
  }
  return {
    ...(input.script !== undefined &&
      toWakeupScript({ script: input.script, shell: input.shell, env: input.env })),
    ...(input.script !== undefined && input.blocking === true && { blocking: true }),
    ...(timeoutSeconds !== undefined && { timeoutSeconds }),
  };
}

const WAITED_REFERENCE =
  "its name (looked up in your own project first), <project>::<name> or full ref " +
  "(a full ref that is no longer open counts as gone); repeat for several";

/** The fields that name the workspaces `workspace.wait-until` waits on. */
const waitFields = {
  deleted: z
    .array(z.string().min(1))
    .optional()
    .describe(
      `Wait until this workspace is deleted (or closed with its project): ${WAITED_REFERENCE}`
    ),
  hibernated: z
    .array(z.string().min(1))
    .optional()
    .describe(`Wait until this workspace is hibernated: ${WAITED_REFERENCE}`),
  woken: z
    .array(z.string().min(1))
    .optional()
    .describe(`Wait until this workspace is awake: ${WAITED_REFERENCE}`),
  all: z
    .boolean()
    .optional()
    .describe(
      "With several, wait until every one is in its state (one that got there stays counted); " +
        "default: until the first one is"
    ),
  timeout: z
    .string()
    .optional()
    .describe("Give up after this long, as 10d, 12h, 30m, 90s or 2w (default: wait for ever)"),
};

/**
 * Turn a workspace reference into its ref the way `--workspace` does — except
 * that a full ref that is not open is taken as it is: that workspace is gone,
 * which is an answer, not a mistake (a script started again after a restart
 * names a workspace deleted meanwhile).
 */
function createWatchedResolver(
  dispatcher: Dispatcher
): (ctx: OperationContext, reference: string) => Promise<WorkspaceRef> {
  const resolveReference = createReferenceResolver(dispatcher);
  return async (ctx, reference) => {
    try {
      return await resolveReference(ctx, reference);
    } catch (error) {
      const full = reference.startsWith("ch::") ? asWorkspaceRef(reference) : null;
      if (full !== null && error instanceof ApiError && error.category === "not-found") {
        return full;
      }
      throw error;
    }
  };
}

export function wakeupEntries(deps: EntryDeps): readonly AnyOperationEntry[] {
  const targetOf = createTargetResolver(deps.dispatcher);
  const watchedOf = createWatchedResolver(deps.dispatcher);

  const set = defineEntry({
    name: "workspace.wakeup.set",
    kind: "command",
    description: "Set what wakes a hibernated workspace: a script, a timeout, or both.",
    instructions:
      "Replaces the workspace's wakeup, if it has one, as a whole. Set it while awake to arm " +
      "the next hibernation, or hibernate with the same fields in one call. " +
      WAKEUP_INSTRUCTIONS,
    input: z.object({
      ...targetFields,
      script: z.string().optional().describe("The script body, in its shell"),
      blocking: z
        .boolean()
        .optional()
        .describe(
          "Run the script once, from hibernation until it returns, instead of every poll: " +
            "its return wakes the workspace"
        ),
      ...wakeupOptionFields,
    }),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const workspaceRef = await targetOf(ctx, input);
      await deps.wakeups.set(workspaceRef, toWakeup(input));
      return deps.wakeups.show(workspaceRef);
    },
  });

  const clear = defineEntry({
    name: "workspace.wakeup.clear",
    kind: "command",
    description: "Remove a workspace's wakeup.",
    instructions: "The workspace stays as it is, hibernated or not; nothing wakes it by itself.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      await deps.wakeups.set(await targetOf(ctx, input), null);
      return null;
    },
  });

  const show = defineEntry({
    name: "workspace.wakeup.show",
    kind: "command",
    description: "Show a workspace's wakeup and how its script last ran.",
    instructions:
      "Null when it has none. blocking marks a blocking script, runningSince since when it " +
      "runs; timeoutSeconds is the timeout in effect (null for none) and " +
      "deadline, while it is hibernated, when it wakes at the latest; lastRun is the " +
      "script's last run since it was set; error is its current failure, with the failed " +
      "run's log file.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) => deps.wakeups.show(await targetOf(ctx, input)),
  });

  const waitUntil = defineEntry({
    name: "workspace.wait-until",
    kind: "command",
    description: "Wait until workspaces are deleted, hibernated or awake.",
    instructions:
      "Blocks until the named workspaces are in their states — the first one, or every one " +
      "with all — and prints how they got there, one sentence. A state they are in already " +
      "counts at once. A workspace that is gone (deleted, or its project closed) counts as " +
      "in every state: it never will be now. With timeout, gives up after that long and " +
      "fails (exit 1) saying what it still waits for. Run it as a background call: waiting " +
      "is unbounded. A blocking wakeup script (hibernate --wakeup-blocking) built on it " +
      "wakes its workspace when it returns.",
    input: z.object(waitFields),
    requiresWorkspace: false,
    handler: async (ctx, input) => {
      const requested: readonly [WatchState, readonly string[] | undefined][] = [
        ["deleted", input.deleted],
        ["hibernated", input.hibernated],
        ["woken", input.woken],
      ];
      const watches: WorkspaceWatch[] = [];
      for (const [until, references] of requested) {
        for (const reference of references ?? []) {
          const workspace = await watchedOf(ctx, reference);
          if (workspace === ctx.workspaceRef) {
            throw new ApiError("usage", "A workspace cannot wait for itself.");
          }
          if (!watches.some((w) => w.workspace === workspace && w.until === until)) {
            watches.push({ workspace, until });
          }
        }
      }
      if (watches.length === 0) {
        throw new ApiError(
          "usage",
          "Nothing to wait for: name workspaces with deleted, hibernated or woken."
        );
      }
      let timeoutMs: number | null = null;
      if (input.timeout !== undefined) {
        const seconds = parseDuration(input.timeout);
        if (seconds === undefined) {
          throw new ApiError(
            "usage",
            `timeout "${input.timeout}" is not a duration like 10d, 12h, 30m, 90s or 2w`
          );
        }
        timeoutMs = seconds * 1000;
      }
      const outcome = await deps.wakeups.waitUntil(watches, {
        all: input.all === true,
        timeoutMs,
        signal: ctx.signal,
      });
      if (!outcome.reached) {
        throw new ApiError(
          "failed",
          `${ctx.signal.aborted ? "Canceled" : `Timed out after ${input.timeout ?? ""}`}, still waiting until ${outcome.waitingFor}.`
        );
      }
      return outcome.message;
    },
  });

  return [set, clear, show, waitUntil];
}
