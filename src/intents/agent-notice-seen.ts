/**
 * AgentNoticeSeenOperation - Tells the workspace's agent provider the user saw it.
 *
 * The presenter sends it when the user leaves a workspace they saw idle (shown
 * while the window had focus). An idle left by `ch ws status set busy --notify`
 * — an update for the user while background work runs on — then turns busy
 * until the next prompt; any other idle stays. No domain event is emitted here:
 * the provider's own status change propagates via agent:update-status. The
 * "seen" hook is resolved per-workspace agent by the workspace-agent resolver,
 * then handled by the matching agent module.
 *
 * Contract schemas: zod is the single source of truth. The payload/hook input
 * schemas are declared once and hung on the operation's `schemas` field; the
 * `Intent` type is derived from that bundle via `IntentOf`. The result is void.
 */

import { z } from "zod/v4";
import type { Operation, OperationContext, OperationSchemas, HookContext } from "./lib/operation";
import { type IntentOf } from "./lib/operation";
import { hookCtxSchema, workspaceRefSchema, workspaceTargetShape } from "./contract";
import { resolveWorkspaceIdentity } from "./lib/workspace-identity";
import { throwHookErrors } from "./lib/hook-helpers";

export const INTENT_AGENT_NOTICE_SEEN = "agent:notice-seen" as const;

export const AGENT_NOTICE_SEEN_OPERATION_ID = "agent-notice-seen";

// =============================================================================
// Contract schemas (single source of truth)
// =============================================================================

export const agentNoticeSeenPayloadSchema = z
  .object({
    workspaceRef: workspaceRefSchema,
  })
  .readonly();

/** Operation-added enrichment for the "seen" hook point (beyond the base HookContext). */
const seenEnrichmentSchema = z.object({
  ...workspaceTargetShape,
});

/** Runtime whole-context validation schema for "seen". */
export const seenHookInputSchema = hookCtxSchema(
  agentNoticeSeenPayloadSchema,
  seenEnrichmentSchema.shape
);

/**
 * This operation's contract bundle. Exported so consumers (and tests) can take a typed view
 * of its hook points via `ResolvedHooks<typeof schemas>`.
 */
export const schemas = {
  type: INTENT_AGENT_NOTICE_SEEN,
  payload: agentNoticeSeenPayloadSchema,
  hooks: {
    seen: { input: seenHookInputSchema },
  },
} satisfies OperationSchemas;

// =============================================================================
// Types derived from the schemas
// =============================================================================

export type AgentNoticeSeenPayload = z.infer<typeof agentNoticeSeenPayloadSchema>;
export type AgentNoticeSeenIntent = IntentOf<typeof schemas>;

/** Input context for the "seen" hook point: base envelope + inferred enrichment. */
export type AgentNoticeSeenHookInput = HookContext & z.infer<typeof seenEnrichmentSchema>;

// =============================================================================
// Operation
// =============================================================================

export class AgentNoticeSeenOperation implements Operation<typeof schemas> {
  readonly id = AGENT_NOTICE_SEEN_OPERATION_ID;
  readonly schemas = schemas;

  async execute(ctx: OperationContext<AgentNoticeSeenIntent, typeof schemas>): Promise<void> {
    const { payload } = ctx.intent;

    const seenCtx: AgentNoticeSeenHookInput = {
      intent: ctx.intent,
      workspaceRef: payload.workspaceRef,
      workspacePath: (
        await resolveWorkspaceIdentity(ctx.dispatch, payload.workspaceRef, { withProject: false })
      ).workspacePath,
    };
    const { errors } = await ctx.hooks.collect("seen", seenCtx);
    throwHookErrors(errors, "agent-notice-seen seen hooks failed");
  }
}
