/**
 * UpdateAgentStatusOperation - Resolves workspace context and emits agent:status-updated.
 *
 * Resolves the workspace and its project through `resolveWorkspaceIdentity`.
 *
 * If resolution is incomplete (unknown workspace), silently returns without emitting;
 * so it does for a hidden workspace (opened with `hidden`, not shown yet).
 *
 * Contract schemas (item 2): zod is the single source of truth. The payload/event schemas are
 * declared once and hung on the operation's `schemas` field; the `Intent` and event-payload
 * types are **derived** from that bundle via `IntentOf`/`z.infer`. The result is void.
 */

import { z } from "zod/v4";
import type { DomainEvent } from "./lib/types";
import type { Operation, OperationContext, OperationSchemas } from "./lib/operation";
import { type IntentOf } from "./lib/operation";
import {
  agentStatusChangedAtSchema,
  workspaceIdentityPayloadSchema,
  workspaceRefSchema,
} from "./contract";
import {
  resolveWorkspaceIdentity,
  workspaceIdentityPayload,
  type ResolvedWorkspaceIdentity,
} from "./lib/workspace-identity";

export const INTENT_UPDATE_AGENT_STATUS = "agent:update-status" as const;

export const EVENT_AGENT_STATUS_UPDATED = "agent:status-updated" as const;

export const UPDATE_AGENT_STATUS_OPERATION_ID = "update-agent-status";

// =============================================================================
// Contract schemas (single source of truth)
// =============================================================================

/**
 * Local schema for `InternalAgentCounts` (from shared/ipc). Not part of the intent
 * `contract` vocabulary, so it is defined here; its inferred type is structurally identical.
 */
const internalAgentCountsSchema = z
  .object({
    idle: z.number(),
    busy: z.number(),
  })
  .readonly();

/**
 * Local schema for `AggregatedAgentStatus` (from shared/ipc) — a discriminated union by
 * `status`. Not part of the intent `contract` vocabulary, so it is defined here; its inferred
 * type is structurally identical to `AggregatedAgentStatus`.
 */
const aggregatedFields = {
  counts: internalAgentCountsSchema,
  changedAt: agentStatusChangedAtSchema,
};
const aggregatedAgentStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none"), ...aggregatedFields }).readonly(),
  z.object({ status: z.literal("idle"), ...aggregatedFields }).readonly(),
  z
    .object({
      status: z.literal("busy"),
      ...aggregatedFields,
      workingAgents: z.number().int().nonnegative().optional(),
    })
    .readonly(),
  z.object({ status: z.literal("mixed"), ...aggregatedFields }).readonly(),
]);

export const updateAgentStatusPayloadSchema = z
  .object({
    workspaceRef: workspaceRefSchema,
    status: aggregatedAgentStatusSchema,
  })
  .readonly();

export const agentStatusUpdatedPayloadSchema = z
  .object({
    ...workspaceIdentityPayloadSchema.shape,
    /** Whether the workspace is the active one, as resolved when the status arrived. */
    active: z.boolean(),
    status: aggregatedAgentStatusSchema,
  })
  .readonly();

/**
 * This operation's contract bundle. Exported so consumers (and tests) can take a typed view
 * of its hook points and events via `ResolvedHooks<typeof schemas>` / `EventOf<typeof schemas>`.
 */
export const schemas = {
  type: INTENT_UPDATE_AGENT_STATUS,
  payload: updateAgentStatusPayloadSchema,
  events: {
    [EVENT_AGENT_STATUS_UPDATED]: agentStatusUpdatedPayloadSchema,
  },
} satisfies OperationSchemas;

// =============================================================================
// Types derived from the schemas
// =============================================================================

export type UpdateAgentStatusPayload = z.infer<typeof updateAgentStatusPayloadSchema>;
export type UpdateAgentStatusIntent = IntentOf<typeof schemas>;
export type AgentStatusUpdatedPayload = z.infer<typeof agentStatusUpdatedPayloadSchema>;

export interface AgentStatusUpdatedEvent extends DomainEvent {
  readonly type: "agent:status-updated";
  readonly payload: AgentStatusUpdatedPayload;
}

// =============================================================================
// Operation
// =============================================================================

export class UpdateAgentStatusOperation implements Operation<typeof schemas> {
  readonly id = UPDATE_AGENT_STATUS_OPERATION_ID;
  readonly schemas = schemas;

  async execute(ctx: OperationContext<UpdateAgentStatusIntent, typeof schemas>): Promise<void> {
    const { payload } = ctx.intent;

    // Resolve workspace + project, silently bail if unknown
    let identity: ResolvedWorkspaceIdentity;
    try {
      identity = await resolveWorkspaceIdentity(ctx.dispatch, payload.workspaceRef);
    } catch {
      return; // silently bail — unknown workspace/project
    }
    // A hidden workspace's agent is nobody's to watch yet: no row, badge or
    // chime. Its status is reported once it is shown (the agent module re-sends it).
    if (identity.hidden === true) return;
    // Emit domain event with fully resolved context
    const event: AgentStatusUpdatedEvent = {
      type: EVENT_AGENT_STATUS_UPDATED,
      payload: {
        ...workspaceIdentityPayload(identity),
        active: identity.active,
        status: payload.status,
      },
    };
    ctx.emit(event);
  }
}
