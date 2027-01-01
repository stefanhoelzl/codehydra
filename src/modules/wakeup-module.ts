/**
 * WakeupModule — what decides when a hibernated workspace wakes.
 *
 * A workspace may carry one wakeup (`ch ws wakeup set`, or `ch ws hibernate`
 * with the same fields), usually set by its own agent before it goes to sleep.
 * It wakes on whichever of its conditions comes first:
 *
 * - **its script** ("wake me when CI on PR #12 finishes"): while the workspace
 *   is hibernated, the poll module (poll-module.ts) runs it every tick, and it
 *   prints what to do — nothing or `{"action":"keep"}` to stay asleep,
 *   `{"action":"wake","message":"…"}` to wake in place (no switch) and send
 *   `message`, if any, to its agent. The longer it sleeps, the less often it
 *   runs: every tick for its first day, every 15 minutes after a day, every 2
 *   hours after a week (counted from `hibernated-at`; a script just set runs
 *   on the next tick). A script that fails (any exit but 0; a temporary
 *   failure — exit 75 or a timeout — once it has gone on for the poll module's
 *   grace period) or prints something else wakes the workspace too, with a
 *   message telling its agent what went wrong: a broken script must not leave
 *   a workspace asleep for good.
 * - **its timeout**: whatever it waits for, it wakes once this long has passed
 *   since it hibernated (`timeoutSeconds`; 14 days when none was given, never
 *   with null), so a condition that never comes — a buggy script — cannot
 *   leave it asleep for good. A wakeup may also be a timeout alone: "wake me
 *   in 2 hours". Checked on every poll tick. A workspace hibernated without
 *   any wakeup has none.
 *
 * There is deliberately no "delete": a script that decides a workspace is done
 * wakes it with a message asking its agent to delete it, so the deletion goes
 * through someone who can see what would be lost.
 *
 * The wakeup is stored in the protected `wakeup` metadata key, so it survives a
 * restart and goes with the worktree. The sidebar lists such a workspace as
 * "automated" (the presenter reads the same key). Older versions also set a
 * `tags.wakeup` tag; it is no longer written, only cleared. Any wake — the
 * wakeup's own, the user's, an automation's — clears the wakeup (and any such
 * tag): it is one-shot, so a condition that is still true cannot wake a
 * workspace the moment it is hibernated again.
 *
 * Every wake runs detached: a wake with a message waits for the woken agent to
 * come up, and the poll tick (every other script, every timeout) must not wait
 * with it.
 *
 * Failures are the poll module's to announce; how each run went is kept here,
 * in memory, for `ch ws wakeup show`.
 */

import { z } from "zod/v4";
import type { Dispatcher } from "../intents/lib/dispatcher";
import type { IntentModule } from "../intents/lib/module";
import type { Logger } from "../boundaries/platform/logging-types";
import type { PathProvider } from "../boundaries/platform/path-provider";
import { projectDirName } from "../boundaries/platform/paths";
import { defineEvents, defineHooks } from "../intents/declarations";
import { POLL_TICK_OPERATION_ID, type PollJob, type PollRun } from "../intents/poll-tick";
import { INTENT_LIST_PROJECTS, type ListProjectsIntent } from "../intents/list-projects";
import { INTENT_GET_METADATA, type GetMetadataIntent } from "../intents/get-metadata";
import { INTENT_SET_METADATA, type SetMetadataIntent } from "../intents/set-metadata";
import {
  INTENT_RESOLVE_WORKSPACE,
  type ResolveWorkspaceIntent,
} from "../intents/resolve-workspace";
import {
  EVENT_WORKSPACE_WOKEN,
  INTENT_WAKE_WORKSPACE,
  type WakeWorkspaceIntent,
} from "../intents/wake-workspace";
import {
  EVENT_WORKSPACE_HIBERNATED,
  HIBERNATED_AT_METADATA_KEY,
  HIBERNATED_METADATA_KEY,
  readHibernatedAt,
} from "../intents/hibernate-workspace";
import { EVENT_WORKSPACE_DELETED } from "../intents/delete-workspace";
import { EVENT_PROJECT_CLOSED } from "../intents/close-project";
import { APP_SHUTDOWN_OPERATION_ID } from "../intents/app-shutdown";
import {
  INTENT_SEND_AGENT_MESSAGE,
  type SendAgentMessageIntent,
} from "../intents/send-agent-message";
import { workspaceRefSchema, type WorkspaceRef } from "../intents/contract";
import { tagKey } from "../shared/api/types";
import { getErrorMessage } from "../shared/error-utils";
import { Path } from "../utils/path/path";
import { parseWorkspaceRef } from "../utils/ref";
import { formatDuration } from "../utils/duration";
import {
  DEFAULT_WAKEUP_TIMEOUT_SECONDS,
  type WaitOutcome,
  type Wakeup,
  type WakeupStatus,
  type Wakeups,
  type WatchState,
  type WorkspaceWatch,
} from "../api/entries/deps";
import { TEMPORARY_FAILURE_EXIT, TEMPORARY_FAILURE_GRACE_MS, type PollError } from "./poll-module";
import { describeStatus, type PendingRun, type ScriptRunner } from "./scripts/script-runner";
import type { SecretsProvider } from "./secrets-module";
import { SHELL_NAMES } from "./scripts/shells";

/** The metadata key a workspace's wakeup is stored under (protected). */
export const WAKEUP_METADATA_KEY = "wakeup";
/** The legacy sidebar tag older versions set beside a script; only cleared now. */
export const WAKEUP_TAG_KEY = tagKey("wakeup");
/** The poll jobs this module collects: one per hibernated workspace with a script. */
export const WAKEUP_OWNER = "wakeup";
/** Who a wakeup message is signed by. */
const MESSAGE_FROM = "CodeHydra · wakeup";
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/**
 * How often a script runs, by how long its workspace has slept: the first
 * matching step's gap (none: every tick).
 */
const CADENCE: readonly { readonly asleepFor: number; readonly every: number }[] = [
  { asleepFor: 7 * DAY_MS, every: 120 * MINUTE_MS },
  { asleepFor: DAY_MS, every: 15 * MINUTE_MS },
];

/** The gap between a script's runs, for a workspace asleep since `hibernatedAt` (ms; 0: every tick). */
export function runGap(hibernatedAt: string | undefined, now: number): number {
  if (hibernatedAt === undefined) return 0;
  const asleepFor = now - Date.parse(hibernatedAt);
  return CADENCE.find((step) => asleepFor >= step.asleepFor)?.every ?? 0;
}

/** How much of a failed script's output its agent is shown. */
const OUTPUT_TAIL_CHARS = 2000;

const storedWakeupSchema = z
  .strictObject({
    script: z.string().min(1).optional(),
    shell: z.enum(SHELL_NAMES).optional(),
    env: z.record(z.string(), z.string()).optional(),
    /** The script runs once, from hibernation until it returns (else: every poll). */
    blocking: z.literal(true).optional(),
    /** Seconds; null for none; absent for the default. */
    timeoutSeconds: z.number().int().positive().nullable().optional(),
  })
  .refine((wakeup) => wakeup.script !== undefined || typeof wakeup.timeoutSeconds === "number")
  .refine((wakeup) => wakeup.blocking === undefined || wakeup.script !== undefined);

type StoredWakeup = z.infer<typeof storedWakeupSchema>;

/** What a wakeup script prints. Empty output is a keep. */
const outputSchema = z.strictObject({
  action: z.enum(["wake", "keep"]),
  message: z.string().optional(),
});

/** A stored wakeup, or undefined for an absent or unreadable value. */
export function decodeWakeup(value: string | undefined): StoredWakeup | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed = storedWakeupSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A one-line description of a wakeup, for the sidebar: the script alone when
 * that is all it has (as it always was), else each condition.
 */
export function describeWakeup(wakeup: StoredWakeup): string {
  const parts: string[] = [];
  if (wakeup.script !== undefined) {
    parts.push(wakeup.blocking === true ? `until it returns: ${wakeup.script}` : wakeup.script);
  }
  // The default timeout goes without saying; one given is part of what it waits for.
  if (typeof wakeup.timeoutSeconds === "number") {
    const after = formatDuration(wakeup.timeoutSeconds);
    parts.push(parts.length === 0 ? `after ${after}` : `at the latest after ${after}`);
  }
  return parts.join(" · or ");
}

/** The timeout a wakeup has in effect, in seconds; null for none. */
export function timeoutOf(wakeup: StoredWakeup): number | null {
  return wakeup.timeoutSeconds === undefined
    ? DEFAULT_WAKEUP_TIMEOUT_SECONDS
    : wakeup.timeoutSeconds;
}

/** When a hibernated workspace with this wakeup wakes at the latest (ms), or null. */
function deadlineOf(wakeup: StoredWakeup, hibernatedAt: string | undefined): number | null {
  const timeout = timeoutOf(wakeup);
  if (timeout === null || hibernatedAt === undefined) return null;
  return Date.parse(hibernatedAt) + timeout * 1000;
}

/** What a wakeup script printed: its verdict, or a message saying what is wrong with it. */
function parseOutput(stdout: string): z.infer<typeof outputSchema> {
  if (stdout.trim() === "") return { action: "keep" };
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("printed something that is not JSON");
  }
  const parsed = outputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('printed JSON that is not {"action": "wake" | "keep", "message"?: string}');
  }
  return parsed.data;
}

/** A workspace's name, for messages: the name its ref carries. */
function nameOf(workspaceRef: WorkspaceRef): string {
  return parseWorkspaceRef(workspaceRef)?.name ?? workspaceRef;
}

const STATE_WORDS: Readonly<Record<WatchState, string>> = {
  deleted: "is deleted",
  hibernated: "hibernates",
  woken: "wakes",
};

/** What is known about the workspaces right now, beside the list: what an event just said. */
interface Overrides {
  readonly gone?: WorkspaceRef;
  readonly hibernated?: WorkspaceRef;
  readonly woken?: WorkspaceRef;
}

/** The end of a script's output, for a message. */
function tail(output: string): string {
  const trimmed = output.trim();
  return trimmed.length <= OUTPUT_TAIL_CHARS ? trimmed : `…${trimmed.slice(-OUTPUT_TAIL_CHARS)}`;
}

export interface WakeupModuleDeps {
  readonly dispatcher: Dispatcher;
  readonly logger: Logger;
  readonly pathProvider: Pick<PathProvider, "dataPath">;
  /** The wakeup scripts failing right now, as the poll module recorded them. */
  readonly pollErrors: (owner: string) => readonly PollError[];
  /** Tells the poll module a script is not due this tick (its failure stands). */
  readonly markWaiting: (job: Pick<PollJob, "owner" | "id">) => void;
  /** Runs blocking scripts (polled ones go through the poll module). */
  readonly runner: ScriptRunner;
  /** A repository's secrets, fetched before a blocking script starts. Absent: none. */
  readonly secrets?: SecretsProvider;
  /** Default: `Date.now`. */
  readonly now?: () => number;
}

export interface WakeupModule extends IntentModule {
  /** What the `workspace.wakeup.*` registry entries reach. */
  readonly api: Wakeups;
}

export function createWakeupModule(deps: WakeupModuleDeps): WakeupModule {
  const now = deps.now ?? Date.now;
  const logsRoot = deps.pathProvider.dataPath("logs/wakeup");

  /** How each workspace's script last ran since it was set. */
  const lastRuns = new Map<WorkspaceRef, NonNullable<WakeupStatus["lastRun"]>>();
  /** When each workspace's script's current run of temporary failures began. */
  const temporarySince = new Map<WorkspaceRef, number>();
  /** Workspaces being woken by this module, so two checks never wake one twice. */
  const waking = new Set<WorkspaceRef>();
  /** Set once the app starts shutting down: projects closing then are no news. */
  let stopped = false;

  function record(
    workspaceRef: WorkspaceRef,
    outcome: NonNullable<WakeupStatus["lastRun"]>["outcome"],
    message?: string
  ): void {
    lastRuns.set(workspaceRef, {
      at: new Date(now()).toISOString(),
      outcome,
      ...(message !== undefined && { message }),
    });
  }

  async function write(workspaceRef: WorkspaceRef, key: string, value: string | null) {
    await deps.dispatcher.dispatch<SetMetadataIntent>({
      type: INTENT_SET_METADATA,
      payload: { workspaceRef, key, value },
    });
  }

  async function set(workspaceRef: WorkspaceRef, wakeup: Wakeup | null): Promise<void> {
    lastRuns.delete(workspaceRef);
    temporarySince.delete(workspaceRef);
    retryOnTick.delete(workspaceRef);
    stopBlocking(workspaceRef);
    if (wakeup === null) {
      await write(workspaceRef, WAKEUP_METADATA_KEY, null);
      await write(workspaceRef, WAKEUP_TAG_KEY, null);
      return;
    }
    const stored: StoredWakeup = {
      ...(wakeup.script !== undefined && {
        script: wakeup.script,
        shell: wakeup.shell ?? "bash",
        env: { ...wakeup.env },
        ...(wakeup.blocking === true && { blocking: true as const }),
      }),
      ...(wakeup.timeoutSeconds !== undefined && { timeoutSeconds: wakeup.timeoutSeconds }),
    };
    await write(workspaceRef, WAKEUP_METADATA_KEY, JSON.stringify(stored));
    // Set on a workspace asleep already: a blocking script starts now.
    if (stored.blocking === true) await startBlockingSafely();
  }

  async function show(workspaceRef: WorkspaceRef): Promise<WakeupStatus | null> {
    const metadata = await deps.dispatcher.dispatch<GetMetadataIntent>({
      type: INTENT_GET_METADATA,
      payload: { workspaceRef },
    });
    const wakeup = decodeWakeup(metadata?.[WAKEUP_METADATA_KEY]);
    if (wakeup === undefined) return null;
    const lastRun = lastRuns.get(workspaceRef);
    // Only this wakeup's own failure: one recorded for a script it replaced
    // (set clears the last run) stays with the poll module until its next tick.
    const error =
      lastRun?.outcome === "failed"
        ? deps.pollErrors(WAKEUP_OWNER).find((entry) => entry.id === workspaceRef)
        : undefined;
    const deadline =
      metadata?.[HIBERNATED_METADATA_KEY] === "true"
        ? deadlineOf(wakeup, readHibernatedAt(metadata[HIBERNATED_AT_METADATA_KEY]))
        : null;
    return {
      ...(wakeup.script !== undefined && {
        script: wakeup.script,
        shell: wakeup.shell ?? "bash",
        env: wakeup.env ?? {},
        ...(wakeup.blocking === true && { blocking: true }),
      }),
      ...(running.has(workspaceRef) && { runningSince: running.get(workspaceRef)!.since }),
      timeoutSeconds: timeoutOf(wakeup),
      ...(deadline !== null && { deadline: new Date(deadline).toISOString() }),
      ...(lastRun !== undefined && { lastRun }),
      ...(error !== undefined && {
        error: {
          message: error.message,
          ...(error.logPath !== undefined && { logPath: error.logPath }),
        },
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // Waking
  // ---------------------------------------------------------------------------

  /**
   * Wake a workspace in place, sending `message` to its agent. Never throws:
   * a wake that fails is logged. Callers run it detached (`void`): a wake with
   * a message waits for the woken agent to come up, which can take a minute or
   * more, and the poll tick must not wait with it.
   */
  async function wake(
    workspaceRef: WorkspaceRef,
    why: string,
    message: string | undefined
  ): Promise<void> {
    if (waking.has(workspaceRef)) return;
    waking.add(workspaceRef);
    const log = deps.logger.scoped({ workspace: workspaceRef });
    try {
      // It may have woken or started closing since it was looked at.
      const resolved = await deps.dispatcher.dispatch<ResolveWorkspaceIntent>({
        type: INTENT_RESOLVE_WORKSPACE,
        payload: { workspaceRef },
      });
      if (resolved.closing !== null || resolved.metadata[HIBERNATED_METADATA_KEY] !== "true") {
        log.debug("Wakeup condition met, but the workspace is no longer asleep", { why });
        return;
      }
      log.info("Wakeup woke the workspace", { why });
      if (message === undefined) {
        await deps.dispatcher.dispatch<WakeWorkspaceIntent>({
          type: INTENT_WAKE_WORKSPACE,
          payload: { workspaceRef, stealFocus: false },
        });
      } else {
        // The send wakes it (in the background, no switch) and waits for its
        // agent to come up: a send right after a wake of our own would find
        // the editor not connected yet.
        const sent = await deps.dispatcher.dispatch<SendAgentMessageIntent>({
          type: INTENT_SEND_AGENT_MESSAGE,
          payload: { workspaceRef, text: message, from: MESSAGE_FROM, wake: true },
        });
        if (!sent.sent) log.warn("Wakeup message not delivered", { reason: sent.reason ?? "" });
      }
    } catch (error) {
      log.warn("Wakeup could not wake the workspace", { error: getErrorMessage(error) });
    } finally {
      waking.delete(workspaceRef);
    }
  }

  /** The message that tells a woken agent its wakeup script failed. */
  function failureMessage(
    failure: string,
    output: { readonly stdout: string; readonly stderr: string },
    logDir: string
  ): string {
    const lines = [
      `Your wakeup script failed (${failure}), so CodeHydra woke this workspace instead of ` +
        "leaving it asleep. Its wakeup is cleared.",
    ];
    if (output.stderr.trim() !== "") lines.push("", "stderr:", tail(output.stderr));
    if (output.stdout.trim() !== "") lines.push("", "stdout:", tail(output.stdout));
    lines.push(
      "",
      `Run logs: ${new Path(logDir).toNative()}`,
      "",
      "Tell the user what went wrong. If this workspace should still wait, fix the script " +
        "and hibernate again."
    );
    return lines.join("\n");
  }

  /** Wake a workspace whose timeout has passed, telling its agent what it waited for. */
  async function wakeOnTimeout(
    workspaceRef: WorkspaceRef,
    wakeup: StoredWakeup,
    hibernatedAt: string | undefined
  ): Promise<void> {
    const timeout = timeoutOf(wakeup) ?? 0;
    const given = wakeup.timeoutSeconds === undefined ? " (the default)" : "";
    const since = hibernatedAt === undefined ? "" : ` since it hibernated at ${hibernatedAt}`;
    const waited = wakeup.script === undefined ? "" : ", before its wakeup script said to wake it";
    await wake(
      workspaceRef,
      "its timeout passed",
      `Woken because its timeout of ${formatDuration(timeout)}${given} passed${since}${waited}.`
    );
  }

  // ---------------------------------------------------------------------------
  // Waiting for workspaces (`ch wait-until`)
  // ---------------------------------------------------------------------------

  /** One caller waiting until workspaces are in their states. */
  interface Waiter {
    readonly watches: readonly WorkspaceWatch[];
    readonly all: boolean;
    /** With `all`: how each watch that has been met was (it stays counted). */
    readonly met: Map<number, string>;
    readonly done: (message: string) => void;
  }

  const waiters = new Set<Waiter>();

  /**
   * Whether each open workspace is hibernated, as the list says — overridden
   * by what an event just said, which the list may lag.
   */
  async function workspaceStates(overrides: Overrides): Promise<Map<WorkspaceRef, boolean>> {
    const projects = await deps.dispatcher.dispatch<ListProjectsIntent>({
      type: INTENT_LIST_PROJECTS,
      payload: {},
    });
    const hibernated = new Map<WorkspaceRef, boolean>();
    for (const project of projects ?? []) {
      for (const workspace of project.workspaces) {
        hibernated.set(workspace.ref, workspace.metadata[HIBERNATED_METADATA_KEY] === "true");
      }
    }
    if (overrides.gone !== undefined) hibernated.delete(overrides.gone);
    if (overrides.hibernated !== undefined) hibernated.set(overrides.hibernated, true);
    if (overrides.woken !== undefined) hibernated.set(overrides.woken, false);
    return hibernated;
  }

  /**
   * Whether a watched workspace is in the state it is waited for, said as a
   * sentence; undefined when it is not. A workspace that is gone is in every
   * state: it never will be now.
   */
  function reached(
    watch: WorkspaceWatch,
    hibernated: ReadonlyMap<WorkspaceRef, boolean>
  ): string | undefined {
    const name = nameOf(watch.workspace);
    const state = hibernated.get(watch.workspace);
    if (state === undefined) {
      return watch.until === "deleted"
        ? `${name} was deleted (or its project closed)`
        : `${name} is gone (deleted, or its project closed)`;
    }
    if (watch.until === "hibernated" && state) return `${name} is hibernated`;
    if (watch.until === "woken" && !state) return `${name} is awake`;
    return undefined;
  }

  /** What a waiter still waits for, for a timeout's message. */
  function pending(waiter: Waiter): string {
    const open = waiter.watches.filter((_, index) => !waiter.met.has(index));
    return open
      .map((watch) => `${nameOf(watch.workspace)} ${STATE_WORDS[watch.until]}`)
      .join(waiter.all ? " and " : " or ");
  }

  /** End every wait whose conditions are met. */
  async function checkWaiters(overrides: Overrides = {}): Promise<void> {
    if (stopped || waiters.size === 0) return;
    const hibernated = await workspaceStates(overrides);
    for (const waiter of waiters) {
      waiter.watches.forEach((watch, index) => {
        const reason = reached(watch, hibernated);
        if (reason !== undefined && !waiter.met.has(index)) waiter.met.set(index, reason);
        // Without all, only the state right now counts.
        if (reason === undefined && !waiter.all) waiter.met.delete(index);
      });
      if (waiter.all) {
        if (waiter.met.size < waiter.watches.length) continue;
        waiter.done(
          `${[...waiter.met.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, r]) => r)
            .join("; ")}.`
        );
      } else {
        const first = [...waiter.met.entries()].sort(([a], [b]) => a - b)[0];
        if (first === undefined) continue;
        waiter.done(`${first[1]}.`);
      }
    }
  }

  /** Check the waits without failing the caller: an event handler or a tick. */
  async function checkWaitersSafely(overrides?: Overrides): Promise<void> {
    try {
      await checkWaiters(overrides);
    } catch (error) {
      deps.logger.warn("Checking waits for workspaces failed", { error: getErrorMessage(error) });
    }
  }

  async function waitUntil(
    watches: readonly WorkspaceWatch[],
    options: {
      readonly all: boolean;
      readonly timeoutMs: number | null;
      readonly signal: AbortSignal;
    }
  ): Promise<WaitOutcome> {
    return new Promise<WaitOutcome>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = (outcome: WaitOutcome): void => {
        if (!waiters.delete(waiter)) return;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const waiter: Waiter = {
        watches,
        all: options.all,
        met: new Map(),
        done: (message) => end({ reached: true, message }),
      };
      const onAbort = (): void => end({ reached: false, waitingFor: pending(waiter) });
      if (options.signal.aborted) {
        resolve({ reached: false, waitingFor: pending(waiter) });
        return;
      }
      // Registered before the first look, so no event between the two is missed.
      waiters.add(waiter);
      options.signal.addEventListener("abort", onAbort);
      if (options.timeoutMs !== null) {
        timer = setTimeout(
          () => end({ reached: false, waitingFor: pending(waiter) }),
          options.timeoutMs
        );
      }
      checkWaiters().catch((error: unknown) => {
        if (!waiters.delete(waiter)) return;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Blocking scripts
  // ---------------------------------------------------------------------------

  /** A blocking script running for its hibernated workspace. */
  interface RunningScript {
    readonly controller: AbortController;
    /** ISO time it started, for `ch ws wakeup show`. */
    readonly since: string;
  }

  /** The blocking scripts running, by workspace. */
  const running = new Map<WorkspaceRef, RunningScript>();
  /** Workspaces whose blocking script failed temporarily: started again only by a tick. */
  const retryOnTick = new Set<WorkspaceRef>();

  function stopBlocking(workspaceRef: WorkspaceRef): void {
    running.get(workspaceRef)?.controller.abort();
    running.delete(workspaceRef);
  }

  /**
   * Start the blocking script of every hibernated workspace that has one not
   * running. One that failed temporarily waits for a tick (`fromTick`).
   */
  async function startBlocking(fromTick: boolean): Promise<void> {
    if (stopped) return;
    const projects = await deps.dispatcher.dispatch<ListProjectsIntent>({
      type: INTENT_LIST_PROJECTS,
      payload: {},
    });
    for (const project of projects ?? []) {
      for (const workspace of project.workspaces) {
        if (workspace.metadata[HIBERNATED_METADATA_KEY] !== "true") continue;
        if (running.has(workspace.ref)) continue;
        if (retryOnTick.has(workspace.ref) && !fromTick) continue;
        const wakeup = decodeWakeup(workspace.metadata[WAKEUP_METADATA_KEY]);
        if (wakeup?.blocking !== true || wakeup.script === undefined) continue;
        retryOnTick.delete(workspace.ref);
        void runBlocking(
          { ref: project.ref, path: project.path },
          { ref: workspace.ref, name: workspace.name, path: workspace.path },
          { ...wakeup, script: wakeup.script }
        );
      }
    }
  }

  /** Start blocking scripts without failing the caller: an event handler or a set. */
  async function startBlockingSafely(fromTick = false): Promise<void> {
    try {
      await startBlocking(fromTick);
    } catch (error) {
      deps.logger.warn("Starting blocking wakeup scripts failed", {
        error: getErrorMessage(error),
      });
    }
  }

  /**
   * Run one blocking script to its end, and wake its workspace then: with its
   * output as the message when it exits 0, telling its agent what went wrong
   * when it fails. Exit 75 is a temporary failure: it runs again next tick,
   * until its failures have gone on for the grace period.
   */
  async function runBlocking(
    project: { readonly ref: string; readonly path: string },
    workspace: { readonly ref: WorkspaceRef; readonly name: string; readonly path: string },
    wakeup: StoredWakeup & { readonly script: string }
  ): Promise<void> {
    const controller = new AbortController();
    running.set(workspace.ref, { controller, since: new Date(now()).toISOString() });
    const log = deps.logger.scoped({ workspace: workspace.ref });
    const logDir = new Path(logsRoot, projectDirName(project.path), workspace.name).toString();
    const ours = (): boolean =>
      !stopped &&
      !controller.signal.aborted &&
      running.get(workspace.ref)?.controller === controller;
    try {
      let env: Record<string, string> = { ...wakeup.env };
      if (deps.secrets !== undefined) {
        const secrets = await deps.secrets.resolve({
          projectPath: project.path,
          cwd: workspace.path,
          label: `the wakeup script of "${workspace.name}"`,
        });
        if (!ours()) return;
        if (secrets.missing !== undefined) {
          // Not run: the next tick tries again, as a poll script is skipped.
          log.debug("Blocking wakeup script not started: its secrets are missing");
          retryOnTick.add(workspace.ref);
          return;
        }
        env = { ...secrets.env, ...env };
      }
      let pendingRun: PendingRun;
      try {
        pendingRun = await deps.runner.run({
          source: "wakeup",
          entry: workspace.name,
          shell: wakeup.shell ?? "bash",
          script: wakeup.script,
          cwd: new Path(workspace.path),
          input: { workspace: workspace.ref, project: project.ref, workspacePath: workspace.path },
          logDir: new Path(logDir),
          ...(Object.keys(env).length > 0 && { env }),
          workspaceDir: new Path(workspace.path),
          signal: controller.signal,
        });
      } catch (error) {
        if (!ours()) return;
        const failure = `could not start: ${getErrorMessage(error)}`;
        record(workspace.ref, "failed", failure);
        void wake(
          workspace.ref,
          `blocking script failed: ${failure}`,
          failureMessage(failure, { stdout: "", stderr: "" }, logDir)
        );
        return;
      }
      const { result } = pendingRun;
      const ok = result.status === "exited" && result.exitCode === 0;
      if (!ours()) {
        await pendingRun.finish({ outcome: "failed", reason: "stopped" });
        return;
      }
      if (ok) {
        await pendingRun.finish({ outcome: "ok" });
        temporarySince.delete(workspace.ref);
        const message = result.stdout.trim();
        void wake(
          workspace.ref,
          "its blocking script returned",
          message === "" ? undefined : message
        );
        return;
      }
      const failure = describeStatus(result);
      await pendingRun.finish({ outcome: "failed", reason: failure });
      record(workspace.ref, "failed", failure);
      if (result.status === "exited" && result.exitCode === TEMPORARY_FAILURE_EXIT) {
        const since = temporarySince.get(workspace.ref) ?? now();
        temporarySince.set(workspace.ref, since);
        if (now() - since < TEMPORARY_FAILURE_GRACE_MS) {
          log.debug("Blocking wakeup script failed temporarily, starting it again next tick");
          retryOnTick.add(workspace.ref);
          return;
        }
      }
      temporarySince.delete(workspace.ref);
      void wake(
        workspace.ref,
        `blocking script failed: ${failure}`,
        failureMessage(failure, result, logDir)
      );
    } finally {
      if (running.get(workspace.ref)?.controller === controller) running.delete(workspace.ref);
    }
  }

  // ---------------------------------------------------------------------------
  // Polling
  // ---------------------------------------------------------------------------

  /**
   * One job per hibernated workspace whose script is due; a workspace whose
   * timeout has passed is woken instead.
   */
  async function collect(): Promise<readonly PollJob[]> {
    const projects = await deps.dispatcher.dispatch<ListProjectsIntent>({
      type: INTENT_LIST_PROJECTS,
      payload: {},
    });
    const jobs: PollJob[] = [];
    for (const project of projects ?? []) {
      for (const workspace of project.workspaces) {
        if (workspace.metadata[HIBERNATED_METADATA_KEY] !== "true") continue;
        const wakeup = decodeWakeup(workspace.metadata[WAKEUP_METADATA_KEY]);
        if (wakeup === undefined) continue;
        const hibernatedAt = readHibernatedAt(workspace.metadata[HIBERNATED_AT_METADATA_KEY]);
        const deadline = deadlineOf(wakeup, hibernatedAt);
        if (deadline !== null && now() >= deadline) {
          void wakeOnTimeout(workspace.ref, wakeup, hibernatedAt);
          continue;
        }
        // A blocking script is not polled: startBlocking runs it.
        if (wakeup.script === undefined || wakeup.blocking === true) continue;
        const lastRun = lastRuns.get(workspace.ref);
        const gap = runGap(hibernatedAt, now());
        if (lastRun !== undefined && now() - Date.parse(lastRun.at) < gap) {
          deps.markWaiting({ owner: WAKEUP_OWNER, id: workspace.ref });
          continue;
        }
        const env = wakeup.env ?? {};
        jobs.push({
          owner: WAKEUP_OWNER,
          id: workspace.ref,
          source: "wakeup",
          entry: workspace.name,
          shell: wakeup.shell ?? "bash",
          script: wakeup.script,
          cwd: workspace.path,
          input: { workspace: workspace.ref, project: project.ref, workspacePath: workspace.path },
          logDir: new Path(logsRoot, projectDirName(project.path), workspace.name).toString(),
          ...(Object.keys(env).length > 0 && { env: { ...env } }),
          workspaceDir: workspace.path,
          failure: { title: "Wakeup script failed", pointer: "see ch ws wakeup show" },
          // Fetched for this one run by the poll module, never stored with the script.
          secrets: { projectPath: project.path, label: `the wakeup script of "${workspace.name}"` },
        });
      }
    }
    return jobs;
  }

  /** Act on what a wakeup script printed. Returns what went wrong, for the poll module. */
  async function handle(job: PollJob, run: PollRun): Promise<readonly string[]> {
    const workspaceRef = workspaceRefSchema.parse(job.id);
    // Its secrets are missing: it did not run, and the workspace sleeps on.
    if (run.status === "skipped") return [];
    if (run.failure !== undefined) {
      record(workspaceRef, "failed", run.failure);
      if (run.temporary) {
        const since = temporarySince.get(workspaceRef) ?? now();
        temporarySince.set(workspaceRef, since);
        if (now() - since < TEMPORARY_FAILURE_GRACE_MS) return [];
      }
      temporarySince.delete(workspaceRef);
      void wake(
        workspaceRef,
        `script failed: ${run.failure}`,
        failureMessage(run.failure, run, job.logDir)
      );
      return [];
    }
    temporarySince.delete(workspaceRef);
    let output: z.infer<typeof outputSchema>;
    try {
      output = parseOutput(run.stdout);
    } catch (error) {
      const reason = getErrorMessage(error);
      record(workspaceRef, "failed", reason);
      void wake(workspaceRef, `script failed: ${reason}`, failureMessage(reason, run, job.logDir));
      return [reason];
    }
    if (output.action === "keep") {
      record(workspaceRef, "keep");
      return [];
    }
    void wake(workspaceRef, "its script said so", output.message);
    return [];
  }

  const hooks = defineHooks({
    [POLL_TICK_OPERATION_ID]: {
      collect: {
        handler: async () => {
          // A safety net for the events below (and the list they may run ahead of).
          await checkWaitersSafely();
          const jobs = await collect();
          // After collect, which wakes a timed-out workspace instead.
          await startBlockingSafely(true);
          return { result: { jobs } };
        },
      },
      result: {
        handler: async (ctx) => {
          if (ctx.job.owner !== WAKEUP_OWNER) return;
          return { result: { errors: await handle(ctx.job, ctx.run) } };
        },
      },
    },
    [APP_SHUTDOWN_OPERATION_ID]: {
      // Before "stop", which tears projects down: their closing is no news.
      drain: {
        handler: async () => {
          stopped = true;
        },
      },
      // A script is a child of the app: the OS does not take it down with it.
      stop: {
        handler: async () => {
          for (const workspaceRef of [...running.keys()]) stopBlocking(workspaceRef);
        },
      },
    },
  });

  const events = defineEvents({
    // One-shot: whoever woke it, the condition has served its purpose.
    [EVENT_WORKSPACE_WOKEN]: {
      handler: async (event): Promise<void> => {
        const { workspaceRef } = event.payload;
        const metadata = await deps.dispatcher.dispatch<GetMetadataIntent>({
          type: INTENT_GET_METADATA,
          payload: { workspaceRef },
        });
        stopBlocking(workspaceRef);
        retryOnTick.delete(workspaceRef);
        if (metadata !== undefined) {
          if (WAKEUP_METADATA_KEY in metadata || WAKEUP_TAG_KEY in metadata) {
            await set(workspaceRef, null);
          }
        }
        await checkWaitersSafely({ woken: workspaceRef });
      },
    },
    [EVENT_WORKSPACE_HIBERNATED]: {
      handler: async (event): Promise<void> => {
        await checkWaitersSafely({ hibernated: event.payload.workspaceRef });
        await startBlockingSafely();
      },
    },
    [EVENT_PROJECT_CLOSED]: {
      handler: async (): Promise<void> => {
        await checkWaitersSafely();
      },
    },
    [EVENT_WORKSPACE_DELETED]: {
      handler: async (event): Promise<void> => {
        lastRuns.delete(event.payload.workspaceRef);
        temporarySince.delete(event.payload.workspaceRef);
        retryOnTick.delete(event.payload.workspaceRef);
        stopBlocking(event.payload.workspaceRef);
        // A project's teardown is left to project:closed, which quitting stops.
        if (event.payload.worktreeRemoved) {
          await checkWaitersSafely({ gone: event.payload.workspaceRef });
        }
      },
    },
  });

  return { name: "wakeup", hooks, events, api: { set, show, waitUntil } };
}
