/**
 * Workspace registry entries.
 *
 * These carry the divergence resolutions from planning/CLI.md. Where MCP and the
 * API server previously disagreed, one behavior is defined here and any
 * remaining difference is expressed as an adapter `defaults`/`pick` rather than
 * as a second implementation.
 */

import { z } from "zod/v4";
import { ApiError } from "../errors";
import { defineEntry } from "../types";
import type { AnyOperationEntry } from "../types";
import type { EntryDeps } from "./deps";
import { createReferenceResolver, createTargetResolver, targetFields } from "./target";
import type { AgentSpec, PromptModel } from "../../intents/contract";
import type { DeletionProgress, Workspace } from "../../shared/api/types";

import { INTENT_GET_WORKSPACE_STATUS } from "../../intents/get-workspace-status";
import type { GetWorkspaceStatusIntent } from "../../intents/get-workspace-status";
import { INTENT_GET_METADATA } from "../../intents/get-metadata";
import type { GetMetadataIntent } from "../../intents/get-metadata";
import {
  HIBERNATED_AT_METADATA_KEY,
  HIBERNATED_METADATA_KEY,
  INTENT_HIBERNATE_WORKSPACE,
  readHibernatedAt,
} from "../../intents/hibernate-workspace";
import type { HibernateWorkspaceIntent } from "../../intents/hibernate-workspace";
import { INTENT_WAKE_WORKSPACE } from "../../intents/wake-workspace";
import type { WakeWorkspaceIntent } from "../../intents/wake-workspace";
import { INTENT_OPEN_WORKSPACE } from "../../intents/open-workspace";
import type { OpenWorkspaceIntent } from "../../intents/open-workspace";
import { INTENT_DELETE_WORKSPACE } from "../../intents/delete-workspace";
import type { DeleteWorkspaceIntent } from "../../intents/delete-workspace";
import { INTENT_SWITCH_WORKSPACE } from "../../intents/switch-workspace";
import type { SwitchWorkspaceIntent } from "../../intents/switch-workspace";
import { projectRefOf } from "../../utils/ref";
import { WAKEUP_INSTRUCTIONS, hasWakeupFields, toWakeup, wakeupOptionFields } from "./wakeup";

/** `workspace.switch`'s `reason` when the user's New workspace form kept the view. */
export const SWITCH_BLOCKED_BY_CREATION_FORM =
  "the user is filling in the New workspace form; switch again once they are done";

/** The agent options `workspace.create` accepts, as the caller typed them. */
export interface AgentInput {
  readonly prompt?: string | undefined;
  readonly agent?: string | undefined;
  readonly model?: string | undefined;
  readonly permissionMode?: string | undefined;
  readonly agentName?: string | undefined;
}

/**
 * Split a `provider/model` reference into the contract's `PromptModel`.
 *
 * The command line wants one token, the contract wants two fields. Split on the
 * FIRST slash so a model id that contains slashes (`anthropic/claude-x/beta`)
 * keeps them. Claude reads only `modelID` (server-manager projects the spec onto
 * `--model`), so a bare id is accepted there and the provider is a placeholder;
 * OpenCode addresses models as `provider/model` and cannot guess one.
 */
function parseModel(model: string, backend: "claude" | "opencode"): PromptModel {
  const slash = model.indexOf("/");
  if (slash > 0 && slash < model.length - 1) {
    return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
  }
  if (backend === "opencode") {
    throw new ApiError(
      "usage",
      `Invalid model "${model}" for opencode: use 'provider/model', e.g. 'anthropic/claude-sonnet-4-5'.`
    );
  }
  return { providerID: "anthropic", modelID: model };
}

/**
 * Build the typed AgentSpec arm from the create input.
 *
 * The creation panel emits a backend-specific arm carrying prompt, model,
 * permission mode and named agent; this is the same projection for callers that
 * come in through the CLI, MCP or the API server, so the two surfaces offer the same
 * options. Only with no backend named at all do we fall back to the option-less
 * "default" arm — which is why an option that needs a backend is a usage error
 * rather than a silent drop.
 */
export function buildAgentSpec(input: AgentInput): AgentSpec | undefined {
  const { prompt, agent, model, permissionMode, agentName } = input;

  if (agent === undefined) {
    const needsBackend = [
      ["model", model],
      ["permissionMode", permissionMode],
      ["agentName", agentName],
    ].find(([, value]) => value !== undefined);
    if (needsBackend) {
      throw new ApiError(
        "usage",
        `${needsBackend[0]} needs an agent backend — pass agent=claude or agent=opencode.`
      );
    }
    return prompt === undefined ? undefined : { type: "default", prompt };
  }

  if (agent !== "claude" && agent !== "opencode") {
    throw new ApiError("usage", `Unknown agent "${agent}", expected "claude" or "opencode".`);
  }

  const parsed = model === undefined ? undefined : parseModel(model, agent);

  if (agent === "opencode") {
    if (permissionMode !== undefined) {
      throw new ApiError("usage", "permissionMode is a Claude option; opencode does not take one.");
    }
    return {
      type: "opencode",
      ...(prompt !== undefined && { prompt }),
      ...(parsed !== undefined && { model: parsed }),
      ...(agentName !== undefined && { agentName }),
    };
  }

  return {
    type: "claude",
    ...(prompt !== undefined && { prompt }),
    ...(parsed !== undefined && { model: parsed }),
    ...(permissionMode !== undefined && { permissionMode }),
    ...(agentName !== undefined && { agentName }),
  };
}

/** Build a human-readable failure from a terminal deletion-progress event. */
function formatDeletionFailure(progress: DeletionProgress): string {
  const blockers = progress.blockingProcesses;
  if (blockers && blockers.length > 0) {
    const list = blockers.map((p) => `pid ${p.pid} (${p.name})`).join(", ");
    return `Workspace deletion blocked by ${blockers.length} process(es): ${list}`;
  }
  const stepErrors = progress.operations
    .filter((op) => op.error)
    .map((op) => `${op.label}: ${op.error}`);
  if (stepErrors.length > 0) {
    return `Workspace deletion failed: ${stepErrors.join("; ")}`;
  }
  return "Workspace deletion failed";
}

export function workspaceEntries(deps: EntryDeps): readonly AnyOperationEntry[] {
  const { dispatcher } = deps;
  const projectTypes = deps.projectTypes;
  const targetOf = createTargetResolver(dispatcher);

  /**
   * Turn a workspace reference into a path. A name is the ergonomic form —
   * `ch ws switch test-0` beats pasting a worktree path — and a path still
   * works, so a workspace that has not been listed yet stays reachable.
   */
  const resolveReference = createReferenceResolver(dispatcher);

  const status = defineEntry({
    name: "workspace.status",
    kind: "command",
    description:
      "Get workspace status: the project type's status and, when deleting would lose work, its statusDescription (git: clean, dirty, unmerged, dirty-unmerged), agent status, hibernation and wakeup script.",
    instructions:
      "hibernatedAt is when the workspace was hibernated (ISO-8601 UTC); null while it is awake.",
    input: z.object({
      ...targetFields,
      refresh: z
        .boolean()
        .optional()
        .describe("Fetch the remote before reading status (best-effort)."),
    }),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const workspaceRef = await targetOf(ctx, input);
      const result = await dispatcher.dispatch<GetWorkspaceStatusIntent>({
        type: INTENT_GET_WORKSPACE_STATUS,
        payload: {
          workspaceRef,
          ...(typeof input.refresh === "boolean" && { refresh: input.refresh }),
        },
      });
      if (!result) throw new Error("Get workspace status returned no result");
      const metadata = await dispatcher.dispatch<GetMetadataIntent>({
        type: INTENT_GET_METADATA,
        payload: { workspaceRef },
      });
      const hibernated = metadata?.[HIBERNATED_METADATA_KEY] === "true";
      return {
        ...result,
        hibernated,
        // A hibernated workspace always has a time (the hibernation module
        // backfills a missing one on project open); should it still lack a
        // valid one, it reads as now, as in the sidebar (where it is logged).
        hibernatedAt: hibernated
          ? (readHibernatedAt(metadata?.[HIBERNATED_AT_METADATA_KEY]) ?? new Date().toISOString())
          : null,
        wakeup: await deps.wakeups.show(workspaceRef),
      };
    },
  });

  const hibernate = defineEntry({
    name: "workspace.hibernate",
    kind: "command",
    description: "Hibernate a workspace, freeing its view and agent server.",
    instructions:
      "Tears down the workspace's view and agent server to free resources while keeping the " +
      "git worktree on disk. The workspace stays listed and can be brought back with wake. " +
      "Returns { started: true } once hibernation has begun; teardown completes in the background. " +
      "Pass wakeup or wakeupBlocking (a script) and/or timeout to set the workspace's wakeup first, replacing " +
      "the one it had as a whole; without any wakeup field, a wakeup it already has stays. " +
      WAKEUP_INSTRUCTIONS,
    input: z.object({
      ...targetFields,
      wakeup: z
        .string()
        .optional()
        .describe(
          "Wakeup script, run every poll tick while hibernated, that decides when it wakes"
        ),
      wakeupBlocking: z
        .string()
        .optional()
        .describe(
          "Blocking wakeup script, run once from hibernation: its return wakes the workspace " +
            "(instead of wakeup)"
        ),
      ...wakeupOptionFields,
    }),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const workspaceRef = await targetOf(ctx, input);
      if (input.wakeup !== undefined && input.wakeupBlocking !== undefined) {
        throw new ApiError("usage", "wakeup and wakeupBlocking are two kinds of script: pass one");
      }
      const wakeupInput = {
        ...input,
        script: input.wakeup ?? input.wakeupBlocking,
        ...(input.wakeupBlocking !== undefined && { blocking: true }),
      };
      if (hasWakeupFields(wakeupInput)) {
        await deps.wakeups.set(workspaceRef, toWakeup(wakeupInput));
      }
      const intent: HibernateWorkspaceIntent = {
        type: INTENT_HIBERNATE_WORKSPACE,
        payload: { workspaceRef },
      };
      const handle = dispatcher.dispatch(intent);
      if (!(await handle.accepted)) return { started: false };
      await handle;
      return { started: true };
    },
  });

  const wake = defineEntry({
    name: "workspace.wake",
    kind: "command",
    description: "Wake a hibernated workspace and bring it back online.",
    instructions:
      "Clears the hibernated flag, recreates the view and restarts the agent server. " +
      "Returns the reopened workspace. Does not steal focus.",
    input: z.object(targetFields),
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const result = await dispatcher.dispatch<WakeWorkspaceIntent>({
        type: INTENT_WAKE_WORKSPACE,
        payload: {
          workspaceRef: await targetOf(ctx, input),
          stealFocus: false,
          source: "mcp",
        },
      });
      if (!result) throw new Error("Wake workspace returned no result");
      return result as Workspace;
    },
  });

  // The project types' options sit between these core fields, where git's
  // `base` and `tracking` always were, so the schema reads as it always has.
  const createHead = {
    // Divergence 4: optional, inferred from the caller when absent, so the MCP
    // caller can target a project and the API server caller can stay implicit.
    project: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Project: an open project's name or ref, a local path, or a git URL. " +
          "Opened (or cloned) if it is not open yet. Omit to use the caller's own project."
      ),
    name: z.string().min(1).describe("Name for the new workspace (becomes the branch name)"),
  };
  const createTail = {
    prompt: z.string().min(1).optional().describe("Initial prompt to send once created."),
    // Divergence 5: the rich shape is the definition; MCP now sees it too.
    agent: z.string().min(1).optional().describe("Agent backend to launch: claude or opencode."),
    model: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Model for the initial prompt: 'provider/model' (opencode requires the provider; " +
          "claude accepts a bare model id)."
      ),
    permissionMode: z
      .string()
      .min(1)
      .optional()
      .describe("Claude permission mode to start in, e.g. 'plan'. Requires agent=claude."),
    agentName: z
      .string()
      .min(1)
      .optional()
      .describe("Named agent (persona) to launch. Requires an agent backend."),
    stealFocus: z.boolean().optional().default(false).describe("Switch to the new workspace."),
  };
  /** The input as the handler is typed against: the core fields. */
  const createCore = z.object({ ...createHead, ...createTail });
  projectTypes.reserve("create", Object.keys(createCore.shape));
  let createInput: typeof createCore | undefined;

  const create = defineEntry({
    name: "workspace.create",
    kind: "command",
    description: "Create a new workspace in a project.",
    instructions:
      "Creates the workspace in its project (for git: a worktree) and brings it online. Omit " +
      "project to create the workspace in the caller's own project; pass one to target another " +
      "(use project list to discover their refs). Which options a project takes depends on its " +
      "type; an option its type does not declare is a usage error.",
    // Read on first use, not at construction: the project types answer at app
    // start, after the registry is built. The extended schema has the core
    // fields' types plus the types' options, read back with `projectTypes.pick`.
    get input(): typeof createCore {
      createInput ??= z.object({
        ...createHead,
        ...projectTypes.inputShape("create"),
        ...createTail,
      }) as unknown as typeof createCore;
      return createInput;
    },
    get trailingPositionals(): readonly string[] {
      const positional = projectTypes.positional("create");
      return positional === undefined ? [] : [positional];
    },
    requiresWorkspace: false,
    handler: async (ctx, input) => {
      // A reference is passed straight through: resolving it — including
      // opening or cloning a project that is not open — belongs to the
      // operation, so every surface gets the same behavior rather than each
      // adapter reimplementing it.
      const project = input.project;
      if (project === undefined && ctx.workspaceRef === null) {
        throw new ApiError(
          "usage",
          "No project given, and no workspace to infer one from. " +
            "Run this from inside a workspace, or name a project."
        );
      }

      const agentSpec = buildAgentSpec(input);

      const intent: OpenWorkspaceIntent = {
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          // The caller's own project is the one its ref extends.
          ...(project !== undefined
            ? { project }
            : ctx.workspaceRef !== null && { projectRef: projectRefOf(ctx.workspaceRef) }),
          workspaceName: input.name,
          // Opaque to core: checked against the project's type, and handed to
          // that type's handlers, by workspace:open.
          options: projectTypes.pick("create", input),
          ...(agentSpec !== undefined && { agent: agentSpec }),
          stealFocus: input.stealFocus,
          source: "mcp",
        },
      };
      const result = await dispatcher.dispatch(intent);
      if (!result) throw new Error("Create workspace returned no result");
      return result as Workspace;
    },
  });

  const deleteTail = {
    // Divergence 3: the API server surface gains this.
    ignoreWarnings: z.boolean().optional().default(false),
    // Divergence 2: blocking is the single behavior; opt out per call.
    wait: z.boolean().optional().default(true),
  };
  const deleteCore = z.object({ ...targetFields, ...deleteTail });
  projectTypes.reserve("delete", Object.keys(deleteCore.shape));
  let deleteInput: typeof deleteCore | undefined;

  /** What each project type's delete preflight objects to, for the instructions. */
  const objections = (): string => {
    const named = projectTypes
      .descriptions()
      .filter((description) => description.deleteObjections !== undefined)
      .map((description) => `for ${description.type}: ${description.deleteObjections}`);
    return named.length === 0 ? "" : ` (${named.join("; ")})`;
  };

  const remove = defineEntry({
    name: "workspace.delete",
    kind: "command",
    description: "Delete a workspace: terminate its agent and remove it from its project.",
    // Read on first use, like the input: the project types describe what they
    // object to at app start.
    get instructions(): string {
      return (
        "This removes the entire workspace, not a label — to change or clear a workspace's " +
        "display title use the title command, NOT this one. Fails if the project's type " +
        `objects to the delete${objections()} — pass ignoreWarnings to override — or if ` +
        "processes block its removal. Which options a workspace takes depends on its " +
        "project's type; an option its type does not declare is a usage error."
      );
    },
    get input(): typeof deleteCore {
      deleteInput ??= z.object({
        ...targetFields,
        ...projectTypes.inputShape("delete"),
        ...deleteTail,
      }) as unknown as typeof deleteCore;
      return deleteInput;
    },
    requiresWorkspace: true,
    handler: async (ctx, input) => {
      const workspaceRef = await targetOf(ctx, input);
      const waiter = input.wait ? deps.awaitDeletion(workspaceRef) : undefined;

      try {
        const intent: DeleteWorkspaceIntent = {
          type: INTENT_DELETE_WORKSPACE,
          payload: {
            workspaceRef,
            options: projectTypes.pick("delete", input),
            force: false,
            removeWorktree: true,
            ignoreWarnings: input.ignoreWarnings,
          },
        };
        const handle = dispatcher.dispatch(intent);
        if (!(await handle.accepted)) return { started: false };

        // Preflight failures reject the handle (no terminal event is emitted).
        await handle;
        if (!waiter) return { started: true };

        // Blocker and shutdown failures resolve the handle but report hasErrors
        // through the terminal event, so the real outcome only arrives here.
        const progress = await waiter.outcome;
        if (progress.hasErrors) throw new Error(formatDeletionFailure(progress));
        return { started: true };
      } finally {
        waiter?.release();
      }
    },
  });

  const switchTo = defineEntry({
    name: "workspace.switch",
    kind: "command",
    description: "Make a workspace the active one.",
    instructions:
      "Brings the workspace to the front in the sidebar and shows its editor. Accepts a name or " +
      "a path. Focus follows by default; pass focus false to switch without taking the window. " +
      "While the user is filling in the New workspace form, the switch does not happen and the " +
      "result is switched false with a reason.",
    input: z.object({
      workspace: z
        .string()
        .min(1)
        .describe(
          "Workspace to switch to: its name (your own project first), <project>::<name>, or its ref"
        ),
      project: z
        .string()
        .min(1)
        .optional()
        .describe("Project to look the workspace name up in: its name, path, origin or ref"),
      focus: z.boolean().optional().default(true).describe("Take window focus as well"),
    }),
    // The target is named outright, so this works from anywhere.
    requiresWorkspace: false,
    handler: async (ctx, input) => {
      const workspaceRef = await resolveReference(ctx, input.workspace, input.project);
      const handle = dispatcher.dispatch<SwitchWorkspaceIntent>({
        type: INTENT_SWITCH_WORKSPACE,
        payload: { workspaceRef, focus: input.focus },
      });
      // The one interceptor that cancels a switch keeps an edited New workspace
      // form on screen: not a failure, so the call succeeds and says so.
      if (!(await handle.accepted)) {
        return { switched: false, reason: SWITCH_BLOCKED_BY_CREATION_FORM };
      }
      await handle;
      return { switched: true };
    },
  });

  return [status, hibernate, wake, create, remove, switchTo];
}
