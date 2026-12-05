// @vitest-environment node
/**
 * Focused tests for wrapper pure functions.
 * Tests buildLaunchArgs function.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildLaunchArgs,
  buildPermissionArgs,
  consumeNoSessionMarker,
  type LaunchConfig,
} from "./wrapper";

describe("buildPermissionArgs", () => {
  it("returns only --allow-dangerously-skip-permissions for the default (no mode)", () => {
    expect(buildPermissionArgs()).toEqual(["--allow-dangerously-skip-permissions"]);
  });

  it("treats an empty mode as the default", () => {
    expect(buildPermissionArgs("")).toEqual(["--allow-dangerously-skip-permissions"]);
  });

  it("adds --permission-mode for plan", () => {
    expect(buildPermissionArgs("plan")).toEqual([
      "--allow-dangerously-skip-permissions",
      "--permission-mode",
      "plan",
    ]);
  });

  it("adds --permission-mode for any detected mode", () => {
    expect(buildPermissionArgs("bypassPermissions")).toEqual([
      "--allow-dangerously-skip-permissions",
      "--permission-mode",
      "bypassPermissions",
    ]);
  });
});

describe("buildLaunchArgs", () => {
  it("returns nothing for an empty config", () => {
    expect(buildLaunchArgs({})).toEqual([]);
  });

  it("with model adds --model flag", () => {
    const config: LaunchConfig = { model: "claude-sonnet" };
    expect(buildLaunchArgs(config)).toEqual(["--model", "claude-sonnet"]);
  });

  it("with agentName adds --agent flag", () => {
    const config: LaunchConfig = { agentName: "coder" };
    expect(buildLaunchArgs(config)).toEqual(["--agent", "coder"]);
  });

  it("with all options adds all flags", () => {
    const config: LaunchConfig = { model: "claude-opus", agentName: "architect" };
    expect(buildLaunchArgs(config)).toEqual(["--model", "claude-opus", "--agent", "architect"]);
  });

  it("omits an empty agent name", () => {
    expect(buildLaunchArgs({ agentName: "" })).toEqual([]);
  });
});

describe("consumeNoSessionMarker", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ch-wrapper-test-"));
    delete process.env._CH_CLAUDE_NO_SESSION_MARKER_PATH;
  });

  afterEach(() => {
    delete process.env._CH_CLAUDE_NO_SESSION_MARKER_PATH;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns false when env var is not set", () => {
    expect(consumeNoSessionMarker()).toBe(false);
  });

  it("returns true and deletes marker when file exists", () => {
    const markerPath = join(tempDir, "no-session-marker");
    writeFileSync(markerPath, "");
    process.env._CH_CLAUDE_NO_SESSION_MARKER_PATH = markerPath;

    expect(consumeNoSessionMarker()).toBe(true);
    expect(existsSync(markerPath)).toBe(false);
  });

  it("returns false when env var is set but file does not exist", () => {
    process.env._CH_CLAUDE_NO_SESSION_MARKER_PATH = join(tempDir, "nonexistent");
    expect(consumeNoSessionMarker()).toBe(false);
  });
});
