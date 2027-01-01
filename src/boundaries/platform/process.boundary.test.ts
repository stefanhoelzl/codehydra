// @vitest-environment node
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, chmod, rm, realpath, readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type Server } from "node:net";
import { ExecaProcessRunner, type SpawnedProcess, type ProcessRunner } from "./process";
import { SILENT_LOGGER } from "./logging";
import { createBehavioralLogger } from "./logging.test-utils";
import type { NativeAddon } from "./native-addon";
import {
  isProcessRunning,
  isWindows,
  nativeAddon,
  spawnIgnoringSignals,
  spawnLongRunning,
  spawnWithOutput,
  spawnWithExitCode,
  spawnWithChild,
} from "./process.boundary-test-utils";
import { delay } from "@shared/test-fixtures";

// Default timeout for boundary tests
const TEST_TIMEOUT = 5000;

// Track spawned PIDs for cleanup
const spawnedPids: number[] = [];

/**
 * Track a spawned process PID for cleanup in afterEach.
 */
function trackProcess(proc: SpawnedProcess): void {
  if (proc.pid !== undefined) {
    spawnedPids.push(proc.pid);
  }
}

/**
 * Wait for a process to die, with polling.
 */
async function waitForProcessDeath(pid: number, maxMs = 500): Promise<boolean> {
  const interval = 50;
  const maxAttempts = maxMs / interval;

  for (let i = 0; i < maxAttempts; i++) {
    if (!isProcessRunning(pid)) {
      return true;
    }
    await delay(interval);
  }
  return false;
}

describe("ExecaProcessRunner", () => {
  let runner: ProcessRunner;
  const runningProcesses: SpawnedProcess[] = [];

  beforeEach(async () => {
    runner = new ExecaProcessRunner(SILENT_LOGGER, { native: nativeAddon() });
  });

  afterEach(async () => {
    // Clean up tracked SpawnedProcess handles
    for (const proc of runningProcesses) {
      try {
        await proc.kill(0, 100); // Immediate SIGTERM, wait 100ms for SIGKILL
      } catch {
        // Ignore errors during cleanup
      }
    }
    runningProcesses.length = 0;

    // Clean up any additional tracked PIDs (child processes)
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process already dead - expected
      }
    }
    spawnedPids.length = 0;
  });

  describe("basic operations", () => {
    it(
      "spawns a process and returns SpawnedProcess handle",
      async () => {
        const proc = spawnWithOutput(runner, "hello");
        runningProcesses.push(proc);
        trackProcess(proc);

        expect(proc.pid).toBeDefined();
        expect(typeof proc.pid).toBe("number");

        const result = await proc.wait();

        expect(result.stdout).toContain("hello");
        expect(result.exitCode).toBe(0);
      },
      TEST_TIMEOUT
    );

    it(
      "captures stdout from process",
      async () => {
        const proc = spawnWithOutput(runner, "test output");
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.stdout).toContain("test output");
      },
      TEST_TIMEOUT
    );

    it(
      "captures stderr from process",
      async () => {
        const proc = spawnWithOutput(runner, "", "error");
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.stderr).toContain("error");
      },
      TEST_TIMEOUT
    );

    it(
      "provides exit code on completion",
      async () => {
        const proc = spawnWithExitCode(runner, 0);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.exitCode).toBe(0);
      },
      TEST_TIMEOUT
    );

    it(
      "provides non-zero exit code on failure (no throw)",
      async () => {
        const proc = spawnWithExitCode(runner, 42);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.exitCode).toBe(42);
      },
      TEST_TIMEOUT
    );

    it(
      "supports custom working directory",
      async () => {
        // realpath: on macOS os.tmpdir() is /var/... , a symlink to /private/var/... ,
        // and the child process reports its cwd already resolved.
        const tempDir = await realpath(os.tmpdir());
        // Use Node.js to print cwd - cross-platform
        const proc = runner.run(process.execPath, ["-e", "console.log(process.cwd())"], {
          cwd: tempDir,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        // Normalize paths for comparison (handles Windows path casing and trailing slashes)
        expect(path.normalize(result.stdout.trim())).toBe(path.normalize(tempDir));
      },
      TEST_TIMEOUT
    );

    it(
      "supports environment variables",
      async () => {
        // Use Node.js to print env var - cross-platform
        const proc = runner.run(process.execPath, ["-e", "console.log(process.env.TEST_VAR)"], {
          env: { ...process.env, TEST_VAR: "test_value" },
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.stdout).toContain("test_value");
      },
      TEST_TIMEOUT
    );
  });

  describe("shell option", () => {
    // Double quotes are the one grouping syntax both `sh` and `cmd.exe` accept,
    // and they are exactly what breaks when a shell command line is spawned as
    // `cmd /c <line>` instead: the line is escaped as an ordinary argument, and
    // the resulting `\"` is not something cmd.exe understands. Asserting the
    // quoted argument arrives as ONE argv entry pins that down on both platforms.
    it(
      "runs a command line through the shell, preserving quoted arguments",
      async () => {
        const proc = runner.run(
          `"${process.execPath}" -e "console.log(process.argv[1])" "a b"`,
          [],
          { shell: true }
        );
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe("a b");
      },
      TEST_TIMEOUT
    );

    it(
      "interprets shell redirection, which a plain spawn would pass through verbatim",
      async () => {
        const proc = runner.run(`"${process.execPath}" -e "console.log(1)" > ${os.devNull}`, [], {
          shell: true,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        // The shell consumed the redirection, so nothing reaches our pipe.
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe("");
      },
      TEST_TIMEOUT
    );

    it(
      "without the option, a shell command line is not interpreted",
      async () => {
        const proc = runner.run(`"${process.execPath}" -e "console.log(1)" > ${os.devNull}`, []);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        // Spawned as a literal executable name, which does not exist.
        expect(result.exitCode).not.toBe(0);
      },
      TEST_TIMEOUT
    );
  });

  describe("increasePriority(pid)", () => {
    it.runIf(isWindows)(
      "raises a process to above-normal priority",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);
        const pid = proc.pid!;

        expect(runner.increasePriority(pid)).toBe(true);

        expect(os.getPriority(pid)).toBe(os.constants.priority.PRIORITY_ABOVE_NORMAL);
      },
      TEST_TIMEOUT
    );

    it.runIf(isWindows)(
      "reports false for a PID that is gone",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        const pid = proc.pid!;
        await proc.kill(1000, 1000);
        expect(await waitForProcessDeath(pid, 1000)).toBe(true);

        expect(runner.increasePriority(pid)).toBe(false);
      },
      TEST_TIMEOUT
    );

    it.skipIf(isWindows)(
      "changes nothing off Windows",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);
        const pid = proc.pid!;
        const before = os.getPriority(pid);

        expect(runner.increasePriority(pid)).toBe(false);

        expect(os.getPriority(pid)).toBe(before);
      },
      TEST_TIMEOUT
    );
  });

  describe("kill(pid) — processes we did not spawn", () => {
    // The blocking processes this exists for are found by a scan, so there is
    // no handle for them. Same contract as the handle method, keyed by PID.

    it(
      "terminates a foreign PID and only returns once it is gone",
      async () => {
        // Spawned through the runner for cleanup, then killed BY PID as if we
        // had merely discovered it — which is the case under test.
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);
        const pid = proc.pid!;
        expect(isProcessRunning(pid)).toBe(true);

        const result = await runner.kill(pid, 1000, 1000);

        expect(result.success).toBe(true);
        // No settling delay: the point of this method over a bare taskkill is
        // that it does not return until the process is actually down. If this
        // needs a sleep, callers that remove a directory next will race it.
        expect(isProcessRunning(pid)).toBe(false);
      },
      TEST_TIMEOUT
    );

    it(
      "reports success for a PID that is already gone",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        const pid = proc.pid!;
        await proc.kill(1000, 1000);
        expect(await waitForProcessDeath(pid, 1000)).toBe(true);

        // A scan's results are stale by the time they are used, so "it exited
        // between the scan and the kill" is the common case, not an error.
        const result = await runner.kill(pid, 1000, 1000);

        expect(result.success).toBe(true);
      },
      TEST_TIMEOUT
    );

    // Tree semantics are deliberately not re-tested here: kill(pid) and the
    // handle's kill() both delegate to the same killProcessTree, which the
    // "Windows kill() with process tree" case below already exercises. A second
    // copy would have to kill the parent before it could read the child PID off
    // stdout, which is exactly the kind of ordering-dependent test that earns
    // its flakiness.
  });

  describe("kill of a process that refuses", () => {
    it("logs the refusal, which the caller only sees as a survivor", async () => {
      // Stands in for another user's process: no real one is available to a
      // test, and it exists but answers EPERM to every real signal.
      const refused = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      const spy = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
        if (signal === 0) return true;
        throw refused;
      });
      const logger = createBehavioralLogger();
      try {
        const result = await new ExecaProcessRunner(logger, { native: nativeAddon() }).kill(
          999_999,
          1,
          1
        );

        expect(result.success).toBe(false);
        expect(logger.getMessagesByLevel("warn").map((m) => m.context)).toContainEqual(
          expect.objectContaining({ pid: 999_999, code: "EPERM" })
        );
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("findListeningProcesses", () => {
    // The native addon's socket table against a real socket: only this shows
    // the query still works (a broken one finds nothing, which reads as "nobody"),
    // and that the holder is named from the process list.
    const SCAN_TEST_TIMEOUT = 15_000;

    async function listen(): Promise<{ server: Server; port: number }> {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no port");
      return { server, port: address.port };
    }

    it(
      "names the process listening on a port",
      async () => {
        const { server, port } = await listen();
        try {
          const holders = await runner.findListeningProcesses(port);
          expect(holders.map((holder) => holder.pid)).toContain(process.pid);
          const self = holders.find((holder) => holder.pid === process.pid);
          expect(self?.name).not.toBe("unknown");
          expect(self?.origin).toMatchObject({
            sameSession: true,
            detailsReadable: true,
            parentPid: process.ppid,
          });
          expect(self?.origin?.startedAt).toEqual(expect.any(String));
        } finally {
          await new Promise((resolve) => server.close(resolve));
        }
      },
      SCAN_TEST_TIMEOUT
    );

    it(
      "finds nobody on a port nothing listens on",
      async () => {
        const { server, port } = await listen();
        await new Promise((resolve) => server.close(resolve));

        expect(await runner.findListeningProcesses(port)).toEqual([]);
      },
      SCAN_TEST_TIMEOUT
    );
  });

  describe("listProcesses / findListeningPorts", () => {
    // The native addon's scans against a real child: started in a directory of
    // its own, listening on a port. Only this shows they report cwd, parent,
    // memory, CPU, environment, ports and the directory's holders.
    const SNAPSHOT_TEST_TIMEOUT = 30_000;

    let dir: string;
    let scanner: ProcessRunner;

    beforeEach(async () => {
      dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "snapshot-test-")));
      scanner = new ExecaProcessRunner(SILENT_LOGGER, { native: nativeAddon() });
    });

    /** Started in `dir`: killed before it is removed, which Windows refuses while a process sits in it. */
    const children: SpawnedProcess[] = [];

    afterEach(async () => {
      for (const child of children.splice(0)) await child.kill(0, 2000);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    /** Same directory, as each OS spells it (case-insensitive on Windows). */
    function sameDir(a: string | null, b: string): boolean {
      if (a === null) return false;
      const normalize = (p: string) => path.resolve(p).replace(/[\\/]+$/, "");
      return isWindows
        ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
        : normalize(a) === normalize(b);
    }

    it(
      "reports a child's cwd, parent, memory, CPU, start time and listening port",
      async () => {
        const portFile = path.join(dir, "port");
        const script =
          "const s=require('net').createServer().listen(0,'127.0.0.1',()=>" +
          "require('fs').writeFileSync('port',String(s.address().port)));setTimeout(()=>{},30000)";
        const child = runner.run(process.execPath, ["-e", script], { cwd: dir });
        children.push(child);
        const pid = child.pid!;

        let port: number | undefined;
        for (let i = 0; i < 100 && port === undefined; i++) {
          await delay(50);
          const text = await readFile(portFile, "utf8").catch(() => "");
          if (text !== "") port = Number(text);
        }
        expect(port, "child never listened").toBeDefined();

        const before = Date.now();
        const snapshot = await scanner.listProcesses();
        expect(snapshot).not.toBeNull();
        const entry = snapshot!.processes.find((candidate) => candidate.pid === pid);
        expect(entry, "child missing from the snapshot").toBeDefined();
        expect(sameDir(entry!.cwd, dir), `cwd ${entry!.cwd} is not ${dir}`).toBe(true);
        expect(entry!.ppid).toBe(process.pid);
        expect(entry!.commandLine).toContain("createServer");
        expect(entry!.rssBytes).toBeGreaterThan(1024 * 1024);
        expect(entry!.cpuTimeMs).not.toBeNull();
        expect(entry!.startedAt).not.toBeNull();
        expect(Math.abs(entry!.startedAt! - before)).toBeLessThan(60_000);

        // And this test process itself, in its own cwd.
        const self = snapshot!.processes.find((candidate) => candidate.pid === process.pid);
        expect(sameDir(self?.cwd ?? null, process.cwd())).toBe(true);

        const ports = await scanner.findListeningPorts([pid]);
        expect(ports.get(pid)).toContain(port);
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it(
      "reads the asked-for environment variable of each process",
      async () => {
        // A value with spaces and colons, as a workspace ref can have.
        const value = `ch::test::${path.basename(dir)}::my workspace`;
        const child = runner.run(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
          cwd: dir,
          env: { ...process.env, _CH_SNAPSHOT_TEST: value },
        });
        children.push(child);
        const pid = child.pid!;
        // Let it reach node's main loop, so its environment block is in place.
        await delay(300);

        const snapshot = await scanner.listProcesses({ envVar: "_CH_SNAPSHOT_TEST" });
        const entry = snapshot?.processes.find((candidate) => candidate.pid === pid);
        expect(entry, "child missing from the snapshot").toBeDefined();
        expect(entry!.envValue).toBe(value);
        // This test process does not have it.
        const self = snapshot!.processes.find((candidate) => candidate.pid === process.pid);
        expect(self?.envValue).toBeNull();

        // Not asked: not read.
        const plain = await scanner.listProcesses();
        expect(plain?.processes.find((candidate) => candidate.pid === pid)?.envValue).toBeNull();
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it(
      "finds IPv6 listeners, and only for the asked-for pids",
      async () => {
        const portFile = path.join(dir, "port");
        const script =
          "const s=require('net').createServer().listen(0,'::1',()=>" +
          "require('fs').writeFileSync('port',String(s.address().port)));setTimeout(()=>{},30000)";
        const child = runner.run(process.execPath, ["-e", script], { cwd: dir });
        children.push(child);
        const pid = child.pid!;

        let port: number | undefined;
        for (let i = 0; i < 100 && port === undefined; i++) {
          await delay(50);
          const text = await readFile(portFile, "utf8").catch(() => "");
          if (text !== "") port = Number(text);
        }
        // A machine without IPv6 loopback cannot listen there: nothing to check.
        if (port === undefined || Number.isNaN(port)) return;

        expect((await scanner.findListeningPorts([pid])).get(pid)).toEqual([port]);
        // Asked about other pids only: the child's socket is not reported.
        expect((await scanner.findListeningPorts([process.pid])).has(pid)).toBe(false);
        // Asked about the port: every owner, whoever asks.
        const holders = await scanner.findListeningProcesses(port);
        expect(holders.map((holder) => holder.pid)).toContain(pid);
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it(
      "keeps reporting a process's environment variable on later scans",
      async () => {
        // The environment is read once per process; later scans answer from that.
        const value = `ch::test::${path.basename(dir)}::again`;
        const child = runner.run(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
          cwd: dir,
          env: { ...process.env, _CH_SNAPSHOT_TEST: value },
        });
        children.push(child);
        const pid = child.pid!;
        await delay(300);

        for (let scan = 0; scan < 3; scan++) {
          const snapshot = await scanner.listProcesses({ envVar: "_CH_SNAPSHOT_TEST" });
          const entry = snapshot?.processes.find((candidate) => candidate.pid === pid);
          expect(entry?.envValue, `scan ${scan}`).toBe(value);
          expect(sameDir(entry?.cwd ?? null, dir), `scan ${scan}`).toBe(true);
        }
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it.skipIf(process.platform !== "linux")(
      "reads no working directory or environment from kernel threads",
      async () => {
        const snapshot = await scanner.listProcesses({ envVar: "PATH" });
        // kthreadd, the parent of every kernel thread, is pid 2 — when this
        // pid namespace can see it (a container may not).
        const kthreadd = snapshot?.processes.find((candidate) => candidate.pid === 2);
        if (kthreadd === undefined || kthreadd.ppid !== 0) return;
        expect(kthreadd.cwd).toBeNull();
        expect(kthreadd.envValue).toBeNull();
        // This process is readable: both are there.
        const self = snapshot!.processes.find((candidate) => candidate.pid === process.pid);
        expect(self?.envValue).toBe(process.env.PATH);
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it(
      "finds no ports for a process listening on nothing",
      async () => {
        expect((await scanner.findListeningPorts([process.pid])).has(process.pid)).toBe(false);
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it(
      "finds a process whose working directory is inside a directory, relative to it",
      async () => {
        const sub = path.join(dir, "sub");
        await mkdir(sub);
        const child = runner.run(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
          cwd: sub,
        });
        children.push(child);
        await delay(300);

        const scan = await scanner.findDirectoryHolders(dir);
        expect(scan.timedOut).toBe(false);
        const holder = scan.holders.find((candidate) => candidate.pid === child.pid);
        expect(holder, "child not found as a holder").toBeDefined();
        expect(holder!.cwd).toBe("sub");
        expect(holder!.files).toEqual([]);
        // Never the scanning process itself.
        expect(scan.holders.some((candidate) => candidate.pid === process.pid)).toBe(false);

        // Outside the directory: nobody.
        const elsewhere = await scanner.findDirectoryHolders(path.join(dir, "missing"));
        expect(elsewhere.holders.some((candidate) => candidate.pid === child.pid)).toBe(false);
      },
      SNAPSHOT_TEST_TIMEOUT
    );

    it.skipIf(!isWindows)(
      "finds a process holding a file open in a directory, with the file (Windows)",
      async () => {
        const file = path.join(dir, "held.txt");
        await writeFile(file, "x");
        // Its cwd is elsewhere: only the open handle ties it to `dir`.
        const script = `const fd=require('fs').openSync(${JSON.stringify(file)},'r');setTimeout(()=>{},30000)`;
        const child = runner.run(process.execPath, ["-e", script], { cwd: os.tmpdir() });
        children.push(child);
        await delay(500);

        const scan = await scanner.findDirectoryHolders(dir, { files: true });
        expect(scan.timedOut).toBe(false);
        const holder = scan.holders.find((candidate) => candidate.pid === child.pid);
        expect(holder, "child not found as a holder").toBeDefined();
        expect(holder!.files).toContain("held.txt");
        expect(holder!.cwd).toBeNull();
      },
      SNAPSHOT_TEST_TIMEOUT
    );
  });

  describe("kill() behavior", () => {
    // Windows-specific test: kill always uses forceful termination
    it.skipIf(!isWindows)(
      "Windows kill() uses forceful termination immediately",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        // On Windows, kill should terminate immediately with forceful kill
        const killResult = await proc.kill(1000, 1000);
        expect(killResult.success).toBe(true);

        // Verify process is actually dead
        const died = await waitForProcessDeath(proc.pid!, 500);
        expect(died).toBe(true);
      },
      TEST_TIMEOUT
    );

    it.skipIf(!isWindows)(
      "Windows kill() with process tree terminates all children",
      async () => {
        // Cross-platform test using Node.js to spawn parent with child
        const proc = spawnWithChild(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Wait for child to spawn and PID to be printed
        await delay(200);

        // Kill parent - should kill children too via taskkill /t
        const killResult = await proc.kill(1000, 1000);
        expect(killResult.success).toBe(true);

        // Get the result to capture stdout with child PID
        const result = await proc.wait(1000);
        const childPid = parseInt(result.stdout.trim(), 10);

        if (childPid && !isNaN(childPid)) {
          spawnedPids.push(childPid);

          // Verify child is also dead (killed by tree kill via taskkill /t)
          const died = await waitForProcessDeath(childPid, 1000);
          expect(died).toBe(true);
        }
      },
      TEST_TIMEOUT
    );

    it.skipIf(isWindows)(
      "kill() terminates process with SIGTERM when it responds",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        // kill(5000, 0) - wait up to 5s for SIGTERM, don't wait for SIGKILL
        const killResult = await proc.kill(5000, 0);
        expect(killResult.success).toBe(true);
        expect(killResult.reason).toBe("SIGTERM");

        const result = await proc.wait();
        expect(result.exitCode).toBeNull();
      },
      TEST_TIMEOUT
    );

    it.skipIf(isWindows)(
      "kill() escalates to SIGKILL when SIGTERM is ignored",
      async () => {
        // Spawn process that ignores SIGTERM using trap (Unix-only utility)
        const proc = await spawnIgnoringSignals(runner);
        runningProcesses.push(proc);
        trackProcess(proc);

        const pid = proc.pid;
        expect(pid).toBeDefined();

        // kill(500, 1000) - wait 500ms for SIGTERM (ignored), then SIGKILL with 1s wait
        const killResult = await proc.kill(500, 1000);

        // Should have escalated to SIGKILL since SIGTERM was ignored
        expect(killResult.success).toBe(true);
        const { signal, exitCode } = await proc.wait(1000);
        expect(
          killResult.reason,
          `process ended with signal ${String(signal)}, exit code ${String(exitCode)}`
        ).toBe("SIGKILL");

        // Verify process is actually dead at OS level
        const died = await waitForProcessDeath(pid!, 500);
        expect(died).toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "kill() on already dead process returns success with SIGTERM",
      async () => {
        const proc = spawnWithOutput(runner, "done");
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        // kill() on dead process - SIGTERM send "succeeds" but process already done
        const killResult = await proc.kill(100, 100);
        // Process was already dead, kill returns success (nothing to do)
        expect(killResult.success).toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "kill() respects configured timeouts",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        const start = Date.now();
        // Use short timeouts - process should be killed quickly
        const killResult = await proc.kill(500, 500);
        const elapsed = Date.now() - start;

        expect(killResult.success).toBe(true);
        // Should complete within a reasonable time (not hang)
        expect(elapsed).toBeLessThan(3000);
      },
      TEST_TIMEOUT
    );

    it(
      "kill() without timeouts sends SIGTERM and SIGKILL immediately",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        // kill() with no timeouts - sends SIGTERM then SIGKILL immediately
        const killResult = await proc.kill();
        // Process should be killed (either by SIGTERM or SIGKILL)
        expect(killResult.success).toBe(false); // No wait, so we can't confirm exit

        // Wait for process to actually exit
        const result = await proc.wait(1000);
        if (process.platform === "win32") {
          // Windows: taskkill terminates with exit code 1, not a signal
          expect(result.exitCode).toBe(1);
        } else {
          // Unix: killed by signal returns null exitCode
          expect(result.exitCode).toBeNull();
        }
      },
      TEST_TIMEOUT
    );
  });

  describe("timeout behavior", () => {
    it(
      "wait() with timeout returns running:true when process does not exit in time",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait(100);

        expect(result.running).toBe(true);
        expect(result.exitCode).toBeNull();

        proc.kill();
      },
      TEST_TIMEOUT
    );

    it(
      "wait() with timeout returns result when process exits before timeout",
      async () => {
        const proc = spawnWithOutput(runner, "quick");
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait(5000);

        expect(result.running).toBeUndefined();
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("quick");
      },
      TEST_TIMEOUT
    );

    it(
      "multiple wait() calls return cached result after process exits",
      async () => {
        const proc = spawnWithOutput(runner, "cached");
        runningProcesses.push(proc);
        trackProcess(proc);

        const result1 = await proc.wait();
        const result2 = await proc.wait();

        expect(result1).toEqual(result2);
      },
      TEST_TIMEOUT
    );

    it(
      "wait() after natural exit returns cached result immediately",
      async () => {
        const proc = spawnWithOutput(runner, "done");
        runningProcesses.push(proc);
        trackProcess(proc);

        // Wait for process to complete naturally
        await proc.wait();

        // Delay then call wait() again
        await delay(100);

        const start = Date.now();
        const result = await proc.wait();
        const elapsed = Date.now() - start;

        // Should return almost immediately (cached)
        expect(elapsed).toBeLessThan(50);
        expect(result.exitCode).toBe(0);
      },
      TEST_TIMEOUT
    );

    it(
      "concurrent wait() calls return same result",
      async () => {
        // Use Node.js with a brief delay instead of shell sleep
        const proc = runner.run(process.execPath, [
          "-e",
          'setTimeout(() => console.log("concurrent"), 100)',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Call wait() twice concurrently
        const [result1, result2] = await Promise.all([proc.wait(), proc.wait()]);

        expect(result1).toEqual(result2);
        expect(result1.stdout).toContain("concurrent");
      },
      TEST_TIMEOUT
    );

    it(
      "wait(0) returns running:true immediately for long process",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        const start = Date.now();
        const result = await proc.wait(0);
        const elapsed = Date.now() - start;

        expect(result.running).toBe(true);
        expect(elapsed).toBeLessThan(50);

        proc.kill();
      },
      TEST_TIMEOUT
    );

    it(
      "wait() without timeout waits for process completion",
      async () => {
        // Use Node.js with a brief delay instead of shell sleep
        const proc = runner.run(process.execPath, [
          "-e",
          'setTimeout(() => console.log("completed"), 100)',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.running).toBeUndefined();
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("completed");
      },
      TEST_TIMEOUT
    );

    it(
      "wait() resolves with signal when killed during active wait",
      async () => {
        const proc = spawnLongRunning(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Start waiting (no timeout - waits until process exits)
        const waitPromise = proc.wait();

        // Kill after a small delay while wait is active
        setTimeout(() => void proc.kill(2000, 500), 10);

        const result = await waitPromise;

        if (isWindows) {
          // Windows: taskkill terminates with exit code, no POSIX signal
          expect(result.exitCode).not.toBeNull();
        } else {
          expect(result.exitCode).toBeNull();
          expect(result.signal).toBe("SIGTERM");
        }
      },
      TEST_TIMEOUT
    );
  });

  describe("environment isolation", () => {
    it(
      "custom env excludes inherited variables",
      async () => {
        // Set a variable in the test process
        process.env.BOUNDARY_TEST_VAR = "should_not_inherit";

        try {
          // Spawn with custom env that excludes the variable - use Node.js
          const proc = runner.run(
            process.execPath,
            ["-e", 'console.log(process.env.BOUNDARY_TEST_VAR || "EMPTY")'],
            { env: { PATH: process.env.PATH } }
          );
          runningProcesses.push(proc);
          trackProcess(proc);

          const result = await proc.wait();

          expect(result.stdout.trim()).toBe("EMPTY");
        } finally {
          delete process.env.BOUNDARY_TEST_VAR;
        }
      },
      TEST_TIMEOUT
    );

    it(
      "empty string env values are preserved",
      async () => {
        // Use Node.js to check empty string env var
        const proc = runner.run(
          process.execPath,
          ["-e", "console.log(`>${process.env.TEST_EMPTY}<`)"],
          { env: { ...process.env, TEST_EMPTY: "" } }
        );
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.stdout.trim()).toBe("><");
      },
      TEST_TIMEOUT
    );

    it(
      "special characters in env values are preserved",
      async () => {
        const specialValue = "foo$bar\"baz'qux";
        // Use Node.js to print env var - handles special chars correctly
        const proc = runner.run(process.execPath, ["-e", "console.log(process.env.TEST_SPECIAL)"], {
          env: { ...process.env, TEST_SPECIAL: specialValue },
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.stdout.trim()).toBe(specialValue);
      },
      TEST_TIMEOUT
    );

    it(
      "long env values are not truncated",
      async () => {
        const longValue = "x".repeat(2000); // 2KB string
        // Use Node.js to get length - cross-platform
        const proc = runner.run(
          process.execPath,
          ["-e", "console.log(process.env.TEST_LONG.length)"],
          { env: { ...process.env, TEST_LONG: longValue } }
        );
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        const length = parseInt(result.stdout.trim(), 10);
        expect(length).toBe(2000);
      },
      TEST_TIMEOUT
    );
  });

  describe("error handling", () => {
    // Skip on Windows: execa/cross-spawn wraps unknown commands in cmd.exe which
    // reports "command not found" via stderr and exit code 1, rather than failing
    // the spawn with ENOENT. This is fundamental to how cross-spawn handles Windows.
    it.skipIf(isWindows)(
      "handles ENOENT when command not found",
      async () => {
        const proc = runner.run("nonexistent-command-12345", []);
        runningProcesses.push(proc);
        // Don't track PID as it will be undefined

        const result = await proc.wait();

        expect(result.exitCode).toBeNull();
        expect(result.spawnError).toBe("ENOENT");
        expect(proc.pid).toBeUndefined();
      },
      TEST_TIMEOUT
    );

    it.skipIf(isWindows)(
      "handles non-executable file with EACCES",
      async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), "process-test-"));
        const tempFile = path.join(tempDir, "not-executable.txt");
        await writeFile(tempFile, "just text, not executable code");
        await chmod(tempFile, 0o644);

        try {
          const proc = runner.run(tempFile, []);
          runningProcesses.push(proc);

          const result = await proc.wait();

          expect(result.exitCode).toBeNull();
          expect(result.spawnError).toBe("EACCES");
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      },
      TEST_TIMEOUT
    );
  });

  describe("process tree cleanup", () => {
    it(
      "kill() kills child processes along with parent",
      async () => {
        // Cross-platform test using Node.js to spawn parent with child
        const proc = spawnWithChild(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Wait for child to spawn and PID to be printed
        await delay(200);

        // Kill parent with graceful shutdown
        const killResult = await proc.kill(1000, 1000);
        expect(killResult.success).toBe(true);

        // Get the result to capture stdout with child PID
        const result = await proc.wait(1000);
        const childPid = parseInt(result.stdout.trim(), 10);

        expect(childPid).toBeDefined();
        expect(isNaN(childPid)).toBe(false);

        // Track for cleanup in case assertion fails
        spawnedPids.push(childPid);

        // Verify child is also dead (killed by tree kill)
        const died = await waitForProcessDeath(childPid, 1000);
        expect(died).toBe(true);
      },
      TEST_TIMEOUT
    );

    // A supervisor restarts a child that dies. VSCodium's server does, and on
    // macOS it saw its children die before its own signal arrived: the
    // replacement was in no snapshot, and quitting waited 5 s for it. The
    // signal order is what rules that out; the race itself cannot be timed.
    it(
      "kill() signals a parent before its child, so it cannot replace it",
      async () => {
        const proc = spawnWithChild(runner, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);
        let childPid: number | undefined;
        for (let attempt = 0; attempt < 60 && childPid === undefined; attempt++) {
          await delay(50);
          const processes = await nativeAddon().listProcessesAsync(null);
          childPid = processes.find((entry) => entry.ppid === proc.pid)?.pid;
        }
        expect(childPid).toBeDefined();
        spawnedPids.push(childPid!);

        const spy = vi.spyOn(process, "kill");
        try {
          await proc.kill(1000, 1000);
          const signalled = spy.mock.calls.filter(([, signal]) => signal !== 0).map(([pid]) => pid);
          expect(signalled.slice(0, 2)).toEqual([proc.pid, childPid]);
        } finally {
          spy.mockRestore();
        }
      },
      TEST_TIMEOUT
    );

    // Windows keeps a dead parent's pid on its children and reuses the number.
    // Killing a handle whose process had exited, under a pid csrss.exe named as
    // its parent, killed csrss.exe and with it the CI runner. Reuse cannot be
    // forced, so the scan reports a bystander as such a stale child.
    it(
      "kill() after the process exited spares an older process naming its pid as parent",
      async () => {
        const bystander = spawnLongRunning(runner, 30_000);
        runningProcesses.push(bystander);
        trackProcess(bystander);
        const exited = { pid: 0 };
        const native: NativeAddon = {
          ...nativeAddon(),
          listProcessesAsync: async () => {
            const [self] = (await nativeAddon().listProcessesAsync(null)).filter(
              (entry) => entry.pid === process.pid
            );
            return [{ ...self!, pid: bystander.pid!, ppid: exited.pid, startedAt: 1000 }];
          },
        };
        const proc = spawnWithExitCode(new ExecaProcessRunner(SILENT_LOGGER, { native }), 0);
        exited.pid = proc.pid!;
        await proc.wait();

        const spy = vi.spyOn(process, "kill");
        try {
          await proc.kill(100, 100);
          const signalled = spy.mock.calls.filter(([, signal]) => signal !== 0);
          // Not the exited pid either: it may be someone else's by now.
          expect(signalled).toEqual([]);
        } finally {
          spy.mockRestore();
        }
        expect(isProcessRunning(bystander.pid!)).toBe(true);
      },
      TEST_TIMEOUT
    );

    // A loaded machine can starve the process scan past its deadline (right
    // after a resume, say). The tree must not silently shrink to its root: an
    // IDE server killed that way left its pty host, and every agent under it,
    // running.
    describe("when no process snapshot can be taken", () => {
      function withFailingScans() {
        const logger = createBehavioralLogger();
        let scans = 0;
        const native: NativeAddon = {
          ...nativeAddon(),
          listProcessesAsync: () => {
            scans++;
            return Promise.reject(new Error("scan failed"));
          },
        };
        return { runner: new ExecaProcessRunner(logger, { native }), logger, scans: () => scans };
      }

      /** Spawn a parent with a child, wait for the child (a real scan), kill the parent. */
      async function killWithChild(scanless: ProcessRunner): Promise<number> {
        const proc = spawnWithChild(scanless, 30_000);
        runningProcesses.push(proc);
        trackProcess(proc);
        let childPid: number | undefined;
        for (let attempt = 0; attempt < 60 && childPid === undefined; attempt++) {
          await delay(50);
          const processes = await nativeAddon().listProcessesAsync(null);
          childPid = processes.find((entry) => entry.ppid === proc.pid)?.pid;
        }
        expect(childPid).toBeDefined();
        spawnedPids.push(childPid!);
        await proc.kill(1000, 1000);
        return childPid!;
      }

      it.runIf(isWindows)(
        "kills the whole tree with taskkill on Windows",
        async () => {
          const { runner: scanless } = withFailingScans();

          const childPid = await killWithChild(scanless);

          expect(await waitForProcessDeath(childPid, 1000)).toBe(true);
        },
        TEST_TIMEOUT
      );

      it.skipIf(isWindows)(
        "tries the scan again, then warns that it killed the process alone",
        async () => {
          const { runner: scanless, logger, scans } = withFailingScans();

          await killWithChild(scanless);

          expect(scans()).toBe(2);
          expect(logger.getMessagesByLevel("warn").map((m) => m.message)).toContain(
            "Could not list the process's descendants; killing it alone"
          );
        },
        TEST_TIMEOUT
      );
    });

    // Unix-only: test SIGTERM behavior specifically (Windows doesn't have graceful SIGTERM)
    it.skipIf(isWindows)(
      "kill() kills child processes via SIGTERM on Unix",
      async () => {
        // Spawn parent that creates a child and echoes its PID using shell
        const proc = runner.run("sh", ["-c", "sleep 30 & echo $!; wait"]);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Wait for child PID to be printed
        await delay(100);

        // Kill parent with graceful shutdown (SIGTERM with 1s timeout)
        const killResult = await proc.kill(1000, 100);
        expect(killResult.success).toBe(true);
        expect(killResult.reason).toBe("SIGTERM");

        // Get the result to capture stdout with child PID
        const result = await proc.wait(1000);
        const childPid = parseInt(result.stdout.trim(), 10);

        if (childPid && !isNaN(childPid)) {
          spawnedPids.push(childPid);

          // Wait for child to die
          const died = await waitForProcessDeath(childPid, 500);
          expect(died).toBe(true);
        }
      },
      TEST_TIMEOUT
    );

    // Unix-only: test SIGKILL escalation when SIGTERM is ignored
    it.skipIf(isWindows)(
      "kill() kills child processes via SIGKILL escalation on Unix",
      async () => {
        // Spawn parent that creates a child that ignores SIGTERM
        const proc = runner.run("sh", ["-c", "trap '' TERM; sleep 30 & echo $!; wait"]);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Wait for child PID to be printed
        await delay(100);

        // Kill parent with short SIGTERM timeout (will escalate to SIGKILL)
        const killResult = await proc.kill(200, 500);
        expect(killResult.success).toBe(true);
        expect(killResult.reason).toBe("SIGKILL"); // Should have escalated

        // Get the result to capture stdout with child PID
        const result = await proc.wait(1000);
        const childPid = parseInt(result.stdout.trim(), 10);

        if (childPid && !isNaN(childPid)) {
          spawnedPids.push(childPid);

          // Wait for child to die
          const died = await waitForProcessDeath(childPid, 500);
          expect(died).toBe(true);
        }
      },
      TEST_TIMEOUT
    );

    // Unix-only: the tree is deeper than one level — a shell command line is
    // sh → script → what the script started, and the grandchild holding the
    // pipes is what used to keep a killed spawn from ever finishing.
    it.skipIf(isWindows)(
      "kill() kills grandchildren too, not only direct children",
      async () => {
        const proc = runner.run("sh", [
          "-c",
          "sh -c 'sleep 30 & echo $!; wait'; echo inner-exited",
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        await delay(200);

        const killResult = await proc.kill(1000, 1000);
        expect(killResult.success).toBe(true);

        const result = await proc.wait(1000);
        expect(result.running).toBeUndefined();
        const grandchildPid = parseInt(result.stdout.trim(), 10);
        expect(isNaN(grandchildPid)).toBe(false);
        spawnedPids.push(grandchildPid);

        expect(await waitForProcessDeath(grandchildPid, 1000)).toBe(true);
      },
      TEST_TIMEOUT
    );

    // Unix-only: a descendant that shuts down cleanly on SIGTERM can take far
    // longer than its parent (an agent in the IDE server's terminal takes most
    // of a second). kill() must not report the tree gone until it is. The
    // child's stdio is detached, as an agent on a terminal's pty is: one still
    // holding our stdout pipe would keep wait() pending on its own.
    it.skipIf(isWindows)(
      "kill() returns only once a slow-exiting child has exited too",
      async () => {
        const proc = runner.run("sh", [
          "-c",
          "sh -c 'trap \"sleep 0.4; exit 0\" TERM; while :; do sleep 0.05; done' " +
            "</dev/null >/dev/null 2>&1 & echo $!; wait",
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        await delay(200);

        const killResult = await proc.kill(2000, 1000);
        expect(killResult).toEqual({ success: true, reason: "SIGTERM" });

        const result = await proc.wait(1000);
        const childPid = parseInt(result.stdout.trim(), 10);
        expect(isNaN(childPid)).toBe(false);
        spawnedPids.push(childPid);

        // No settling delay: the child must already be gone.
        expect(isProcessRunning(childPid)).toBe(false);
      },
      TEST_TIMEOUT
    );

    // Unix-only: a descendant still running when the graceful wait ends is
    // SIGKILLed, and the kill reports the escalation — even though the process
    // itself went on the SIGTERM.
    it.skipIf(isWindows)(
      "kill() escalates when a child outlasts the graceful wait",
      async () => {
        const proc = runner.run("sh", [
          "-c",
          "sh -c 'trap \"\" TERM; while :; do sleep 0.05; done' " +
            "</dev/null >/dev/null 2>&1 & echo $!; wait",
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        await delay(200);

        const killResult = await proc.kill(300, 1000);
        expect(killResult).toEqual({ success: true, reason: "SIGKILL" });

        const result = await proc.wait(1000);
        const childPid = parseInt(result.stdout.trim(), 10);
        expect(isNaN(childPid)).toBe(false);
        spawnedPids.push(childPid);

        expect(isProcessRunning(childPid)).toBe(false);
      },
      TEST_TIMEOUT
    );
  });

  describe("large output", () => {
    it(
      "handles large stdout without hanging or truncation",
      async () => {
        // Generate ~137KB of base64 output using Node.js Buffer - cross-platform
        const proc = runner.run(process.execPath, [
          "-e",
          'console.log(Buffer.alloc(100 * 1024, 0).toString("base64"))',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.exitCode).toBe(0);
        // 100KB of zeros produces ~137KB of base64 (4/3 ratio)
        expect(result.stdout.length).toBeGreaterThan(130000);
      },
      TEST_TIMEOUT
    );
  });

  describe("real-time streaming", () => {
    it(
      "streams stdout lines to logger",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, [
          "-e",
          'console.log("line1"); console.log("line2"); console.log("line3")',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const debugMessages = logger.getMessagesByLevel("debug");
        const stdoutMessages = debugMessages.filter((m) => m.message.includes("stdout:"));
        expect(stdoutMessages.some((m) => m.message.includes("line1"))).toBe(true);
        expect(stdoutMessages.some((m) => m.message.includes("line2"))).toBe(true);
        expect(stdoutMessages.some((m) => m.message.includes("line3"))).toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "streams stderr lines to logger",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, [
          "-e",
          'console.error("err1"); console.error("err2"); console.error("err3")',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const debugMessages = logger.getMessagesByLevel("debug");
        const stderrMessages = debugMessages.filter((m) => m.message.includes("stderr:"));
        expect(stderrMessages.some((m) => m.message.includes("err1"))).toBe(true);
        expect(stderrMessages.some((m) => m.message.includes("err2"))).toBe(true);
        expect(stderrMessages.some((m) => m.message.includes("err3"))).toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "does not double-log output when streaming is active",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, ["-e", 'console.log("unique-output")']);
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const debugMessages = logger.getMessagesByLevel("debug");
        const matches = debugMessages.filter((m) => m.message.includes("unique-output"));
        expect(matches).toHaveLength(1);
      },
      TEST_TIMEOUT
    );

    it(
      "flushes partial line without trailing newline",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, [
          "-e",
          'process.stdout.write("no-newline")',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const debugMessages = logger.getMessagesByLevel("debug");
        expect(debugMessages.some((m) => m.message.includes("no-newline"))).toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "preserves ProcessResult stdout and stderr",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, [
          "-e",
          'console.log("out-data"); console.error("err-data")',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        const result = await proc.wait();

        expect(result.stdout).toContain("out-data");
        expect(result.stderr).toContain("err-data");
      },
      TEST_TIMEOUT
    );

    it(
      "prefixes output lines with the pid, not the command",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, ["-e", 'console.log("prefixed-line")']);
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const line = logger
          .getMessagesByLevel("debug")
          .find((m) => m.message.includes("prefixed-line"));
        expect(line?.message).toBe(`[${proc.pid ?? 0}] stdout: prefixed-line`);
        // The command is repeated once per line if it lands in the prefix; on a
        // chatty process that is the bulk of the log.
        expect(line?.message).not.toContain(process.execPath);
      },
      TEST_TIMEOUT
    );

    it(
      "streams output before wait() is called",
      async () => {
        const logger = createBehavioralLogger();
        const streamRunner = new ExecaProcessRunner(logger);

        const proc = streamRunner.run(process.execPath, [
          "-e",
          'console.log("early-output"); setTimeout(() => {}, 30000)',
        ]);
        runningProcesses.push(proc);
        trackProcess(proc);

        // Wait for output to be streamed (without calling wait())
        await delay(500);

        const debugMessages = logger.getMessagesByLevel("debug");
        expect(debugMessages.some((m) => m.message.includes("early-output"))).toBe(true);

        await proc.kill(100, 100);
      },
      TEST_TIMEOUT
    );
  });

  describe("redactBy", () => {
    /** A credential shaped like the YouTrack permanent token that leaked. */
    const SECRET = "perm-AAAABBBBCCCCDDDDEEEEFFFF";
    const REDACT_BY = "youtrack cmd";

    /**
     * Everything the logger was given, at every level, message text and context
     * values alike. The leak assertions run against this rather than against
     * debug-level messages: three of the sites that print the command log at
     * info/warn/error, i.e. at or above the DEFAULT level, so scoping the
     * assertion to debug would miss exactly the cases that leak without anyone
     * turning debug on.
     */
    function allLoggedText(logger: ReturnType<typeof createBehavioralLogger>): string {
      return logger
        .getMessages()
        .map((m) => `${m.message} ${m.context ? JSON.stringify(m.context) : ""}`)
        .join("\n");
    }

    /**
     * A shell line carrying a credential in argv, as the auto-workspace poller
     * does. The `--` keeps node from claiming `--oauth2-bearer` as one of its
     * own options and bailing out before the script runs.
     */
    function sensitiveLine(script: string): string {
      return `"${process.execPath}" -e "${script}" -- --oauth2-bearer ${SECRET}`;
    }

    it(
      "keeps a credential in argv out of the log on the normal exit path",
      async () => {
        const logger = createBehavioralLogger();
        const redactRunner = new ExecaProcessRunner(logger);

        const proc = redactRunner.run(sensitiveLine("process.exit(0)"), [], {
          shell: true,
          redactBy: REDACT_BY,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        expect(allLoggedText(logger)).not.toContain(SECRET);
        expect(allLoggedText(logger)).toContain(`<${REDACT_BY}>`);
      },
      TEST_TIMEOUT
    );

    it(
      "keeps a credential in argv out of the log on the kill path",
      async () => {
        const logger = createBehavioralLogger();
        const redactRunner = new ExecaProcessRunner(logger);

        const proc = redactRunner.run(sensitiveLine("setTimeout(() => {}, 30000)"), [], {
          shell: true,
          redactBy: REDACT_BY,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        // "Killed" logs at info/warn — above the default log level, so this is
        // the path that leaked for users who never enabled debug logging.
        await proc.kill(100, 100);

        const text = allLoggedText(logger);
        expect(text).not.toContain(SECRET);
        expect(text).toContain("Killed");
      },
      TEST_TIMEOUT
    );

    it(
      "keeps a credential in argv out of the log on the wait-timeout path",
      async () => {
        const logger = createBehavioralLogger();
        const redactRunner = new ExecaProcessRunner(logger);

        const proc = redactRunner.run(sensitiveLine("setTimeout(() => {}, 30000)"), [], {
          shell: true,
          redactBy: REDACT_BY,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        // The poller waits with a timeout, so "Wait timeout" fires on every
        // slow source cmd.
        const result = await proc.wait(50);
        expect(result.running).toBe(true);
        expect(allLoggedText(logger)).not.toContain(SECRET);

        await proc.kill(100, 100);
      },
      TEST_TIMEOUT
    );

    it(
      "keeps a credential in argv out of the log when the spawn itself fails",
      async () => {
        const logger = createBehavioralLogger();
        const redactRunner = new ExecaProcessRunner(logger);

        // Not a shell spawn: a missing binary is what produces the ENOENT that
        // reaches "Spawn failed", which logs at error level.
        const proc = redactRunner.run(
          "codehydra-definitely-not-a-real-binary",
          ["--oauth2-bearer", SECRET],
          { redactBy: REDACT_BY }
        );
        runningProcesses.push(proc);

        await proc.wait();

        expect(allLoggedText(logger)).not.toContain(SECRET);
      },
      TEST_TIMEOUT
    );

    it(
      "counts redacted output at debug and defers the content to silly",
      async () => {
        const logger = createBehavioralLogger();
        const redactRunner = new ExecaProcessRunner(logger);

        // Argv redaction cannot reach a response body, so the body is treated
        // as untrusted too: an API response can carry a token of its own.
        const body = "RESPONSE-BODY-abcdef";
        const proc = redactRunner.run(process.execPath, ["-e", `console.log("${body}")`], {
          redactBy: REDACT_BY,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const debugText = logger
          .getMessagesByLevel("debug")
          .map((m) => m.message)
          .join("\n");
        expect(debugText).not.toContain(body);
        expect(debugText).toContain(`stdout: ${Buffer.byteLength(body)} bytes`);

        const sillyText = logger
          .getMessagesByLevel("silly")
          .map((m) => m.message)
          .join("\n");
        expect(sillyText).toContain(body);
      },
      TEST_TIMEOUT
    );

    it(
      "omits args and spawnargs from the Spawned record of a redacted spawn",
      async () => {
        const logger = createBehavioralLogger();
        const redactRunner = new ExecaProcessRunner(logger);

        const proc = redactRunner.run(process.execPath, ["-e", "process.exit(0)", SECRET], {
          redactBy: REDACT_BY,
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        const spawned = logger.getMessagesByLevel("debug").find((m) => m.message === "Spawned");
        expect(spawned?.context?.command).toBe(`<${REDACT_BY}>`);
        // spawnargs re-embeds the real argv, so it has to go too.
        expect(spawned?.context).not.toHaveProperty("args");
        expect(spawned?.context).not.toHaveProperty("spawnargs");
      },
      TEST_TIMEOUT
    );

    it(
      "leaves a spawn without redactBy fully logged",
      async () => {
        const logger = createBehavioralLogger();
        const plainRunner = new ExecaProcessRunner(logger);

        const proc = plainRunner.run(process.execPath, ["-e", 'console.log("plain-output")']);
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        // Redaction is strictly opt-in: nothing is inferred, and an unflagged
        // spawn keeps the command, args and output it logs today.
        const spawned = logger.getMessagesByLevel("debug").find((m) => m.message === "Spawned");
        expect(spawned?.context?.command).toBe(process.execPath);
        expect(spawned?.context?.args).toContain("plain-output");

        const debugText = logger
          .getMessagesByLevel("debug")
          .map((m) => m.message)
          .join("\n");
        expect(debugText).toContain("stdout: plain-output");
      },
      TEST_TIMEOUT
    );

    it(
      "never logs the environment, redacted or not",
      async () => {
        const logger = createBehavioralLogger();
        const envRunner = new ExecaProcessRunner(logger);

        // Backs the guidance to keep credentials in env rather than argv:
        // that only helps if env genuinely never reaches the log.
        const proc = envRunner.run(process.execPath, ["-e", "process.exit(0)"], {
          env: { ...process.env, YT_TOKEN: SECRET },
        });
        runningProcesses.push(proc);
        trackProcess(proc);

        await proc.wait();

        expect(allLoggedText(logger)).not.toContain(SECRET);
      },
      TEST_TIMEOUT
    );
  });
});
