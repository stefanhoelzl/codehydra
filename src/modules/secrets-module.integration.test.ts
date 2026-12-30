// @vitest-environment node
/**
 * Integration tests for the secrets module.
 *
 * The password manager is the mock process runner: a spawn behaves like
 * `<manager> run -- <command>` — it adds its secrets to the environment it was
 * given and runs the command it was handed (CodeHydra's print-environment
 * script, evaluated here as the child would) — or fails as a test says. The
 * presenter is a recorder of the Cancel offers and row markers the module
 * makes; hibernate and wake are recorded, not run.
 */

import { describe, it, expect } from "vitest";
import { runInNewContext } from "node:vm";
import { createMockConfig } from "../boundaries/platform/config.test-utils";
import { createMockState, type MockStateService } from "../boundaries/platform/state.test-utils";
import {
  createBehavioralLogger,
  type BehavioralLogger,
} from "../boundaries/platform/logging.test-utils";
import {
  createMockProcessRunner,
  type MockProcessRunner,
  type SpawnConfig,
} from "../boundaries/platform/process.state-mock";
import type { IGitClient } from "../boundaries/platform/git-client";
import type { Config } from "../boundaries/platform/config";
import type { Dispatcher } from "../intents/lib/dispatcher";
import type { DomainEvent, Intent } from "../intents/lib/types";
import {
  createMockNotificationManager,
  type MockNotificationManager,
} from "./presentation/notification-manager.state-mock";
import type { RunningHook, SecretsMissingMarker } from "./presentation/presentation-module";
import { OPEN_WORKSPACE_OPERATION_ID, type PrepareHookInput } from "../intents/open-workspace";
import {
  EVENT_WORKSPACE_HIBERNATED,
  INTENT_HIBERNATE_WORKSPACE,
} from "../intents/hibernate-workspace";
import { INTENT_WAKE_WORKSPACE } from "../intents/wake-workspace";
import type { HookContext } from "../intents/lib/operation";
import { createSecretsModule, SECRETS_HISTORY_SIZE, type SecretsModule } from "./secrets-module";
import { Path } from "../utils/path/path";
import { workspaceRefIn } from "../shared/test-fixtures";

const SELF = "/opt/codehydra/codehydra";
const BIN_DIR = new Path("/data/bin");
const PROJECT = "/projects/app";
const WORKTREE = "/workspaces/feature-x";
const ORIGIN = "git@github.com:Org/App.git";
const ONE_PASSWORD = "op run --env-file .env.tpl --";
const HEYLOGIN = "uvx heyl --project heyl://${CH_GIT_SERVER}/${CH_GIT_PROJECT}";
const WORKSPACE_REF = workspaceRefIn(PROJECT, "feature-x");
const TARGET = { projectPath: PROJECT, cwd: WORKTREE, label: 'workspace "feature-x"' };
const OPEN_TARGET = {
  ...TARGET,
  workspace: { ref: WORKSPACE_REF, name: "feature-x", phase: "open" as const },
};
const VARIABLES = { CH_GIT_SERVER: "github.com", CH_GIT_PROJECT: "org/app" };

/** What the manager does when spawned. */
type Manager =
  | { readonly injects: Record<string, string> }
  | { readonly fails: SpawnConfig }
  | { readonly ignoresCommand: true };

interface Harness {
  readonly secrets: SecretsModule;
  readonly runner: MockProcessRunner;
  readonly cards: MockNotificationManager;
  readonly config: Config;
  readonly state: MockStateService;
  readonly logger: BehavioralLogger;
  /** Cancel offers currently shown. */
  readonly running: RunningHook[];
  /** Row markers currently shown, by workspace. */
  readonly markers: Map<string, SecretsMissingMarker>;
  /** Hibernate and wake intents the module dispatched. */
  readonly reopens: Intent[];
  /** What the manager does from now on. */
  manager: Manager;
}

/** Runs the command the manager was handed, in `env`; its stdout. */
function runHandedCommand(args: readonly string[], env: NodeJS.ProcessEnv): string {
  const at = args.indexOf(SELF);
  expect(args[at + 1]).toBe("-e");
  let stdout = "";
  runInNewContext(args[at + 2]!, {
    Buffer,
    process: { env, stdout: { write: (text: string) => (stdout += text) } },
  });
  return stdout;
}

function createHarness(options: {
  command: string | null;
  manager?: Manager;
  origin?: string | null;
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  history?: readonly string[];
}): Harness {
  const harness = {
    manager: options.manager ?? { injects: { API_TOKEN: "s3cret" } },
  } as { manager: Manager };
  const runner = createMockProcessRunner({
    onSpawn: (_command, args, _cwd, env) => {
      const manager = harness.manager;
      if ("fails" in manager) return manager.fails;
      if ("ignoresCommand" in manager) return { exitCode: 0, stdout: "ok\n" };
      const stdout = runHandedCommand(args, { ...env, ...manager.injects });
      return { exitCode: 0, stdout: `unlocking…\n${stdout}\n` };
    },
  });
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  const gitClient: Pick<IGitClient, "getGitConfig"> = {
    getGitConfig: async () =>
      new Map(origin === null ? [] : [["remote.origin.url", origin] as const]),
  };
  const cards = createMockNotificationManager();
  const reopens: Intent[] = [];
  const dispatcher: Pick<Dispatcher, "dispatch"> = {
    dispatch: ((intent: Intent) => {
      if (intent.type === INTENT_HIBERNATE_WORKSPACE || intent.type === INTENT_WAKE_WORKSPACE) {
        reopens.push(intent);
        return Promise.resolve({ started: true });
      }
      return cards.dispatcher.dispatch(intent);
    }) as Dispatcher["dispatch"],
  };
  const running: RunningHook[] = [];
  const markers = new Map<string, SecretsMissingMarker>();
  const config = createMockConfig({ defaults: { "secrets.command": options.command } });
  const state = createMockState({ values: { "secrets.history": options.history ?? [] } });
  const logger = createBehavioralLogger();
  const secrets = createSecretsModule({
    config,
    stateService: state,
    processRunner: runner,
    gitClient,
    dispatcher,
    ui: {
      trackRunningHook: (hook) => {
        running.push(hook);
        return () => running.splice(running.indexOf(hook), 1);
      },
      markSecretsMissing: (marker) => {
        markers.set(marker.workspaceRef, marker);
        return () => {
          if (markers.get(marker.workspaceRef) === marker) markers.delete(marker.workspaceRef);
        };
      },
    },
    logger,
    selfExecutable: SELF,
    binDir: BIN_DIR,
    baseEnv: () => options.baseEnv ?? { PATH: "/usr/bin", HOME: "/home/me" },
    platform: options.platform ?? "linux",
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  });
  return Object.assign(harness, {
    secrets,
    runner,
    cards,
    config,
    state,
    logger,
    running,
    markers,
    reopens,
  });
}

/** Run the module's workspace:open prepare hook, as an open of feature-x would. */
async function openWorkspace(harness: Harness, intent: object = {}): Promise<unknown> {
  const input = {
    intent,
    projectPath: PROJECT,
    workspacePath: WORKTREE,
    workspaceName: "feature-x",
    workspaceRef: WORKSPACE_REF,
  } as unknown as PrepareHookInput;
  const handler = harness.secrets.module.hooks![OPEN_WORKSPACE_OPERATION_ID]!["prepare"]!
    .handler as (ctx: HookContext) => Promise<unknown>;
  return handler(input);
}

/** Deliver workspace:hibernated for feature-x. */
async function hibernated(harness: Harness): Promise<void> {
  const handler = harness.secrets.module.events![EVENT_WORKSPACE_HIBERNATED]!.handler as (
    event: DomainEvent
  ) => Promise<void>;
  await handler({ type: EVENT_WORKSPACE_HIBERNATED, payload: { workspaceRef: WORKSPACE_REF } });
}

/** Let a retry started by a click finish. */
async function settle(harness: Harness): Promise<void> {
  for (let i = 0; i < 5; i++) await harness.cards.settle();
}

describe("SecretsModule", () => {
  it("adds what the manager injects, and the repository's variables", async () => {
    const harness = createHarness({
      command: ONE_PASSWORD,
      manager: {
        injects: {
          API_TOKEN: "s3cret",
          HOME: "/home/vault",
          PATH: "/usr/bin",
          _CH_WORKSPACE: "spoofed",
        },
      },
    });

    const result = await harness.secrets.secrets.resolve(TARGET);

    expect(result).toEqual({ env: { ...VARIABLES, API_TOKEN: "s3cret", HOME: "/home/vault" } });
    const spawned = harness.runner.$.spawned(0).$;
    expect(spawned.command).toBe("op");
    expect(spawned.args.slice(0, 5)).toEqual(["run", "--env-file", ".env.tpl", "--", SELF]);
    expect(spawned.cwd).toBe(WORKTREE);
    expect(spawned.shell).toBe(false);
    expect(spawned.redactBy).toBeDefined();
  });

  it("gives the manager no stdin, so a prompt fails instead of waiting", async () => {
    const harness = createHarness({ command: ONE_PASSWORD });

    await harness.secrets.secrets.resolve(TARGET);

    expect(harness.runner.$.spawned(0).$.input).toBe("");
  });

  it("reads values a manager conceals in its child's output", async () => {
    // 1Password replaces secret values it sees in the output; the environment
    // comes back encoded, so it never sees them.
    const harness = createHarness({ command: ONE_PASSWORD });
    const conceal = createMockProcessRunner({
      onSpawn: (_command, args, _cwd, env) => {
        const stdout = runHandedCommand(args, { ...env, API_TOKEN: "s3cret" });
        return { exitCode: 0, stdout: stdout.replaceAll("s3cret", "<concealed>") };
      },
    });
    const secrets = createSecretsModule({
      config: createMockConfig({ defaults: { "secrets.command": ONE_PASSWORD } }),
      stateService: createMockState(),
      processRunner: conceal,
      gitClient: { getGitConfig: async () => new Map([["remote.origin.url", ORIGIN]]) },
      dispatcher: harness.cards.dispatcher,
      logger: harness.logger,
      selfExecutable: SELF,
      binDir: BIN_DIR,
      baseEnv: () => ({}),
      platform: "linux",
    });

    expect((await secrets.secrets.resolve(TARGET)).env).toMatchObject({ API_TOKEN: "s3cret" });
  });

  it("names the repository in the command line", async () => {
    const harness = createHarness({ command: HEYLOGIN });

    await harness.secrets.secrets.resolve(TARGET);

    expect(harness.runner.$.spawned(0).$.command).toBe("uvx");
    expect(harness.runner.$.spawned(0).$.args.slice(0, 3)).toEqual([
      "heyl",
      "--project",
      "heyl://github.com/org/app",
    ]);
  });

  it("compares variable names case-insensitively on Windows", async () => {
    const harness = createHarness({
      command: "op run --",
      platform: "win32",
      baseEnv: { Path: "C:\\bin" },
      manager: { injects: { PATH: "C:\\bin", API_TOKEN: "s3cret" } },
    });

    const { env } = await harness.secrets.secrets.resolve(TARGET);

    expect(env).not.toHaveProperty("PATH");
    expect(env).toMatchObject({ API_TOKEN: "s3cret" });
  });

  it.each<[NodeJS.Platform, string, string]>([
    ["linux", "PATH", ":/usr/bin"],
    ["win32", "Path", ";C:\\bin"],
  ])("lets the manager call ch, without passing PATH on (%s)", async (platform, name, rest) => {
    const harness = createHarness({
      command: ONE_PASSWORD,
      platform,
      baseEnv: { [name]: rest.slice(1) },
    });

    const { env } = await harness.secrets.secrets.resolve(TARGET);

    const given = harness.runner.$.spawned(0).$.env!;
    expect(given[name]).toBe(`${BIN_DIR.toNative()}${rest}`);
    expect(given["_CH_NO_AUTOSTART"]).toBe("1");
    expect(env).toEqual({ ...VARIABLES, API_TOKEN: "s3cret" });
  });

  it.each<[NodeJS.Platform, string, string, string]>([
    ["linux", "PATH", "/usr/bin", "/cache/uv/bin:/usr/bin"],
    ["win32", "Path", "C:\\bin", "C:\\uv\\Scripts;C:\\bin"],
  ])(
    "keeps a launcher's PATH change out of the workspace environment (%s)",
    async (platform, name, before, after) => {
      // `uvx` puts the tool's folder on PATH. Passed on, it would replace the
      // workspace's PATH, and with it the folder the agent is started from.
      const harness = createHarness({
        command: HEYLOGIN,
        platform,
        baseEnv: { [name]: before },
        manager: { injects: { [name]: after, API_TOKEN: "s3cret" } },
      });

      expect(await openWorkspace(harness)).toEqual({
        result: { env: { ...VARIABLES, API_TOKEN: "s3cret" } },
      });
    }
  );

  it("runs nothing without a password manager, but names the repository", async () => {
    const harness = createHarness({ command: null });

    expect(await harness.secrets.secrets.resolve(TARGET)).toEqual({ env: VARIABLES });
    expect(harness.runner.$.spawnedCount).toBe(0);
  });

  it.each([null, "/srv/git/app"])(
    "inserts nothing, quietly, for a repository whose origin is %s",
    async (origin) => {
      const harness = createHarness({ command: ONE_PASSWORD, origin });

      const result = await harness.secrets.secrets.resolve(TARGET);
      await harness.cards.settle();

      expect(result).toEqual({ env: {} });
      expect(harness.runner.$.spawnedCount).toBe(0);
      expect(harness.cards.notifications).toHaveLength(0);
    }
  );

  it("adds no secrets and shows the manager's error, but logs only how it failed", async () => {
    const harness = createHarness({
      command: ONE_PASSWORD,
      manager: { fails: { exitCode: 1, stderr: "[ERROR] token tk-12345 not accepted\n" } },
    });

    const result = await harness.secrets.secrets.resolve(TARGET);
    await harness.cards.settle();

    expect(result).toEqual({
      env: VARIABLES,
      missing: "exit 1: [ERROR] token tk-12345 not accepted",
    });
    const card = harness.cards.lastNotification!.opened;
    expect(card.title).toBe('Secrets for workspace "feature-x" could not be loaded');
    expect(card.message).toContain("exit 1: [ERROR] token tk-12345 not accepted");
    expect(JSON.stringify(harness.logger.getMessages())).not.toContain("tk-12345");
    expect(harness.logger.getMessagesByLevel("warn")).toContainEqual({
      level: "warn",
      message: "Secrets could not be loaded",
      context: { for: 'workspace "feature-x"', status: "exit 1" },
    });
  });

  it.each<[string, Manager, string]>([
    ["exits non-zero", { fails: { exitCode: 2 } }, "exit 2"],
    [
      "cannot be started",
      { fails: { pid: undefined, exitCode: null, spawnError: "ENOENT" } },
      "could not start op (ENOENT)",
    ],
    ["does not run the command", { ignoresCommand: true }, "did not run the command"],
    ["does not finish in time", { fails: { untilKilled: true } }, "did not finish within"],
  ])("stops running a manager that %s until a retry (one card)", async (_case, manager, reason) => {
    const harness = createHarness({ command: ONE_PASSWORD, manager, timeoutMs: 5 });

    const first = await harness.secrets.secrets.resolve(TARGET);
    harness.manager = { injects: { API_TOKEN: "s3cret" } };
    const second = await harness.secrets.secrets.resolve({ ...TARGET, cwd: "/elsewhere" });
    await harness.cards.settle();

    expect(first.missing).toContain(reason);
    expect(second).toEqual({ env: VARIABLES, missing: first.missing });
    expect(harness.runner.$.spawnedCount).toBe(1);
    expect(harness.cards.notifications).toHaveLength(1);
  });

  it("kills a manager that does not finish in time", async () => {
    const harness = createHarness({
      command: ONE_PASSWORD,
      manager: { fails: { untilKilled: true } },
      timeoutMs: 5,
    });

    await harness.secrets.secrets.resolve(TARGET);

    expect(harness.runner.$.spawned(0).$.killCalls).toHaveLength(1);
  });

  it("runs a new command line although the previous one failed", async () => {
    const harness = createHarness({ command: ONE_PASSWORD, manager: { fails: { exitCode: 1 } } });
    await harness.secrets.secrets.resolve(TARGET);

    harness.manager = { injects: { API_TOKEN: "s3cret" } };
    await harness.config.set("secrets.command", "doppler run --");

    expect((await harness.secrets.secrets.resolve(TARGET)).env).toMatchObject({
      API_TOKEN: "s3cret",
    });
  });

  it("offers to cancel the manager while a workspace opens, and a cancel fails it", async () => {
    const harness = createHarness({
      command: ONE_PASSWORD,
      manager: { fails: { untilKilled: true } },
    });

    const opening = harness.secrets.secrets.resolve(OPEN_TARGET);
    await harness.cards.settle();
    expect(harness.running).toHaveLength(1);
    expect(harness.running[0]).toMatchObject({
      workspaceRef: WORKSPACE_REF,
      workspaceName: "feature-x",
      entry: "password manager (op)",
      group: "Loading secrets (op)",
      phase: "open",
    });
    harness.running[0]!.cancel();
    const result = await opening;

    expect(result).toEqual({ env: VARIABLES, missing: "canceled" });
    expect(harness.runner.$.spawned(0).$.killCalls).toHaveLength(1);
    expect(harness.running).toHaveLength(0);
  });

  describe("several resolutions at once", () => {
    /** Three resolutions, the first one's manager still running. */
    async function startThree(harness: Harness) {
      harness.manager = { fails: { untilKilled: true } };
      const results = [1, 2, 3].map(() => harness.secrets.secrets.resolve(OPEN_TARGET));
      await harness.cards.settle();
      return results;
    }

    it("runs the first alone, then the others when it worked", async () => {
      const harness = createHarness({ command: ONE_PASSWORD });
      // Every manager finishes only once `unlock` is called.
      let unlock = (): void => {};
      const unlocked = new Promise<void>((resolve) => (unlock = resolve));
      const run = harness.runner.run.bind(harness.runner);
      harness.runner.run = (...args) => {
        const proc = run(...args);
        const wait = proc.wait.bind(proc);
        proc.wait = () => unlocked.then(() => wait());
        return proc;
      };

      const results = [1, 2, 3].map(() => harness.secrets.secrets.resolve(TARGET));
      await harness.cards.settle();
      expect(harness.runner.$.spawnedCount).toBe(1);

      unlock();
      for (const result of await Promise.all(results)) {
        expect(result.env).toMatchObject({ API_TOKEN: "s3cret" });
      }
      expect(harness.runner.$.spawnedCount).toBe(3);
    });

    it("runs only the first when it fails, and offers a Cancel for those waiting", async () => {
      const harness = createHarness({ command: ONE_PASSWORD });
      const results = await startThree(harness);
      expect(harness.runner.$.spawnedCount).toBe(1);
      expect(harness.running).toHaveLength(3);

      harness.running[0]!.cancel();

      for (const result of await Promise.all(results)) expect(result.missing).toBe("canceled");
      await harness.cards.settle();
      expect(harness.runner.$.spawnedCount).toBe(1);
      expect(harness.cards.notifications).toHaveLength(1);
      expect(harness.running).toHaveLength(0);
    });

    it("stops waiting on a cancel, without starting the manager", async () => {
      const harness = createHarness({ command: ONE_PASSWORD });
      const [first, second] = await startThree(harness);

      harness.running[1]!.cancel();
      expect((await second!).missing).toBe("canceled");
      expect(harness.runner.$.spawnedCount).toBe(1);

      harness.running[0]!.cancel();
      await first;
    });

    it("counts the wait towards a caller's timeout, which is no failure of the manager", async () => {
      const harness = createHarness({ command: ONE_PASSWORD });
      const [first] = await startThree(harness);

      const waited = await harness.secrets.secrets.resolve(TARGET, { timeoutMs: 5 });

      expect(waited.missing).toContain("took too long");
      expect(harness.runner.$.spawnedCount).toBe(1);
      expect(harness.cards.notifications).toHaveLength(0);

      harness.running[0]!.cancel();
      await first;
    });
  });

  it("offers no cancel for a script that is not a workspace's open or deletion", async () => {
    const harness = createHarness({ command: ONE_PASSWORD });

    await harness.secrets.secrets.resolve(TARGET);
    await harness.secrets.secrets.resolve({
      ...OPEN_TARGET,
      workspace: { ...OPEN_TARGET.workspace, phase: "other" },
    });

    expect(harness.running).toHaveLength(0);
  });

  it("resolves once per share object and afresh for every other call", async () => {
    const harness = createHarness({ command: ONE_PASSWORD });
    const open = {};

    await harness.secrets.secrets.resolve(TARGET, { share: open });
    await harness.secrets.secrets.resolve(TARGET, { share: open });
    await harness.secrets.secrets.resolve(TARGET, { share: {} });
    await harness.secrets.secrets.resolve(TARGET);

    expect(harness.runner.$.spawnedCount).toBe(3);
  });

  it("puts the secrets into the workspace environment on open", async () => {
    const harness = createHarness({ command: ONE_PASSWORD });
    const intent = { type: "workspace:open", payload: {} };

    const output = await openWorkspace(harness, intent);
    // A hook of the same open shares the resolution.
    await harness.secrets.secrets.resolve(TARGET, { share: intent });

    expect(output).toEqual({ result: { env: { ...VARIABLES, API_TOKEN: "s3cret" } } });
    expect(harness.runner.$.spawnedCount).toBe(1);
    expect(harness.markers.size).toBe(0);
  });

  it("opens a workspace without secrets and marks it when the manager fails", async () => {
    const harness = createHarness({ command: ONE_PASSWORD, manager: { fails: { exitCode: 1 } } });

    const output = await openWorkspace(harness);

    expect(output).toEqual({ result: { env: VARIABLES } });
    expect(harness.markers.get(WORKSPACE_REF)?.reason).toBe("exit 1");
  });

  it("marks a workspace that opens while the manager is known to fail, without running it", async () => {
    const harness = createHarness({ command: ONE_PASSWORD, manager: { fails: { exitCode: 1 } } });
    await harness.secrets.secrets.resolve(TARGET);

    await openWorkspace(harness);

    expect(harness.runner.$.spawnedCount).toBe(1);
    expect(harness.markers.has(WORKSPACE_REF)).toBe(true);
  });

  it("remembers command lines that worked, newest first, for the settings field", async () => {
    const old = Array.from({ length: SECRETS_HISTORY_SIZE }, (_, i) => `pm${i} run --`);
    const harness = createHarness({ command: ONE_PASSWORD, history: [...old, "x"] });

    await harness.secrets.secrets.resolve(TARGET);
    harness.manager = { fails: { exitCode: 1 } };
    await harness.config.set("secrets.command", "broken run --");
    await harness.secrets.secrets.resolve(TARGET);
    await harness.cards.settle();

    const expected = [ONE_PASSWORD, ...old.slice(0, SECRETS_HISTORY_SIZE - 1)];
    expect(harness.state.getEffective()["secrets.history"]).toEqual(expected);
    const control = harness.config.getDefinitions().get("secrets.command")!.settingsControl;
    expect(control?.kind === "string" && control.suggestions?.()).toEqual(expected);
  });

  it("loads the secrets again on a click, and reopens the workspace with them", async () => {
    const harness = createHarness({ command: ONE_PASSWORD, manager: { fails: { exitCode: 1 } } });
    await openWorkspace(harness);

    await harness.cards.settle();
    expect(harness.cards.notifications[0]!.closed).toBe(false);

    harness.manager = { injects: { API_TOKEN: "s3cret" } };
    harness.markers.get(WORKSPACE_REF)!.retry();
    await settle(harness);

    // The click answers the error card: it goes.
    expect(harness.cards.notifications[0]!.closed).toBe(true);
    expect(harness.markers.size).toBe(0);
    expect(harness.reopens).toEqual([
      { type: INTENT_HIBERNATE_WORKSPACE, payload: { workspaceRef: WORKSPACE_REF } },
    ]);
    await hibernated(harness);
    expect(harness.reopens[1]).toEqual({
      type: INTENT_WAKE_WORKSPACE,
      payload: { workspaceRef: WORKSPACE_REF, stealFocus: true, source: "ui-ipc" },
    });

    // The wake's open gets what the click loaded, without asking the manager again.
    const output = await openWorkspace(harness);
    expect(output).toEqual({ result: { env: { ...VARIABLES, API_TOKEN: "s3cret" } } });
    expect(harness.runner.$.spawnedCount).toBe(2);

    // And the manager runs again for everything else.
    await harness.secrets.secrets.resolve(TARGET);
    expect(harness.runner.$.spawnedCount).toBe(3);
  });

  it("keeps the mark and says why when a retry fails too", async () => {
    const harness = createHarness({ command: ONE_PASSWORD, manager: { fails: { exitCode: 1 } } });
    await openWorkspace(harness);

    harness.manager = { fails: { exitCode: 3, stderr: "still locked" } };
    harness.markers.get(WORKSPACE_REF)!.retry();
    await settle(harness);

    expect(harness.markers.get(WORKSPACE_REF)?.reason).toBe("exit 3: still locked");
    expect(harness.reopens).toHaveLength(0);
    expect(harness.cards.lastNotification!.opened.message).toBe("exit 3: still locked");
  });

  it("forgets a mark when its workspace hibernates", async () => {
    const harness = createHarness({ command: ONE_PASSWORD, manager: { fails: { exitCode: 1 } } });
    await openWorkspace(harness);

    await hibernated(harness);

    expect(harness.markers.size).toBe(0);
    expect(harness.reopens).toHaveLength(0);
  });

  it("refuses a command line with an unclosed quote", () => {
    const harness = createHarness({ command: null });
    const definition = harness.config.getDefinitions().get("secrets.command")!;

    expect(definition.validate('op run "--')).toBeUndefined();
    expect(definition.validate("  ")).toBeNull();
    expect(definition.validate(" doppler run -- ")).toBe("doppler run --");
  });
});
