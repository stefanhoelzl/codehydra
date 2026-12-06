/**
 * Finding the CodeHydra instance to talk to.
 *
 * `ch` ships inside an instance's data directory (`<dataRoot>/bin/ch.cjs`), so it
 * locates its own instance by resolving its own path rather than by reading the
 * environment. That works identically from a workspace terminal, from a plain
 * shell, and from a process that inherited none of CodeHydra's variables — which
 * is what lets `ch` be used from outside CodeHydra at all.
 *
 * Filesystem access is injected rather than imported so this stays testable, and
 * because the CLI is a standalone bundle that cannot pull in the app's
 * FileSystemBoundary — the same reason the agent wrapper scripts read `node:fs`
 * directly.
 */

import { dirname, join } from "node:path";

/**
 * The file a running instance publishes its connection in, in its data
 * directory. Written once by cli-module at app:start, deleted at shutdown.
 *
 * Kept apart from state.json on purpose: state.json is rewritten whenever any
 * persisted value changes, and on Windows a rename over a file another process
 * is reading fails — so a `ch` reading state.json could make the app lose an
 * unrelated write. This file is written once per launch, normally onto no file
 * at all, and then only read.
 */
export const SESSION_FILE = "session.json";

/** What {@link SESSION_FILE} holds. */
export interface SessionFile {
  /** Port the API server bound. */
  readonly port: number;
  /** Shared secret `ch` presents when connecting; fresh every launch. */
  readonly token: string;
  /** The app's process id, so a file left behind by a crash reads as "not running". */
  readonly pid: number;
}

/**
 * Written beside {@link SESSION_FILE} once the instance has restored its
 * projects, deleted at shutdown. A file of its own so that session.json is
 * never rewritten, and nothing is renamed over a file a polling `ch` holds open.
 */
export const READY_FILE = "ready.json";

/** What {@link READY_FILE} holds. */
export interface ReadyFile {
  /** The launch that is ready; matches the session's. */
  readonly pid: number;
}

/**
 * How to start this instance, for autostart. Outlives the instance — that is
 * when `ch` needs it — and is rewritten only when its content changes.
 */
export const LAUNCH_FILE = "launch.json";

/** What {@link LAUNCH_FILE} holds. */
export interface LaunchInfo {
  /** The executable to launch; null when `ch` must not start this instance. */
  readonly executable: string | null;
  /** `_CHDEV_ROOT_DIR` to launch it with; null for the default data root. */
  readonly rootOverride: string | null;
}

export interface DiscoveryFs {
  readFileSync(path: string, encoding: "utf-8"): string;
  realpathSync(path: string): string;
}

/**
 * Whether a process with this id exists. A crashed app leaves its session file
 * behind; without this check `ch` would present that launch's token to
 * whatever binds the port next.
 */
export type IsProcessAlive = (pid: number) => boolean;

export interface Connection {
  readonly port: number;
  readonly token: string;
  readonly dataDir: string;
}

export class DiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscoveryError";
  }
}

/**
 * The data directory this copy of `ch` belongs to.
 *
 * The real path is resolved first so a symlink on the user's PATH still points
 * at the instance that installed it, rather than at wherever the link lives.
 */
export function resolveDataDir(selfPath: string, fs: DiscoveryFs, override?: string): string {
  if (override !== undefined) return override;
  let resolved: string;
  try {
    resolved = fs.realpathSync(selfPath);
  } catch {
    // A missing realpath is not worth failing over: the unresolved path is
    // still right whenever no symlink is involved.
    resolved = selfPath;
  }
  // <dataRoot>/bin/ch.cjs → <dataRoot>
  return dirname(dirname(resolved));
}

/** What `ch` reads from its environment to find an instance. */
export interface ConnectionEnv {
  /** Overrides everything: the instance whose data directory this is. */
  readonly _CH_DATA_DIR?: string | undefined;
  readonly _CH_API_PORT?: string | undefined;
  readonly _CH_API_TOKEN?: string | undefined;
  /** {@link NO_AUTOSTART_ENV_VAR}. */
  readonly _CH_NO_AUTOSTART?: string | undefined;
}

/**
 * Set on every script CodeHydra runs (a plugin's hook or automation, a wakeup
 * script): a `ch` there never starts the app.
 *
 * Such a script belongs to the instance that ran it. One still running while
 * that instance quits — an automation's `… | ch plugin render`, killed only
 * after the session file is gone — would otherwise find nothing listening and
 * start a fresh instance nobody asked for, which then outlives the quit.
 */
export const NO_AUTOSTART_ENV_VAR = "_CH_NO_AUTOSTART";

/**
 * Whether `ch` may start the app when it finds none running: not for an
 * inherited port and token (they name one particular instance, and starting
 * another would not bring it back), nor under {@link NO_AUTOSTART_ENV_VAR}.
 */
export function mayAutostart(env: ConnectionEnv): boolean {
  return !inheritsConnection(env) && !env._CH_NO_AUTOSTART;
}

/**
 * Whether the connection comes from an inherited port and token rather than a
 * data directory — the case `chooseConnection` takes them in.
 */
export function inheritsConnection(env: ConnectionEnv): boolean {
  if (env._CH_DATA_DIR) return false;
  const port = Number(env._CH_API_PORT);
  return Number.isInteger(port) && port > 0 && Boolean(env._CH_API_TOKEN);
}

/**
 * Pick the connection: `_CH_DATA_DIR`, then `_CH_API_PORT` +
 * `_CH_API_TOKEN`, then the data directory this copy of `ch` belongs to.
 *
 * The port and token exist so `ch` and `ch mcp` can run with no state file to
 * read, as they do under OpenCode's server. `_CH_DATA_DIR` beats them because
 * it is the one deliberate choice: a shell that inherited one instance's port
 * and token can still point `ch` at another. (An instance started from inside
 * another one clears every inherited `_CH_*` at startup, so its own children
 * never carry the parent's.)
 */
export function chooseConnection(
  selfPath: string,
  env: ConnectionEnv,
  fs: DiscoveryFs,
  isAlive: IsProcessAlive
): Connection {
  const dataDir = resolveDataDir(selfPath, fs, env._CH_DATA_DIR || undefined);
  if (inheritsConnection(env)) {
    return { port: Number(env._CH_API_PORT), token: env._CH_API_TOKEN ?? "", dataDir };
  }
  return readConnection(dataDir, fs, isAlive);
}

/** A JSON object in the data directory; null when there is none to read. */
function readObject(path: string, fs: DiscoveryFs): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path, "utf-8"));
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** What starts the instance, from {@link LAUNCH_FILE}; nulls when it published nothing. */
export function readLaunchInfo(dataDir: string, fs: DiscoveryFs): LaunchInfo {
  const launch = readObject(join(dataDir, LAUNCH_FILE), fs);
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  return {
    executable: text(launch?.["executable"]),
    rootOverride: text(launch?.["rootOverride"]),
  };
}

/**
 * Whether the instance has finished starting: {@link READY_FILE} is there, and
 * from the launch that published the session.
 *
 * READY_FILE first: it is missing while an instance starts, so a `ch` polling
 * this leaves session.json alone until it has been written.
 */
export function readReady(dataDir: string, fs: DiscoveryFs): boolean {
  const pid = readObject(join(dataDir, READY_FILE), fs)?.["pid"];
  if (typeof pid !== "number") return false;
  return readObject(join(dataDir, SESSION_FILE), fs)?.["pid"] === pid;
}

/**
 * Read the port and token the running instance published in {@link SESSION_FILE}.
 *
 * A missing or incomplete file, or one whose process is gone, means CodeHydra
 * is not running — the same condition as a refused connection, and reported
 * the same way, because the distinction is not one a caller can act on
 * differently.
 */
export function readConnection(
  dataDir: string,
  fs: DiscoveryFs,
  isAlive: IsProcessAlive
): Connection {
  const sessionPath = join(dataDir, SESSION_FILE);

  let raw: string;
  try {
    raw = fs.readFileSync(sessionPath, "utf-8");
  } catch {
    throw new DiscoveryError(`CodeHydra does not appear to be running (no ${sessionPath}).`);
  }

  let session: Partial<Record<keyof SessionFile, unknown>>;
  try {
    session = JSON.parse(raw) as Partial<Record<keyof SessionFile, unknown>>;
  } catch {
    throw new DiscoveryError(`Could not read ${sessionPath}: it is not valid JSON.`);
  }

  const { port, token, pid } = session;
  if (
    typeof port !== "number" ||
    port <= 0 ||
    typeof token !== "string" ||
    token.length === 0 ||
    typeof pid !== "number"
  ) {
    throw new DiscoveryError(
      `CodeHydra does not appear to be running (no connection details in ${sessionPath}).`
    );
  }

  // Left behind by a launch that crashed: its port may belong to anyone now.
  if (!isAlive(pid)) {
    throw new DiscoveryError(
      `CodeHydra does not appear to be running (${sessionPath} is from a process that has exited).`
    );
  }

  return { port, token, dataDir };
}
