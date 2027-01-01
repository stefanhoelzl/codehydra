import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { svelteTesting } from "@testing-library/svelte/vite";
import { resolve } from "path";
import { stripTestEnv } from "./src/test/env-allowlist.ts";

// Before any worker is forked, so every test sees the same environment.
stripTestEnv(process.env);

export default defineConfig({
  plugins: [svelte()],
  test: {
    globals: true,
    // Test files in a worker share one module registry, so each module is
    // evaluated once. A per-file `vi.mock(id, factory)` builds a fresh mock the
    // already-cached consumer never sees, so mocked modules are shared fakes
    // under `__mocks__/` that every file mocks with a bare `vi.mock(id)`.
    // `pnpm test:canary` forces one registry per project to catch regressions.
    isolate: false,
    restoreMocks: true,
    clearMocks: true,
    // Required by the shared `__mocks__` fakes: without it a `.mockReturnValue()`
    // set by one test file survives into the next, because the fake is a single
    // instance shared across every file in the worker.
    mockReset: true,
    // On CI, also a JSON report (uploaded as an artifact): per-file and per-test
    // durations, which the dot reporter never prints.
    reporters: process.env.CI
      ? ["dot", ["json", { outputFile: "test-results/vitest.json" }]]
      : ["dot"],

    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      include: ["src/renderer/**/*.ts", "src/renderer/**/*.svelte"],
      exclude: ["**/*.test.ts", "**/test-*.ts"],
      thresholds: {
        lines: 80,
        branches: 80,
        functions: 80,
        statements: 80,
      },
    },
    // Split test environments using projects configuration (vitest 4.x)
    projects: [
      {
        // Renderer tests: happy-dom environment with vscode-elements setup
        // Note: setup-matchers.ts excluded - it imports Node.js-only code (filesystem.state-mock)
        extends: true,
        // Renderer only: it puts the `browser` resolve condition first, which in
        // the node projects resolves `ws` to its server-less browser stub.
        plugins: [svelteTesting()],
        test: {
          name: "renderer",
          environment: "happy-dom",
          include: ["src/renderer/**/*.{test,spec}.{js,ts}"],
          setupFiles: ["./src/test/setup.ts", "./src/test/setup-renderer.ts"],
          // Testing Library's own cleanup hooks register in a worker's first
          // test file only; setup-renderer.ts registers them for every file.
          env: { STL_SKIP_AUTO_CLEANUP: "true" },
        },
      },
      {
        // Node tests: main process and services (excludes boundary tests)
        extends: true,
        test: {
          name: "node",
          environment: "node",
          // Everything under src/ that the renderer and boundary projects
          // don't claim. Enumerating directories here silently drops tests
          // whenever the tree is reorganized.
          include: ["src/**/*.{test,spec}.{js,ts}"],
          exclude: ["**/*.boundary.test.{js,ts}", "src/renderer/**"],
          setupFiles: ["./src/test/setup.ts", "./src/test/setup-matchers.ts"],
          // Use forks pool for better ESM/CJS interop with native modules like ws/socket.io
          pool: "forks",
        },
      },
      {
        // Boundary tests: test layer implementations against real external systems
        extends: true,
        test: {
          name: "boundary",
          environment: "node",
          include: ["src/**/*.boundary.test.{js,ts}"],
          setupFiles: ["./src/test/setup.ts", "./src/test/setup-matchers.ts"],
          // Compiles the fake claude binary once per run; on Windows the pkg
          // download/compile is too slow for a 10s test hook (see the file).
          globalSetup: ["./src/test/global-setup-boundary.ts"],
          pool: "forks",
        },
      },
      {
        // Extension tests: VS Code extensions (mocked vscode module)
        extends: true,
        test: {
          name: "extensions",
          environment: "node",
          include: ["extensions/**/*.{test,spec}.{js,ts}"],
          exclude: [
            "extensions/**/e2e/**",
            "extensions/**/*.e2e.{test,spec}.{js,ts}",
            "extensions/**/example.spec.ts",
          ],
          setupFiles: ["./src/test/setup.ts", "./src/test/setup-matchers.ts"],
          pool: "forks",
        },
      },
    ],
  },
  resolve: {
    alias: {
      $lib: resolve("./src/renderer/lib"),
      "@shared": resolve("./src/shared"),
    },
  },
});
