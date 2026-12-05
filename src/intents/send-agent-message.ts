/**
 * SendAgentMessageOperation - Delivers a message into a workspace's running agent.
 *
 * A message is for the AGENT: it lands in the agent's conversation, the way one
 * Claude session messages another. It is not a notification — those are for the
 * user and the agent never sees them.
 *
 * Steps:
 * 1. Dispatch workspace:resolve — validates workspacePath; yields its metadata
 *    and whether a teardown owns it
 * 2. With `wake`: bring the agent up first. Before it starts, the "expect"
 *    hook tells the agent module a message is coming, so the workspace reads
 *    busy from the agent's start until the agent has taken the message up,
 *    rather than idle for a moment (which chimes) —
 *    - hibernated → dispatch workspace:wake (in the background, no switch)
 *    - awake, agent terminal closed (agent status "none") → run the sidekick's
 *      `codehydra.openAgent` if the "editor" hook says the workspace's editor
 *      is connected. A workspace that was only just opened or woken reports
 *      "none" too, before its editor connects; its sidekick starts the agent
 *      terminal once it does, so there is nothing to run, only to wait for
 *    and let the send wait for the agent to become reachable. Without `wake`, a
 *    hibernated workspace fails fast and the send never waits.
 * 3. "send" hook — the workspace's agent module hands the message over. A
 *    wake that failed, or a send no agent took, takes the expectation back
 *    through "expect" with `expecting: false`.
 *
 * Resolves `{ sent: true }` once the agent has taken the message ("sent", not
 * "read"), and `{ sent: false, reason }` when there is no agent to take it —
 * hibernated, terminal closed, being deleted, or not up in time. That is the
 * target's state, not a fault, so it is a result rather than a failure (and
 * stays out of the error log); a failed hand-over still throws. No domain
 * events.
 */

import { z } from "zod/v4";
import type { HookContext, Operation, OperationContext, OperationSchemas } from "./lib/operation";
import { type IntentOf } from "./lib/operation";
import {
  hookCtxSchema,
  promptModelSchema,
  workspaceRefSchema,
  workspaceTargetShape,
} from "./contract";
import { throwHookErrors } from "./lib/hook-helpers";
import { resolveWorkspaceIdentity } from "./lib/workspace-identity";
import { HIBERNATED_METADATA_KEY } from "./hibernate-workspace";
import { INTENT_WAKE_WORKSPACE, type WakeWorkspaceIntent } from "./wake-workspace";
import { INTENT_GET_WORKSPACE_STATUS, type GetWorkspaceStatusIntent } from "./get-workspace-status";
import { INTENT_VSCODE_COMMAND, type VscodeCommandIntent } from "./vscode-command";

export const INTENT_SEND_AGENT_MESSAGE = "agent:send-message" as const;
export const SEND_AGENT_MESSAGE_OPERATION_ID = "send-agent-message";

/**
 * How long a woken (or reopened) agent may take to become reachable: the view
 * has to load, the sidekick has to start the agent terminal, and the agent has
 * to start up and report in.
 */
export const AGENT_READY_TIMEOUT_MS = 90_000;

// =============================================================================
// Contract schemas (single source of truth)
// =============================================================================

export const sendAgentMessagePayloadSchema = z
  .object({
    workspaceRef: workspaceRefSchema,
    /** The message text. */
    text: z.string().min(1),
    /**
     * Sender as the agent should see it — set by CodeHydra, never by the caller.
     * Absent for the user's own words (a workspace's initial prompt): the agent
     * gets them as a plain user message, with no sender named.
     */
    from: z.string().min(1).optional(),
    /** Model for the turn the message starts, where the agent applies it per message (OpenCode). */
    model: promptModelSchema.optional(),
    /** Named agent for that turn, where the agent applies it per message (OpenCode). */
    agentName: z.string().min(1).optional(),
    /** Wake a hibernated workspace / reopen a closed agent terminal first. */
    wake: z.boolean(),
  })
  .readonly();

export const sendAgentMessageResultSchema = z
  .object({
    sent: z.boolean(),
    /** Why not, when `sent` is false. */
    reason: z.string().optional(),
  })
  .readonly();

/** Per-handler result contract for the "send" hook point. */
export const sendHookResultSchema = z
  .object({
    /** Whether the handler's agent took the message. */
    sent: z.boolean().optional(),
    /** Why not, when `sent` is false. */
    reason: z.string().optional(),
  })
  .readonly();

/** Operation-added enrichment for the "send" hook point (beyond the base HookContext). */
const sendEnrichmentSchema = z.object({
  ...workspaceTargetShape,
  /** How long the agent may take to become reachable (0 = must be reachable now). */
  waitMs: z.number().int().nonnegative(),
});

/** Operation-added enrichment for the "expect" hook point (beyond the base HookContext). */
const expectEnrichmentSchema = z.object({
  ...workspaceTargetShape,
  /**
   * true: the agent is about to be started for this message, so the workspace
   * reads busy until the agent has taken it up. false: the message is not
   * coming after all (the start or the send failed).
   */
  expecting: z.boolean(),
});

/** Runtime whole-context validation schema for "expect". */
export const expectHookInputSchema = hookCtxSchema(
  sendAgentMessagePayloadSchema,
  expectEnrichmentSchema.shape
);

/** Per-handler result contract for the "editor" hook point. */
export const editorHookResultSchema = z
  .object({
    /** Whether the workspace's editor (its sidekick) is connected right now. */
    connected: z.boolean().optional(),
  })
  .readonly();

/** Runtime whole-context validation schema for "editor". */
export const editorHookInputSchema = hookCtxSchema(
  sendAgentMessagePayloadSchema,
  workspaceTargetShape
);

/** Runtime whole-context validation schema for "send". */
export const sendHookInputSchema = hookCtxSchema(
  sendAgentMessagePayloadSchema,
  sendEnrichmentSchema.shape
);

/**
 * This operation's contract bundle. Exported so consumers (and tests) can take a typed view
 * of its hook points via `ResolvedHooks<typeof schemas>`.
 */
export const schemas = {
  type: INTENT_SEND_AGENT_MESSAGE,
  payload: sendAgentMessagePayloadSchema,
  result: sendAgentMessageResultSchema,
  hooks: {
    expect: { input: expectHookInputSchema, result: z.object({}).readonly() },
    editor: { input: editorHookInputSchema, result: editorHookResultSchema },
    send: { input: sendHookInputSchema, result: sendHookResultSchema },
  },
} satisfies OperationSchemas;

// =============================================================================
// Types derived from the schemas
// =============================================================================

export type SendAgentMessagePayload = z.infer<typeof sendAgentMessagePayloadSchema>;
export type SendAgentMessageIntent = IntentOf<typeof schemas>;
export type SendAgentMessageResult = z.infer<typeof sendAgentMessageResultSchema>;
export type SendHookResult = z.infer<typeof sendHookResultSchema>;

/** Whole input context for "expect" handlers: base envelope + inferred enrichment. */
export type ExpectHookInput = HookContext & z.infer<typeof expectEnrichmentSchema>;

/** Whole input context for "send" handlers: base envelope + inferred enrichment. */
export type SendHookInput = HookContext & z.infer<typeof sendEnrichmentSchema>;

// =============================================================================
// Operation
// =============================================================================

export class SendAgentMessageOperation implements Operation<typeof schemas> {
  readonly id = SEND_AGENT_MESSAGE_OPERATION_ID;
  readonly schemas = schemas;

  async execute(
    ctx: OperationContext<SendAgentMessageIntent, typeof schemas>
  ): Promise<SendAgentMessageResult> {
    const { payload } = ctx.intent;
    const { workspaceRef } = payload;

    const resolved = await resolveWorkspaceIdentity(ctx.dispatch, workspaceRef, {
      withProject: false,
    });
    if (resolved.closing !== null) {
      return {
        sent: false,
        reason: "The workspace is being closed; its agent cannot take messages.",
      };
    }

    // Whether the agent module was told a message is coming (see "expect").
    let expecting = false;
    const expect = async (value: boolean): Promise<void> => {
      expecting = value;
      const { errors } = await ctx.hooks.collect("expect", {
        intent: ctx.intent,
        workspaceRef,
        workspacePath: resolved.workspacePath,
        expecting: value,
      });
      throwHookErrors(errors, "send-agent-message expect hooks failed");
    };

    const hibernated = resolved.metadata[HIBERNATED_METADATA_KEY] === "true";
    let waitMs = 0;
    if (hibernated) {
      if (!payload.wake) {
        return {
          sent: false,
          reason: "The workspace is hibernated, so it has no running agent. Wake it first.",
        };
      }
      await expect(true);
      try {
        await ctx.dispatch<WakeWorkspaceIntent>({
          type: INTENT_WAKE_WORKSPACE,
          payload: { workspaceRef, stealFocus: false, source: "mcp" },
        });
      } catch (error) {
        await expect(false);
        throw error;
      }
      waitMs = AGENT_READY_TIMEOUT_MS;
    } else if (payload.wake) {
      const status = await ctx.dispatch<GetWorkspaceStatusIntent>({
        type: INTENT_GET_WORKSPACE_STATUS,
        payload: { workspaceRef },
      });
      if (status.agent.type === "none") {
        await expect(true);
        // An editor that is not connected yet is still coming up (a workspace
        // just woken or opened); its sidekick starts the agent terminal as it
        // connects, so the command would only fail — just wait.
        const editor = await ctx.hooks.collect("editor", {
          intent: ctx.intent,
          workspaceRef,
          workspacePath: resolved.workspacePath,
        });
        if (editor.results.some((result) => result.connected === true)) {
          // The agent terminal is closed (or the agent is still starting, in
          // which case this only focuses the terminal it is starting in).
          try {
            await ctx.dispatch<VscodeCommandIntent>({
              type: INTENT_VSCODE_COMMAND,
              payload: { workspaceRef, command: "codehydra.openAgent", args: undefined },
            });
          } catch {
            // The editor went away in between, or the command failed: waiting
            // is still the answer, and an agent that never shows up ends in
            // the same "not sent" a closed terminal does.
          }
        }
        waitMs = AGENT_READY_TIMEOUT_MS;
      }
    }

    const hookCtx: SendHookInput = {
      intent: ctx.intent,
      workspaceRef,
      workspacePath: resolved.workspacePath,
      waitMs,
    };
    const { results, errors } = await ctx.hooks.collect("send", hookCtx);
    const sent = errors.length === 0 && results.some((result) => result.sent === true);
    // The agent module settles its expectation itself once its send has run;
    // this covers a send that no handler of it took up.
    if (expecting && !sent) await expect(false);
    throwHookErrors(errors, "send-agent-message send hooks failed");

    if (sent) return { sent: true };
    const reason = results.find((result) => result.reason !== undefined)?.reason;
    return { sent: false, reason: reason ?? "The workspace has no agent to take the message." };
  }
}
