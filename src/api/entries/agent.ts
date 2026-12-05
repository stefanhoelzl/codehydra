/**
 * Agent registry entries.
 *
 * Note the pairing that used to be conflated: `agent.open` / `agent.close` are
 * COMMANDS that actually open and close the terminal tab (via the sidekick's
 * `codehydra.openAgent` / `codehydra.closeAgent`), while `agent.lifecycle` is
 * the EVENT reporting that it happened. Only the sidekick can send the event
 * truthfully, so it is the one entry restricted to a single adapter.
 */

import { z } from "zod/v4";
import { ApiError } from "../errors";
import { defineEntry } from "../types";
import type { AnyOperationEntry, OperationContext } from "../types";
import type { EntryDeps } from "./deps";
import { createTargetResolver, targetFields, workspaceDisplayName } from "./target";
import type { WorkspaceRef } from "../../intents/contract";

import { INTENT_GET_AGENT_SESSION } from "../../intents/get-agent-session";
import type { GetAgentSessionIntent } from "../../intents/get-agent-session";
import { INTENT_RESTART_AGENT } from "../../intents/restart-agent";
import type { RestartAgentIntent } from "../../intents/restart-agent";
import { INTENT_UPDATE_AGENT_STATUS } from "../../intents/update-agent-status";
import type { UpdateAgentStatusIntent } from "../../intents/update-agent-status";
import { INTENT_AGENT_LIFECYCLE } from "../../intents/agent-lifecycle";
import type { AgentLifecycleIntent } from "../../intents/agent-lifecycle";
import { INTENT_AGENT_HOLD_BUSY } from "../../intents/agent-hold-busy";
import type { AgentHoldBusyIntent } from "../../intents/agent-hold-busy";
import { INTENT_VSCODE_COMMAND } from "../../intents/vscode-command";
import type { VscodeCommandIntent } from "../../intents/vscode-command";
import { INTENT_SEND_AGENT_MESSAGE } from "../../intents/send-agent-message";
import type { SendAgentMessageIntent } from "../../intents/send-agent-message";

export function agentEntries(deps: EntryDeps): readonly AnyOperationEntry[] {
  const { dispatcher } = deps;
  const targetOf = createTargetResolver(dispatcher);

  /**
   * Who a message is from, as the receiving agent sees it: the caller's own
   * workspace — where a shell stands, whatever it targets — otherwise the CLI
   * outside any workspace. Taken from the connection, never from the input, so a
   * caller cannot sign as someone else.
   */
  const messageSender = (ctx: OperationContext): string =>
    ctx.workspaceRef === null
      ? "CodeHydra · ch"
      : `CodeHydra · workspace ${workspaceDisplayName(ctx.workspaceRef)}`;

  const runVscodeCommand = (workspaceRef: WorkspaceRef, command: string) =>
    dispatcher.dispatch<VscodeCommandIntent>({
      type: INTENT_VSCODE_COMMAND,
      payload: { workspaceRef, command, args: undefined },
    });

  const session = defineEntry({
    name: "agent.session",
    kind: "command",
    description: "Get the agent server's port and session id for a workspace.",
    instructions:
      "Returns the address of the agent's OWN http server, so a caller can talk to the agent " +
      "directly rather than through CodeHydra. Null when the server is not running — the " +
      "workspace is hibernated, or the agent has not started yet.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) =>
      dispatcher.dispatch<GetAgentSessionIntent>({
        type: INTENT_GET_AGENT_SESSION,
        payload: { workspaceRef: await targetOf(ctx, input) },
      }),
  });

  const restart = defineEntry({
    name: "agent.restart",
    kind: "command",
    description: "Restart a workspace's agent server, preserving its port.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const result = await dispatcher.dispatch<RestartAgentIntent>({
        type: INTENT_RESTART_AGENT,
        payload: { workspaceRef: await targetOf(ctx, input) },
      });
      if (result === undefined) throw new Error("Restart agent returned no result");
      return result;
    },
  });

  const open = defineEntry({
    name: "agent.open",
    kind: "command",
    description: "Open the agent terminal tab in the workspace's editor.",
    instructions: "Focuses the existing terminal when one is already open.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) =>
      runVscodeCommand(await targetOf(ctx, input), "codehydra.openAgent"),
  });

  const close = defineEntry({
    name: "agent.close",
    kind: "command",
    description: "Close the agent terminal tab in the workspace's editor.",
    instructions:
      "Returns { closed } reporting whether a terminal existed at all, NOT whether it has " +
      "finished closing — closing is asynchronous and completes afterwards.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) =>
      runVscodeCommand(await targetOf(ctx, input), "codehydra.closeAgent"),
  });

  const message = defineEntry({
    name: "agent.message",
    kind: "command",
    description: "Send a message to a workspace's running agent.",
    instructions:
      "For the AGENT, not the user: the text lands in the agent's conversation, the way one " +
      "agent session messages another, and the agent reads it at its next opportunity (a busy " +
      "agent between steps, an idle one starts a turn on it). To reach the user instead, use a " +
      "notification or the status bar. The sender is named from where the call comes from " +
      "(the calling workspace, else the CLI). Returns once the agent has taken the message — " +
      "sent, not read. Fails as not found when the workspace has no running agent (hibernated, " +
      "or its agent terminal closed) unless wake is set, which wakes it or reopens the agent " +
      "terminal and waits for the agent to start. A Claude Code session that bypasses permission prompts " +
      "holds the message until its user approves it.",
    input: z.object({
      ...targetFields,
      text: z.string().min(1).describe("The message; `-` on the command line reads standard input"),
      wake: z
        .boolean()
        .optional()
        .default(false)
        .describe("Wake a hibernated workspace, or reopen a closed agent terminal, first"),
    }),
    // Reachable from outside any workspace with an explicit target: the
    // handler resolves the target itself, and signs such a call as the CLI.
    requiresWorkspace: false,
    handler: async (ctx, input) => {
      const result = await dispatcher.dispatch<SendAgentMessageIntent>({
        type: INTENT_SEND_AGENT_MESSAGE,
        payload: {
          workspaceRef: await targetOf(ctx, input),
          text: input.text,
          from: messageSender(ctx),
          wake: input.wake,
        },
      });
      // No agent to take it: the caller named something that is not there.
      if (!result.sent) {
        throw new ApiError("not-found", result.reason ?? "The workspace has no running agent.");
      }
      return null;
    },
  });

  const statusSet = defineEntry({
    name: "agent.status.set",
    kind: "command",
    description: "Report this workspace's agent status as idle or busy.",
    instructions:
      "busy is how an agent waits on its `[bg]` sub-agents: send it, then end the turn, " +
      "and the workspace stays busy until the next prompt (a result arriving, or the " +
      "user's) instead of going idle. Only when no response from the user is awaited. A turn " +
      "that ends with no `[bg]` work left running goes idle as usual. Otherwise the value " +
      "stands until the agent provider next pushes a status change of its own: sent while " +
      "the agent is idle it sticks until the agent next does something, and idle sent " +
      "mid-turn is replaced by the next hook event. busy with notify is for a turn that " +
      "ends on an update for the user while background work runs on (`[bg]` or not): the " +
      "turn's end reads idle, so the user is told, and once they have seen the workspace and " +
      "moved on it reads busy until the next prompt. Never after a question.",
    input: z.object({
      ...targetFields,
      status: z.enum(["idle", "busy"]).describe("Status to report"),
      notify: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "With busy: tell the user first — the turn's end reads idle, busy once they have seen it"
        ),
    }),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const busy = input.status === "busy";
      if (input.notify && !busy) {
        throw new ApiError("usage", "notify goes with busy: an idle turn end already notifies.");
      }
      const workspaceRef = await targetOf(ctx, input);
      if (busy) {
        // Before the nudge: the provider keeps the turn's end from going idle.
        await dispatcher.dispatch<AgentHoldBusyIntent>({
          type: INTENT_AGENT_HOLD_BUSY,
          payload: { workspaceRef, notify: input.notify },
        });
      }
      await dispatcher.dispatch<UpdateAgentStatusIntent>({
        type: INTENT_UPDATE_AGENT_STATUS,
        payload: {
          workspaceRef,
          status: {
            status: input.status,
            counts: { idle: busy ? 0 : 1, busy: busy ? 1 : 0 },
          },
        },
      });
      return null;
    },
  });

  const lifecycle = defineEntry({
    name: "agent.lifecycle",
    kind: "event",
    description: "Report that the agent terminal opened or closed, or its shell's pid.",
    instructions:
      "Sent by the sidekick when it observes the terminal event. It brackets the agent status " +
      "stream and is the completion signal teardown waits on before removing a worktree, so " +
      "only an observer that actually witnessed the terminal event may send it.",
    input: z.object({
      event: z.enum(["open", "close", "pid"]),
      pid: z.number().int().positive().optional(),
    }),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const intent: AgentLifecycleIntent = {
        type: INTENT_AGENT_LIFECYCLE,
        payload: {
          workspaceRef: await targetOf(ctx, {}),
          event: input.event,
          ...(input.pid !== undefined && { pid: input.pid }),
        },
      };
      void dispatcher.dispatch(intent);
      return null;
    },
    // Event: restricted to the observer that can witness it.
  });

  return [session, restart, open, close, message, statusSet, lifecycle];
}
