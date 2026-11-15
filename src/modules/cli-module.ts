/**
 * CliModule — everything the `ch` binary needs in order to find and talk to this
 * CodeHydra instance.
 *
 * Four jobs, none of which belongs anywhere else:
 *
 * 1. Declare the CLI's scripts, so script-module keeps them in the bin directory
 *    alongside `code` and the agent wrappers.
 * 2. Generate the shared secret that separates a deliberate caller from any
 *    local process that guessed the API server port.
 * 3. Publish the port and that secret in `session.json`, which is how `ch` finds
 *    its instance — it resolves its own path to the data directory and reads
 *    them there, needing no environment variables at all.
 * 4. Publish what autostart needs: in `launch.json` what starts this instance
 *    (kept after shutdown — that is when `ch` needs it), and in `ready.json`
 *    that startup is over, so a `ch` that started the app waits until the
 *    caller's workspace is there to be found.
 *
 * `ch` is agent-agnostic, so hanging it off an agent provider would be wrong,
 * and ide-server-module owns the bin directory but has nothing to do with the
 * wire.
 */

import { randomBytes } from "node:crypto";

import type { IntentModule } from "../intents/lib/module";
import type { HookOutput } from "../intents/lib/operation";
import { ANY_VALUE } from "../intents/lib/operation";
import { APP_START_OPERATION_ID } from "../intents/app-start";
import { APP_SHUTDOWN_OPERATION_ID } from "../intents/app-shutdown";
import { EVENT_APP_STARTED } from "../intents/app-ready";
import type { ConfigureResult, RequiredScript } from "../intents/app-start";
import type { StateService } from "../boundaries/platform/state-service";
import type { FileSystemBoundary } from "../boundaries/platform/filesystem";
import { storeNumber, storeString } from "../boundaries/platform/store-definition";
import type { Logger } from "../boundaries/platform/logging-types";
import { FileSystemError } from "../shared/errors/service-errors";
import { getErrorMessage } from "../shared/error-utils";
import { defineEvents, defineHooks } from "../intents/declarations";
import { Path } from "../utils/path/path";
import type { LaunchInfo, ReadyFile, SessionFile } from "../cli/discovery";

/**
 * Capability announcing that the CLI's port and token have been published.
 *
 * Anything that needs the token — notably the agent modules, which bake it into
 * the MCP config they write — must order itself after this. Requiring only
 * `apiPort` is not enough: both would then be satisfied at the same moment,
 * so an agent could read a token that had not been minted yet and write an MCP
 * config with an empty command and no credentials, leaving that agent with no
 * CodeHydra tools at all.
 */
export const CLI_CONNECTION_CAPABILITY = "cliConnection";

/**
 * Scripts the CLI ships.
 *
 * The two wrappers are templates: the bundled interpreter's path is baked into
 * them at sync time so `ch` runs from a shell that inherited none of CodeHydra's
 * environment. `ch.cjs` is the bundle both of them invoke.
 */
export const CLI_SCRIPTS = [
  { name: "ch", template: true },
  { name: "ch.cmd", template: true },
  "ch.cjs",
] as const;

/**
 * The file that starts this packaged app again.
 *
 * An AppImage's own executable lives in a mount (`APPDIR`) that is gone once it
 * exits, so there it is the AppImage file. Both variables are inherited by
 * everything an AppImage starts, so they only count when this executable is
 * inside that mount — otherwise they name some other app.
 */
export function launchExecutable(
  execPath: string,
  env: { readonly APPIMAGE?: string | undefined; readonly APPDIR?: string | undefined }
): string {
  if (!env.APPIMAGE || !env.APPDIR) return execPath;
  return new Path(execPath).isChildOf(new Path(env.APPDIR)) ? env.APPIMAGE : execPath;
}

export interface CliModuleDeps {
  readonly stateService: StateService;
  readonly fileSystem: FileSystemBoundary;
  /** `<dataRoot>/session.json` (`SESSION_FILE`), where `ch` looks for this instance. */
  readonly sessionPath: Path;
  /** `<dataRoot>/ready.json` (`READY_FILE`), there once startup is over. */
  readonly readyPath: Path;
  /** `<dataRoot>/launch.json` (`LAUNCH_FILE`), what `ch` starts when nothing is running. */
  readonly launchPath: Path;
  /** How to start this instance; its executable is null when `ch` must not (unpackaged). */
  readonly launch: LaunchInfo;
  /** This app's process id, recorded so `ch` can tell a crashed launch's file from a live one. */
  readonly pid: number;
  readonly logger: Logger;
}

export interface CliModuleHandle {
  readonly module: IntentModule;
  /**
   * The token CLI clients must present, or null before app:start has run.
   *
   * Read lazily by the API server, which is constructed before this module
   * has generated anything. Null refuses every CLI connection, which is the
   * right posture while no token exists.
   */
  token(): string | null;
}

export function createCliModule(deps: CliModuleDeps): CliModuleHandle {
  const { stateService, fileSystem, sessionPath, readyPath, launchPath, launch, pid, logger } =
    deps;

  // Where the connection lived before session.json. Still registered, read-only,
  // only so a state.json written by an earlier release can be stripped of them.
  const legacyPort = stateService.register("api.port", {
    default: 0,
    deprecated: true,
    description: "Port the API server bound, from before it moved to session.json",
    ...storeNumber({ min: 0 }),
  });
  const legacyToken = stateService.register("api.token", {
    default: null,
    deprecated: true,
    description: "Shared secret for the ch CLI, from before it moved to session.json",
    redact: true,
    ...storeString({ nullable: true }),
  });

  let token: string | null = null;

  /**
   * Publish a file in one write: beside it, then renamed over it, so a reader
   * sees no file or a whole one — never a port without its token.
   */
  async function publish(path: Path, content: SessionFile | ReadyFile | LaunchInfo): Promise<void> {
    const tempPath = new Path(path.dirname, `${path.basename}.tmp`);
    await fileSystem.writeFile(tempPath, JSON.stringify(content, null, 2));
    await fileSystem.rename(tempPath, path);
  }

  /** Withdraw a published file; nothing to withdraw is not a failure. */
  async function withdraw(path: Path): Promise<void> {
    try {
      await fileSystem.unlink(path);
    } catch (error) {
      if (error instanceof FileSystemError && error.fsCode === "ENOENT") return;
      throw error;
    }
  }

  /**
   * Publish what starts this instance: checked every start, so an update or a
   * move is picked up, but written only when it changed, so that usually
   * nothing is renamed over a file a `ch` may be reading.
   */
  async function publishLaunch(): Promise<void> {
    let current: string | null = null;
    try {
      current = await fileSystem.readFile(launchPath);
    } catch (error) {
      if (!(error instanceof FileSystemError && error.fsCode === "ENOENT")) throw error;
    }
    if (current !== JSON.stringify(launch, null, 2)) await publish(launchPath, launch);
  }

  return {
    token: () => token,
    module: {
      name: "cli",
      hooks: defineHooks({
        [APP_START_OPERATION_ID]: {
          "before-ready": {
            handler: async (): Promise<HookOutput<ConfigureResult>> => {
              return { result: { scripts: [...CLI_SCRIPTS] as RequiredScript[] } };
            },
          },

          migrations: {
            handler: async (): Promise<void> => {
              // Each reset rewrites state.json, so only when there is
              // something to strip — not on every start. Best-effort: a
              // failed migration aborts startup, and leftover keys are inert.
              try {
                if (legacyPort.get() !== 0) await legacyPort.reset();
                if (legacyToken.get() !== null) await legacyToken.reset();
              } catch (error) {
                logger.warn("Could not remove the old CLI connection keys from state.json", {
                  error: getErrorMessage(error),
                });
              }
            },
          },

          start: {
            // The port is only known once the API server has bound one.
            requires: { apiPort: ANY_VALUE },
            handler: async (ctx): Promise<HookOutput<void>> => {
              // Capabilities arrive on ctx.capabilities, not on the context
              // itself — the API server provides this one from its own start
              // hook, and `requires` above is what orders us after it.
              const apiPort = (ctx.capabilities?.apiPort as number | null | undefined) ?? null;

              // Before the session: a reader that sees this launch's session
              // must not still see the ready file of one that crashed.
              try {
                await withdraw(readyPath);
                await publishLaunch();
              } catch (error) {
                logger.warn("Could not publish CLI launch details", {
                  error: getErrorMessage(error),
                });
              }

              if (apiPort === null) {
                // The API server failed to start. Removing a file a crashed
                // launch left behind is what stops `ch` from attempting a
                // stale port and reporting a confusing connection error
                // instead of "not running".
                try {
                  await withdraw(sessionPath);
                } catch (error) {
                  logger.warn("Could not remove a stale session file", {
                    error: getErrorMessage(error),
                  });
                }
                logger.warn("API server did not start; the ch CLI will report it as offline");
                return { provides: { [CLI_CONNECTION_CAPABILITY]: true } };
              }

              // A fresh secret every launch: a token that outlived its process
              // would authorize a connection to whatever bound the port next.
              token = randomBytes(32).toString("hex");

              try {
                // After a clean shutdown there is no file to rename over, so no
                // reader can be holding it open.
                await publish(sessionPath, { port: apiPort, token, pid });
                logger.debug("Published CLI connection details", { port: apiPort });
              } catch (error) {
                // Not fatal: the app runs fine, only `ch` cannot find it.
                logger.warn("Could not publish CLI connection details", {
                  error: getErrorMessage(error),
                });
              }

              return { provides: { [CLI_CONNECTION_CAPABILITY]: true } };
            },
          },
        },

        [APP_SHUTDOWN_OPERATION_ID]: {
          stop: {
            handler: async (): Promise<void> => {
              // Withdraw the published details on the way out. A port outlives
              // the process that bound it, so leaving them behind would have
              // `ch` present this instance's token to whatever binds that port
              // next — and would make it report a connection error rather than
              // the truth, which is that CodeHydra is not running.
              // Best-effort, like every other stop handler: the dispatcher logs a
              // failure, and `ch` still checks the recorded pid.
              token = null;
              await withdraw(sessionPath);
              await withdraw(readyPath);
            },
          },
        },
      }),
      events: defineEvents({
        [EVENT_APP_STARTED]: {
          handler: async (): Promise<void> => {
            // Every saved project is open, so a `ch` waiting on a start it
            // caused finds the caller's workspace. No token: there is no API
            // server, or the app is already shutting down.
            if (token === null) return;
            try {
              await publish(readyPath, { pid });
            } catch (error) {
              logger.warn("Could not publish CLI readiness", { error: getErrorMessage(error) });
            }
          },
        },
      }),
    },
  };
}
