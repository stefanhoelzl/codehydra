/**
 * CliGlobalModule — the `cli.install-global` setting: `ch` in every shell.
 *
 * The setting applies at the next start, whichever way it was flipped — the
 * settings dialog's checkbox, `ch config set` — except for the first-run
 * question, which is answered before this module looks. Once startup is over it
 * compares the setting with what it last applied (`cli.global-applied` in
 * state.json):
 *
 * - They differ: the user changed it. Install or uninstall, with the macOS
 *   administrator prompt if needed, and say what happened. A failure turns the
 *   setting back, so it says what is true and the prompt does not come back
 *   every start.
 * - Both on: put back what is missing (the data folder moved, a file was
 *   deleted), without ever prompting.
 * - Both off: nothing to do, and nothing is run.
 *
 * Only an installed build with its normal data folder installs anything: a dev
 * build or a relocated root (`_CHDEV_ROOT_DIR`, e2e) would point every shell at
 * a throwaway instance.
 */

import type { IntentModule } from "../../intents/lib/module";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import { EVENT_APP_STARTED } from "../../intents/app-ready";
import { defineEvents } from "../../intents/declarations";
import type { Config } from "../../boundaries/platform/config";
import type { StateService } from "../../boundaries/platform/state-service";
import type { PersistedAccessor } from "../../boundaries/platform/store-definition";
import { storeBoolean } from "../../boundaries/platform/store-definition";
import type { Logger } from "../../boundaries/platform/logging-types";
import {
  INTENT_SHOW_NOTIFICATION,
  type ShowNotificationIntent,
} from "../../intents/show-notification";
import type { NotificationConfig } from "../../shared/notification-types";
import { getErrorMessage } from "../../shared/error-utils";
import type { GlobalCliInstaller } from "./installer";

export const INSTALL_GLOBAL_KEY = "cli.install-global";
export const GLOBAL_APPLIED_KEY = "cli.global-applied";

export interface CliGlobalModuleDeps {
  readonly config: Pick<Config, "register">;
  readonly state: Pick<StateService, "register">;
  readonly installer: Pick<GlobalCliInstaller, "install" | "uninstall">;
  /** False for a dev build or a relocated data root: nothing is installed. */
  readonly allowed: boolean;
  readonly dispatcher: Pick<Dispatcher, "dispatch">;
  readonly logger: Logger;
}

export interface CliGlobalModuleHandle {
  readonly module: IntentModule;
  /** The setting, for the first-run question to answer. */
  readonly installGlobal: PersistedAccessor<boolean>;
}

export function createCliGlobalModule(deps: CliGlobalModuleDeps): CliGlobalModuleHandle {
  const { logger } = deps;

  const installGlobal = deps.config.register(INSTALL_GLOBAL_KEY, {
    default: false,
    description: "Make the ch command available in every shell, not only in CodeHydra's terminals",
    ...storeBoolean(),
  });

  const applied = deps.state.register(GLOBAL_APPLIED_KEY, {
    default: false,
    description: "The cli.install-global value last applied",
    ...storeBoolean(),
  });

  function notify(config: NotificationConfig): void {
    void deps.dispatcher
      .dispatch<ShowNotificationIntent>({ type: INTENT_SHOW_NOTIFICATION, payload: { config } })
      .catch((error: unknown) => {
        logger.debug("Notification failed", { error: getErrorMessage(error) });
      });
  }

  /** Apply a setting the user changed; a failure turns it back. */
  async function apply(enabled: boolean): Promise<void> {
    try {
      if (enabled) {
        const result = await deps.installer.install({ interactive: true });
        logger.info("Installed global ch", { location: result.location });
        notify({
          title: "ch is available globally",
          message:
            result.hint ??
            `Installed at ${result.location}. Shells started from now on find the ch command.`,
          type: result.hint === undefined ? "info" : "warning",
        });
      } else {
        await deps.installer.uninstall({ interactive: true });
        logger.info("Uninstalled global ch");
        notify({ title: "ch was removed from your shells", type: "info" });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn("Global ch change failed", { enabled, error: message });
      notify({
        title: enabled ? "Could not install ch globally" : "Could not remove the global ch",
        message: `${message} The setting was turned back ${enabled ? "off" : "on"}.`,
        type: "error",
      });
      await installGlobal.set(!enabled);
      return;
    }
    await applied.set(enabled);
  }

  /** Put back what is missing of an install that was applied before. */
  async function repair(): Promise<void> {
    try {
      const result = await deps.installer.install({ interactive: false });
      logger.debug("Global ch is in place", { location: result.location });
    } catch (error) {
      // The setting stays on (a repair is retried every start), so it would
      // claim an install that is not there: say so.
      const message = getErrorMessage(error);
      logger.warn("Global ch could not be repaired", { error: message });
      notify({
        title: "The global ch command is missing",
        message:
          `It could not be put back at startup: ${message} ` +
          "To repair it, turn cli › install-global off, restart, then turn it on and restart.",
        type: "warning",
      });
    }
  }

  return {
    installGlobal,
    module: {
      name: "cli-global",
      events: defineEvents({
        // Once startup is over: a prompt appears over a finished window, and a
        // PowerShell run on Windows does not hold up startup.
        [EVENT_APP_STARTED]: {
          handler: async (): Promise<void> => {
            const enabled = installGlobal.get();
            if (!deps.allowed) {
              if (enabled) logger.info("Global ch is not installed by this build");
              return;
            }
            try {
              if (enabled !== applied.get()) await apply(enabled);
              else if (enabled) await repair();
            } catch (error) {
              logger.warn("Could not record the global ch change", {
                error: getErrorMessage(error),
              });
            }
          },
        },
      }),
    },
  };
}
