/**
 * OpenCode agent module provider implementation.
 *
 * Defines the OpenCode-specific AgentModuleSpec consumed by the generic
 * createAgentModuleProvider() core: provider construction (+ initial status
 * fetch) and TUI-attached tracking that survives provider recreation across
 * server restarts. All provider-tracking machinery lives in the core.
 */

import type { AgentModuleProvider } from "../agent-module-provider";
import type { WorkspaceRef } from "../../../intents/contract";
import type { Logger } from "../../../boundaries/platform/logging";
import type { OpenCodeServerManager } from "./server-manager";
import type { AgentBinaryResolver } from "../binary-resolver";
import { OpenCodeProvider } from "./provider";
import { countsToStatus } from "../status-utils";
import { createAgentModuleProvider } from "../module-provider";

// =============================================================================
// Dependency Interfaces
// =============================================================================

/**
 * Dependencies for the OpenCode module provider.
 */
export interface OpenCodeModuleProviderDeps {
  readonly serverManager: OpenCodeServerManager;
  /** Which `opencode` to run (system install or a download). */
  readonly binary: AgentBinaryResolver;
  readonly logger: Logger;
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create an OpenCode AgentModuleProvider that manages per-workspace server
 * lifecycle, provider instances, and status tracking.
 */
export function createOpenCodeModuleProvider(
  deps: OpenCodeModuleProviderDeps
): AgentModuleProvider {
  const { serverManager, binary, logger } = deps;

  /**
   * Track workspaces that have had TUI attached.
   * Persists across provider recreations (e.g., server restart) so we can
   * restore the attached state without waiting for a new MCP request.
   */
  const tuiAttachedWorkspaces = new Set<WorkspaceRef>();

  return createAgentModuleProvider<OpenCodeProvider>(
    {
      // --- Identity ---
      type: "opencode",
      configKey: "version.opencode",
      displayName: "OpenCode",
      icon: "terminal",
      serverName: "OpenCode",
      // No scripts of its own: the launcher is `ch opencode`, inside the ch.cjs
      // bundle that cli-module declares, and the sidekick types that directly.
      scripts: [],

      serverManager,

      // --- Binary ---
      binary,
      // The TUI (`ch opencode` → `opencode attach`) runs the same binary as the
      // server it attaches to.
      binaryEnv: (resolved) => ({ _CH_OPENCODE_BIN: resolved.path }),

      // --- Provider lifecycle ---
      createProvider: (workspaceRef) => {
        const workspacePath = serverManager.getWorkspacePath(workspaceRef);
        if (workspacePath === undefined) {
          throw new Error(`No OpenCode server is tracked for ${workspaceRef}`);
        }
        return new OpenCodeProvider(workspaceRef, workspacePath, logger, () =>
          serverManager.getWireInfo(workspaceRef)
        );
      },

      connectProvider: async (provider, port) => {
        await provider.connect(port);
        await provider.fetchStatus();
      },

      initialStatus: (provider) => countsToStatus(provider.getEffectiveCounts()),

      onProviderAdded: (workspaceRef, provider) => {
        if (tuiAttachedWorkspaces.has(workspaceRef)) {
          provider.markActive();
        }
      },

      // --- Workspace start ---
      // OpenCode applies a named agent and a model per message, so it takes
      // no launch options: the initial prompt, a message like any other,
      // carries them (see the agent module).
      startServer: async (workspaceRef, workspacePath, options, resolved) => {
        await serverManager.startServer(workspaceRef, workspacePath, {
          // The bash tool runs inside this server, so this is where the
          // workspace environment has to be for the agent's commands to see it.
          ...(options.env !== undefined && { env: options.env }),
          binary: resolved,
        });
      },

      // --- Terminal lifecycle + TUI tracking ---
      wireExtraCallbacks: (ctx) => {
        serverManager.setMarkActiveHandler((workspaceRef) => {
          tuiAttachedWorkspaces.add(workspaceRef);
          ctx.getProvider(workspaceRef)?.markActive();
        });
      },

      applyTerminalLifecycle: (workspaceRef, event, ctx) => {
        if (event === "open") {
          // Clears the loading screen (workspace-ready) and marks active (TUI attached),
          // mirroring the old WrapperStart bridge route.
          serverManager.triggerWrapperStart(workspaceRef);
        } else {
          tuiAttachedWorkspaces.delete(workspaceRef);
          ctx.getProvider(workspaceRef)?.detachTui();
        }
      },

      holdBusy: (workspaceRef, notify, ctx) => {
        ctx.getProvider(workspaceRef)?.holdBusy(notify);
      },

      noticeSeen: (workspaceRef, ctx) => {
        ctx.getProvider(workspaceRef)?.noticeSeen();
      },

      clearWorkspaceTracking: (workspaceRef) => {
        tuiAttachedWorkspaces.delete(workspaceRef);
      },

      onDispose: () => {
        tuiAttachedWorkspaces.clear();
      },
    },
    { logger, binaryName: "opencode" }
  );
}
