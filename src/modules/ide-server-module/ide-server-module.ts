/**
 * IdeServerModule - Manages IDE server lifecycle, extensions, and per-workspace files.
 *
 * Owns the distribution-agnostic concerns for the embedded IDE server:
 * - Binary preflight + download
 * - Extension preflight + install
 * - Server lifecycle (start/stop/resume)
 * - Per-workspace `.code-workspace` file creation (finalize hook) and deletion
 *
 * Everything distribution-specific (download coordinates, serve args, readiness
 * probe, URL scheme) is delegated to an `IdeServer` descriptor (see `./types`).
 *
 * The server serves on the configured `ide-server.port`; workspace URLs use it.
 */

import type { IntentModule } from "../../intents/lib/module";
import type { HookOutput } from "../../intents/lib/operation";
import { ANY_VALUE } from "../../intents/lib/operation";
import type { FileSystemBoundary } from "../../boundaries/platform/filesystem";
import type {
  ListeningProcess,
  ProcessRunner,
  SpawnedProcess,
} from "../../boundaries/platform/process";
import {
  PROCESS_KILL_GRACEFUL_TIMEOUT_MS,
  PROCESS_KILL_FORCE_TIMEOUT_MS,
} from "../../boundaries/platform/process";
import type { HttpClient, PortManager } from "../../boundaries/platform/network";
import type { SessionBoundary, InterceptedAsset } from "../../boundaries/shell/session";
import type { PathProvider } from "../../boundaries/platform/path-provider";
import type { Logger } from "../../boundaries/platform/logging-types";
import type { SupportedPlatform, SupportedArch } from "../../boundaries/platform/platform-info";
import type { BuildInfo } from "../../boundaries/platform/build-info";
import type { DownloadProgressCallback, DownloadRequest } from "../../utils/binary-download";
import { downloadBinary, isBinaryInstalled } from "../../utils/binary-download";
import type { ArchiveExtractor } from "../../boundaries/platform/archive-extractor";
import type { BinaryType } from "../../utils/binary-resolution/types";
import type { CheckDepsResult, ConfigureResult } from "../../intents/app-start";
import type { SetupProgressPayload } from "../../intents/setup";
import type { FinalizeHookResult } from "../../intents/open-workspace";
import type { DeleteHookResult } from "../../intents/delete-workspace";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import { APP_SHUTDOWN_OPERATION_ID } from "../../intents/app-shutdown";
import {
  APP_RESUME_OPERATION_ID,
  APP_RESUME_HOOK_RESUME,
  type ResumeHookResult,
} from "../../intents/app-resume";
import { SETUP_OPERATION_ID } from "../../intents/setup";
import { OPEN_WORKSPACE_OPERATION_ID } from "../../intents/open-workspace";
import { DELETE_WORKSPACE_OPERATION_ID } from "../../intents/delete-workspace";
import { listInstalledExtensions, removeFromExtensionsJson } from "../../utils/extension";
import { Path } from "../../utils/path/path";
import { streamDownloadProgress } from "../../utils/binary-download/setup-progress";
import { storeString, storeNumber } from "../../boundaries/platform/store-definition";
import type { Config } from "../../boundaries/platform/config";
import {
  FileSystemError,
  IdeServerError,
  SetupError,
  getErrorMessage,
} from "../../shared/errors/service-errors";
import { HealthCheckAbortError, waitForHealthy } from "../../utils/health-check";
import { createVscodiumIdeServer, VSCODIUM_VERSION } from "./vscodium";
import { applyBundlePatches } from "./bundle-patches";
import {
  BLANK_PAGE_HTML,
  directoryListing,
  directorySlashRedirect,
  isBlankPageUrl,
  localFileContentType,
  parseLocalFileUrl,
  type LocalFileRequest,
} from "./local-files";
import type { IdeServer } from "./types";
import { buildServeEnv } from "./serve-env";
import type { UiPresenter } from "../presentation/presentation-module";
import type { DialogConfig, DialogSection } from "../../shared/dialog-types";
import type { DialogHandle } from "../presentation/sessions";
import { defineHooks } from "../../intents/declarations";

// =============================================================================
// Internal Types
// =============================================================================

/** Internal configuration for the IDE server instance. */
interface IdeServerConfig {
  readonly runtimeDir: string;
  readonly extensionsDir: string;
  readonly userDataDir: string;
  readonly binDir: Path;
  apiPort: number | undefined;
}

// =============================================================================
// Port Helpers
// =============================================================================

/** Fixed production port for the embedded IDE server (stable IndexedDB origin). */
const IDE_SERVER_PORT = 25448;

/**
 * The distribution's client-side reconnection grace — VSCodium's
 * `ProtocolConstants.ReconnectionGraceTime`, 108e5 ms in the bundled workbench.
 *
 * A workspace iframe disconnected for longer than this cannot recover on its
 * own. Its reconnect loop compares the elapsed disconnect time against the
 * grace *before* it reaches the branches that retry transient network errors,
 * so the first failure after a long sleep — and the network stack is routinely
 * still down at that moment — is treated as permanent rather than retried. The
 * workbench then shows a modal "Cannot reconnect. Please reload the window."
 *
 * Lives here rather than in view-module because it is a fact about the IDE
 * distribution we serve, not about how frames are rendered.
 */
const IDE_RECONNECTION_GRACE_MS = 3 * 60 * 60 * 1000;

/**
 * How long to wait for a port to actually free after its holders are gone.
 *
 * `kill` resolves once the process has exited, but the OS releasing its socket
 * is a separate step, so the retry polls rather than assuming.
 */
const PORT_RELEASE_TIMEOUT_MS = 3000;

/**
 * How long stop() waits after SIGTERM before it SIGKILLs the server.
 *
 * kill() waits for the whole tree, and the tree holds every agent terminal: a
 * Claude agent that loses its pty and gets SIGTERM takes a second or two to shut
 * down (measured: 2 s for an idle one), past the 1 s default. kill() returns as
 * soon as the tree is gone, so a shutdown only waits this long for an agent
 * that needs it; SIGKILL then means one is stuck.
 */
export const IDE_SERVER_STOP_GRACEFUL_TIMEOUT_MS = 5000;

/**
 * How much of an exited server's output to keep in its start error. The error
 * travels into crash reports, so keep the end — where the cause is — and bound it.
 */
const EXIT_OUTPUT_MAX_CHARS = 2000;

/** The trimmed tail of a process's output, at most EXIT_OUTPUT_MAX_CHARS long. */
function tailOutput(output: string): string {
  const trimmed = output.trim();
  return trimmed.length > EXIT_OUTPUT_MAX_CHARS
    ? `…${trimmed.slice(-EXIT_OUTPUT_MAX_CHARS)}`
    : trimmed;
}

/**
 * Determine the IDE server port from build info.
 * - Production: the fixed port (stable IndexedDB origin)
 * - Development: derived from the git branch for stability across restarts
 */
function getIdeServerPort(buildInfo: Pick<BuildInfo, "isPackaged" | "gitBranch">): number {
  if (buildInfo.isPackaged) {
    return IDE_SERVER_PORT;
  }
  return derivePortFromString(buildInfo.gitBranch ?? "development");
}

/**
 * Derive a port number from a string using a simple hash.
 * Returns a port in the range 30000-65000 to avoid conflicts.
 */
function derivePortFromString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32bit integer
  }
  const PORT_RANGE_START = 30000;
  const PORT_RANGE_SIZE = 35000;
  return PORT_RANGE_START + Math.abs(hash % PORT_RANGE_SIZE);
}

// =============================================================================
// Dependency Interfaces
// =============================================================================

/**
 * All dependencies for IdeServerModule.
 */
export interface IdeServerModuleDeps {
  readonly processRunner: Pick<ProcessRunner, "run" | "kill" | "findListeningProcesses">;
  readonly httpClient: Pick<HttpClient, "fetch">;
  readonly portManager: Pick<PortManager, "isPortAvailable">;
  readonly fileSystemLayer: Pick<
    FileSystemBoundary,
    | "mkdir"
    | "readdir"
    | "rm"
    | "readFile"
    | "readFileBuffer"
    | "writeFile"
    | "unlink"
    | "rename"
    | "writeFileBuffer"
    | "makeExecutable"
  >;
  /**
   * Session the workspace iframes load in. The module intercepts the webview
   * shell requests on it (see `IdeServer.webviewAsset`).
   */
  readonly sessionLayer: Pick<
    SessionBoundary,
    "fromPartition" | "setProtocolHandler" | "clearCache"
  >;
  /** Partition name of that session. */
  readonly sessionPartition: string;
  readonly pathProvider: Pick<PathProvider, "bundlePath" | "dataPath">;
  readonly buildInfo: Pick<BuildInfo, "isPackaged" | "gitBranch">;
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  readonly logger: Logger;
  readonly archiveExtractor: ArchiveExtractor;
  readonly configService: Config;
  /**
   * Presenter for the port-conflict dialog. The IDE server starts at the
   * `start` hook point, two after `show-ui`, so the UI is up by then.
   */
  readonly ui: Pick<UiPresenter, "dialog">;
  /**
   * Send a telemetry event. Gated on `telemetry.enabled` by the composition
   * root. A terminate that works ends in a running app, so no crash report tells
   * that a holder was there.
   */
  readonly captureEvent: (event: string, properties: Record<string, unknown>) => void;
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create an IdeServerModule that manages the embedded IDE server lifecycle,
 * extensions, and per-workspace .code-workspace files.
 */
/**
 * The module plus the paths other modules need from it.
 *
 * `nodePath` is the interpreter bundled with the IDE server. Two things outside
 * this module need it: the `ch` wrapper scripts, which are rendered with it
 * baked in, and the agent MCP configs, which launch `ch mcp` with it directly.
 * Both are resolvable before startup because the path is derived from config and
 * the bundle layout, not from a running server.
 */
export interface IdeServerModuleHandle {
  readonly module: IntentModule;
  /** Absolute path to the IDE server's bundled node interpreter. */
  nodePath(): string;
  /** The IDE bundle version this launch resolved (config override or built-in). */
  version(): string;
  /** The running server's pid (the root of the code server's processes), null while none runs. */
  pid(): number | null;
  /** Download the IDE server bundle unless it is already present (`--download-binaries`). */
  ensureDownloaded(onProgress?: DownloadProgressCallback): Promise<void>;
}

export function createIdeServerModule(deps: IdeServerModuleDeps): IdeServerModuleHandle {
  const { processRunner, fileSystemLayer, logger } = deps;

  // Register config keys
  const vscodiumVersionConfig = deps.configService.register("version.vscodium", {
    default: VSCODIUM_VERSION,
    description: "VSCodium version",
    ...storeString(),
  });
  // Min 1024: the server binds an unprivileged loopback port, so reject the
  // privileged range (<1024, which needs root on Unix) at config-validation time.
  const ideServerPortConfig = deps.configService.register("ide-server.port", {
    default: getIdeServerPort(deps.buildInfo),
    description: "IDE server port",
    ...storeNumber({ min: 1024, max: 65535, integer: true }),
  });

  /** Resolve the IdeServer descriptor (call only after config load()). */
  function getIdeServer(): IdeServer {
    return createVscodiumIdeServer(vscodiumVersionConfig.get());
  }

  /** The port the IDE server serves on (call only after load()). */
  function getPort(): number {
    return ideServerPortConfig.get();
  }

  // -------------------------------------------------------------------------
  // Compute config from deps
  // -------------------------------------------------------------------------

  const config: IdeServerConfig = {
    runtimeDir: deps.pathProvider.dataPath("runtime").toNative(),
    extensionsDir: deps.pathProvider.dataPath("vscode/extensions").toNative(),
    userDataDir: deps.pathProvider.dataPath("vscode/user-data").toNative(),
    binDir: deps.pathProvider.dataPath("bin"),
    apiPort: undefined,
  };

  /** Resolve version-derived paths (call only after load()). */
  function resolveIdeServerPaths() {
    const ide = getIdeServer();
    const bundleDir = deps.pathProvider.bundlePath(ide.bundleSubdir());
    return {
      binaryPath: new Path(bundleDir, ide.executablePath(deps.platform)).toNative(),
      // Resolved against the bundle, so they survive any cwd.
      prefixArgs: ide.entryArgs().map((relative) => new Path(bundleDir, relative).toNative()),
      ideServerDir: bundleDir.toNative(),
    };
  }

  // -------------------------------------------------------------------------
  // Workspace file helpers (inline — only used by this module)
  // -------------------------------------------------------------------------

  function workspaceFilePath(workspaceName: string, projectWorkspacesDir: Path): Path {
    return new Path(projectWorkspacesDir, `${workspaceName}.code-workspace`);
  }

  async function writeWorkspaceFile(
    workspacePath: Path,
    agentSettings?: Readonly<Record<string, unknown>>
  ): Promise<Path> {
    const workspaceName = workspacePath.basename;
    const projectWorkspacesDir = workspacePath.dirname;
    const filePath = workspaceFilePath(workspaceName, projectWorkspacesDir);
    const content = {
      folders: [{ path: workspacePath.toString() }],
      settings: { ...agentSettings },
    };
    await fileSystemLayer.writeFile(filePath, JSON.stringify(content, null, 2));
    logger.scoped({ path: filePath.toString() }).debug("Created workspace file", { workspaceName });
    return filePath;
  }

  async function removeWorkspaceFile(
    workspaceName: string,
    projectWorkspacesDir: Path
  ): Promise<void> {
    const filePath = workspaceFilePath(workspaceName, projectWorkspacesDir);
    await fileSystemLayer.rm(filePath, { force: true });
    logger.scoped({ path: filePath.toString() }).debug("Deleted workspace file", { workspaceName });
  }

  // -------------------------------------------------------------------------
  // Binary download state
  // -------------------------------------------------------------------------

  /** Build download request from the active descriptor (call only after load()). */
  function getDownloadRequest(): DownloadRequest {
    const ide = getIdeServer();
    const subPath = ide.archiveSubPath(deps.platform, deps.arch);
    return {
      name: ide.id,
      url: ide.downloadUrl(deps.platform, deps.arch),
      destDir: deps.pathProvider.bundlePath(ide.bundleSubdir()).toNative(),
      archiveExtension: ".tar.gz" as const,
      executablePath: ide.executablePath(deps.platform),
      ...(subPath !== undefined ? { subPath } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Process lifecycle closure state
  // -------------------------------------------------------------------------

  /** The spawned server; null before a start, after a stop, and once a start fails. */
  let serverProcess: SpawnedProcess | null = null;
  /**
   * Each spawned server's startup health check, aborted by stop() before the
   * kill, not after: until the kill lands the process still reads as running,
   * and a health check would go on fetching from a server that is being torn
   * down. The abort also cancels the fetch already in flight, so no connection
   * is left open for the dying server to reset.
   */
  const healthChecks = new WeakMap<SpawnedProcess, AbortController>();
  /**
   * The start in flight or done, resolving to the port served. Null while
   * stopped, so the next `ensureRunning` starts afresh; a failed start clears it.
   */
  let startPromise: Promise<number> | null = null;
  // Set by app:shutdown. A start still in flight then ends as cancelled rather
  // than failed: its server was killed (or must never be spawned) on purpose.
  let shuttingDown = false;

  // -------------------------------------------------------------------------
  // Webview shell interception
  // -------------------------------------------------------------------------

  /** Content type for the flat webview shell files (html + the service worker). */
  function webviewContentType(assetPath: string): string {
    return assetPath.endsWith(".js")
      ? "text/javascript; charset=utf-8"
      : "text/html; charset=utf-8";
  }

  /**
   * Serve the webview shell from the bundle instead of the CDN the distribution
   * bakes in (see `IdeServer.webviewAsset` for why), and local files from disk
   * for Simple Browser (see `local-files.ts`). Registered on the session the
   * workspace iframes load in; every other https request passes through.
   */
  function registerWebviewInterceptor(): void {
    const ide = getIdeServer();
    const bundleDir = deps.pathProvider.bundlePath(ide.bundleSubdir());
    const handle = deps.sessionLayer.fromPartition(deps.sessionPartition);

    deps.sessionLayer.setProtocolHandler(
      handle,
      "https",
      async (url): Promise<InterceptedAsset | null> => {
        const localFile = parseLocalFileUrl(url, deps.platform);
        if (localFile !== null) return serveLocalFile(localFile);
        if (isBlankPageUrl(url)) {
          return {
            body: new TextEncoder().encode(BLANK_PAGE_HTML),
            contentType: "text/html; charset=utf-8",
          };
        }

        const assetPath = ide.webviewAsset(url);
        if (assetPath === null) return null;

        try {
          const body = await fileSystemLayer.readFileBuffer(new Path(bundleDir, assetPath));
          return {
            body,
            contentType: webviewContentType(assetPath),
            headers: {
              // The shell is cheap to re-read and must never pin a stale
              // service-worker version the way the CDN's immutable assets did.
              "cache-control": "no-cache",
              // The worker's scope sits above its own directory.
              "service-worker-allowed": "/",
            },
          };
        } catch (error) {
          // Fall through to the network rather than fail the frame outright.
          logger.warn("Failed to serve webview asset from bundle", {
            assetPath,
            error: getErrorMessage(error),
          });
          return null;
        }
      }
    );

    logger.debug("Webview interceptor registered", { partition: deps.sessionPartition });
  }

  /** A served local file: always re-read, so an edit shows on reload. */
  function localAsset(body: Uint8Array, contentType: string): InterceptedAsset {
    return { body, contentType, headers: { "cache-control": "no-cache" } };
  }

  /**
   * Answer a `file://` URL the patched Simple Browser rewrote (see
   * `local-files.ts`): the file itself, or for a directory its `index.html`,
   * else a listing. Anything unreadable falls through to the network, where the
   * `.invalid` host fails to resolve.
   */
  async function serveLocalFile(request: LocalFileRequest): Promise<InterceptedAsset | null> {
    try {
      const target = new Path(request.path);
      try {
        return localAsset(
          await fileSystemLayer.readFileBuffer(target),
          localFileContentType(request.path)
        );
      } catch (error) {
        if (!(error instanceof FileSystemError && error.fsCode === "EISDIR")) throw error;
      }

      if (!request.trailingSlash) {
        return localAsset(
          Buffer.from(directorySlashRedirect(request.lastSegment)),
          "text/html; charset=utf-8"
        );
      }

      try {
        return localAsset(
          await fileSystemLayer.readFileBuffer(new Path(target, "index.html")),
          "text/html; charset=utf-8"
        );
      } catch (error) {
        if (!(error instanceof FileSystemError && error.fsCode === "ENOENT")) throw error;
      }

      const entries = await fileSystemLayer.readdir(target);
      return localAsset(
        Buffer.from(directoryListing(request.path, entries)),
        "text/html; charset=utf-8"
      );
    } catch (error) {
      logger
        .scoped({ path: request.path })
        .debug("Local file not served", { error: getErrorMessage(error) });
      return null;
    }
  }

  /**
   * Drop what the workspace iframes have cached of the bundle, so a freshly
   * patched file is the one they actually load (see the `start` hook).
   *
   * Caches only: the session's cookies, localStorage and IndexedDB are left
   * alone, so extension `globalState` and `secretStorage` — including the GitHub
   * sign-in — survive. Best-effort, because a cache that refuses to clear is not
   * worth failing every workspace over; the patch simply stays dormant until the
   * next startup, which is where it already was.
   */
  async function clearIdeCaches(): Promise<void> {
    try {
      const handle = deps.sessionLayer.fromPartition(deps.sessionPartition);
      await deps.sessionLayer.clearCache(handle);
      logger.info("Cleared IDE caches after patching the bundle", {
        partition: deps.sessionPartition,
      });
    } catch (error) {
      logger.error("Failed to clear IDE caches; bundle patches may not take effect", {
        error: getErrorMessage(error),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Process lifecycle functions
  // -------------------------------------------------------------------------

  async function checkHealth(port: number): Promise<boolean> {
    const signal = serverProcess === null ? undefined : healthChecks.get(serverProcess)?.signal;
    if (serverProcess?.pid === undefined || signal === undefined || signal.aborted) {
      // stop() ran or is running (shutdown, or a resume restart): there is no
      // server left to become healthy, so polling on would only wait out the
      // timeout. Nor is one fetched from while it dies: on macOS, Node's fetch
      // (undici) can throw an uncaught `setTypeOfService EINVAL` from a
      // connection the dying server resets.
      throw processStopped();
    }

    const processCheck = await serverProcess.wait(0);
    if (!processCheck.running) {
      // A dead server never becomes healthy: stop polling, and carry its own
      // account of why into the error — it is the only place the cause is.
      const output = tailOutput(processCheck.stderr || processCheck.stdout);
      logger.warn("Health check failed: process exited", {
        exitCode: processCheck.exitCode,
        output,
      });
      const exit =
        processCheck.exitCode !== null
          ? `exited with code ${processCheck.exitCode}`
          : `exited${processCheck.signal ? ` on ${processCheck.signal}` : ""}`;
      throw new HealthCheckAbortError(output ? `Process ${exit}: ${output}` : `Process ${exit}`);
    }

    try {
      const response = await deps.httpClient.fetch(getIdeServer().healthUrl(port), {
        timeout: 1000,
        // stop() aborts it: a fetch still connecting when the server dies is
        // the one the dying server resets (the EINVAL above).
        signal,
      });
      const healthy = response.status === 200;
      logger.debug("Health check", { status: healthy ? "ok" : "failed" });
      return healthy;
    } catch (error) {
      if (signal.aborted) throw processStopped();
      logger.silly("Health check failed", { error: getErrorMessage(error) });
      return false;
    }
  }

  function processStopped(): HealthCheckAbortError {
    logger.warn("Health check failed: process not available");
    return new HealthCheckAbortError("Process stopped");
  }

  async function waitForServerHealthy(port: number): Promise<void> {
    await waitForHealthy({
      checkFn: () => checkHealth(port),
      timeoutMs: 30000,
      intervalMs: 100,
      errorMessage: "Health check timed out after 30 seconds",
    });
  }

  // ---------------------------------------------------------------------------
  // Port conflict recovery
  // ---------------------------------------------------------------------------

  /**
   * The failure a busy port produces when it cannot be recovered from.
   *
   * Kept as one function so the message the user sees when they decline is the
   * same one they would have seen before any of this existed.
   */
  function portConflictError(port: number): IdeServerError {
    return new IdeServerError(
      `Port ${port} is already in use. Another IDE server or application may be running on this port.`
    );
  }

  /** Resolve the next button press (or Escape) on a dialog. */
  function nextAction(handle: DialogHandle): Promise<string> {
    return new Promise<string>((resolve) => {
      let offEvent = (): void => {};
      let offDismiss = (): void => {};
      const settle = (action: string): void => {
        offEvent();
        offDismiss();
        resolve(action);
      };
      offEvent = handle.onEvent((event) => {
        settle(event.actionId);
      });
      // Escape means the same as Quit: we are not starting.
      offDismiss = handle.onDismiss(() => {
        settle("dismiss");
      });
    });
  }

  function portConflictDialog(
    port: number,
    holders: readonly ListeningProcess[],
    error?: string
  ): DialogConfig {
    const sections: DialogSection[] = [
      { type: "text", content: "Port already in use", style: "heading" },
      {
        type: "text",
        content: `CodeHydra needs port ${port} for its editor server.`,
        style: "subtitle",
      },
      {
        type: "table",
        header:
          holders.length === 1
            ? `Using port ${port}`
            : `Using port ${port} (${holders.length} processes)`,
        headerIcon: "warning",
        columns: [
          { key: "name", label: "Process" },
          { key: "pid", label: "PID" },
          { key: "command", label: "Command" },
        ],
        rows: holders.map((holder) => ({
          name: holder.name,
          pid: String(holder.pid),
          command: truncateCommand(holder.commandLine),
        })),
      },
    ];

    if (error !== undefined) {
      sections.push({ type: "text", content: error, style: "warning" });
    }

    sections.push({
      type: "group",
      items: [
        { type: "button", id: "terminate", label: "Terminate and Continue", variant: "primary" },
        { type: "button", id: "quit", label: "Quit", variant: "secondary", role: "cancel" },
      ],
    });

    return { sections };
  }

  /** Keep a command line readable in a table cell without losing its identity. */
  function truncateCommand(command: string): string {
    const MAX = 80;
    return command.length <= MAX ? command : `${command.slice(0, MAX - 1)}\u2026`;
  }

  /**
   * Terminate everything holding `port`, and report why the port is still busy.
   *
   * @returns null once the port is free, otherwise a message for the dialog.
   */
  async function terminateHolders(
    port: number,
    holders: readonly ListeningProcess[]
  ): Promise<string | null> {
    const survivors: number[] = [];
    for (const holder of holders) {
      const result = await deps.processRunner.kill(
        holder.pid,
        PROCESS_KILL_GRACEFUL_TIMEOUT_MS,
        PROCESS_KILL_FORCE_TIMEOUT_MS
      );
      if (!result.success) survivors.push(holder.pid);
      else logger.info("Terminated port holder", { pid: holder.pid, port });
    }

    if (survivors.length > 0) {
      return `Could not terminate ${survivors.length === 1 ? "process" : "processes"} ${survivors.join(", ")}. You may need to stop it yourself.`;
    }

    // A killed process is gone before kill() resolves, but the OS releasing the
    // socket is a separate step — poll rather than assume.
    try {
      await waitForHealthy({
        checkFn: () => deps.portManager.isPortAvailable(port),
        timeoutMs: PORT_RELEASE_TIMEOUT_MS,
        intervalMs: 100,
        errorMessage: "port still bound",
      });
      return null;
    } catch {
      return `Port ${port} is still in use after terminating. Something else may have taken it.`;
    }
  }

  /**
   * Say who holds the port. These lines leave the machine in crash reports, so
   * they carry no command line: a foreign process's arguments can hold secrets.
   */
  function logHolders(port: number, holders: readonly ListeningProcess[]): void {
    for (const { pid, name, origin } of holders) {
      logger.notice("Port holder", { port, pid, name, ...origin });
    }
  }

  /** Whether a holder runs where this app starts its IDE server: our own, left over. */
  function isOwnIdeServer(holder: ListeningProcess): boolean {
    const cwd = holder.origin?.cwd ?? null;
    if (cwd === null) return false;
    try {
      return new Path(cwd).equals(deps.pathProvider.dataPath("runtime"));
    } catch {
      return false; // Not a path this app can read, so not one it would have set.
    }
  }

  /**
   * Report the holders a terminate cleared. No cwd or command line: those can
   * name users and projects, and whether it is our own server is all that matters.
   */
  function reportTerminated(port: number, holders: readonly ListeningProcess[]): void {
    deps.captureEvent("ide_port_holder_terminated", {
      port,
      holders: holders.map((holder) => ({
        name: holder.name,
        own_ide_server: isOwnIdeServer(holder),
        same_session: holder.origin?.sameSession ?? null,
        details_readable: holder.origin?.detailsReadable ?? null,
        started_at: holder.origin?.startedAt ?? null,
        parent_name: holder.origin?.parentName ?? null,
      })),
    });
  }

  /**
   * Offer to clear whatever holds the IDE server's port, and return once it is
   * free. Throws the ordinary busy-port error if it is not.
   *
   * Reaching here means no CodeHydra sharing this data root is running — the
   * single-instance lock refuses a second launch long before startup gets this
   * far. So the holder is a leftover from a crashed session, an unrelated
   * application, or (rarely) a CodeHydra running on a different data root. We
   * show what we found and let the user judge rather than guess at ownership.
   */
  async function resolvePortConflict(port: number): Promise<void> {
    let holders = await deps.processRunner.findListeningProcesses(port);
    // The scan is best-effort, and an empty result means "could not tell", not
    // "free" — with nothing to show there is no offer worth making.
    if (holders.length === 0) {
      logger.warn("Port in use; no holder found", { port });
      throw portConflictError(port);
    }

    logger.warn("Port in use; offering to terminate", {
      port,
      pids: holders.map((holder) => holder.pid).join(","),
    });
    logHolders(port, holders);

    const handle = deps.ui.dialog(portConflictDialog(port, holders));
    const openedAt = Date.now();
    try {
      for (;;) {
        const action = await nextAction(handle);
        // Notice level: the default, and only what is logged at it or above
        // reaches a crash report. Whether the port is free by now tells a holder
        // that went away by itself from one still running.
        logger.notice("Port conflict answered", {
          port,
          action,
          openMs: Date.now() - openedAt,
          portFree: await deps.portManager.isPortAvailable(port),
        });
        if (action !== "terminate") {
          throw portConflictError(port);
        }

        const failure = await terminateHolders(port, holders);
        if (failure === null) {
          reportTerminated(port, holders);
          return;
        }
        logger.warn("Port still busy after terminating", { port, failure });

        // Re-scan: the survivors are what the next attempt acts on, and the
        // port may have changed hands entirely.
        holders = await deps.processRunner.findListeningProcesses(port);
        logHolders(port, holders);
        if (holders.length === 0) {
          if (await deps.portManager.isPortAvailable(port)) return;
          throw portConflictError(port);
        }
        handle.update(portConflictDialog(port, holders, failure));
      }
    } finally {
      handle.close();
    }
  }

  async function doStart(): Promise<number> {
    logger.info("Starting IDE server");

    const port = getPort();

    if (!(await deps.portManager.isPortAvailable(port))) {
      await resolvePortConflict(port);
    }

    const ide = getIdeServer();
    const args = [
      ...ide.buildServeArgs({
        port,
        extensionsDir: config.extensionsDir,
        userDataDir: config.userDataDir,
      }),
    ];

    try {
      const { binaryPath, prefixArgs, ideServerDir } = resolveIdeServerPaths();
      const env = buildServeEnv({
        env: process.env,
        binDir: config.binDir,
        platform: deps.platform,
        ide,
        ideServerDir,
        apiPort: config.apiPort,
      });

      // A shutdown that ran before the spawn found nothing to stop, so a server
      // spawned now would outlive the app.
      if (shuttingDown) {
        throw new IdeServerError("shutting down");
      }

      const spawned = processRunner.run(binaryPath, [...prefixArgs, ...args], {
        cwd: config.runtimeDir,
        env,
      });
      serverProcess = spawned;
      healthChecks.set(spawned, new AbortController());

      await waitForServerHealthy(port);

      logger.info("Started", { port, pid: spawned.pid ?? 0 });
      return port;
    } catch (error: unknown) {
      const proc = serverProcess;
      serverProcess = null;

      // Kill the orphaned process to release the port
      if (proc) {
        try {
          await proc.kill(PROCESS_KILL_GRACEFUL_TIMEOUT_MS, PROCESS_KILL_FORCE_TIMEOUT_MS);
        } catch {
          logger.warn("Failed to kill IDE server after start failure");
        }
      }

      const errorMsg = getErrorMessage(error);
      throw new IdeServerError(`Failed to start IDE server: ${errorMsg}`);
    }
  }

  function ensureRunning(): Promise<number> {
    if (startPromise !== null) return startPromise;
    const attempt = doStart();
    startPromise = attempt;
    // A failed start is not memoized: the next call (a resume) tries again.
    attempt.catch(() => {
      if (startPromise === attempt) startPromise = null;
    });
    return attempt;
  }

  async function stop(): Promise<void> {
    const proc = serverProcess;
    if (proc === null) {
      return;
    }
    const pid = proc.pid ?? 0;

    logger.info("Stopping", { pid });
    healthChecks.get(proc)?.abort();

    try {
      const result = await proc.kill(
        IDE_SERVER_STOP_GRACEFUL_TIMEOUT_MS,
        PROCESS_KILL_FORCE_TIMEOUT_MS
      );

      if (!result.success) {
        logger.warn("Failed to kill IDE server", { pid });
      }

      logger.info("Stopped", {
        pid,
        success: result.success,
        reason: result.reason ?? "none",
      });
    } finally {
      serverProcess = null;
      startPromise = null;
    }
  }

  async function preflight(): Promise<
    | { readonly success: true; readonly needsDownload: boolean }
    | {
        readonly success: false;
        readonly error: { readonly type: string; readonly message: string };
      }
  > {
    const request = getDownloadRequest();

    try {
      const isInstalled = await isBinaryInstalled(request.destDir, {
        fileSystemLayer: deps.fileSystemLayer,
      });

      logger.debug("IDE server binary preflight", {
        isInstalled,
        needsDownload: !isInstalled,
      });

      return { success: true, needsDownload: !isInstalled };
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn("IDE server binary preflight failed", { error: message });
      return {
        success: false,
        error: { type: "preflight-failed", message },
      };
    }
  }

  async function downloadIdeServer(onProgress?: DownloadProgressCallback): Promise<void> {
    const request = getDownloadRequest();

    logger.info("Downloading IDE server binary");

    try {
      await downloadBinary(
        request,
        {
          httpClient: deps.httpClient,
          fileSystemLayer: deps.fileSystemLayer,
          archiveExtractor: deps.archiveExtractor,
          logger,
        },
        onProgress
      );
      logger.info("IDE server binary download complete");
    } catch (error) {
      const message = getErrorMessage(error);
      throw new IdeServerError(`Failed to download IDE server: ${message}`);
    }
    // The freshly extracted bundle is patched by the "start" hook, which always
    // follows setup in the same app:start dispatch (see bundle-patches.ts).
  }

  // -------------------------------------------------------------------------
  // Module definition
  // -------------------------------------------------------------------------

  const module: IntentModule = {
    name: "ide-server",
    hooks: defineHooks({
      [APP_START_OPERATION_ID]: {
        // -------------------------------------------------------------------
        // app-start -> before-ready: declare required scripts
        // -------------------------------------------------------------------
        "before-ready": {
          handler: async (): Promise<HookOutput<ConfigureResult>> => {
            return { result: { scripts: ["code", "code.cmd"] } };
          },
        },

        // -------------------------------------------------------------------
        // app-start -> check-deps: preflight IDE server binary + extensions
        // -------------------------------------------------------------------
        "check-deps": {
          handler: async (ctx): Promise<HookOutput<CheckDepsResult>> => {
            const { extensionRequirements } = ctx;
            const missingBinaries: BinaryType[] = [];

            // Check IDE server binary
            const ideServerResult = await preflight();
            if (ideServerResult.success && ideServerResult.needsDownload) {
              missingBinaries.push(getIdeServer().id);
            }

            // Compare requirements against installed extensions
            if (extensionRequirements.length === 0) {
              return { result: { missingBinaries } };
            }

            try {
              const extensionsDir = deps.pathProvider.dataPath("vscode/extensions");
              const installed = await listInstalledExtensions(fileSystemLayer, extensionsDir);
              const extensionInstallPlan = extensionRequirements
                .filter((req) => {
                  const installedVersion = installed.get(req.id);
                  return !installedVersion || installedVersion !== req.version;
                })
                .map((req) => ({ id: req.id, vsixPath: req.vsixPath }));

              logger.debug("Extension check completed", {
                installPlanCount: extensionInstallPlan.length,
              });

              return { result: { missingBinaries, extensionInstallPlan } };
            } catch (error) {
              logger.warn("Extension check failed", { error: getErrorMessage(error) });
              return { result: { missingBinaries } };
            }
          },
        },

        // -------------------------------------------------------------------
        // app-start -> start: start the IDE server, update port
        // -------------------------------------------------------------------
        start: {
          requires: { apiPort: ANY_VALUE },
          handler: async (ctx): Promise<HookOutput<void>> => {
            // Read apiPort from capabilities (provided by api-server-module)
            const apiPort = ctx.capabilities?.apiPort as number | null;
            if (apiPort !== null) {
              config.apiPort = apiPort;
            }

            // Before any workspace iframe loads, so the first webview already
            // resolves to the bundle's shell rather than the baked-in CDN.
            registerWebviewInterceptor();

            // Fix the vendored bundle's upstream bugs before the server can serve
            // a single byte of it. Setup has already downloaded it if it was
            // missing; patches are idempotent, so installs that predate a patch
            // are fixed here too. Throws in dev if a patch no longer matches the
            // bundle, so a version bump can't silently un-fix it (bundle-patches.ts).
            const rewroteBundle = await applyBundlePatches(
              {
                fileSystemLayer: deps.fileSystemLayer,
                logger,
                platform: deps.platform,
                isPackaged: deps.buildInfo.isPackaged,
              },
              resolveIdeServerPaths().ideServerDir
            );

            // A patched file on disk is not a patched workbench in the iframe.
            // The distribution serves its static assets with `Cache-Control:
            // public, max-age=31536000` and no ETag, under a URL keyed on the
            // VSCodium commit — which a patch does not change. So the session
            // holds a year-long, never-revalidated copy of the *unpatched*
            // workbench, and every patch we apply is inert until that copy goes.
            // Dropping the caches here — before the server can serve a request
            // and long before the first iframe loads — is what makes a patch
            // reach the user. Only when a patch actually rewrote something:
            // steady state is "already-applied", and re-fetching 17 MB on every
            // startup would be a real cost for no gain.
            if (rewroteBundle) {
              await clearIdeCaches();
            }

            // Ensure required directories exist
            await Promise.all([
              fileSystemLayer.mkdir(config.runtimeDir),
              fileSystemLayer.mkdir(config.extensionsDir),
              fileSystemLayer.mkdir(config.userDataDir),
            ]);

            // Start the IDE server. A quit while this still awaits the health
            // check has app:shutdown kill the server under it; that is the app
            // quitting, not failing to start, so it provides no port instead of
            // failing app:start.
            let port: number;
            try {
              port = await ensureRunning();
            } catch (error) {
              if (!shuttingDown) throw error;
              logger.info("Start cancelled by shutdown", { error: getErrorMessage(error) });
              return {};
            }

            return { provides: { ideServerPort: port } };
          },
        },
      },

      // -------------------------------------------------------------------
      // app-resume -> resume: probe health, restart on failure
      // -------------------------------------------------------------------
      [APP_RESUME_OPERATION_ID]: {
        [APP_RESUME_HOOK_RESUME]: {
          handler: async (ctx): Promise<HookOutput<ResumeHookResult>> => {
            if (startPromise === null) {
              // Never started (or stopped) — nothing to probe or restart.
              return {};
            }
            const port = getPort();

            const { sleptMs = 0 } = ctx.intent.payload;

            try {
              await waitForHealthy({
                checkFn: () => checkHealth(port),
                timeoutMs: 5000,
                intervalMs: 500,
                errorMessage: "IDE server health check timed out after 5s",
              });

              // The server itself came through the suspend fine — but a sleep
              // past the grace above killed every workspace iframe's session
              // regardless, and each is about to show the distribution's own
              // unrecoverable "Cannot reconnect" modal. Report it so the frames
              // get reloaded before the user is ever asked to do it by hand.
              if (sleptMs >= IDE_RECONNECTION_GRACE_MS) {
                logger.info("Suspend outlasted the IDE reconnection grace; sessions are stale", {
                  sleptMs,
                  graceMs: IDE_RECONNECTION_GRACE_MS,
                });
                return { result: { staleClients: true } };
              }
              return {};
            } catch {
              // Fall through to restart
            }

            logger.warn("IDE server unhealthy after resume, restarting");
            try {
              await stop();
              await ensureRunning();
              logger.info("IDE server restarted after resume");
            } catch (error) {
              const message = getErrorMessage(error);
              logger.error("IDE server restart failed after resume", { error: message });
              // Report the failure as data; the operation emits app:resume-failed.
              return { result: { failed: { error: message } } };
            }

            // The fresh process invalidates every workspace iframe's connection
            // to the old server. The operation emits ide-server:restarted so
            // view-module reloads them before the IDE server surfaces its own
            // "Reload" dialog.
            return { result: { restarted: true } };
          },
        },
      },

      // -------------------------------------------------------------------
      // app-shutdown -> stop: stop the IDE server
      // -------------------------------------------------------------------
      [APP_SHUTDOWN_OPERATION_ID]: {
        stop: {
          handler: async () => {
            shuttingDown = true;
            await stop();
          },
        },
      },

      // -------------------------------------------------------------------
      // setup -> binary: download the IDE server if missing
      // -------------------------------------------------------------------
      [SETUP_OPERATION_ID]: {
        binary: {
          // Streaming handler: yield progress frames; the setup operation emits them.
          handler: async function* (ctx): AsyncGenerator<SetupProgressPayload, void, void> {
            const missingBinaries = ctx.missingBinaries ?? [];

            if (!missingBinaries.includes(getIdeServer().id)) {
              yield { id: "vscode", status: "done" };
              return;
            }

            try {
              yield* streamDownloadProgress("vscode", (onProgress) =>
                downloadIdeServer(onProgress)
              );
            } catch (error) {
              throw new SetupError(
                `Failed to download IDE server: ${getErrorMessage(error)}`,
                "BINARY_DOWNLOAD_FAILED"
              );
            }
          },
        },

        // -------------------------------------------------------------------
        // setup -> extensions: install extensions from install plan
        // -------------------------------------------------------------------
        extensions: {
          // Streaming handler: yield progress frames; the setup operation emits them.
          handler: async function* (ctx): AsyncGenerator<SetupProgressPayload, void, void> {
            const installPlan = ctx.extensionInstallPlan ?? [];

            if (installPlan.length === 0) {
              yield { id: "setup", status: "done" };
              return;
            }

            yield { id: "setup", status: "running", message: "Installing extensions..." };

            const extensionsDir = deps.pathProvider.dataPath("vscode/extensions");

            try {
              // Scan installed to find old dirs to remove
              const installed = await listInstalledExtensions(fileSystemLayer, extensionsDir);

              for (const entry of installPlan) {
                yield { id: "setup", status: "running", message: `Installing ${entry.id}...` };

                // Remove old directory if present
                const oldVersion = installed.get(entry.id);
                if (oldVersion) {
                  const oldDirName = `${entry.id}-${oldVersion}`;
                  const oldPath = new Path(extensionsDir, oldDirName);
                  logger
                    .scoped({ path: oldPath.toString() })
                    .debug("Cleaning extension", { extId: entry.id });
                  await fileSystemLayer.rm(oldPath, { recursive: true, force: true });
                }

                // Clean stale entry from extensions.json
                await removeFromExtensionsJson(fileSystemLayer, extensionsDir, [entry.id]);

                // Install via the IDE server CLI
                const { binaryPath, prefixArgs } = resolveIdeServerPaths();
                const proc = processRunner.run(binaryPath, [
                  ...prefixArgs,
                  "--install-extension",
                  entry.vsixPath,
                  "--extensions-dir",
                  extensionsDir.toNative(),
                ]);
                const result = await proc.wait();
                if (result.exitCode !== 0) {
                  throw new Error(
                    result.spawnError !== undefined
                      ? `Failed to run IDE server: ${result.stderr || result.spawnError}`
                      : `Failed to install extension: ${entry.id}`
                  );
                }
                logger.info("Extension installed", { extId: entry.id });
              }
              yield { id: "setup", status: "done" };
            } catch (error) {
              yield { id: "setup", status: "failed", error: getErrorMessage(error) };
              throw new SetupError(
                `Failed to install extensions: ${getErrorMessage(error)}`,
                "EXTENSION_INSTALL_FAILED"
              );
            }
          },
        },
      },

      // -------------------------------------------------------------------
      // open-workspace -> finalize: create .code-workspace file, return URL
      // -------------------------------------------------------------------
      [OPEN_WORKSPACE_OPERATION_ID]: {
        finalize: {
          handler: async (ctx): Promise<HookOutput<FinalizeHookResult>> => {
            let workspaceUrl: string;
            const ide = getIdeServer();

            try {
              const workspacePathObj = new Path(ctx.workspacePath);
              // No claudeProcessWrapper and no claudeCode.environmentVariables:
              // CodeHydra launches Claude itself, via the sidekick typing
              // `ch claude` into the agent terminal, and hands that terminal its
              // environment in memory. Both settings existed for the retired
              // panel mode — and writing the environment here put a
              // repository's values (and CodeHydra's token) in a file on disk.
              const agentSettings: Record<string, unknown> = {
                "claudeCode.useTerminal": true,
                "chat.agent.enabled": false,
              };
              const wsFilePath = await writeWorkspaceFile(workspacePathObj, agentSettings);
              workspaceUrl = ide.urlForWorkspace(getPort(), wsFilePath.toString());
            } catch (error) {
              logger
                .scoped({ path: ctx.workspacePath })
                .warn("Failed to ensure workspace file, using folder URL", {
                  error: getErrorMessage(error),
                });
              workspaceUrl = ide.urlForFolder(getPort(), ctx.workspacePath);
            }

            return { result: { workspaceUrl } };
          },
        },
      },

      // -------------------------------------------------------------------
      // delete-workspace -> delete: delete .code-workspace file
      // -------------------------------------------------------------------
      [DELETE_WORKSPACE_OPERATION_ID]: {
        delete: {
          handler: async (ctx): Promise<HookOutput<DeleteHookResult>> => {
            const { workspacePath: wsPath } = ctx;
            const { payload } = ctx.intent;

            try {
              const workspacePath = new Path(wsPath);
              const workspaceName = workspacePath.basename;
              const projectWorkspacesDir = workspacePath.dirname;
              await removeWorkspaceFile(workspaceName, projectWorkspacesDir);
              return { result: {} };
            } catch (error) {
              if (payload.force) {
                logger.warn("IdeServerModule: error in force mode (ignored)", {
                  error: getErrorMessage(error),
                });
                return { result: {} };
              }
              throw error;
            }
          },
        },
      },
    }),
  };

  return {
    module,
    nodePath: () => {
      const { ideServerDir } = resolveIdeServerPaths();
      return getIdeServer().nodeBinary(ideServerDir, deps.platform);
    },
    // Read at call time, like nodePath: the version only settles once config
    // has loaded.
    version: () => vscodiumVersionConfig.get(),
    pid: () => serverProcess?.pid ?? null,
    async ensureDownloaded(onProgress) {
      const result = await preflight();
      if (!result.success) {
        throw new IdeServerError(result.error.message);
      }
      if (result.needsDownload) {
        await downloadIdeServer(onProgress);
      }
    },
  };
}
