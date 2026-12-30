/**
 * SecretsModule — a password manager's secrets in what runs for a repository.
 *
 * Password managers ship a CLI that starts a command with the secrets added to
 * its environment: `op run --env-file .env.tpl -- <cmd>`, `doppler run --
 * <cmd>`, … The user enters that command line in `secrets.command`; the
 * settings field suggests the lines that worked before (`secrets.history`).
 * Which secrets apply is the repository's business: the command reads a
 * template file in the worktree, or names the vault by `${CH_GIT_SERVER}` /
 * `${CH_GIT_PROJECT}`, the repository's origin.
 *
 * To learn what the manager injects, CodeHydra runs `<command> <itself as
 * Node, printing its environment>` and keeps the variables that differ from
 * what it passed in. The environment is printed base64-encoded, so a manager
 * that conceals secret values in its child's output (1Password does) does not
 * conceal them here. The manager gets no stdin: a prompt fails at once
 * instead of waiting for an answer nobody gives.
 *
 * The manager can call `ch`: like a script, it runs with CodeHydra's bin
 * directory first on PATH. A PATH it changed is not taken, though: launchers
 * such as `uvx` put their own folder on it, and it would replace the
 * workspace's PATH.
 *
 * Nothing is cached: every caller resolves afresh — a workspace open (also a
 * wake and the reopen at startup), every automation run, every wakeup-script
 * poll, a deletion's hooks. Callers that run several scripts for one occasion
 * pass a `share` object (the open's intent) and get one resolution between
 * them, dropped with that object. While a manager runs for a workspace's open
 * or deletion, the loading or deletion panel offers to cancel it; the runs of
 * background opens share one sidebar card (RunningHook.group).
 *
 * Of several resolutions at once the first runs alone and the others wait: it
 * may have to unlock the manager, and one prompt (or one failure) is enough.
 * When it works, the others run in parallel; when it fails, they do not run.
 *
 * Without an `origin` remote there is no repository to resolve for: neither
 * the variables nor any secrets, and no error. Any failure of the manager —
 * it exits non-zero, cannot start, times out, is canceled, or prints no
 * environment — trips a breaker: one error card, and until a retry, a restart
 * or a new command line the manager is not run again. Meanwhile a workspace
 * opens without secrets and its sidebar row shows a key symbol; a click runs
 * the manager again and, when it works, lifts the breaker and reopens that
 * workspace (hibernate, then wake) with the secrets it just got. The app log
 * gets only how the manager failed, never its output.
 */

import type { IntentModule } from "../intents/lib/module";
import type { HookOutput } from "../intents/lib/operation";
import type { Dispatcher } from "../intents/lib/dispatcher";
import { OPEN_WORKSPACE_OPERATION_ID, type PrepareHookResult } from "../intents/open-workspace";
import {
  EVENT_WORKSPACE_HIBERNATED,
  INTENT_HIBERNATE_WORKSPACE,
  type HibernateWorkspaceIntent,
} from "../intents/hibernate-workspace";
import { INTENT_WAKE_WORKSPACE, type WakeWorkspaceIntent } from "../intents/wake-workspace";
import { EVENT_WORKSPACE_DELETED } from "../intents/delete-workspace";
import type { WorkspaceRef } from "../intents/contract";
import { defineEvents, defineHooks } from "../intents/declarations";
import type { Config } from "../boundaries/platform/config";
import type { StateService } from "../boundaries/platform/state-service";
import { storeCustom } from "../boundaries/platform/store-definition";
import type { Logger } from "../boundaries/platform/logging";
import type { ProcessRunner, ProcessResult } from "../boundaries/platform/process";
import type { IGitClient } from "../boundaries/platform/git-client";
import { NO_AUTOSTART_ENV_VAR } from "../cli/discovery";
import { prependPath } from "../utils/env-path";
import { Path } from "../utils/path/path";
import { CommandLineError, splitCommandLine } from "../utils/command-line";
import { gitServerProject } from "../utils/url-utils";
import { getErrorMessage } from "../shared/error-utils";
import { NotificationCard } from "./presentation/notification-card";
import type { UiPresenter } from "./presentation/presentation-module";

/** The repository's server (host, with a non-default port), e.g. `github.com`. */
export const GIT_SERVER_ENV_VAR = "CH_GIT_SERVER";
/** The repository's path on its server, e.g. `org/repo`. */
export const GIT_PROJECT_ENV_VAR = "CH_GIT_PROJECT";

/** How long a manager may take, unlock prompts included. */
export const SECRETS_TIMEOUT_MS = 120_000;
/** How many command lines that worked the settings field suggests. */
export const SECRETS_HISTORY_SIZE = 10;

/** Frames the printed environment, so other output around it is ignored. */
const ENV_MARK = "<<CH-ENV>>";
/** Run by CodeHydra's own executable as Node: prints its environment, base64 JSON. */
const PRINT_ENV_SCRIPT =
  `process.stdout.write('${ENV_MARK}'+` +
  `Buffer.from(JSON.stringify(process.env)).toString('base64')+'${ENV_MARK}')`;
/** Makes Electron's executable run as plain Node. */
const RUN_AS_NODE_ENV_VAR = "ELECTRON_RUN_AS_NODE";
/** CodeHydra's own variables: never taken from a manager. */
const RESERVED_ENV_PREFIX = "_CH_";
/** The search path: a launcher's change to it is not a secret. */
const PATH_ENV_VAR = "PATH";
/** Most of a manager's error output a card shows. */
const MAX_REASON_LENGTH = 600;
/** How long a killed manager gets to go (graceful, then forced). */
const KILL_TIMEOUT_MS = 1000;

/** The workspace a resolution is for, when it is one. */
export interface SecretsWorkspace {
  readonly ref: WorkspaceRef;
  readonly name: string;
  /**
   * What is happening to it: its loading panel (open) or deletion panel
   * (delete) offers to cancel the manager. An open without the secrets marks
   * the workspace's row.
   */
  readonly phase: "open" | "delete" | "other";
}

/** What a resolution is for. */
export interface SecretsTarget {
  /** The repository whose `origin` names it. */
  readonly projectPath: string;
  /** Where the manager runs: the worktree, or the default branch's checkout. */
  readonly cwd: string;
  /** Names the target in an error card: `workspace "feature-x"`. */
  readonly label: string;
  readonly workspace?: SecretsWorkspace;
}

export interface SecretsResolveOptions {
  /** Callers passing the same object share one resolution while it lives. */
  readonly share?: object;
  /** Longest the manager may take. Default: SECRETS_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

/** A resolution's outcome. */
export interface SecretsResult {
  /**
   * `CH_GIT_SERVER`, `CH_GIT_PROJECT` and the secrets the manager injected.
   * Empty without an `origin`; only the two variables without a command.
   */
  readonly env: Record<string, string>;
  /**
   * Why the manager's secrets are not in `env` although they should be: it
   * failed now, or earlier (the breaker). Absent when nothing is missing.
   */
  readonly missing?: string;
}

/** The secrets (and repository variables) for something about to run. */
export interface SecretsProvider {
  /** Resolve for `target`. Never throws: a failure is in `missing`. */
  resolve(target: SecretsTarget, options?: SecretsResolveOptions): Promise<SecretsResult>;
}

export interface SecretsModuleDeps {
  readonly config: Config;
  readonly stateService: Pick<StateService, "register">;
  readonly processRunner: ProcessRunner;
  readonly gitClient: Pick<IGitClient, "getGitConfig">;
  readonly dispatcher: Pick<Dispatcher, "dispatch">;
  /** Cancel while a workspace's manager runs; the row symbol. Absent: neither. */
  readonly ui?: Pick<UiPresenter, "trackRunningHook" | "markSecretsMissing">;
  readonly logger: Logger;
  /** CodeHydra's own executable, run as Node to print the environment. */
  readonly selfExecutable: string;
  /** Directory holding the `ch` CLI, prepended to the manager's PATH. */
  readonly binDir: Path;
  /** The environment the manager starts from. Default: `process.env`. */
  readonly baseEnv?: () => NodeJS.ProcessEnv;
  /** Default: `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Default: SECRETS_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

export interface SecretsModule {
  readonly module: IntentModule;
  readonly secrets: SecretsProvider;
}

/** A nullable command line that splits into at least an executable. */
function validCommand(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  try {
    return splitCommandLine(trimmed).length > 0 ? trimmed : undefined;
  } catch (error) {
    if (error instanceof CommandLineError) return undefined;
    throw error;
  }
}

/** A list of distinct command lines, at most SECRETS_HISTORY_SIZE. */
function validHistory(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lines: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    if (item.trim() !== "" && !lines.includes(item)) lines.push(item);
  }
  return lines.slice(0, SECRETS_HISTORY_SIZE);
}

/** The environment framed by ENV_MARK in `stdout`; undefined when absent or unreadable. */
function parsePrintedEnv(stdout: string): Record<string, string> | undefined {
  const end = stdout.lastIndexOf(ENV_MARK);
  if (end < 0) return undefined;
  const start = stdout.lastIndexOf(ENV_MARK, end - 1);
  if (start < 0) return undefined;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(stdout.slice(start + ENV_MARK.length, end), "base64").toString("utf8")
    );
    if (typeof decoded !== "object" || decoded === null) return undefined;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(decoded)) {
      if (typeof value === "string") env[key] = value;
    }
    return env;
  } catch {
    return undefined;
  }
}

/** The last part of a manager's error output, for a card. */
function errorExcerpt(stderr: string): string {
  const text = stderr.trim();
  return text.length <= MAX_REASON_LENGTH ? text : `…${text.slice(-MAX_REASON_LENGTH)}`;
}

/**
 * A failed run of the manager: `message` says why, for a card (it may quote
 * the manager's output); `status` says how, for the log (never its output).
 */
class SecretsFailure extends Error {
  override readonly name = "SecretsFailure";
  constructor(
    message: string,
    readonly status: string
  ) {
    super(message);
  }
}

/** A manager's command line, ready to start. */
interface ManagerLaunch {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** The breaker: the manager failed for this command line and is not run again. */
interface Tripped {
  readonly line: string;
  readonly reason: string;
}

/** A workspace that opened without its secrets. */
interface Missing {
  readonly target: SecretsTarget & { readonly workspace: SecretsWorkspace };
  readonly unmark: () => void;
}

export function createSecretsModule(deps: SecretsModuleDeps): SecretsModule {
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.baseEnv ?? ((): NodeJS.ProcessEnv => process.env);
  const defaultTimeoutMs = deps.timeoutMs ?? SECRETS_TIMEOUT_MS;
  const logger = deps.logger;

  const history = deps.stateService.register("secrets.history", {
    default: [] as readonly string[],
    description: "Password manager command lines that worked, newest first (settings suggestions)",
    // A command line may carry a token.
    redact: true,
    ...storeCustom<readonly string[]>({
      parse: (raw) => {
        try {
          return validHistory(JSON.parse(raw));
        } catch {
          return undefined;
        }
      },
      validate: validHistory,
    }),
  });

  const command = deps.config.register("secrets.command", {
    default: null,
    description:
      "Password manager whose secrets every workspace and repository script gets: the command " +
      "line the command to run is appended to (e.g. `op run --env-file .env.tpl --`). " +
      "${CH_GIT_SERVER} and ${CH_GIT_PROJECT} name the repository's origin",
    applies: "live",
    // A command line may carry a token: kept out of diagnostics, edited in the clear.
    omit: true,
    ...storeCustom<string | null>({
      parse: (raw) => validCommand(raw),
      validate: validCommand,
      validValues: "<command line>",
      settingsControl: { kind: "string", suggestions: () => history.get() },
    }),
  });

  /** The error card: one at a time, closed when a retry starts. */
  const card = new NotificationCard(deps.dispatcher);
  /** Resolutions in flight or done, per share object. */
  const shared = new WeakMap<object, Promise<SecretsResult>>();
  /** Set by a failure, cleared by a retry that works; a new command line ignores it. */
  let tripped: Tripped | undefined;
  /** Resolutions running the manager or waiting for their turn. */
  let inTurn = 0;
  /** The first of them while it runs alone: settles when it is done, never rejects. */
  let firstRun: Promise<void> | undefined;
  /** Open workspaces without their secrets, each marked in the sidebar. */
  const missing = new Map<WorkspaceRef, Missing>();
  /** Workspaces whose retry is running. */
  const retrying = new Set<WorkspaceRef>();
  /**
   * Secrets a retry got, for the reopen it started: taken by that open's
   * resolution, dropped if the reopen does not happen.
   */
  const handoffs = new Map<WorkspaceRef, Record<string, string>>();
  /** Workspaces a retry hibernated, to be woken when the hibernation is done. */
  const reopening = new Set<WorkspaceRef>();

  /** The repository's server and project, from its origin; undefined without one. */
  async function repositoryVariables(
    projectPath: string
  ): Promise<Record<string, string> | undefined> {
    let url: string | undefined;
    try {
      const config = await deps.gitClient.getGitConfig(new Path(projectPath), {
        key: "remote.origin.url",
      });
      url = config.get("remote.origin.url");
    } catch (error) {
      logger.warn("Could not read the repository's origin", {
        project: projectPath,
        error: getErrorMessage(error),
      });
      return undefined;
    }
    const parts = url === undefined ? undefined : gitServerProject(url);
    if (parts === undefined) return undefined;
    return { [GIT_SERVER_ENV_VAR]: parts.server, [GIT_PROJECT_ENV_VAR]: parts.project };
  }

  /** Whether two variable names are the same variable (case-insensitive on Windows). */
  function nameKey(name: string): string {
    return platform === "win32" ? name.toUpperCase() : name;
  }

  /** Wait for `work`, at most `timeoutMs` (absent: no limit), or until `signal` aborts. */
  async function waitFor<T>(
    work: Promise<T>,
    timeoutMs: number | undefined,
    signal: AbortSignal
  ): Promise<T | "timed out" | "canceled"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await Promise.race([
      work,
      new Promise<"timed out">((resolve) => {
        if (timeoutMs !== undefined) timer = setTimeout(() => resolve("timed out"), timeoutMs);
      }),
      new Promise<"canceled">((resolve) => {
        onAbort = (): void => resolve("canceled");
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    return outcome;
  }

  /** The process a command line stands for. Throws SecretsFailure. */
  function managerLaunch(line: string, variables: Record<string, string>): ManagerLaunch {
    const env: NodeJS.ProcessEnv = {
      ...prependPath(baseEnv(), deps.binDir.toNative(), platform),
      ...variables,
      [RUN_AS_NODE_ENV_VAR]: "1",
      // A `ch` still running while CodeHydra quits must not start it again.
      [NO_AUTOSTART_ENV_VAR]: "1",
    };
    let args: string[];
    try {
      args = splitCommandLine(line, { ...env });
    } catch (error) {
      throw new SecretsFailure(getErrorMessage(error), "invalid command line");
    }
    const [executable, ...rest] = args;
    if (executable === undefined) {
      throw new SecretsFailure("the command line is empty", "empty command line");
    }
    return { executable, args: rest, env };
  }

  /**
   * Offer to cancel the manager for a workspace's open or deletion, from when
   * it is due (it may wait its turn first) until `done`.
   */
  function offerCancel(
    target: SecretsTarget,
    executable: string
  ): { readonly signal: AbortSignal; readonly done: () => void } {
    const controller = new AbortController();
    const workspace = target.workspace;
    const untrack =
      deps.ui !== undefined && workspace !== undefined && workspace.phase !== "other"
        ? deps.ui.trackRunningHook({
            workspaceRef: workspace.ref,
            workspaceName: workspace.name,
            entry: `password manager (${executable})`,
            group: `Loading secrets (${executable})`,
            phase: workspace.phase,
            cancel: () => controller.abort(),
          })
        : undefined;
    return { signal: controller.signal, done: () => untrack?.() };
  }

  /** Run the manager; the variables it injected. Throws SecretsFailure. */
  async function runManager(
    { executable, args, env }: ManagerLaunch,
    target: SecretsTarget,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<Record<string, string>> {
    const proc = deps.processRunner.run(
      executable,
      [...args, deps.selfExecutable, "-e", PRINT_ENV_SCRIPT],
      // The command line is the user's and its output is the secrets: never
      // logged. Empty input closes stdin, so a prompt fails instead of waiting.
      { cwd: target.cwd, env, input: "", redactBy: `secrets manager (${executable})` }
    );

    const result: ProcessResult | "timed out" | "canceled" = await waitFor(
      proc.wait(),
      timeoutMs,
      signal
    );
    if (typeof result === "string") await proc.kill(KILL_TIMEOUT_MS, KILL_TIMEOUT_MS);

    if (result === "timed out") {
      throw new SecretsFailure(
        `${executable} did not finish within ${Math.round(timeoutMs / 1000)}s`,
        "timed out"
      );
    }
    if (result === "canceled") throw new SecretsFailure("canceled", "canceled");
    if (result.spawnError !== undefined) {
      throw new SecretsFailure(
        `could not start ${executable} (${result.spawnError})`,
        `could not start (${result.spawnError})`
      );
    }
    if (result.exitCode !== 0) {
      const excerpt = errorExcerpt(result.stderr);
      const status =
        result.exitCode === null ? `${executable} was killed` : `exit ${result.exitCode}`;
      throw new SecretsFailure(
        excerpt === "" ? status : `${status}: ${excerpt}`,
        result.exitCode === null ? "killed" : `exit ${result.exitCode}`
      );
    }
    const printed = parsePrintedEnv(result.stdout);
    if (printed === undefined) {
      throw new SecretsFailure(
        `${executable} did not run the command it was given (no environment came back)`,
        "no environment came back"
      );
    }

    const before = new Map<string, string | undefined>();
    for (const [name, value] of Object.entries(env)) before.set(nameKey(name), value);
    const injected: Record<string, string> = {};
    for (const [name, value] of Object.entries(printed)) {
      if (name.startsWith(RESERVED_ENV_PREFIX)) continue;
      if (nameKey(name) === nameKey(RUN_AS_NODE_ENV_VAR)) continue;
      if (nameKey(name) === PATH_ENV_VAR) continue;
      if (before.get(nameKey(name)) === value) continue;
      injected[name] = value;
    }
    return injected;
  }

  /** Put a command line that worked first in the settings suggestions. */
  function remember(line: string): void {
    const previous = history.get();
    if (previous[0] === line) return;
    const next = [line, ...previous.filter((entry) => entry !== line)].slice(
      0,
      SECRETS_HISTORY_SIZE
    );
    history.set(next).catch((error: unknown) => {
      logger.warn("Could not remember the password manager command", {
        error: getErrorMessage(error),
      });
    });
  }

  /** The manager failed: log how, and trip the breaker (one card per trip). */
  function failed(line: string, target: SecretsTarget, failure: SecretsFailure): void {
    logger.warn("Secrets could not be loaded", { for: target.label, status: failure.status });
    if (tripped?.line === line) return;
    tripped = { line, reason: failure.message };
    card.show({
      type: "error",
      title: `Secrets for ${target.label} could not be loaded`,
      message:
        `${failure.message}\n\nUntil it works again, workspaces open without secrets ` +
        "(the key symbol on a workspace loads them again) and repository automations " +
        "and wakeup scripts are skipped.",
      dismissible: true,
    });
  }

  async function resolveNow(
    target: SecretsTarget,
    options: SecretsResolveOptions | undefined
  ): Promise<SecretsResult> {
    const variables = await repositoryVariables(target.projectPath);
    if (variables === undefined) return { env: {} };
    const line = command.get();
    if (line === null) return { env: variables };

    const workspace = target.workspace;
    if (workspace?.phase === "open") {
      const handed = handoffs.get(workspace.ref);
      if (handed !== undefined) {
        handoffs.delete(workspace.ref);
        return { env: { ...variables, ...handed } };
      }
    }
    if (tripped?.line === line) return { env: variables, missing: tripped.reason };
    return runInTurn(line, target, variables, options?.timeoutMs);
  }

  /**
   * Run the manager for a resolution: alone when no other is under way, else
   * once the one running alone is done, and only if that one did not fail.
   * `timeoutMs` (default: the manager's own limit, from its start) includes
   * the wait.
   */
  async function runInTurn(
    line: string,
    target: SecretsTarget,
    variables: Record<string, string>,
    timeoutMs: number | undefined
  ): Promise<SecretsResult> {
    const startedAt = Date.now();
    let cancelOffer: ReturnType<typeof offerCancel> | undefined;
    let endFirstRun: (() => void) | undefined;
    if (inTurn === 0) {
      firstRun = new Promise((resolve) => {
        endFirstRun = resolve;
      });
    }
    const waitsFor = endFirstRun === undefined ? firstRun : undefined;
    inTurn++;
    try {
      const launch = managerLaunch(line, variables);
      cancelOffer = offerCancel(target, launch.executable);
      const { signal } = cancelOffer;
      if (waitsFor !== undefined) {
        const waited = await waitFor(waitsFor, timeoutMs, signal);
        if (waited === "canceled") throw new SecretsFailure("canceled", "canceled");
        if (tripped?.line === line) return { env: variables, missing: tripped.reason };
        if (waited === "timed out") {
          // The manager did not fail for this one, it never ran: no breaker.
          logger.debug("Secrets not loaded: no time left after waiting", { for: target.label });
          return { env: variables, missing: "another run of the password manager took too long" };
        }
      }
      const secrets = await runManager(
        launch,
        target,
        timeoutMs === undefined
          ? defaultTimeoutMs
          : Math.max(1, timeoutMs - (Date.now() - startedAt)),
        signal
      );
      remember(line);
      logger.debug("Secrets loaded", { for: target.label, count: Object.keys(secrets).length });
      return { env: { ...variables, ...secrets } };
    } catch (error) {
      if (!(error instanceof SecretsFailure)) throw error;
      failed(line, target, error);
      return { env: variables, missing: error.message };
    } finally {
      cancelOffer?.done();
      inTurn--;
      if (endFirstRun !== undefined) {
        // After `failed`, so those waiting see the breaker.
        firstRun = undefined;
        endFirstRun();
      }
    }
  }

  const secrets: SecretsProvider = {
    resolve(target, options) {
      const share = options?.share;
      if (share === undefined) return resolveNow(target, options);
      let pending = shared.get(share);
      if (pending === undefined) {
        pending = resolveNow(target, options);
        shared.set(share, pending);
      }
      return pending.then((result) => ({ ...result, env: { ...result.env } }));
    },
  };

  /** Show (or update) a workspace's row as missing its secrets. */
  function markMissing(target: Missing["target"], reason: string): void {
    const ref = target.workspace.ref;
    const previous = missing.get(ref);
    const unmark =
      deps.ui?.markSecretsMissing({
        workspaceRef: ref,
        reason,
        retry: () => {
          retry(ref).catch((error: unknown) => {
            logger.warn("Retrying the secrets failed", { error: getErrorMessage(error) });
          });
        },
      }) ?? ((): void => undefined);
    missing.set(ref, { target, unmark });
    previous?.unmark();
  }

  function unmarkMissing(ref: WorkspaceRef): void {
    missing.get(ref)?.unmark();
    missing.delete(ref);
  }

  /**
   * The row symbol was clicked: run the manager for the workspace, whatever
   * the breaker says. When it works, lift the breaker and reopen the
   * workspace, handing it the secrets just got.
   */
  async function retry(ref: WorkspaceRef): Promise<void> {
    const entry = missing.get(ref);
    if (entry === undefined || retrying.has(ref)) return;
    retrying.add(ref);
    // The user acted on the failure: its card has done its job.
    card.close();
    try {
      const { target } = entry;
      const variables = await repositoryVariables(target.projectPath);
      const line = command.get();
      if (variables === undefined || line === null) {
        // Nothing to load any more: the workspace lacks nothing.
        unmarkMissing(ref);
        return;
      }
      let secretsEnv: Record<string, string>;
      try {
        const launch = managerLaunch(line, variables);
        const { signal, done } = offerCancel(target, launch.executable);
        try {
          secretsEnv = await runManager(launch, target, defaultTimeoutMs, signal);
        } finally {
          done();
        }
      } catch (error) {
        if (!(error instanceof SecretsFailure)) throw error;
        logger.warn("Secrets could not be loaded", { for: target.label, status: error.status });
        tripped = { line, reason: error.message };
        card.show({
          type: "error",
          title: `Secrets for ${target.label} could not be loaded`,
          message: error.message,
          dismissible: true,
        });
        markMissing(target, error.message);
        return;
      }
      remember(line);
      tripped = undefined;
      logger.info("Secrets loaded on retry: reopening the workspace", { for: target.label });
      handoffs.set(ref, secretsEnv);
      reopening.add(ref);
      unmarkMissing(ref);
      try {
        await deps.dispatcher.dispatch<HibernateWorkspaceIntent>({
          type: INTENT_HIBERNATE_WORKSPACE,
          payload: { workspaceRef: ref },
        });
      } catch (error) {
        handoffs.delete(ref);
        reopening.delete(ref);
        logger.warn("Could not reopen the workspace for its secrets", {
          for: target.label,
          error: getErrorMessage(error),
        });
        markMissing(target, "the workspace could not be reopened");
      }
    } finally {
      retrying.delete(ref);
    }
  }

  const module: IntentModule = {
    name: "secrets",
    hooks: defineHooks({
      [OPEN_WORKSPACE_OPERATION_ID]: {
        prepare: {
          handler: async (ctx): Promise<HookOutput<PrepareHookResult>> => {
            const target = {
              projectPath: ctx.projectPath,
              cwd: ctx.workspacePath,
              label: `workspace "${ctx.workspaceName}"`,
              workspace: { ref: ctx.workspaceRef, name: ctx.workspaceName, phase: "open" as const },
            };
            const result = await secrets.resolve(target, { share: ctx.intent });
            if (result.missing === undefined) unmarkMissing(ctx.workspaceRef);
            else markMissing(target, result.missing);
            const env = result.env;
            return { result: Object.keys(env).length > 0 ? { env } : {} };
          },
        },
      },
    }),
    events: defineEvents({
      [EVENT_WORKSPACE_HIBERNATED]: {
        handler: async (event): Promise<void> => {
          const ref = event.payload.workspaceRef;
          unmarkMissing(ref);
          if (!reopening.delete(ref)) {
            handoffs.delete(ref);
            return;
          }
          try {
            await deps.dispatcher.dispatch<WakeWorkspaceIntent>({
              type: INTENT_WAKE_WORKSPACE,
              payload: { workspaceRef: ref, stealFocus: true, source: "ui-ipc" },
            });
          } catch (error) {
            handoffs.delete(ref);
            logger.warn("Could not wake the workspace reopened for its secrets", {
              error: getErrorMessage(error),
            });
          }
        },
      },
      [EVENT_WORKSPACE_DELETED]: {
        handler: async (event): Promise<void> => {
          const ref = event.payload.workspaceRef;
          unmarkMissing(ref);
          handoffs.delete(ref);
          reopening.delete(ref);
        },
      },
    }),
  };

  return { module, secrets };
}
