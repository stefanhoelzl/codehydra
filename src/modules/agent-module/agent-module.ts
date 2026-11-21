/**
 * Generic agent module factory - Creates an IntentModule from an AgentModuleProvider.
 *
 * This is a thin adapter: every hook handler delegates to the provider.
 * Replaces both claude-agent-module.ts and opencode-agent-module.ts with a single
 * implementation parameterized by the AgentModuleProvider interface.
 *
 * Closure state:
 * - capAgentType: AgentType | undefined - capability for open-workspace
 * - statusChangeCleanup: (() => void) | null - cleanup for onStatusChange subscription
 * - titleChangeCleanup: (() => void) | null - cleanup for onTitleChange subscription
 */

import type { IntentModule } from "../../intents/lib/module";
import { ANY_VALUE, type HookOutput } from "../../intents/lib/operation";
import type { Logger } from "../../boundaries/platform/logging-types";
import type { ProcessRunner } from "../../boundaries/platform/process";
import type { BinaryType } from "../../utils/binary-resolution/types";
import type { AgentType, WorkspaceRef } from "../../intents/contract";
import { Path } from "../../utils/path/path";
import { streamDownloadProgress } from "../../utils/binary-download/setup-progress";
import type { PersistedAccessor } from "../../boundaries/platform/store-definition";
import type { ConfigAgentType } from "../../boundaries/platform/config";

import type { Dispatcher } from "../../intents/lib/dispatcher";
import type {
  CheckDepsResult,
  ConfigureResult,
  RegisterAgentResult,
} from "../../intents/app-start";
import type { SetupProgressPayload } from "../../intents/setup";
import type { SetupHookResult, ShowHookResult } from "../../intents/open-workspace";
import type { ShutdownHookResult } from "../../intents/delete-workspace";
import type { HibernateShutdownHookResult } from "../../intents/hibernate-workspace";
import { HIBERNATE_WORKSPACE_OPERATION_ID } from "../../intents/hibernate-workspace";
import type { GetStatusHookResult } from "../../intents/get-workspace-status";
import type { GetAgentSessionHookResult } from "../../intents/get-agent-session";
import type { RestartAgentHookResult } from "../../intents/restart-agent";
import {
  INTENT_SEND_AGENT_MESSAGE,
  SEND_AGENT_MESSAGE_OPERATION_ID,
  type SendAgentMessageIntent,
  type SendHookResult,
} from "../../intents/send-agent-message";
import type { UpdateAgentStatusIntent } from "../../intents/update-agent-status";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import { APP_SHUTDOWN_OPERATION_ID } from "../../intents/app-shutdown";
import { APP_READY_OPERATION_ID, type AvailableAgentsResult } from "../../intents/app-ready";
import {
  GET_LAUNCH_OPTIONS_OPERATION_ID,
  type LaunchOptionsHookResult,
} from "../../intents/agent-launch-options";
import { SETUP_OPERATION_ID } from "../../intents/setup";
import { EVENT_WORKSPACE_CREATED, OPEN_WORKSPACE_OPERATION_ID } from "../../intents/open-workspace";
import {
  CAPABILITY_AGENT_STOPPED,
  DELETE_WORKSPACE_OPERATION_ID,
} from "../../intents/delete-workspace";
import { GET_WORKSPACE_STATUS_OPERATION_ID } from "../../intents/get-workspace-status";
import { GET_AGENT_SESSION_OPERATION_ID } from "../../intents/get-agent-session";
import { RESTART_AGENT_OPERATION_ID } from "../../intents/restart-agent";
import { AGENT_LIFECYCLE_OPERATION_ID } from "../../intents/agent-lifecycle";
import { AGENT_HOLD_BUSY_OPERATION_ID } from "../../intents/agent-hold-busy";
import { AGENT_NOTICE_SEEN_OPERATION_ID } from "../../intents/agent-notice-seen";
import { VSCODE_MODAL_CHANGED_OPERATION_ID } from "../../intents/vscode-modal-changed";
import { INTENT_UPDATE_AGENT_STATUS } from "../../intents/update-agent-status";
import { SetupError, getErrorMessage } from "../../shared/errors/service-errors";
import type { AgentSpec, PromptModel } from "../../shared/api/types";
import { agentSpecSchema } from "../../intents/contract";
import { INTENT_SET_METADATA, type SetMetadataIntent } from "../../intents/set-metadata";
import { AGENT_TITLE_METADATA_KEY } from "../../shared/api/types";
import { AgentUnreachableError, type AgentPromptConfig, type McpConfig } from "./types";
import { CLI_CONNECTION_CAPABILITY } from "../cli-module";
import { MODAL_RECORDED_CAPABILITY } from "../terminal-focus-module";
import type { AgentModuleProvider } from "./agent-module-provider";
import { defineEvents, defineHooks } from "../../intents/declarations";

// =============================================================================
// Dependency Interfaces
// =============================================================================

/**
 * Dependencies for the generic agent module factory.
 */
export interface AgentModuleDeps {
  readonly dispatcher: Dispatcher;
  readonly logger: Logger;
  /** Accessor for the user's agent selection (registered in the composition root). */
  readonly agentConfig: PersistedAccessor<ConfigAgentType>;
  /**
   * How agents should launch CodeHydra's MCP server, or null when they cannot.
   *
   * Resolved by the composition root, which is the only place that knows all
   * four pieces — the interpreter, the CLI bundle, the API server port and the
   * token. Read at app:start rather than injected as a value because the port
   * and token only exist once the API server has bound.
   */
  readonly resolveMcpConfig: () => McpConfig | null;
  /** Stops the agent a newer agent terminal replaced (see `stopReplacedAgent`). */
  readonly processRunner: Pick<ProcessRunner, "listProcesses" | "kill">;
}

/** How long a replaced agent gets to exit on SIGTERM, then on SIGKILL (ms). */
const REPLACED_AGENT_TERM_TIMEOUT_MS = 2000;
const REPLACED_AGENT_KILL_TIMEOUT_MS = 1000;
/**
 * When to try again to stop a replaced agent whose stop could not be confirmed
 * (no process snapshot, or it survived the kill), in ms after the previous
 * try; the last delay repeats. A resume from a long sleep starves the process
 * scan for a while, so the first retries back off quickly; about an hour of
 * tries in all.
 */
const REPLACED_AGENT_RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000] as const;
const REPLACED_AGENT_MAX_RETRIES = 15;

/** A workspace's agent terminal, as its "pid" lifecycle event reported it. */
interface AgentTerminalRecord {
  /** Its shell's pid: the root of the agent's process tree. */
  readonly pid: number;
  /** When the pid arrived — the shell had started by then. */
  readonly reportedAt: number;
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Project the payload's AgentSpec onto the launch config for the resolved
 * provider. The "default" arm yields prompt-only; a matching typed arm yields
 * its full config. Returns undefined when there's nothing to apply (no spec,
 * or an empty arm) so providers skip prompt/marker work.
 */
function agentPromptConfigFor(
  spec: AgentSpec | undefined,
  providerType: AgentType
): AgentPromptConfig | undefined {
  if (spec === undefined) return undefined;
  if (spec.type === "default") {
    return spec.prompt !== undefined ? { prompt: spec.prompt } : undefined;
  }
  // Capability gating routes this hook only to the matching provider; guard anyway.
  if (spec.type !== providerType) return undefined;
  const config: AgentPromptConfig = {
    ...(spec.prompt !== undefined && { prompt: spec.prompt }),
    ...(spec.model !== undefined && { model: spec.model }),
    ...("permissionMode" in spec &&
      spec.permissionMode !== undefined && { permissionMode: spec.permissionMode }),
    ...(spec.agentName !== undefined && { agentName: spec.agentName }),
  };
  return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Metadata key holding a new workspace's AgentSpec (JSON) until its agent has
 * taken the prompt over. The prompt is otherwise handed to the agent in memory,
 * so a restart before the agent starts would lose it; the reopen that follows
 * reads it back from here. Internal: not rendered, not documented.
 */
const PENDING_PROMPT_METADATA_KEY = "agent.pending-prompt";

/**
 * A prompt for an agent that is already running, as the message that delivers
 * it: the showing open's prompt for a hidden workspace (see the "show" hook),
 * whose agent started before anyone asked it anything.
 */
interface InitialPrompt {
  readonly text: string;
  readonly model?: PromptModel;
  readonly agentName?: string;
}

/** The spec's prompt for the provider, with what an agent applies per message (OpenCode). */
function initialPromptFor(
  spec: AgentSpec | undefined,
  providerType: AgentType
): InitialPrompt | undefined {
  if (spec?.prompt === undefined) return undefined;
  if (spec.type === "default") return { text: spec.prompt };
  if (spec.type !== providerType) return undefined;
  return {
    text: spec.prompt,
    ...(spec.model !== undefined && { model: spec.model }),
    ...(spec.agentName !== undefined && { agentName: spec.agentName }),
  };
}

/**
 * How many times a shown workspace's prompt is offered to an agent that does
 * not take it. Each try waits up to AGENT_READY_TIMEOUT_MS for the agent (a
 * Claude blocked on its folder-trust dialog takes as long as the user does).
 * Past the last one the prompt stays pending, and the next open sends it.
 */
const INITIAL_PROMPT_ATTEMPTS = 5;

/**
 * Metadata key holding the permission mode a workspace's agent last ran in, so
 * a reopened workspace (wake, app restart) starts its agent in it again rather
 * than in the default. Internal: not rendered, not documented as a key.
 */
const PERMISSION_MODE_METADATA_KEY = "agent.permission-mode";

/** The AgentSpec a reopened workspace still owes its agent, if any. */
function pendingAgentSpec(metadata: Readonly<Record<string, string>>): AgentSpec | undefined {
  const value = metadata[PENDING_PROMPT_METADATA_KEY];
  if (value === undefined) return undefined;
  try {
    const parsed = agentSpecSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create a generic agent module that manages agent lifecycle by delegating
 * to the provided AgentModuleProvider.
 */
export function createAgentModule(
  provider: AgentModuleProvider,
  deps: AgentModuleDeps
): IntentModule {
  const { logger } = deps;

  // =========================================================================
  // Internal closure state
  // =========================================================================

  /** MCP port captured during app:start; consumed on lazy initialize. */
  let capturedMcpConfig: McpConfig | null = null;

  /** Whether the provider has been initialized (lazy on first workspace:open). */
  let initialized = false;

  /** Cleanup function for onStatusChange subscription. */
  let statusChangeCleanup: (() => void) | null = null;

  /** Cleanup function for onTitleChange subscription. */
  let titleChangeCleanup: (() => void) | null = null;

  /** Initialize the provider on demand. Idempotent. */
  function ensureInitialized(): void {
    if (initialized) return;
    provider.initialize(capturedMcpConfig);
    statusChangeCleanup = provider.onStatusChange((workspaceRef, status) => {
      void deps.dispatcher.dispatch<UpdateAgentStatusIntent>(
        {
          type: INTENT_UPDATE_AGENT_STATUS,
          payload: { workspaceRef, status },
        },
        { origin: "agent-hook" }
      );
    });
    titleChangeCleanup = provider.onTitleChange((workspaceRef, title) => {
      void setAgentTitle(workspaceRef, title);
    });
    initialized = true;
  }

  /**
   * Record the agent session's title as the workspace's `agent-title`. Kept up
   * to date whether `agent.use-title` shows it or not, so turning the setting
   * on shows the current one at once. Best-effort: a failure only leaves the
   * previous title standing.
   */
  async function setAgentTitle(workspaceRef: WorkspaceRef, title: string): Promise<void> {
    try {
      await deps.dispatcher.dispatch<SetMetadataIntent>({
        type: INTENT_SET_METADATA,
        payload: { workspaceRef, key: AGENT_TITLE_METADATA_KEY, value: title },
      });
    } catch (error) {
      logger.scoped({ workspace: workspaceRef }).warn("Failed to record agent session title", {
        error: getErrorMessage(error),
      });
    }
  }

  /** Each workspace's current agent terminal (from the sidekick's lifecycle events). */
  const agentTerminals = new Map<WorkspaceRef, AgentTerminalRecord>();

  /**
   * Stop the agent in `previous`, a terminal a newer agent terminal of the
   * workspace replaced. The sidekick opens a new one only when its window has
   * no agent terminal to adopt — after a window reload, say. The agent
   * terminal is transient, so a reload never brings it back; and when the
   * reload came from a lost connection, nothing closed it either: its pty, and
   * the agent in it, keep running detached in the IDE server's pty host. That
   * agent would be a second one for the workspace, which nobody can see.
   *
   * Usually the previous terminal is gone. A pid that now belongs to a process
   * started after that terminal reported it was reused, and is left alone.
   *
   * When the stop cannot be confirmed — no process snapshot (a resume from a
   * long sleep starves the scan), or the agent survived the kill — it is tried
   * again later (`retryReplacedAgentStop`): the tracked pid already names the
   * new terminal, so nothing else would ever stop this agent. Never throws.
   */
  async function stopReplacedAgent(
    workspaceRef: WorkspaceRef,
    previous: AgentTerminalRecord,
    attempt = 0
  ): Promise<void> {
    const log = logger.scoped({ workspace: workspaceRef });
    // A retry reports at debug level: the first try already warned.
    const report = attempt === 0 ? log.warn.bind(log) : log.debug.bind(log);
    let stopped = false;
    try {
      const snapshot = await deps.processRunner.listProcesses();
      if (snapshot === null) {
        report("Could not check for an agent a previous terminal left running", {
          pid: previous.pid,
          attempt,
        });
      } else {
        const entry = snapshot.processes.find((process) => process.pid === previous.pid);
        if (entry === undefined) {
          stopped = true;
        } else if (entry.startedAt === null || entry.startedAt > previous.reportedAt) {
          log.debug("Previous agent terminal's pid now names another process", {
            pid: previous.pid,
          });
          stopped = true;
        } else {
          log.warn("Stopping the agent a previous terminal left running", {
            pid: previous.pid,
            command: entry.commandLine,
            attempt,
          });
          const result = await deps.processRunner.kill(
            previous.pid,
            REPLACED_AGENT_TERM_TIMEOUT_MS,
            REPLACED_AGENT_KILL_TIMEOUT_MS
          );
          stopped = result.success;
          if (!result.success) {
            log.warn("Agent a previous terminal left running survived", { pid: previous.pid });
          }
        }
      }
    } catch (error) {
      log.warn("Failed to stop the agent a previous terminal left running", {
        pid: previous.pid,
        error: getErrorMessage(error),
      });
    }
    if (!stopped) retryReplacedAgentStop(workspaceRef, previous, attempt + 1);
  }

  /** Pending retries of `stopReplacedAgent`, by the replaced terminal's pid. */
  const replacedAgentRetries = new Map<number, ReturnType<typeof setTimeout>>();

  /**
   * Try `stopReplacedAgent` again after a backoff (`REPLACED_AGENT_RETRY_DELAYS_MS`),
   * giving up after `REPLACED_AGENT_MAX_RETRIES`. One pending retry per pid.
   */
  function retryReplacedAgentStop(
    workspaceRef: WorkspaceRef,
    previous: AgentTerminalRecord,
    attempt: number
  ): void {
    if (replacedAgentRetries.has(previous.pid)) return;
    if (attempt > REPLACED_AGENT_MAX_RETRIES) {
      logger
        .scoped({ workspace: workspaceRef })
        .warn("Gave up stopping the agent a previous terminal left running", {
          pid: previous.pid,
        });
      return;
    }
    const delays = REPLACED_AGENT_RETRY_DELAYS_MS;
    const delay = delays[Math.min(attempt - 1, delays.length - 1)] ?? delays[delays.length - 1];
    const timer = setTimeout(() => {
      replacedAgentRetries.delete(previous.pid);
      void stopReplacedAgent(workspaceRef, previous, attempt);
    }, delay);
    replacedAgentRetries.set(previous.pid, timer);
  }

  /** Cancel every pending `stopReplacedAgent` retry (app shutdown). */
  function cancelReplacedAgentRetries(): void {
    for (const timer of replacedAgentRetries.values()) clearTimeout(timer);
    replacedAgentRetries.clear();
  }

  /**
   * A new agent terminal reported its shell's pid: it is now the workspace's
   * agent terminal, and the one it replaced is stopped (`stopReplacedAgent`).
   */
  async function trackAgentTerminal(workspaceRef: WorkspaceRef, pid: number): Promise<void> {
    const previous = agentTerminals.get(workspaceRef);
    agentTerminals.set(workspaceRef, { pid, reportedAt: Date.now() });
    if (previous !== undefined && previous.pid !== pid) {
      await stopReplacedAgent(workspaceRef, previous);
    }
  }

  /**
   * An agent terminal closed: forget it, if it is the one tracked. A close
   * without a pid is of a terminal that never reported one, so never the
   * tracked one — forgetting on it would spare an agent a detached terminal
   * left running.
   */
  function forgetAgentTerminal(workspaceRef: WorkspaceRef, pid: number | undefined): void {
    if (pid !== undefined && agentTerminals.get(workspaceRef)?.pid === pid) {
      agentTerminals.delete(workspaceRef);
    }
  }

  /**
   * Shared agent-server teardown used by delete + hibernate.
   * Returns a structured outcome and never throws. Callers decide whether
   * to propagate the error (delete in non-force mode does; hibernate doesn't).
   */
  async function stopAgentForWorkspace(
    workspaceRef: WorkspaceRef,
    logTag: string
  ): Promise<{ error?: string }> {
    agentTerminals.delete(workspaceRef);
    // A prompt still on its way stays pending for the next open; it must not
    // wake the workspace it was sent to.
    promptsToDeliver.delete(workspaceRef);
    deliveries.delete(workspaceRef);
    hiddenWorkspaces.delete(workspaceRef);
    try {
      const stopResult = await provider.stopWorkspace(workspaceRef);
      provider.clearWorkspaceTracking(workspaceRef);
      if (!stopResult.success) {
        return { error: stopResult.error ?? "Failed to stop server" };
      }
      return {};
    } catch (error) {
      const message = getErrorMessage(error);
      logger.warn(`${provider.type}AgentModule: ${logTag} error`, { error: message });
      return { error: message };
    }
  }

  /**
   * Write (or, with null, clear) one of the module's internal metadata keys.
   * Best-effort: a failure only loses what the key carries across a restart,
   * never the workspace.
   */
  async function setInternalMetadata(
    workspaceRef: WorkspaceRef,
    key: string,
    value: string | null
  ) {
    try {
      await deps.dispatcher.dispatch<SetMetadataIntent>({
        type: INTENT_SET_METADATA,
        payload: { workspaceRef, key, value },
      });
    } catch (error) {
      logger.scoped({ workspace: workspaceRef }).warn("Failed to update agent metadata", {
        key,
        error: getErrorMessage(error),
      });
    }
  }

  /** Initial prompts to send once their workspace is open (workspace:created), by workspace. */
  const promptsToDeliver = new Map<WorkspaceRef, InitialPrompt>();
  /** Workspaces this agent runs in that were opened hidden and not shown yet. */
  const hiddenWorkspaces = new Set<WorkspaceRef>();
  /**
   * The delivery under way per workspace. Stopping the agent removes it, which
   * ends the delivery's retries: the prompt stays pending for the next open.
   */
  const deliveries = new Map<WorkspaceRef, symbol>();

  /**
   * Send a workspace's initial prompt as a message — the user's own, with no
   * sender named. `wake` waits for the agent the workspace's editor is about to
   * start, and reads the workspace busy from that start until the agent takes
   * the prompt up. Delivered, the prompt is no longer pending.
   */
  async function deliverInitialPrompt(
    workspaceRef: WorkspaceRef,
    prompt: InitialPrompt
  ): Promise<void> {
    const log = logger.scoped({ workspace: workspaceRef });
    const delivery = Symbol("initial-prompt");
    deliveries.set(workspaceRef, delivery);
    for (let attempt = 1; attempt <= INITIAL_PROMPT_ATTEMPTS; attempt++) {
      if (deliveries.get(workspaceRef) !== delivery) return;
      let reason: string | undefined;
      try {
        const result = await deps.dispatcher.dispatch<SendAgentMessageIntent>({
          type: INTENT_SEND_AGENT_MESSAGE,
          payload: {
            workspaceRef,
            text: prompt.text,
            wake: true,
            ...(prompt.model !== undefined && { model: prompt.model }),
            ...(prompt.agentName !== undefined && { agentName: prompt.agentName }),
          },
        });
        if (result.sent) {
          if (deliveries.get(workspaceRef) === delivery) deliveries.delete(workspaceRef);
          await setPendingPrompt(workspaceRef, null);
          log.info("Initial prompt delivered", { attempt });
          return;
        }
        reason = result.reason;
      } catch (error) {
        // The workspace is gone, or the hand-over failed: the prompt stays pending.
        log.warn("Initial prompt not delivered", { error: getErrorMessage(error) });
        if (deliveries.get(workspaceRef) === delivery) deliveries.delete(workspaceRef);
        return;
      }
      log.info("Initial prompt not taken yet", { attempt, reason: reason ?? null });
    }
    if (deliveries.get(workspaceRef) === delivery) deliveries.delete(workspaceRef);
    log.warn("Initial prompt left pending for the next open", {
      attempts: INITIAL_PROMPT_ATTEMPTS,
    });
  }

  /** Write (or, with null, clear) the pending prompt. */
  function setPendingPrompt(workspaceRef: WorkspaceRef, value: string | null) {
    return setInternalMetadata(workspaceRef, PENDING_PROMPT_METADATA_KEY, value);
  }

  // =========================================================================
  // Build the IntentModule
  // =========================================================================

  return {
    name: `${provider.type}-agent`,
    events: defineEvents({
      // The workspace is open: its editor is about to start the agent, which
      // takes the initial prompt as soon as it is up.
      [EVENT_WORKSPACE_CREATED]: {
        handler: async (event): Promise<void> => {
          const { workspaceRef } = event.payload;
          // A hidden workspace's status was kept from everyone until now (see
          // update-agent-status): report where its agent stands.
          if (hiddenWorkspaces.delete(workspaceRef)) {
            void deps.dispatcher.dispatch<UpdateAgentStatusIntent>(
              {
                type: INTENT_UPDATE_AGENT_STATUS,
                payload: { workspaceRef, status: provider.getStatus(workspaceRef) },
              },
              { origin: "agent-hook" }
            );
          }
          const prompt = promptsToDeliver.get(workspaceRef);
          if (prompt === undefined) return;
          promptsToDeliver.delete(workspaceRef);
          void deliverInitialPrompt(workspaceRef, prompt);
        },
      },
    }),
    hooks: defineHooks({
      [APP_START_OPERATION_ID]: {
        "before-ready": {
          handler: async (): Promise<HookOutput<ConfigureResult>> => {
            return {
              result: {
                scripts: provider.scripts,
              },
            };
          },
        },

        "register-agents": {
          handler: async (): Promise<HookOutput<RegisterAgentResult>> => {
            return {
              result: {
                agent: provider.type,
                label: provider.displayName,
                icon: provider.icon,
              },
            };
          },
        },

        "save-agent": {
          handler: async (ctx) => {
            const { selectedAgent } = ctx;
            if (selectedAgent !== provider.type) return;

            try {
              await deps.agentConfig.set(selectedAgent);
            } catch (error) {
              throw new SetupError(
                `Failed to save agent selection: ${getErrorMessage(error)}`,
                "CONFIG_SAVE_FAILED"
              );
            }
          },
        },

        // Runs after agent selection, so `configuredAgent` is the agent the user just
        // picked (or the one already in config.json) — never null.
        "check-deps": {
          handler: async (ctx): Promise<HookOutput<CheckDepsResult>> => {
            const { configuredAgent } = ctx;
            if (configuredAgent !== provider.type) return { result: {} };

            const missingBinaries: BinaryType[] = [];
            const result = await provider.preflight();
            if (result.success && result.needsDownload) {
              missingBinaries.push(provider.binaryType);
            }
            return { result: { missingBinaries } };
          },
        },

        start: {
          // The MCP config carries the API server port AND the CLI's token, so it
          // cannot be resolved until the API server has bound and cli-module
          // has minted and published one. Requiring only `apiPort` would let
          // this run alongside cli-module and read a token that does not exist
          // yet, writing an MCP config with an empty command and no credentials
          // — an agent with no CodeHydra tools at all.
          requires: { apiPort: ANY_VALUE, [CLI_CONNECTION_CAPABILITY]: ANY_VALUE },
          handler: async (): Promise<void> => {
            capturedMcpConfig = deps.resolveMcpConfig();
            // Initialization is deferred until the first workspace using this
            // agent is opened (see open-workspace setup hook).
          },
        },
      },

      [APP_READY_OPERATION_ID]: {
        "available-agents": {
          handler: async (): Promise<HookOutput<AvailableAgentsResult>> => {
            try {
              const result = await provider.preflight();
              if (!result.success || result.needsDownload) return { result: {} };
              return {
                result: {
                  agent: {
                    agent: provider.type,
                    label: provider.displayName,
                    icon: provider.icon,
                  },
                },
              };
            } catch {
              return { result: {} };
            }
          },
        },
      },

      [GET_LAUNCH_OPTIONS_OPERATION_ID]: {
        "launch-options": {
          handler: async (ctx): Promise<HookOutput<LaunchOptionsHookResult>> => {
            const { backend } = ctx;
            // Only the module matching the requested backend contributes.
            if (backend !== provider.type || provider.getLaunchOptions === undefined) {
              return { result: {} };
            }
            try {
              const { permissionModes } = await provider.getLaunchOptions();
              return { result: { permissionModes } };
            } catch {
              // Best-effort: detection failure → form offers only the default.
              return { result: {} };
            }
          },
        },
      },

      [APP_SHUTDOWN_OPERATION_ID]: {
        stop: {
          handler: async () => {
            cancelReplacedAgentRetries();
            if (statusChangeCleanup) {
              statusChangeCleanup();
              statusChangeCleanup = null;
            }
            titleChangeCleanup?.();
            titleChangeCleanup = null;
            if (initialized) {
              await provider.dispose();
              initialized = false;
            }
          },
        },
      },

      [SETUP_OPERATION_ID]: {
        binary: {
          // Streaming handler: yield progress frames; the setup operation emits them.
          handler: async function* (ctx): AsyncGenerator<SetupProgressPayload, void, void> {
            const missingBinaries = ctx.missingBinaries ?? [];

            if (ctx.configuredAgent !== provider.type) return;

            if (!missingBinaries.includes(provider.binaryType)) {
              yield { id: "agent", status: "done" };
              return;
            }

            try {
              yield* streamDownloadProgress("agent", (onProgress) =>
                provider.downloadBinary(onProgress)
              );
            } catch (error) {
              throw new SetupError(
                `Failed to download ${provider.binaryType}: ${getErrorMessage(error)}`,
                "BINARY_DOWNLOAD_FAILED"
              );
            }
          },
        },
      },

      [OPEN_WORKSPACE_OPERATION_ID]: {
        setup: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<HookOutput<SetupHookResult>> => {
            ensureInitialized();

            const { intent } = ctx;
            const { workspaceRef, workspacePath, fresh } = ctx;

            // A reopened workspace whose agent never took its prompt over (the app
            // quit first) gets it again, and starts as fresh as a new one.
            const existingMetadata = intent.payload.existingWorkspace?.metadata ?? {};
            const hasPending =
              !fresh && existingMetadata[PENDING_PROMPT_METADATA_KEY] !== undefined;
            const spec = fresh ? intent.payload.agent : pendingAgentSpec(existingMetadata);
            const savedPermissionMode = fresh
              ? undefined
              : existingMetadata[PERMISSION_MODE_METADATA_KEY];
            const initialPrompt = agentPromptConfigFor(spec, provider.type);

            if (fresh && initialPrompt !== undefined) {
              await setPendingPrompt(workspaceRef, JSON.stringify(spec));
            } else if (hasPending && initialPrompt === undefined) {
              // Unreadable, or nothing this agent can use: drop it rather than keep it forever.
              await setPendingPrompt(workspaceRef, null);
            }
            if (intent.payload.hidden === true) hiddenWorkspaces.add(workspaceRef);
            else hiddenWorkspaces.delete(workspaceRef);

            const result = await provider.startWorkspace(workspaceRef, new Path(workspacePath), {
              ...(initialPrompt !== undefined && {
                initialPrompt,
                onInitialPromptDelivered: () => void setPendingPrompt(workspaceRef, null),
              }),
              isNewWorkspace: fresh || initialPrompt !== undefined,
              ...(savedPermissionMode !== undefined && { permissionMode: savedPermissionMode }),
              onPermissionModeChange: (mode) =>
                void setInternalMetadata(workspaceRef, PERMISSION_MODE_METADATA_KEY, mode),
              env: ctx.workspaceEnv,
            });

            return {
              result: { envVars: result.envVars, agentType: provider.type },
            };
          },
        },

        // A hidden workspace is shown: the showing payload's prompt goes to the
        // agent already running in it, once workspace:created announces it.
        show: {
          handler: async (ctx): Promise<HookOutput<ShowHookResult>> => {
            const { workspaceRef } = ctx;
            if (!hiddenWorkspaces.has(workspaceRef)) return { result: {} };
            const spec = ctx.intent.payload.agent;
            const initialPrompt = initialPromptFor(spec, provider.type);
            if (initialPrompt !== undefined) {
              await setPendingPrompt(workspaceRef, JSON.stringify(spec));
              promptsToDeliver.set(workspaceRef, initialPrompt);
            }
            return { result: {} };
          },
        },
      },

      [DELETE_WORKSPACE_OPERATION_ID]: {
        // Stopping the agent cuts the connection the api-server's terminal close
        // travels over, so it waits for that close to finish.
        shutdown: {
          requires: { agent: provider.type, [CAPABILITY_AGENT_STOPPED]: ANY_VALUE },
          handler: async (ctx): Promise<HookOutput<ShutdownHookResult>> => {
            const { workspaceRef } = ctx;
            const { payload } = ctx.intent;
            const result = await stopAgentForWorkspace(workspaceRef, "delete shutdown");
            if (result.error && !payload.force) {
              throw new Error(result.error);
            }
            return {
              result: result.error
                ? { serverName: provider.serverName, error: result.error }
                : { serverName: provider.serverName },
            };
          },
        },
      },

      [HIBERNATE_WORKSPACE_OPERATION_ID]: {
        shutdown: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<HookOutput<HibernateShutdownHookResult>> => {
            const { workspaceRef } = ctx;
            await stopAgentForWorkspace(workspaceRef, "hibernate shutdown");
            return { result: {} };
          },
        },
      },

      [GET_WORKSPACE_STATUS_OPERATION_ID]: {
        get: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<HookOutput<GetStatusHookResult>> => {
            const { workspaceRef } = ctx;
            return {
              result: {
                agentStatus: provider.getStatus(workspaceRef),
              },
            };
          },
        },
      },

      [GET_AGENT_SESSION_OPERATION_ID]: {
        get: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<HookOutput<GetAgentSessionHookResult>> => {
            const { workspaceRef } = ctx;
            return {
              result: {
                session: provider.getSession(workspaceRef),
              },
            };
          },
        },
      },

      [RESTART_AGENT_OPERATION_ID]: {
        restart: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<HookOutput<RestartAgentHookResult>> => {
            const { workspaceRef } = ctx;
            const result = await provider.restartWorkspace(workspaceRef);
            if (result.success) {
              return { result: { port: result.port } };
            } else {
              throw new Error(result.error);
            }
          },
        },
      },

      [SEND_AGENT_MESSAGE_OPERATION_ID]: {
        expect: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<void> => {
            provider.expectMessage(ctx.workspaceRef, ctx.expecting);
          },
        },
        send: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<HookOutput<SendHookResult>> => {
            const { workspaceRef, waitMs } = ctx;
            const { text, from, model, agentName } = ctx.intent.payload;
            const message = {
              text,
              ...(from !== undefined && { from }),
              ...(model !== undefined && { model }),
              ...(agentName !== undefined && { agentName }),
            };
            try {
              await provider.sendMessage(workspaceRef, message, { waitMs });
            } catch (error) {
              // No agent to take it is the target's state, not a fault.
              if (error instanceof AgentUnreachableError) {
                return { result: { sent: false, reason: error.message } };
              }
              throw error;
            }
            return { result: { sent: true } };
          },
        },
      },

      [AGENT_LIFECYCLE_OPERATION_ID]: {
        lifecycle: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<void> => {
            const { workspaceRef, event, pid } = ctx;
            if (event === "pid") {
              if (pid !== undefined) await trackAgentTerminal(workspaceRef, pid);
              return;
            }
            if (event === "close") forgetAgentTerminal(workspaceRef, pid);
            provider.applyTerminalLifecycle(workspaceRef, event);
          },
        },
      },

      [AGENT_HOLD_BUSY_OPERATION_ID]: {
        hold: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<void> => {
            provider.holdBusy(ctx.workspaceRef, ctx.intent.payload.notify);
          },
        },
      },

      [AGENT_NOTICE_SEEN_OPERATION_ID]: {
        seen: {
          requires: { agent: provider.type },
          handler: async (ctx): Promise<void> => {
            provider.noticeSeen(ctx.workspaceRef);
          },
        },
      },

      [VSCODE_MODAL_CHANGED_OPERATION_ID]: {
        // After terminal-focus has recorded the modal, so the status this
        // re-reports is never acted on against a stale modal state.
        modal: {
          requires: { agent: provider.type, [MODAL_RECORDED_CAPABILITY]: ANY_VALUE },
          handler: async (ctx): Promise<void> => {
            const { workspaceRef, source, open } = ctx;
            provider.setModalOpen(workspaceRef, source, open);
          },
        },
      },
    }),
  };
}
