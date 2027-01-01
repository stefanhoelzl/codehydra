import { defineConfig } from "@playwright/test";
import { ROOT_DIR } from "./e2e/env";

// Children inherit this; env.ts already resolved it deterministically so every
// worker and project agrees on which root download-binaries seeded.
process.env._CHDEV_ROOT_DIR = ROOT_DIR;

const WARM_SPECS = "**/!(download-binaries).e2e.ts";

/**
 * The specs whose outcome depends on the agent: they run in every lane. All
 * others run in the `claude` lane only, the fastest one: what they test is the
 * same code whichever agent is behind it, and three runs of it took most of
 * the suite's time. Add a spec here when it exercises an agent provider.
 */
const AGENT_SPECS = "**/{agent-turn,open-project,startup-loading,workspace-lifecycle}.e2e.ts";

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./e2e/.output",
  // Deletes the root when the run ends (CH_E2E_KEEP_ROOT=1 keeps it).
  globalTeardown: "./e2e/global-teardown.ts",

  // A packaged app + IDE server + agent server is heavy, and prod pins
  // ide-server.port to a constant. Serial.
  workers: 1,
  fullyParallel: false,

  // Zero retries: a green run means it actually worked. Network downloads and
  // server boots are the flaky parts, and we would rather see them fail.
  retries: 0,

  timeout: 120_000,
  expect: { timeout: 15_000 },

  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],

  use: {
    trace: "retain-on-failure",
    video: "retain-on-failure",
    screenshot: "only-on-failure",
  },

  projects: [
    // Runs against an empty root: `--download-binaries`, then a first start.
    // Leaves the root warm.
    { name: "download-binaries", testMatch: "**/download-binaries.e2e.ts" },

    // The agent specs, once per lane; the rest under `claude` only. `--agent=` flips the agent on the warm root
    // without rewriting config.json; the OpenCode lanes additionally pin the
    // 2.x / 1.x binary download-binaries seeded (see launchApp's version pin).
    { name: "opencode", testMatch: AGENT_SPECS, dependencies: ["download-binaries"] },
    { name: "opencode-legacy", testMatch: AGENT_SPECS, dependencies: ["download-binaries"] },
    { name: "claude", testMatch: WARM_SPECS, dependencies: ["download-binaries"] },
  ],
});
