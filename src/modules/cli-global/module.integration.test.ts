// @vitest-environment node
/**
 * Integration tests for the cli.install-global setting: a change is applied
 * once at the next start, a failure turns it back and says why, and an enabled
 * setting is repaired quietly at every start.
 */

import { describe, it, expect } from "vitest";
import { createMockConfig } from "../../boundaries/platform/config.test-utils";
import { createMockState } from "../../boundaries/platform/state.test-utils";
import { SILENT_LOGGER } from "../../boundaries/platform/logging.test-utils";
import { EVENT_APP_STARTED } from "../../intents/app-ready";
import type { NotificationConfig } from "../../shared/notification-types";
import { createCliGlobalModule, GLOBAL_APPLIED_KEY, INSTALL_GLOBAL_KEY } from "./module";
import type { InstallOptions, InstallResult } from "./installer";

interface SetupOptions {
  enabled?: boolean;
  /** The value applied by an earlier start. */
  applied?: boolean;
  allowed?: boolean;
  fail?: boolean;
}

function setup(options: SetupOptions = {}) {
  const calls: Array<{ action: "install" | "uninstall"; interactive: boolean }> = [];
  const notifications: NotificationConfig[] = [];
  const state = createMockState({ values: { [GLOBAL_APPLIED_KEY]: options.applied ?? false } });
  const handle = createCliGlobalModule({
    config: createMockConfig({ defaults: { [INSTALL_GLOBAL_KEY]: options.enabled ?? false } }),
    state,
    installer: {
      install: async ({ interactive }: InstallOptions): Promise<InstallResult> => {
        calls.push({ action: "install", interactive });
        if (options.fail) throw new Error("no way");
        return { location: "/home/me/.local/bin/ch" };
      },
      uninstall: async ({ interactive }: InstallOptions): Promise<void> => {
        calls.push({ action: "uninstall", interactive });
        if (options.fail) throw new Error("no way");
      },
    },
    allowed: options.allowed ?? true,
    dispatcher: {
      dispatch: ((intent: { payload: { config: NotificationConfig } }) => {
        notifications.push(intent.payload.config);
        return Promise.resolve({ id: "n" });
      }) as never,
    },
    logger: SILENT_LOGGER,
  });
  return {
    handle,
    calls,
    notifications,
    /** The app announces that startup is over. */
    started: () =>
      handle.module.events![EVENT_APP_STARTED]!.handler({ type: EVENT_APP_STARTED, payload: {} }),
  };
}

describe("CliGlobalModule", () => {
  it("does nothing while running when the setting changes", async () => {
    const { handle, calls } = setup();
    await handle.installGlobal.set(true);

    expect(calls).toEqual([]);
  });

  it("installs at the start after the setting was turned on", async () => {
    const { calls, notifications, started } = setup({ enabled: true });

    await started();

    expect(calls).toEqual([{ action: "install", interactive: true }]);
    expect(notifications[0]?.type).toBe("info");
  });

  it("uninstalls at the start after the setting was turned off", async () => {
    const { calls, started } = setup({ enabled: false, applied: true });

    await started();

    expect(calls).toEqual([{ action: "uninstall", interactive: true }]);
  });

  it("repairs at later starts, without prompting or notifying", async () => {
    const { calls, notifications, started } = setup({ enabled: true });
    await started();
    notifications.length = 0;

    await started();

    expect(calls[1]).toEqual({ action: "install", interactive: false });
    expect(notifications).toEqual([]);
  });

  it("turns the setting back and says why when the install fails, and does not retry", async () => {
    const { handle, calls, notifications, started } = setup({ enabled: true, fail: true });

    await started();
    await started();

    expect(handle.installGlobal.get()).toBe(false);
    expect(calls).toEqual([{ action: "install", interactive: true }]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.type).toBe("error");
    expect(notifications[0]?.message).toContain("no way");
  });

  it("asks again when the user turns the setting on after a failure", async () => {
    const { handle, calls, started } = setup({ enabled: true, fail: true });
    await started();

    await handle.installGlobal.set(true);
    await started();

    expect(calls[1]).toEqual({ action: "install", interactive: true });
  });

  it("turns the setting back on when the uninstall fails", async () => {
    const { handle, started } = setup({ enabled: false, applied: true, fail: true });

    await started();

    expect(handle.installGlobal.get()).toBe(true);
  });

  it("says so when a repair fails, and keeps the setting on", async () => {
    const { handle, notifications, started } = setup({ enabled: true, applied: true, fail: true });

    await started();

    expect(handle.installGlobal.get()).toBe(true);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ type: "warning" });
    expect(notifications[0]?.message).toContain("no way");
  });

  it("installs nothing for a build that must not", async () => {
    const { calls, started } = setup({ enabled: true, allowed: false });

    await started();

    expect(calls).toEqual([]);
  });

  it("uninstalls nothing for a build that must not", async () => {
    const { calls, started } = setup({ enabled: false, applied: true, allowed: false });

    await started();

    expect(calls).toEqual([]);
  });

  it("runs nothing when the setting is off and was off", async () => {
    const { calls, started } = setup();

    await started();

    expect(calls).toEqual([]);
  });
});
