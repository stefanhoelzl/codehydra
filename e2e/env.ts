/**
 * Roots, executable resolution, and the reset helpers for the e2e suite.
 *
 * `_CHDEV_ROOT_DIR` relocates the app's data root *and* its bundles root together, in
 * every build flavor (path-provider.ts). So the suite has exactly one root to reason
 * about, and neither `~/.local/share/codehydra` nor the repo's `./app-data` is ever
 * touched — which matters, because "packaged" does not imply "production": a build's
 * `isDevelopment` comes from `_CH_BUILD_RELEASE` at build time, and CI's PR artifacts
 * are dev-flavored.
 *
 * The one `rm -rf` here refuses to run unless the root is under the OS temp dir. Left
 * unset, the app would resolve it to the directory holding every real CodeHydra
 * project, so a mistyped value must fail loudly rather than delete a home directory.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { createServer } from "node:net";

export const REPO_ROOT = join(import.meta.dirname, "..");

export type Mode = "packaged" | "dev";
export type Agent = "opencode" | "claude";

/** The Playwright projects the warm specs run under. */
export type Project = "opencode" | "opencode-legacy" | "claude" | "download-binaries";

/**
 * The agent a project exercises: both OpenCode lanes launch `--agent opencode`
 * — the lane is the binary's version, not a different agent.
 */
export function projectAgent(project: string): Agent {
  return project === "claude" ? "claude" : "opencode";
}

/**
 * Which OpenCode wire a project exercises: `opencode` runs OpenCode 2 (pinned
 * to the 2.x binary download-binaries seeded), `opencode-legacy` runs 1.x (pinned likewise).
 */
export function projectOpenCodeMajor(project: string): 1 | 2 {
  return project === "opencode" ? 2 : 1;
}

/**
 * Read lazily, not at import time: `playwright.dev.config.ts` sets CH_E2E_MODE *after*
 * its static import of the base config, and static imports hoist.
 */
export function mode(): Mode {
  return process.env.CH_E2E_MODE === "dev" ? "dev" : "packaged";
}

/**
 * Deterministic so every Playwright worker and project resolves the same root:
 * `download-binaries` seeds it, the warm projects reuse it. Keyed to the checkout, so
 * two worktrees running the suite at once never wipe each other's root. Overridable,
 * but the guard below still applies to whatever is set.
 */
export const ROOT_DIR =
  // `||`, not `??`: an empty string means "unset" here, as it does everywhere else.
  process.env._CHDEV_ROOT_DIR ||
  join(
    realpathSync(tmpdir()),
    `codehydra-e2e-${createHash("sha256").update(realpathSync(REPO_ROOT)).digest("hex").slice(0, 8)}`
  );

/** One root: the app puts projects/ and the binary bundles here, and its home (HOME_ROOT) inside. */
export const DATA_ROOT = ROOT_DIR;

/**
 * The app's home root: config.json and plugins/. `_CHDEV_ROOT_DIR` puts it inside
 * the data root, so a run never reads or writes the user's real `~/.codehydra`.
 */
export const HOME_ROOT = join(DATA_ROOT, "home");

/** The config file the app reads and `ch config set` writes. */
export const CONFIG_FILE = join(HOME_ROOT, "config.json");

/**
 * Compare paths the way the filesystem does, not the way they were typed. `resolve()`
 * normalizes separators — `D:\a\_temp/ch-e2e` and `D:\a\_temp\ch-e2e` are the same
 * directory, but only one of them startsWith(`D:\a\_temp` + sep). Windows is also
 * case-insensitive.
 */
function normalizePath(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Disposable roots: under the OS temp dir, or under `RUNNER_TEMP`. GitHub's runner temp
 * is not inside `os.tmpdir()` on Linux (`/home/runner/work/_temp` vs `/tmp`), so CI needs
 * the second prefix.
 */
function disposableRoots(): string[] {
  const roots = [realpathSync(tmpdir())];
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp && existsSync(runnerTemp)) roots.push(realpathSync(runnerTemp));
  return roots.map(normalizePath);
}

/** Refuse to delete anything outside a disposable root. */
function assertDisposable(path: string): void {
  if (!path || !isAbsolute(path)) {
    throw new Error(`_CHDEV_ROOT_DIR must be an absolute path, got: ${JSON.stringify(path)}`);
  }
  const target = normalizePath(existsSync(path) ? realpathSync(path) : path);
  const allowed = disposableRoots();
  const ok = allowed.some((root) => target === root || target.startsWith(root + sep));
  if (!ok) {
    throw new Error(
      `refusing to rm -rf a path outside ${allowed.join(" or ")}: ${target}\n` +
        `unset, _CHDEV_ROOT_DIR resolves to your real CodeHydra data directory — use a temp path.`
    );
  }
}

/**
 * Delete a tree, riding out Windows' transient locks.
 *
 * Async on purpose: `rmSync` is native since Node 24 and treats Windows'
 * "Permission denied" (a sharing violation — a process just leaving a
 * directory it had as its cwd) as final, so its `maxRetries` never applies to
 * the case it exists for. `fs.promises.rm` retries it (as EBUSY/EPERM), and its
 * error names the entry that refused, not the root.
 */
function removeTree(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Full wipe of the root. Cold start only. Guarded. */
export async function resetRoot(): Promise<void> {
  assertDisposable(ROOT_DIR);
  await removeTree(ROOT_DIR);
  mkdirSync(ROOT_DIR, { recursive: true });
}

/**
 * Delete the root once the run is over (Playwright's global teardown).
 *
 * Nothing is lost: `download-binaries` starts every run from an empty root, and
 * each spec's app logs are already copied into its output dir. A root left
 * behind is up to a couple of GB (VSCodium plus both agents) in the OS temp
 * dir, per checkout. `CH_E2E_KEEP_ROOT=1` keeps it, for re-running a spec with
 * `--no-deps` against the warm root, or for looking around after a failure.
 */
export async function removeRoot(): Promise<void> {
  if (process.env.CH_E2E_KEEP_ROOT) return;
  assertDisposable(ROOT_DIR);
  await removeTree(ROOT_DIR);
}

/**
 * Wipe the app's mutable state without touching bundles or installed extensions.
 * Safe by construction — it deletes named children, never the root itself.
 *
 * `keepConfig: true` preserves the home's config.json (the agent choice), so warm
 * specs skip the wizard.
 */
export async function resetDataState(options: { keepConfig: boolean }): Promise<void> {
  // Plugins go with every reset: a spec that installs one must not leave it
  // running scripts in the next spec's workspaces.
  const entries = [
    "projects",
    "state.json",
    "session.json",
    "ready.json",
    "launch.json",
    join("vscode", "user-data"),
    join("home", "plugins"),
  ];
  if (!options.keepConfig) entries.push("home");

  for (const entry of entries) {
    await removeTree(join(DATA_ROOT, entry));
  }
}

/** The packaged binary under test. `CH_E2E_EXE` wins; otherwise infer from dist/. */
export function packagedExecutable(): string {
  const override = process.env.CH_E2E_EXE;
  if (override) return override;

  const dist = join(REPO_ROOT, "dist");
  const candidates: Record<string, string> = {
    // Extract the AppImage first (`--appimage-extract`); ubuntu runners have no libfuse2.
    //
    // Launch the inner binary, NOT AppRun. AppRun derives APPDIR by walking up from its
    // own location looking for a path that contains `$1` — and `$1` here is Playwright's
    // `--inspect=0`. The search fails, APPDIR ends up empty, and AppRun exec's whatever
    // `codehydra` it finds on PATH: a system-installed CodeHydra, silently, instead of the
    // build under test. Electron bundles its own libs, so skipping AppRun costs nothing.
    linux: join(dist, "squashfs-root", "codehydra"),
    win32: join(dist, "win-unpacked", "CodeHydra.exe"),
    darwin: join(
      dist,
      process.arch === "arm64" ? "mac-arm64" : "mac",
      "CodeHydra.app",
      "Contents",
      "MacOS",
      "CodeHydra"
    ),
  };

  const exe = candidates[process.platform];
  if (!exe) throw new Error(`No packaged build layout known for platform ${process.platform}`);
  if (!existsSync(exe)) {
    throw new Error(
      `No packaged build at ${exe}\n` +
        `Run \`pnpm dist:${process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux"}\` first ` +
        `(Linux: then \`cd dist && ./CodeHydra-linux-x64.AppImage --appimage-extract\`),\n` +
        `or set CH_E2E_EXE to a binary, or run \`pnpm test:e2e:dev\` against the dev build.`
    );
  }
  return exe;
}

/**
 * Below every OS's ephemeral range (Linux from 32768, macOS and Windows from
 * 49152), where a bind to port 0 never lands.
 */
const FIXED_PORT_RANGE = { min: 20_000, max: 32_767 } as const;

/** Whether `port` can be bound on 127.0.0.1 right now. */
function canBind(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/**
 * A free port for the app to listen on later, as `--ide-server.port`.
 *
 * Not one the OS hands out for port 0: the app binds its API server to port 0
 * before the IDE server starts, and Linux can return a port just released —
 * the IDE server then finds its own app holding its port and offers to
 * terminate it. A port outside the ephemeral range can only be taken on purpose.
 */
export async function freePort(): Promise<number> {
  const span = FIXED_PORT_RANGE.max - FIXED_PORT_RANGE.min + 1;
  const start = Math.floor(Math.random() * span);
  for (let offset = 0; offset < span; offset++) {
    const port = FIXED_PORT_RANGE.min + ((start + offset) % span);
    if (await canBind(port)) return port;
  }
  throw new Error(`No free port in ${FIXED_PORT_RANGE.min}-${FIXED_PORT_RANGE.max} on 127.0.0.1`);
}
