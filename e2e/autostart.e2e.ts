/**
 * `ch running`, and `ch` starting the app when nothing is running.
 *
 * The decisions are covered by fast tests with everything injected. What only a
 * real app can prove is that the executable it published starts it again, that
 * the started app finds the same root, that it outlives the `ch` that started
 * it, and that `ch` gets its answer from it.
 *
 * Packaged only: an unpackaged build publishes no executable, on purpose.
 *
 * The started app is not the driver's: it gets none of the harness's flags, so
 * the ones that matter travel as environment variables (`ch` passes its
 * environment on), and it is stopped through the pid in session.json.
 */
import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CH, bareEnv, ch, json, type Run } from "./ch.ts";
import { killLeftovers, processTree } from "../scripts/appctrl.ts";
import { DATA_ROOT, freePort, mode, projectAgent } from "./env.ts";
import {
  POLL_INTERVALS,
  openCodeDatabase,
  openCodeVersionPin,
  useApp,
  waitForConnectionDetails,
} from "./fixtures";

const isWindows = process.platform === "win32";

const app = useApp();

/** The pid of the running instance, or null when none published itself. */
function sessionPid(): number | null {
  try {
    const session = JSON.parse(readFileSync(join(DATA_ROOT, "session.json"), "utf-8")) as {
      pid?: unknown;
    };
    return typeof session.pid === "number" ? session.pid : null;
  } catch {
    return null;
  }
}

/** The harness's launch flags, as the environment an app started by `ch` inherits. */
async function appEnv(): Promise<NodeJS.ProcessEnv> {
  return {
    ...bareEnv(),
    ...openCodeVersionPin(),
    ...openCodeDatabase(),
    CH_AGENT: projectAgent(test.info().project.name),
    CH_IDE_SERVER__PORT: String(await freePort()),
    CH_TELEMETRY__ENABLED: "false",
    CH_UPDATE: "off",
    CH_LOG__FORMAT: "json",
    CH_LOG__LEVEL: "debug",
    CH_LOG__OUTPUT: "file",
    ...(process.platform === "linux" && {
      // What `--no-sandbox` is to the driver's launch.
      ELECTRON_DISABLE_SANDBOX: "1",
      CH_ELECTRON__FLAGS: process.env.CH_E2E_HEADLESS
        ? "--ozone-platform=headless --disable-gpu"
        : "--ozone-platform=x11",
    }),
  };
}

/** Run `ch` with that environment, without blocking this process. */
async function chStarting(args: readonly string[]): Promise<Run> {
  const env = await appEnv();
  const child = isWindows
    ? spawn("cmd", ["/c", CH, ...args], { cwd: DATA_ROOT, env })
    : spawn(CH, [...args], { cwd: DATA_ROOT, env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf-8").on("data", (chunk: string) => (stderr += chunk));
  return new Promise<Run>((resolve) => {
    child.on("error", (error) => resolve({ stdout, stderr, status: -1, error: error.message }));
    child.on("close", (code) => resolve({ stdout, stderr, status: code ?? -1 }));
  });
}

test("reports whether the app is running", async () => {
  await waitForConnectionDetails();

  await expect
    .poll(() => ch(["running"]).stdout.trim(), { intervals: POLL_INTERVALS, timeout: 60_000 })
    .toBe('{"running":true,"ready":true}');
  expect(ch(["running"]).status).toBe(0);
  expect(ch(["running", "--format", "text"]).stdout.trim()).toBe("running");
});

test("ch running does not start a stopped app, and any other command does", async () => {
  test.skip(mode() !== "packaged", "an unpackaged build is never started by ch");
  test.setTimeout(240_000);
  await waitForConnectionDetails();
  await app().stop();

  const stopped = ch(["running"]);
  expect(stopped.status).toBe(3);
  expect(JSON.parse(stopped.stdout)).toEqual({ running: false, ready: false });
  expect(sessionPid(), "ch running must not start the app").toBeNull();

  try {
    expect(Array.isArray(json(await chStarting(["project", "list"])))).toBe(true);

    // It outlived the `ch` that started it, and that `ch` waited for ready.
    expect(json(ch(["running"]))).toEqual({ running: true, ready: true });
  } finally {
    const pid = sessionPid();
    if (pid !== null) {
      const tree = processTree(pid);
      // Quits through the app's own shutdown where signals exist; killLeftovers
      // waits for that and takes down what is left. Windows has no graceful
      // signal, so the main process goes first and alone (TerminateProcess):
      // left to killLeftovers' tree kill, it can outlive its UI renderer long
      // enough to log that as a crash, which fails the spec's error-log check.
      process.kill(pid, isWindows ? "SIGKILL" : "SIGTERM");
      await killLeftovers(tree);
    }
  }
  await expect
    .poll(() => ch(["running"]).status, { intervals: POLL_INTERVALS, timeout: 15_000 })
    .toBe(3);
});
