// @vitest-environment node
/**
 * Boundary tests for Windows file lock functions.
 *
 * These tests verify actual interaction with Windows Restart Manager API,
 * NtQuerySystemInformation for file enumeration, and taskkill.
 * They run only on Windows (skipped on other platforms).
 *
 * Test strategy:
 * 1. Create a temp directory
 * 2. Spawn a helper process that locks a file in that directory
 * 3. Verify detection finds the blocking process with file paths
 * 4. Verify killBlockingProcesses terminates the blocking process
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runDetectAction, killBlockingProcesses } from "./windows-file-lock-module";
import {
  ExecaProcessRunner,
  type ProcessRunner,
  type SpawnedProcess,
} from "../boundaries/platform/process";
import { isProcessRunning, nativeAddon } from "../boundaries/platform/process.boundary-test-utils";
import { SILENT_LOGGER, createMockLogger } from "../boundaries/platform/logging";
import { Path } from "../utils/path/path";

const isWindows = process.platform === "win32";

/**
 * Budget for one detection scan, deliberately well inside TEST_TIMEOUT.
 *
 * With the two equal, a slow scan surfaced as a bare "Test timed out" from
 * vitest instead of `timedOut: true` from runDetectAction — which is the one
 * result that says the scan, and not the locker spawn or the assertions, ran
 * out of time.
 */
const SCAN_TIMEOUT = 20000;

/**
 * Budget for the locker PowerShell to start and take its lock. Unloaded it
 * takes ~0.3s; on a windows-2025 runner with 16 busy loops on its 4 cores it
 * took 9.5–13s.
 */
const LOCK_TIMEOUT = 20000;

/** Covers the locker spawn and the scan, each with its own budget, plus slack. */
const TEST_TIMEOUT = 45000;

describe.skipIf(!isWindows)("WindowsFileLockModule functions (boundary)", () => {
  let tempDir: string;
  let lockedFile: string;
  let lockingProcess: SpawnedProcess | null = null;
  let lockingPid: number | undefined;
  let processRunner: ProcessRunner;

  beforeEach(async () => {
    // Create temp directory with unique name
    // Use realpath to get long path format (avoid STEFAN~1.HOE short paths)
    const tempBase = await fs.realpath(os.tmpdir());
    tempDir = await fs.mkdtemp(path.join(tempBase, "blocking-test-"));
    lockedFile = path.join(tempDir, "locked-file.txt");

    // Create a file to lock
    await fs.writeFile(lockedFile, "test content");

    processRunner = new ExecaProcessRunner(SILENT_LOGGER, { native: nativeAddon() });
  });

  afterEach(async () => {
    // Clean up locking process if still running
    if (lockingProcess && lockingPid !== undefined) {
      try {
        await lockingProcess.kill(500, 500);
      } catch {
        // Process may already be dead
      }
    }
    lockingProcess = null;
    lockingPid = undefined;

    // Clean up temp directory
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // May fail if still locked - acceptable for test cleanup
    }
  });

  /**
   * Whether another process holds `lockedFile` exclusively: opening it fails
   * with a sharing violation, which libuv reports as EBUSY.
   */
  async function isFileLocked(): Promise<boolean> {
    try {
      const handle = await fs.open(lockedFile, "r+");
      await handle.close();
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EBUSY") {
        return true;
      }
      throw error;
    }
  }

  /**
   * Spawn a PowerShell process that holds an exclusive file lock, and return
   * once the lock is actually held.
   *
   * Uses .NET FileStream with FileShare.None to create an exclusive lock
   * that Windows Restart Manager API can reliably detect.
   *
   * Readiness is probed on the file itself, not on the locker's output:
   * `SpawnedProcess.wait(timeout)` returns no output while the process runs,
   * so a "LOCKED" handshake never fired, the wait always ran out, and the
   * tests only passed when PowerShell happened to open the file in time — a
   * cold start on a loaded CI runner sometimes did not.
   */
  async function spawnFileLockingProcess(): Promise<{ proc: SpawnedProcess; pid: number }> {
    // PowerShell script that opens a file with exclusive lock
    // Uses FileShare.None to ensure no other process can access the file.
    // The open is retried: FileShare.None fails while any other handle is
    // open, and isFileLocked() briefly holds one each time it probes.
    // 'LOCKED' stays in the script: the detection test asserts the command
    // line carries the script text.
    const escapedPath = lockedFile.replace(/'/g, "''");
    const script = `
      $file = $null
      while ($null -eq $file) {
        try { $file = [System.IO.File]::Open('${escapedPath}', 'Open', 'ReadWrite', 'None') }
        catch { Start-Sleep -Milliseconds 20 }
      }
      Write-Host 'LOCKED'
      while ($true) { Start-Sleep -Seconds 1 }
    `;

    lockingProcess = processRunner.run("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    lockingPid = lockingProcess.pid;

    if (lockingPid === undefined) {
      throw new Error("Failed to get PID from spawned process");
    }

    const deadline = Date.now() + LOCK_TIMEOUT;
    while (!(await isFileLocked())) {
      const result = await lockingProcess.wait(100);
      if (!result.running) {
        throw new Error(
          `Locking process exited early with code ${result.exitCode}: ${result.stderr}`
        );
      }
      if (Date.now() > deadline) {
        throw new Error(`Locking process did not lock the file within ${LOCK_TIMEOUT}ms`);
      }
    }

    return { proc: lockingProcess, pid: lockingPid };
  }

  describe("runDetectAction", () => {
    it(
      "detects blocking process with file handle",
      async () => {
        // Spawn a process that locks the file
        const { pid } = await spawnFileLockingProcess();

        // Detect blocking processes
        const { processes, timedOut } = await runDetectAction(
          processRunner,
          new Path(tempDir),
          createMockLogger(),
          SCAN_TIMEOUT
        );
        expect(timedOut, "detection scan timed out").toBe(false);

        // Verify the blocking process is detected
        expect(processes.length).toBeGreaterThan(0);
        expect(processes.some((p) => p.pid === pid)).toBe(true);

        // Verify structure of detected process
        const detected = processes.find((p) => p.pid === pid);
        expect(detected).toBeDefined();
        expect(detected!.name.toLowerCase()).toContain("powershell");
        // The locker's own script text, which only a real command-line read
        // yields — the fallback when that read fails is the process name.
        expect(detected!.commandLine).toContain("LOCKED");
        expect(Array.isArray(detected!.files)).toBe(true);
        expect(detected!.files.length).toBeGreaterThan(0);
        expect(detected!.files.some((f) => f.includes("locked-file.txt"))).toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "includes cwd field in detection output",
      async () => {
        // Spawn a process that locks a file (to be detected by Restart Manager)
        const { pid } = await spawnFileLockingProcess();

        // Detect blocking processes
        const { processes } = await runDetectAction(
          processRunner,
          new Path(tempDir),
          createMockLogger(),
          SCAN_TIMEOUT
        );

        // Find our process
        const proc = processes.find((p) => p.pid === pid);
        expect(proc).toBeDefined();

        // Verify cwd field exists in output (may be null or string)
        expect("cwd" in proc!).toBe(true);
        expect(proc!.cwd === null || typeof proc!.cwd === "string").toBe(true);
      },
      TEST_TIMEOUT
    );

    it(
      "returns empty array when no processes are blocking",
      async () => {
        // No locking process, just query the empty temp dir
        const { processes } = await runDetectAction(
          processRunner,
          new Path(tempDir),
          createMockLogger(),
          SCAN_TIMEOUT
        );

        expect(processes).toEqual([]);
      },
      TEST_TIMEOUT
    );
  });

  describe("killBlockingProcesses", () => {
    it(
      "returns only once the process is actually gone",
      async () => {
        // Spawn a process that locks the file
        const { pid } = await spawnFileLockingProcess();

        // Verify process is running
        expect(isProcessRunning(pid)).toBe(true);

        const survivors = await killBlockingProcesses(processRunner, [pid], createMockLogger());

        // No settling delay here, deliberately. Termination is asynchronous, so
        // this used to need one — which is the whole bug: the delete hook ran
        // milliseconds after taskkill returned and raced the teardown it had
        // just asked for. If this assertion needs a sleep to pass, the waiting
        // is not working.
        expect(isProcessRunning(pid)).toBe(false);
        expect(survivors).toEqual([]);

        // Clean up references since process is dead
        lockingProcess = null;
        lockingPid = undefined;
      },
      TEST_TIMEOUT
    );

    // The "process refuses to die" path is covered in
    // windows-file-lock-module.integration.test.ts via the mock's onKill. There
    // is no safe way to construct a genuinely unkillable process here: PID 0 is
    // the obvious candidate but `process.kill(0, …)` addresses the caller's own
    // process group, which would take out the test runner.

    it(
      "succeeds when no PIDs are provided",
      async () => {
        await expect(killBlockingProcesses(processRunner, [], createMockLogger())).resolves.toEqual(
          []
        );
      },
      TEST_TIMEOUT
    );
  });
});
