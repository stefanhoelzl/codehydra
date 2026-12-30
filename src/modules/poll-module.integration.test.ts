// @vitest-environment node
/**
 * Integration tests for the poll module through the dispatcher: its timer, the
 * `poll:tick` pipeline (collect → run → result → report) and the failures it
 * announces for every owner.
 *
 * A test owner module collects jobs and records what reaches its "result"
 * hook; a fake script runner answers each script with the outcome the test set
 * for it and records the run logs written.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createMockDispatcher } from "../intents/lib/dispatcher.test-utils";
import { createMockConfig } from "../boundaries/platform/config.test-utils";
import { createBehavioralLogger } from "../boundaries/platform/logging.test-utils";
import { createMockNotificationManager } from "./presentation/notification-manager.state-mock";
import type { IntentModule } from "../intents/lib/module";
import { defineHooks } from "../intents/declarations";
import { EVENT_APP_STARTED } from "../intents/app-ready";
import {
  AppShutdownOperation,
  INTENT_APP_SHUTDOWN,
  type AppShutdownIntent,
} from "../intents/app-shutdown";
import {
  POLL_TICK_OPERATION_ID,
  PollTickOperation,
  type PollJob,
  type PollRun,
} from "../intents/poll-tick";
import { createPollModule } from "./poll-module";
import type { RunJudgement, ScriptRequest, ScriptRunner } from "./scripts/script-runner";
import { ShellUnavailableError } from "./scripts/shells";
import type { SecretsProvider, SecretsResult, SecretsTarget } from "./secrets-module";
import { Path } from "../utils/path/path";
import { testPath } from "../shared/test-fixtures";

const MINUTE = 60_000;

interface Outcome {
  readonly exitCode?: number;
  readonly stdout?: string;
  /** Killed for running too long. */
  readonly timedOut?: boolean;
  /** The shell is not installed. */
  readonly unavailable?: boolean;
}

function job(id: string, overrides: Partial<PollJob> = {}): PollJob {
  return {
    owner: "test",
    id,
    source: "local:test",
    entry: `automations.${id}`,
    shell: "bash",
    script: id,
    cwd: testPath("/plugins").toString(),
    input: {},
    logDir: testPath(`/logs/${id}`).toString(),
    failure: { title: "Test failed", pointer: "see the test" },
    ...overrides,
  };
}

function createSetup(options?: { config?: Record<string, unknown>; secrets?: SecretsProvider }) {
  const dispatcher = createMockDispatcher();
  const cards = createMockNotificationManager();
  cards.register(dispatcher);
  const config = createMockConfig({ defaults: options?.config ?? {} });

  /** Each script's outcome, by script body. */
  const outcomes: Record<string, Outcome> = {};
  const requests: ScriptRequest[] = [];
  const logs: Array<{ entry: string } & RunJudgement> = [];
  /** Set to hold every run open (a slow tick). */
  let gate: Promise<void> | null = null;

  const runner: ScriptRunner = {
    async run(request) {
      requests.push(request);
      const outcome = outcomes[request.script] ?? {};
      if (outcome.unavailable) {
        throw new ShellUnavailableError(request.shell, `${request.shell} is not installed`);
      }
      if (gate) await gate;
      const canceled = request.signal?.aborted ?? false;
      return {
        result: canceled
          ? { status: "canceled", exitCode: null, stdout: "", stderr: "" }
          : outcome.timedOut
            ? { status: "timed-out", exitCode: null, stdout: "", stderr: "" }
            : {
                status: "exited",
                exitCode: outcome.exitCode ?? 0,
                stdout: outcome.stdout ?? "",
                stderr: "",
              },
        finish: async (judgement) => {
          logs.push({ entry: request.entry, ...judgement });
          return new Path(request.logDir, `${logs.length}.log`);
        },
      };
    },
  };

  /** The jobs the test owner collects each tick. */
  let jobs: PollJob[] = [];
  /** Jobs it says are only not due this tick. */
  let waiting: string[] = [];
  /** What reached the owner's result hook, in order. */
  const results: Array<{ id: string; run: PollRun }> = [];
  /** Errors the owner returns for a job, by id. */
  const ownerErrors: Record<string, string[]> = {};
  const owner: IntentModule = {
    name: "test-owner",
    hooks: defineHooks({
      [POLL_TICK_OPERATION_ID]: {
        collect: {
          handler: async () => {
            for (const id of waiting) poll.markWaiting({ owner: "test", id });
            return { result: { jobs } };
          },
        },
        result: {
          handler: async (ctx) => {
            if (ctx.job.owner !== "test") return;
            results.push({ id: ctx.job.id, run: ctx.run });
            return { result: { errors: ownerErrors[ctx.job.id] ?? [] } };
          },
        },
      },
    }),
  };

  /** Files handed to the system's default app. */
  const opened: string[] = [];
  const poll = createPollModule({
    dispatcher,
    config,
    logger: createBehavioralLogger(),
    runner,
    appLayer: {
      openPath: async (path) => {
        opened.push(path);
      },
    },
    ...(options?.secrets !== undefined && { secrets: options.secrets }),
  });
  dispatcher.registerOperation(new PollTickOperation());
  dispatcher.registerOperation(new AppShutdownOperation());
  dispatcher.registerModule(poll);
  dispatcher.registerModule(owner);

  return {
    dispatcher,
    poll,
    config,
    outcomes,
    requests,
    logs,
    results,
    ownerErrors,
    setWaiting: (next: string[]): void => {
      waiting = next;
    },
    setJobs: (next: PollJob[]): void => {
      jobs = next;
    },
    hold: (): (() => void) => {
      let release = (): void => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        gate = null;
        release();
      };
    },
    get cards() {
      return cards.notifications.map((card) => card.opened);
    },
    notifications: cards.notifications,
    emitEvent: (index: number, actionId: string): void => cards.emitEvent(index, { actionId }),
    opened,
    settle: () => cards.settle(),
    start: async (): Promise<void> => {
      await poll.events![EVENT_APP_STARTED]!.handler({ type: EVENT_APP_STARTED, payload: {} });
    },
  };
}

const shutdownIntent: AppShutdownIntent = {
  type: INTENT_APP_SHUTDOWN,
  payload: {} as AppShutdownIntent["payload"],
};

beforeEach(() => {
  // setImmediate stays real: the notification mock settles on it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("poll module: ticks", () => {
  it("runs every collected job on app start and hands each run to its owner", async () => {
    const setup = createSetup();
    setup.setJobs([job("a"), job("b")]);
    setup.outcomes["a"] = { stdout: "[1]" };

    await setup.start();

    expect(setup.results.map((r) => [r.id, r.run.stdout])).toEqual(
      expect.arrayContaining([
        ["a", "[1]"],
        ["b", ""],
      ])
    );
    expect(setup.logs.map((log) => log.outcome)).toEqual(["ok", "ok"]);
    expect(setup.poll.errors()).toEqual([]);
  });

  it("passes the job's script, cwd, environment and paths to the runner", async () => {
    const setup = createSetup();
    setup.setJobs([
      job("a", {
        env: { TOKEN: "x" },
        workspaceDir: testPath("/ws").toString(),
        pluginDir: testPath("/plugins/a").toString(),
      }),
    ]);

    await setup.start();

    const request = setup.requests[0]!;
    expect(request.env).toEqual({ TOKEN: "x" });
    expect(request.cwd.equals(new Path(testPath("/plugins")))).toBe(true);
    expect(request.workspaceDir?.equals(new Path(testPath("/ws")))).toBe(true);
    expect(request.pluginDir?.equals(new Path(testPath("/plugins/a")))).toBe(true);
  });

  it("kills a run after poll.timeout, unless the job sets its own", async () => {
    const setup = createSetup({ config: { "poll.timeout": 5 } });
    setup.setJobs([job("a"), job("b", { timeoutMs: 1_000 })]);

    await setup.start();

    expect(setup.requests.map((r) => r.timeoutMs)).toEqual([5_000, 1_000]);
  });

  it("waits poll.interval after a tick before the next", async () => {
    const setup = createSetup({ config: { "poll.interval": 10 } });
    setup.setJobs([job("a")]);
    await setup.start();
    expect(setup.requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(setup.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setup.requests).toHaveLength(2);
  });

  it("picks up a changed interval once the current wait has elapsed", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    await setup.start();

    await setup.config.set("poll.interval", 10);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(setup.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MINUTE - 10_000);
    expect(setup.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(setup.requests).toHaveLength(3);
  });

  it("waits a full interval after a slow tick ends, without stacking ticks", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    await setup.start();

    const release = setup.hold();
    await vi.advanceTimersByTimeAsync(MINUTE); // tick 2 starts and blocks
    expect(setup.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(setup.requests).toHaveLength(2);

    release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(setup.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(setup.requests).toHaveLength(3);
  });

  it("stops ticking on shutdown", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    await setup.start();
    await setup.dispatcher.dispatch(shutdownIntent);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(setup.requests).toHaveLength(1);
  });
});

describe("poll module: failures", () => {
  it("announces a failed run once per message, naming the job, and clears it on success", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };

    await setup.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();

    expect(setup.cards).toEqual([
      expect.objectContaining({
        type: "error",
        title: "Test failed",
        message: "local:test automations.a: exit 1 — see the test",
      }),
    ]);
    expect(setup.poll.errors("test")).toMatchObject([
      { id: "a", message: "exit 1", logPath: expect.any(String) },
    ]);
    expect(setup.logs.map((log) => log.outcome)).toEqual(["failed", "failed"]);
    // The owner still sees the failed run.
    expect(setup.results[0]!.run.failure).toBe("exit 1");

    setup.outcomes["a"] = {};
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(setup.poll.errors()).toEqual([]);
  });

  it("closes the card when the job next succeeds", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    await setup.settle();
    expect(setup.notifications[0]!.closed).toBe(false);

    setup.outcomes["a"] = {};
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.notifications[0]!.closed).toBe(true);
  });

  it("closes the card of a job that is no longer collected", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    await setup.settle();

    setup.setJobs([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.notifications[0]!.closed).toBe(true);
  });

  it("keeps the failure and card of a job only waiting for its time", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    await setup.settle();

    setup.setJobs([]);
    setup.setWaiting(["a"]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();

    expect(setup.notifications[0]!.closed).toBe(false);
    expect(setup.poll.errors("test")).toHaveLength(1);
  });

  it("opens the newest failed run's log from the card, which stays up", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    await setup.settle();
    expect(setup.cards[0]!.actions).toEqual([
      { id: "open-log", label: "Open log", keepOpen: true },
    ]);

    setup.emitEvent(0, "open-log");
    await setup.settle();
    expect(setup.opened).toEqual([new Path(testPath("/logs/a"), "1.log").toNative()]);
    expect(setup.notifications[0]!.closed).toBe(false);

    // The same failure again: no new card, the button now opens the new run's log.
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.notifications).toHaveLength(1);
    setup.emitEvent(0, "open-log");
    await setup.settle();
    expect(setup.opened[1]).toBe(new Path(testPath("/logs/a"), "2.log").toNative());
    expect(setup.notifications[0]!.closed).toBe(false);
  });

  it("keeps a dismissed card down until the failure clears and comes back", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    await setup.settle();
    setup.emitEvent(0, "dismiss");
    await setup.settle();

    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.notifications).toHaveLength(1);

    setup.outcomes["a"] = { exitCode: 2 };
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.notifications).toHaveLength(2);
    expect(setup.notifications[1]!.opened.message).toBe(
      "local:test automations.a: exit 2 — see the test"
    );
  });

  it("keeps a past failure that left no log, and none that did", async () => {
    const setup = createSetup();
    setup.setJobs([job("a"), job("b")]);
    setup.outcomes["a"] = { unavailable: true };
    setup.outcomes["b"] = { exitCode: 1 };
    await setup.start();
    expect(setup.poll.pastErrors()).toEqual([]);

    setup.outcomes["a"] = {};
    setup.outcomes["b"] = {};
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(setup.poll.errors()).toEqual([]);
    expect(setup.poll.pastErrors("test")).toMatchObject([
      { id: "a", message: "bash is not installed" },
    ]);
    expect(setup.poll.pastErrors("other")).toEqual([]);
  });

  it("fails a run whose owner returned errors, and logs it with the failures", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.ownerErrors["a"] = ["item 0: bad", "item 2: worse"];

    await setup.start();
    await setup.settle();

    expect(setup.poll.errors()[0]?.message).toBe("item 0: bad; item 2: worse");
    expect(setup.logs[0]).toMatchObject({
      outcome: "failed",
      reason: "item 0: bad; item 2: worse",
    });
    expect(setup.cards).toHaveLength(1);
  });

  it("reports a shell that is not installed without running anything", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { unavailable: true };

    await setup.start();

    expect(setup.results[0]!.run).toMatchObject({ status: "not-started" });
    expect(setup.poll.errors()[0]?.message).toBe("bash is not installed");
    expect(setup.logs).toEqual([]);
  });

  it("forgets the failure of a job that is no longer collected", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    expect(setup.poll.errors()).toHaveLength(1);

    setup.setJobs([]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(setup.poll.errors()).toEqual([]);
  });

  it("lists exit 75 as retrying, and raises it only once it has lasted ten minutes", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 75 };
    await setup.start();
    await setup.settle();

    expect(setup.results[0]!.run).toMatchObject({ temporary: true });
    expect(setup.poll.errors()[0]?.message).toBe("temporary failure (exit 75), retrying");
    expect(setup.cards).toEqual([]);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await setup.settle();
    expect(setup.poll.errors()[0]?.message).toBe("exit 75");
    expect(setup.cards.map((card) => card.message)).toEqual([
      "local:test automations.a: exit 75 — see the test",
    ]);
  });

  it("treats a timeout like exit 75: retrying, and raised once it has lasted ten minutes", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { timedOut: true };
    await setup.start();
    await setup.settle();

    expect(setup.results[0]!.run).toMatchObject({ status: "timed-out", temporary: true });
    expect(setup.poll.errors()[0]?.message).toBe("temporary failure (timed out), retrying");
    expect(setup.logs[0]).toMatchObject({ outcome: "failed" });
    expect(setup.cards).toEqual([]);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await setup.settle();
    expect(setup.cards.map((card) => card.message)).toEqual([
      "local:test automations.a: timed out — see the test",
    ]);
  });

  it("counts timeouts and exit 75 in a row as one spell, over at the next success", async () => {
    const setup = createSetup();
    setup.setJobs([job("a")]);
    setup.outcomes["a"] = { exitCode: 75 };
    await setup.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    setup.outcomes["a"] = { timedOut: true };
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    await setup.settle();
    expect(setup.cards).toEqual([]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.cards).toHaveLength(1);

    setup.outcomes["a"] = {};
    await vi.advanceTimersByTimeAsync(MINUTE);
    await setup.settle();
    expect(setup.poll.errors()).toEqual([]);
    expect(setup.notifications[0]!.closed).toBe(true);
  });
});

describe("poll module: secrets", () => {
  const REPO = { projectPath: testPath("/repo").toString(), label: 'automation "x/a"' };

  it("fetches a job's secrets just before it runs, within its timeout", async () => {
    const asked: Array<{ target: SecretsTarget; timeoutMs: number | undefined }> = [];
    const secrets: SecretsProvider = {
      resolve: async (target, options) => {
        asked.push({ target, timeoutMs: options?.timeoutMs });
        // The manager takes 10s of the job's 30s.
        vi.setSystemTime(Date.now() + 10_000);
        return { env: { API_TOKEN: "s3cret", A: "vault" } };
      },
    };
    const setup = createSetup({ secrets });
    setup.setJobs([job("a", { secrets: REPO, env: { A: "own" } }), job("b")]);

    await setup.start();

    expect(asked).toEqual([
      {
        target: { projectPath: REPO.projectPath, cwd: job("a").cwd, label: REPO.label },
        timeoutMs: 30_000,
      },
    ]);
    const a = setup.requests.find((request) => request.script === "a")!;
    expect(a.env).toEqual({ API_TOKEN: "s3cret", A: "own" });
    expect(a.timeoutMs).toBe(20_000);
    expect(setup.requests.find((request) => request.script === "b")!.env).toBeUndefined();
  });

  it("skips a job whose secrets are missing: not run, not logged, its failure kept", async () => {
    const manager: { missing?: string } = {};
    const secrets: SecretsProvider = {
      resolve: async () =>
        manager.missing === undefined ? { env: {} } : { env: {}, missing: manager.missing },
    };
    const setup = createSetup({ secrets });
    setup.setJobs([job("a", { secrets: REPO })]);
    setup.outcomes["a"] = { exitCode: 1 };
    await setup.start();
    expect(setup.poll.errors()).toHaveLength(1);

    manager.missing = "exit 1";
    await vi.advanceTimersByTimeAsync(60_000);

    expect(setup.requests).toHaveLength(1);
    expect(setup.logs).toHaveLength(1);
    expect(setup.results[1]).toMatchObject({ id: "a", run: { status: "skipped" } });
    expect(setup.poll.errors()).toHaveLength(1);
  });

  it("lets a slow manager hold up only its own job", async () => {
    let release: (result: SecretsResult) => void = () => {};
    const secrets: SecretsProvider = {
      resolve: () =>
        new Promise<SecretsResult>((resolve) => {
          release = resolve;
        }),
    };
    const setup = createSetup({ secrets });
    setup.setJobs([job("a", { secrets: REPO }), job("b")]);

    const ticking = setup.start();
    await setup.settle();

    expect(setup.requests.map((request) => request.script)).toEqual(["b"]);
    release({ env: {} });
    await ticking;
    expect(setup.requests.map((request) => request.script)).toEqual(["b", "a"]);
  });
});
