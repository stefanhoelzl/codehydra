/**
 * OpenWorkspaceOperation - Orchestrates workspace opening.
 *
 * Uses isolated hook contexts with collect() — each hook point returns typed
 * results that are merged field-by-field with conflict detection.
 *
 * Steps:
 * 1. Dispatch project:resolve to get projectId from projectPath
 * 2. "create" → CreateHookResult — worktree creation (fatal)
 *    "provision" → ProvisionHookResult — a genuinely new worktree's one-time
 *     setup: the repository's `after-worktree-created` (best-effort, internal
 *     try/catch)
 *    "prepare" → PrepareHookResult — the environment the workspace runs in, on
 *     every open: the repository's `before-workspace-opened` (best-effort)
 *    "setup" → SetupHookResult — agent server (fatal), started with that
 *     environment
 *    "finalize" → FinalizeHookResult — workspace URL (fatal)
 *
 * On success, builds a Workspace return value and emits a
 * workspace:created domain event.
 *
 * With `hidden: true` the same pipeline runs without the loading row, and ends
 * in workspace:prepared instead: the workspace is open but shown nowhere. A
 * later open of its name without `hidden` shows it — the "show" hook point,
 * then the loading row and workspace:created — instead of running the
 * pipeline again (see `showHidden`).
 *
 * No provider dependencies - hook handlers do the actual work.
 *
 * Contract schemas (item 2): zod is the single source of truth. The payload/result/hook/event
 * schemas are declared once and hung on the operation's `schemas` field; the `Intent`, result,
 * hook, and event types are **derived** from that bundle — never restated.
 */

import { z } from "zod/v4";
import type { DomainEvent } from "./lib/types";
import type { Operation, OperationContext, OperationSchemas, HookContext } from "./lib/operation";
import { type IntentOf } from "./lib/operation";
import type { AgentSpec, ProjectRef, WorkspaceName, WorkspaceRef } from "./contract";
import { ApiError } from "../api/errors";
import { INTENT_DELETE_WORKSPACE, type DeleteWorkspaceIntent } from "./delete-workspace";
import { INTENT_GET_METADATA, type GetMetadataIntent } from "./get-metadata";
import { INTENT_RESOLVE_WORKSPACE, type ResolveWorkspaceIntent } from "./resolve-workspace";
import { Path } from "../utils/path/path";
import { INTENT_OPEN_PROJECT, workspaceIdentityPayloadSchema } from "./contract";
import {
  agentSpecSchema,
  hookCtxSchema,
  projectPathSchema,
  projectRefSchema,
  workspaceDescriptionShape,
  workspaceNameSchema,
  workspacePathSchema,
  workspaceRefSchema,
  workspaceSchema,
  workspaceTargetShape,
} from "./contract";
import {
  INTENT_RESOLVE_PROJECT,
  type ResolveProjectIntent,
  type ResolveProjectResult,
} from "./resolve-project";
import { asProjectRef, makeWorkspaceRef } from "../utils/ref";
import { INTENT_LIST_PROJECTS, type ListProjectsIntent } from "./list-projects";
import type { OpenProjectIntent } from "./open-project";
import { looksLikeGitUrl, matchOpenProject } from "../utils/project-reference";
import { throwHookErrors, mergeHookResults, mergeRecords, onlyDefined } from "./lib/hook-helpers";
import { getErrorMessage } from "../shared/error-utils";
import type { ProjectTypeOptions } from "./project-type-options";
import { descriptionOf } from "../utils/workspace-conversion";

export const INTENT_OPEN_WORKSPACE = "workspace:open" as const;
export const OPEN_WORKSPACE_OPERATION_ID = "open-workspace";

export const EVENT_WORKSPACE_CREATED = "workspace:created" as const;
export const EVENT_WORKSPACE_LOADING = "workspace:loading" as const;
export const EVENT_WORKSPACE_CREATE_FAILED = "workspace:create-failed" as const;
/**
 * A hidden workspace (`hidden: true`) is open: its editor URL is known, so the
 * presenter can mount its frame without a row. Internal — not a workspace
 * event the outside world sees.
 */
export const EVENT_WORKSPACE_PREPARED = "workspace:prepared" as const;

/**
 * CodeHydra's defaults for the workspace environment, beneath whatever the
 * "prepare" hook point returns. A key already in the app's own environment is
 * left out, so it reaches every consumer unchanged: the agent server and the
 * editor inherit that environment, and a default here would override it.
 *
 * `GIT_OPTIONAL_LOCKS=0` stops `git status` from taking `index.lock`, as
 * CodeHydra's own git client and the editor's git extension already do.
 * Without it an agent's `git add` collides with its own and its terminals'
 * status checks, and one killed mid-way (common on Windows) leaves a stale
 * lock behind — for a remote project inside the bare clone, outside the
 * worktree. Worktree `git diff` still takes the lock: git does not count that
 * refresh as optional, and `diff.autoRefreshIndex=false` would list
 * stat-dirty files as modified.
 */
export const WORKSPACE_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
};

/**
 * The workspace environment variable naming the workspace by ref, set on every
 * open over whatever "prepare" returned. Every terminal of the workspace gets
 * it (sidekick applies the workspace environment), and so does everything they
 * start: the process monitor attributes a process to the workspace that
 * started it by it, wherever it has `cd`ed since. The agent already had it.
 */
export const WORKSPACE_REF_ENV_VAR = "_CH_WORKSPACE";

// =============================================================================
// Contract schemas (single source of truth)
// =============================================================================

/** Selected agent backend. Local schema (not in contract); mirrors api-protocol's AgentType. */
const agentTypeSchema = z.enum(["opencode", "claude"]);
type AgentType = z.infer<typeof agentTypeSchema>;

/** Identifies which module dispatched a workspace:open intent. */
export const workspaceOpenSourceSchema = z.enum([
  "ui-ipc",
  "mcp",
  "api-server",
  "auto-workspace",
  "open-project",
  "creation",
]);
export type WorkspaceOpenSource = z.infer<typeof workspaceOpenSourceSchema>;

/** Data for activating an existing (discovered) workspace via workspace:open */
export const existingWorkspaceDataSchema = z
  .object({
    path: workspacePathSchema,
    name: z.string(),
    ...workspaceDescriptionShape,
    metadata: z.record(z.string(), z.string()).readonly(),
  })
  .readonly();
export type ExistingWorkspaceData = z.infer<typeof existingWorkspaceDataSchema>;

export const openWorkspacePayloadSchema = z
  .object({
    workspaceName: z.string(),
    /**
     * The project type's create options (git: `base`, `tracking`), opaque to
     * core. The operation checks them against the type's description and
     * applies its defaults before the first hook point, so every hook sees the
     * checked values here. Only a fresh creation reads them.
     */
    options: z.record(z.string(), z.unknown()).readonly().optional(),
    /** If true, switch to the new workspace. If false, don't steal focus but still switch when
     *  no workspace is active. Default behavior (undefined): switch. */
    stealFocus: z.boolean().optional(),
    /** When set, skip worktree creation and populate context from existing workspace data. */
    existingWorkspace: existingWorkspaceDataSchema.optional(),
    /**
     * Open a new workspace without showing it: the whole pipeline runs (its
     * directory, hooks, agent and editor), but no row appears and nothing
     * outside learns of it — `workspace:prepared` instead of
     * `workspace:loading` / `workspace:created`. A later `workspace:open` of
     * the same name, without `hidden`, shows it: no pipeline runs again; it
     * gets its row, `workspace:created`, and the payload's title options and
     * prompt. A hidden workspace is never persisted across a restart by core:
     * its owner discards it.
     */
    hidden: z.boolean().optional(),
    /**
     * The project's ref, for a project already known to be open.
     *
     * Exactly one of this and `project` is required. In-app callers hold a ref
     * already; a caller working from a name, a path or a URL passes `project` instead.
     */
    projectRef: projectRefSchema.optional(),
    /**
     * Project reference: an open project's name, a local path, or a git URL.
     *
     * Resolved before anything else happens, opening — or cloning — the project
     * when it is not open yet. Creating a workspace in a project you have not
     * opened is a reasonable thing to ask for, and doing it here rather than in
     * each adapter means every surface gets it.
     */
    project: z.string().min(1).optional(),
    /** Which module dispatched this intent. Used by error-notification to skip non-interactive sources. */
    source: workspaceOpenSourceSchema.optional(),
    /**
     * Agent spec: prompt + backend-specific launch config. When the `type` is
     * "claude"/"opencode" it also selects (and persists) the per-workspace
     * backend; "default" or omitted falls back to git metadata / global config.
     */
    agent: agentSpecSchema.optional(),
  })
  .readonly()
  .refine(
    (payload) => payload.projectRef !== undefined || payload.project !== undefined,
    "Either projectRef or project is required"
  );

export const openWorkspaceResultSchema = workspaceSchema;

// =============================================================================
// Per-hook-point schemas
// =============================================================================

/**
 * What the operation decides once, before any hook point runs, and hands every
 * one of them: whether this open creates the workspace, and the name it is
 * opened under.
 */
const openingShape = {
  /**
   * True for a fresh creation (no `existingWorkspace` in the payload); false for
   * a reopen — a wake, or a workspace discovered at project open. A handler that
   * must only act on new worktrees (tagging, provisioning, a first prompt)
   * branches on this rather than re-deriving it from the payload.
   */
  fresh: z.boolean(),
  /** The name the workspace is opened under: the existing one's, or the requested one. */
  workspaceName: workspaceNameSchema,
};

/** Operation-added enrichment for the "create" hook point (resolved project path). */
const createEnrichmentSchema = z.object({
  ...openingShape,
  projectPath: projectPathSchema,
  projectRef: projectRefSchema,
});
const createInputSchema = hookCtxSchema(openWorkspacePayloadSchema, createEnrichmentSchema.shape);

/** Result from the "create" hook point. Fields optional — multiple handlers may each contribute a subset. */
export const createResultSchema = z
  .object({
    workspacePath: workspacePathSchema.optional(),
    metadata: z.record(z.string(), z.string()).readonly().optional(),
    /** How the type describes the workspace — from the handler that created or reopened it. */
    ...workspaceDescriptionShape,
  })
  .readonly();

/**
 * What every hook point after "create" knows about the workspace being opened.
 *
 * The description fields are absent rather than substituted when the type has
 * nothing to say (a git worktree on a detached HEAD has no subtitle), so a
 * consumer never mistakes a stand-in for the real thing.
 */
const workspaceIdentityShape = {
  ...workspaceTargetShape,
  ...openingShape,
  projectRef: projectRefSchema,
  projectPath: projectPathSchema,
  ...workspaceDescriptionShape,
};

/** Operation-added enrichment for the "provision" hook point (merged create results). */
const provisionEnrichmentSchema = z.object(workspaceIdentityShape);
const provisionInputSchema = hookCtxSchema(
  openWorkspacePayloadSchema,
  provisionEnrichmentSchema.shape
);

/** Result from the "provision" hook point. */
export const provisionResultSchema = z
  .object({
    /** Metadata keys this handler wrote, folded into the workspace:created snapshot. */
    metadata: z.record(z.string(), z.string()).readonly().optional(),
  })
  .readonly();

/** Operation-added enrichment for the "prepare" hook point (same as provision's). */
const prepareEnrichmentSchema = z.object(workspaceIdentityShape);
const prepareInputSchema = hookCtxSchema(openWorkspacePayloadSchema, prepareEnrichmentSchema.shape);

/** Result from the "prepare" hook point. */
export const prepareResultSchema = z
  .object({
    /**
     * Environment for everything that runs in the workspace — the agent (its
     * terminal and its server) and the editor's terminals. Held in memory for
     * this open only; nothing persists it.
     */
    env: z.record(z.string(), z.string()).optional(),
  })
  .readonly();

/** Operation-added enrichment for the "setup" hook point (create + prepare results). */
const setupEnrichmentSchema = z.object({
  ...workspaceIdentityShape,
  /** The workspace environment "prepare" produced (`{}` when none). */
  workspaceEnv: z.record(z.string(), z.string()),
});
const setupInputSchema = hookCtxSchema(openWorkspacePayloadSchema, setupEnrichmentSchema.shape);

/** Result from the "setup" hook point. */
export const setupResultSchema = z
  .object({
    envVars: z.record(z.string(), z.string()).optional(),
    /** Selected agent backend, contributed by the active agent module.
     *  Operation-consumed (no sibling requires), so a result — not a capability. */
    agentType: agentTypeSchema.nullable().optional(),
    /** Metadata keys this handler wrote, folded into the create hook's snapshot
     *  so the workspace:created event carries them. Handlers contribute disjoint
     *  keys (`mergeRecords`); a later hook point's keys override an earlier one's. */
    metadata: z.record(z.string(), z.string()).readonly().optional(),
  })
  .readonly();

/** Operation-added enrichment for the "finalize" hook point (create+setup results). */
const finalizeEnrichmentSchema = z.object({
  ...workspaceTargetShape,
  ...openingShape,
  /** The agent terminal's environment: the workspace environment plus the agent's own. */
  envVars: z.record(z.string(), z.string()),
  /** The workspace environment alone, for terminals that are not the agent's. */
  workspaceEnv: z.record(z.string(), z.string()),
  agentType: agentTypeSchema.nullable(),
});
const finalizeInputSchema = hookCtxSchema(
  openWorkspacePayloadSchema,
  finalizeEnrichmentSchema.shape
);

/** Result from the "finalize" hook point. Fields optional — handlers contribute a subset
 *  (the IDE server is the only one producing a URL). */
export const finalizeResultSchema = z
  .object({
    workspaceUrl: z.string().optional(),
    /** Metadata keys this handler wrote — folded in like the setup contributions. */
    metadata: z.record(z.string(), z.string()).readonly().optional(),
  })
  .readonly();

/**
 * Operation-added enrichment for the "show" hook point: the hidden workspace
 * being shown. Runs only for a `workspace:open` that shows a hidden one; its
 * handlers act on what the showing payload adds (a type's create options, the
 * agent spec's prompt), since nothing else of the pipeline runs again.
 */
const showEnrichmentSchema = z.object({
  ...workspaceTargetShape,
  workspaceName: workspaceNameSchema,
  projectRef: projectRefSchema,
  projectPath: projectPathSchema,
});
const showInputSchema = hookCtxSchema(openWorkspacePayloadSchema, showEnrichmentSchema.shape);

/** Result from the "show" hook point: nothing; metadata a handler writes is read back after. */
export const showResultSchema = z.object({}).readonly();

// =============================================================================
// Event payload schemas (events defined in this file)
// =============================================================================

const workspacePreparedSchema = z
  .object({
    workspaceRef: workspaceRefSchema,
    projectRef: projectRefSchema,
    workspaceUrl: z.string(),
  })
  .readonly();

const workspaceCreatedSchema = z
  .object({
    ...workspaceIdentityPayloadSchema.shape,
    ...workspaceDescriptionShape,
    metadata: z.record(z.string(), z.string()).readonly(),
    workspaceUrl: z.string(),
    agent: agentSpecSchema.optional(),
    stealFocus: z.boolean().optional(),
    /** True for a fresh creation; false when re-activating an existing workspace (wake, discovery). */
    fresh: z.boolean(),
    /** Which module dispatched the original intent. */
    source: workspaceOpenSourceSchema.optional(),
  })
  .readonly();

const workspaceLoadingSchema = z
  .object({
    workspaceName: z.string(),
    projectRef: projectRefSchema,
    /** Mirrors the intent's stealFocus. The placeholder row is shown either
     *  way; `false` means it must not become the active workspace. */
    stealFocus: z.boolean().optional(),
  })
  .readonly();

const workspaceCreateFailedSchema = z
  .object({
    workspaceName: z.string(),
    projectRef: projectRefSchema,
    error: z.string(),
    /** Which module dispatched the original intent. */
    source: workspaceOpenSourceSchema.optional(),
  })
  .readonly();

/**
 * This operation's contract bundle. Exported so consumers (and tests) can take a typed view
 * of its hook points and events via `ResolvedHooks<typeof schemas>` / `EventOf<typeof schemas>`.
 */
export const schemas = {
  type: INTENT_OPEN_WORKSPACE,
  payload: openWorkspacePayloadSchema,
  result: openWorkspaceResultSchema,
  hooks: {
    create: { input: createInputSchema, result: createResultSchema },
    provision: { input: provisionInputSchema, result: provisionResultSchema },
    prepare: { input: prepareInputSchema, result: prepareResultSchema },
    setup: { input: setupInputSchema, result: setupResultSchema },
    finalize: { input: finalizeInputSchema, result: finalizeResultSchema },
    show: { input: showInputSchema, result: showResultSchema },
  },
  events: {
    [EVENT_WORKSPACE_CREATED]: workspaceCreatedSchema,
    [EVENT_WORKSPACE_LOADING]: workspaceLoadingSchema,
    [EVENT_WORKSPACE_CREATE_FAILED]: workspaceCreateFailedSchema,
    [EVENT_WORKSPACE_PREPARED]: workspacePreparedSchema,
  },
} satisfies OperationSchemas;

// =============================================================================
// Types derived from the schemas
// =============================================================================

export type OpenWorkspacePayload = z.infer<typeof openWorkspacePayloadSchema>;
export type OpenWorkspaceResult = z.infer<typeof openWorkspaceResultSchema>;
export type OpenWorkspaceIntent = IntentOf<typeof schemas>;

export type CreateHookResult = z.infer<typeof createResultSchema>;
export type ProvisionHookResult = z.infer<typeof provisionResultSchema>;
export type PrepareHookResult = z.infer<typeof prepareResultSchema>;
export type SetupHookResult = z.infer<typeof setupResultSchema>;
export type FinalizeHookResult = z.infer<typeof finalizeResultSchema>;

/** Input context for the "create" hook point (enriched with resolved project path). */
export type CreateHookInput = HookContext & z.infer<typeof createEnrichmentSchema>;
/** Input context for the "provision" hook point (enriched with merged create results). */
export type ProvisionHookInput = HookContext & z.infer<typeof provisionEnrichmentSchema>;
/** Input context for the "prepare" hook point (enriched with merged create results). */
export type PrepareHookInput = HookContext & z.infer<typeof prepareEnrichmentSchema>;
/** Input context for the "setup" hook point (enriched with create + prepare results). */
export type SetupHookInput = HookContext & z.infer<typeof setupEnrichmentSchema>;
/** Input context for the "finalize" hook point (enriched with create+setup results). */
export type FinalizeHookInput = HookContext & z.infer<typeof finalizeEnrichmentSchema>;

/** Input context for the "show" hook point (the hidden workspace being shown). */
export type ShowHookInput = HookContext & z.infer<typeof showEnrichmentSchema>;
export type ShowHookResult = z.infer<typeof showResultSchema>;

export type WorkspacePreparedPayload = z.infer<typeof workspacePreparedSchema>;

export interface WorkspacePreparedEvent extends DomainEvent {
  readonly type: "workspace:prepared";
  readonly payload: WorkspacePreparedPayload;
}

export type WorkspaceCreatedPayload = z.infer<typeof workspaceCreatedSchema>;
export type WorkspaceLoadingPayload = z.infer<typeof workspaceLoadingSchema>;
export type WorkspaceCreateFailedPayload = z.infer<typeof workspaceCreateFailedSchema>;

export interface WorkspaceCreatedEvent extends DomainEvent {
  readonly type: "workspace:created";
  readonly payload: WorkspaceCreatedPayload;
}

export interface WorkspaceLoadingEvent extends DomainEvent {
  readonly type: "workspace:loading";
  readonly payload: WorkspaceLoadingPayload;
}

export interface WorkspaceCreateFailedEvent extends DomainEvent {
  readonly type: "workspace:create-failed";
  readonly payload: WorkspaceCreateFailedPayload;
}

// =============================================================================
// Operation
// =============================================================================

/** See `openingShape`: decided once per open, carried on every hook context. */
type Opening = z.infer<z.ZodObject<typeof openingShape>>;

/** What a pipeline run produced: the workspace, and the agent that runs in it. */
interface PipelineResult {
  readonly workspace: OpenWorkspaceResult;
  readonly agentType: AgentType | null;
  /** Its editor URL (the pipeline fails without one). */
  readonly workspaceUrl: string;
}

/** A workspace opened with `hidden: true`, until a later open shows it. */
interface HiddenWorkspace {
  /** Its pipeline run: settles once it is open (or failed to). */
  readonly opened: Promise<PipelineResult>;
}

/**
 * Whether a showing open may take over the hidden workspace as it is. The
 * hidden one runs the agent it was opened with, launched without options; one
 * asked for another agent, or with launch options (a permission mode, a model,
 * a named agent), needs a workspace launched that way.
 */
function takesOver(spec: AgentSpec | undefined, agentType: AgentType | null): boolean {
  if (spec === undefined || spec.type === "default") return true;
  if (spec.type !== agentType) return false;
  return (
    spec.model === undefined &&
    spec.agentName === undefined &&
    !("permissionMode" in spec && spec.permissionMode !== undefined)
  );
}

export class OpenWorkspaceOperation implements Operation<typeof schemas> {
  readonly id = OPEN_WORKSPACE_OPERATION_ID;
  readonly schemas = schemas;

  /** Workspaces opened hidden and not shown yet, by ref. */
  private readonly hidden = new Map<WorkspaceRef, HiddenWorkspace>();

  constructor(
    /** Every project type's options: what a creation's `options` is checked against. */
    private readonly projectTypes: ProjectTypeOptions
  ) {}

  async execute(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>
  ): Promise<OpenWorkspaceResult> {
    // Before anything else, including the loading row: a reference may name a
    // project that is not open, and opening it can clone from the network. The
    // row would otherwise appear against a project that turns out not to exist.
    const project = await this.resolveProject(ctx);
    const { projectRef, projectPath } = project;
    const { existingWorkspace } = ctx.intent.payload;

    if (existingWorkspace !== undefined && ctx.intent.payload.hidden === true) {
      throw new ApiError("usage", "An existing workspace cannot be opened hidden");
    }
    if (existingWorkspace === undefined) {
      const workspaceRef = makeWorkspaceRef(projectRef, ctx.intent.payload.workspaceName);
      const held = this.hidden.get(workspaceRef);
      if (held !== undefined) {
        if (ctx.intent.payload.hidden === true) {
          throw new ApiError(
            "usage",
            `Workspace '${ctx.intent.payload.workspaceName}' is already open, hidden`
          );
        }
        const shown = await this.showHidden(ctx, project, workspaceRef, held);
        if (shown !== undefined) return shown;
        // Not one to take over (another agent or launch options were asked
        // for): it is gone now, and its name is free for a workspace of its own.
      }
    }

    // A creation's options are checked against the project's type only now
    // that the type is known — a project opened from a URL has none until it
    // is cloned. A foreign option fails the call as the caller's mistake, before
    // the loading row; every hook point then reads the checked values, defaults
    // applied, from the payload. A reopen creates nothing and takes none.
    const intent: OpenWorkspaceIntent =
      existingWorkspace === undefined
        ? {
            ...ctx.intent,
            payload: {
              ...ctx.intent.payload,
              options: this.projectTypes.resolve(projectRef, "create", ctx.intent.payload.options),
            },
          }
        : ctx.intent;
    // Decided once, here, and handed to every hook point: whether this open
    // creates the workspace, and the name it is opened under (an existing
    // workspace's own, or the requested one). The name comes from the payload,
    // NOT from the basename of the workspace path, which is lowercased on
    // Windows and would break case-sensitive name matching.
    const opening: Opening = {
      fresh: existingWorkspace === undefined,
      workspaceName: (existingWorkspace?.name ?? ctx.intent.payload.workspaceName) as WorkspaceName,
    };
    ctx.setLogTarget({
      project: new Path(projectPath).basename,
      ws: opening.workspaceName,
      ...(existingWorkspace !== undefined && { path: existingWorkspace.path }),
    });

    // Announce every fresh worktree creation, foreground or background: the
    // placeholder row is how the user learns a creation started, and gating it
    // on stealFocus left an agent-driven creation invisible until it finished —
    // or visible, depending only on whether the sidebar happened to be expanded
    // (suppress-background-focus). Focus is a separate decision, carried in the
    // payload. Reopens (wake, startup re-discovery) pass existingWorkspace and
    // are not creations: their row already exists. A hidden open has no row.
    if (intent.payload.hidden === true) {
      return this.openHidden(ctx, intent, project, opening);
    }
    if (opening.fresh) this.emitLoading(ctx, projectRef);

    try {
      const { workspace, workspaceUrl } = await this.executeWorkspaceOpen(
        ctx,
        intent,
        project,
        opening
      );
      this.emitCreated(ctx, workspace, workspaceUrl, projectRef, opening.fresh);
      return workspace;
    } catch (error) {
      this.emitCreateFailed(ctx, projectRef, error);
      throw error;
    }
  }

  /**
   * Run the pipeline for a workspace nobody sees yet. It is held until a
   * showing open takes it; its frame mounts from `workspace:prepared`.
   */
  private async openHidden(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>,
    intent: OpenWorkspaceIntent,
    project: ResolveProjectResult,
    opening: Opening
  ): Promise<OpenWorkspaceResult> {
    const workspaceRef = makeWorkspaceRef(project.projectRef, opening.workspaceName);
    const opened = this.executeWorkspaceOpen(ctx, intent, project, opening);
    const held: HiddenWorkspace = { opened };
    this.hidden.set(workspaceRef, held);
    try {
      const { workspace, workspaceUrl } = await opened;
      ctx.emit({
        type: EVENT_WORKSPACE_PREPARED,
        payload: { workspaceRef, projectRef: project.projectRef, workspaceUrl },
      } satisfies WorkspacePreparedEvent);
      return workspace;
    } catch (error) {
      if (this.hidden.get(workspaceRef) === held) this.hidden.delete(workspaceRef);
      throw error;
    }
  }

  /**
   * Show a hidden workspace: its row, `workspace:created`, and what the
   * showing payload adds through the "show" hook point (a type's options, the
   * prompt). The pipeline does not run again; a hidden open still under way is
   * waited for, behind the loading row.
   *
   * Returns undefined when there is no hidden workspace to take over after all
   * — its open failed (its own caller hears of that), or it was deleted since —
   * or when the showing open asked for an agent the hidden one does not run
   * (that one is deleted). Either way the caller opens a new workspace under
   * the name.
   */
  private async showHidden(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>,
    project: ResolveProjectResult,
    workspaceRef: WorkspaceRef,
    held: HiddenWorkspace
  ): Promise<OpenWorkspaceResult | undefined> {
    const { projectRef, projectPath } = project;
    const { payload } = ctx.intent;
    ctx.setLogTarget({ project: new Path(projectPath).basename, ws: payload.workspaceName });
    this.emitLoading(ctx, projectRef);

    let opened: PipelineResult;
    try {
      opened = await held.opened;
    } catch {
      return undefined;
    }
    if (this.hidden.get(workspaceRef) !== held) {
      const error = new Error(`Workspace '${payload.workspaceName}' was shown already`);
      this.emitCreateFailed(ctx, projectRef, error);
      throw error;
    }
    this.hidden.delete(workspaceRef);
    try {
      await ctx.dispatch<ResolveWorkspaceIntent>({
        type: INTENT_RESOLVE_WORKSPACE,
        payload: { workspaceRef },
      });
    } catch {
      // Deleted while hidden (its owner discarded it).
      return undefined;
    }

    if (!takesOver(payload.agent, opened.agentType)) {
      await ctx.dispatch<DeleteWorkspaceIntent>({
        type: INTENT_DELETE_WORKSPACE,
        payload: { workspaceRef, removeWorktree: true, force: true, skipSwitch: true },
      });
      return undefined;
    }

    try {
      const intent: OpenWorkspaceIntent = {
        ...ctx.intent,
        payload: {
          ...payload,
          options: this.projectTypes.resolve(projectRef, "create", payload.options),
        },
      };
      const showCtx: ShowHookInput = {
        intent,
        workspaceRef,
        workspacePath: opened.workspace.path,
        workspaceName: opened.workspace.name as WorkspaceName,
        projectRef,
        projectPath,
      };
      const { errors } = await ctx.hooks.collect("show", showCtx);
      throwHookErrors(errors, "workspace:open show hooks failed");
      // What the "show" handlers wrote (a title, say), as the store holds it now.
      const metadata = await ctx.dispatch<GetMetadataIntent>({
        type: INTENT_GET_METADATA,
        payload: { workspaceRef },
      });
      const workspace: OpenWorkspaceResult = { ...opened.workspace, metadata };
      this.emitCreated(ctx, workspace, opened.workspaceUrl, projectRef, true);
      return workspace;
    } catch (error) {
      this.emitCreateFailed(ctx, projectRef, error);
      throw error;
    }
  }

  /** The placeholder row: how the user learns a creation started. */
  private emitLoading(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>,
    projectRef: ProjectRef
  ): void {
    ctx.emit({
      type: EVENT_WORKSPACE_LOADING,
      payload: {
        workspaceName: ctx.intent.payload.workspaceName,
        projectRef,
        ...(ctx.intent.payload.stealFocus !== undefined && {
          stealFocus: ctx.intent.payload.stealFocus,
        }),
      },
    } satisfies WorkspaceLoadingEvent);
  }

  private emitCreateFailed(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>,
    projectRef: ProjectRef,
    error: unknown
  ): void {
    ctx.emit({
      type: EVENT_WORKSPACE_CREATE_FAILED,
      payload: {
        workspaceName: ctx.intent.payload.workspaceName,
        projectRef,
        error: getErrorMessage(error),
        ...(ctx.intent.payload.source !== undefined && { source: ctx.intent.payload.source }),
      },
    } satisfies WorkspaceCreateFailedEvent);
  }

  /** `workspace:created`: the workspace is open, and shown. */
  private emitCreated(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>,
    workspace: OpenWorkspaceResult,
    workspaceUrl: string,
    projectRef: ProjectRef,
    fresh: boolean
  ): void {
    const { payload } = ctx.intent;
    ctx.emit({
      type: EVENT_WORKSPACE_CREATED,
      payload: {
        projectId: workspace.projectId,
        workspaceName: workspace.name as WorkspaceName,
        workspaceRef: workspace.ref,
        projectRef,
        ...descriptionOf(workspace),
        metadata: workspace.metadata,
        workspaceUrl,
        ...(payload.agent !== undefined && { agent: payload.agent }),
        ...(payload.stealFocus !== undefined && { stealFocus: payload.stealFocus }),
        fresh,
        ...(payload.source !== undefined && { source: payload.source }),
      },
    } satisfies WorkspaceCreatedEvent);
    // No switch here: whether this lands is the presenter's call on workspace:created.
    // Only it knows whether the user is still waiting or left, for another workspace
    // or the creation panel (which looks the same from here).
  }

  /**
   * Turn the payload's project into an open project.
   *
   * A caller holding a ref has already done most of this. A caller with a
   * reference gets it resolved here: an open project matched by name is used
   * as-is, and anything else is opened — which clones it when the reference is
   * a git URL. project:open reports `alreadyOpen` for a project that is already
   * open, so taking this route twice is harmless.
   */
  private async resolveProject(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>
  ): Promise<ResolveProjectResult> {
    const resolve = (projectRef: ProjectRef): Promise<ResolveProjectResult> =>
      ctx.dispatch<ResolveProjectIntent>({
        type: INTENT_RESOLVE_PROJECT,
        payload: { projectRef },
      });
    const { projectRef, project } = ctx.intent.payload;
    if (projectRef !== undefined) return resolve(projectRef);
    if (project === undefined) {
      // Unreachable via the schema's refine; a direct construction could miss it.
      throw new Error("open-workspace requires either projectRef or project");
    }
    // A full ref names an open project exactly.
    const asRef = asProjectRef(project);
    if (asRef !== null) return resolve(asRef);

    const projects = await ctx.dispatch<ListProjectsIntent>({
      type: INTENT_LIST_PROJECTS,
      payload: {} as Record<string, never>,
    });
    const matched = matchOpenProject(projects ?? [], project);
    if (matched !== undefined) {
      if ("error" in matched) throw new Error(matched.error);
      const open = (projects ?? []).find((p) => p.path === matched.path);
      if (open !== undefined) return resolve(open.ref);
    }

    const opened = await ctx.dispatch<OpenProjectIntent>({
      type: INTENT_OPEN_PROJECT,
      payload: looksLikeGitUrl(project)
        ? { git: project }
        : { path: projectPathSchema.parse(project) },
    });
    if (!opened) {
      throw new Error(`Could not open project "${project}"`);
    }
    return resolve(opened.ref);
  }

  /** `intent` is the dispatched one with its options checked: what every hook point is handed. */
  private async executeWorkspaceOpen(
    ctx: OperationContext<OpenWorkspaceIntent, typeof schemas>,
    intent: OpenWorkspaceIntent,
    projResolved: ResolveProjectResult,
    opening: Opening
  ): Promise<PipelineResult> {
    const { projectPath, projectRef } = projResolved;
    const resolvedProjectId = projResolved.projectId;

    // Hook: "create" — worktree creation (fatal on error)
    const createCtx: CreateHookInput = { intent, ...opening, projectPath, projectRef };
    const { results: createResults, errors: createErrors } = await ctx.hooks.collect(
      "create",
      createCtx
    );

    throwHookErrors(createErrors, "workspace:open create hooks failed");

    const create = mergeHookResults(createResults, "create");
    const { workspacePath, metadata } = create;
    const description = descriptionOf(create);
    if (workspacePath === undefined || metadata === undefined) {
      throw new Error("Create hook did not provide all required fields");
    }
    // A creation learns its workspace's path here: complete the log target with it.
    ctx.setLogTarget({
      project: new Path(projectPath).basename,
      ws: opening.workspaceName,
      path: workspacePath,
    });

    // Metadata written by later hook points folds into the create snapshot, so the
    // workspace:created event (and the returned Workspace) carry it. Without this a
    // later write would only surface after a restart re-read the metadata: its
    // workspace:metadata-changed event lands before the row exists and the
    // presenter drops it (presentation-module.ts, EVENT_METADATA_CHANGED).
    const mergedMetadata: Record<string, string> = { ...metadata };

    // The ref names the workspace by the name it is opened under.
    const workspaceRef = makeWorkspaceRef(projectRef, opening.workspaceName);
    const identity = {
      intent,
      ...opening,
      workspaceRef,
      workspacePath,
      projectRef,
      projectPath,
      ...description,
    };

    // Hook: "provision" — a new worktree's one-time setup. Best-effort by
    // contract (the plugin module catches its hooks' failures), so an error here
    // is a bug and fatal like any other.
    const provisionResult = await ctx.hooks.collect("provision", identity);
    throwHookErrors(provisionResult.errors, "workspace:open provision hooks failed");
    Object.assign(
      mergedMetadata,
      mergeRecords(provisionResult.results, "metadata", "workspace:open provision")
    );

    // Hook: "prepare" — the workspace environment, on every open. Runs before
    // "setup" because that is where the agent server starts, and it must start
    // with this environment.
    const prepareResult = await ctx.hooks.collect("prepare", identity);
    throwHookErrors(prepareResult.errors, "workspace:open prepare hooks failed");
    const workspaceEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(WORKSPACE_ENV_DEFAULTS)) {
      if (process.env[name] === undefined) workspaceEnv[name] = value;
    }
    Object.assign(
      workspaceEnv,
      mergeRecords(prepareResult.results, "env", "workspace:open prepare")
    );
    workspaceEnv[WORKSPACE_REF_ENV_VAR] = workspaceRef;

    // Hook: "setup" — the agent (fatal)
    const setupCtx: SetupHookInput = { ...identity, workspaceEnv };
    const setupResult = await ctx.hooks.collect("setup", setupCtx);

    throwHookErrors(setupResult.errors, "workspace:open setup hooks failed");

    // The agent terminal's environment: the workspace environment, overlaid
    // with what the agent contributes — CodeHydra's own variables win a clash.
    // The active agent module also contributes agentType (a result, not a
    // capability — nothing in the hook point requires it).
    const envVars: Record<string, string> = {
      ...workspaceEnv,
      ...mergeRecords(setupResult.results, "envVars", "workspace:open setup"),
    };
    const agentType: AgentType | null =
      onlyDefined(setupResult.results, "agentType", "workspace:open setup") ?? null;
    Object.assign(
      mergedMetadata,
      mergeRecords(setupResult.results, "metadata", "workspace:open setup")
    );

    // Hook 3c: "finalize" — workspace URL (fatal on error)
    const finalizeCtx: FinalizeHookInput = {
      intent,
      ...opening,
      workspaceRef,
      workspacePath,
      envVars,
      workspaceEnv,
      agentType,
    };
    const { errors: finalizeErrors, results: finalizeResults } = await ctx.hooks.collect(
      "finalize",
      finalizeCtx
    );

    throwHookErrors(finalizeErrors, "workspace:open finalize hooks failed");

    Object.assign(
      mergedMetadata,
      mergeRecords(finalizeResults, "metadata", "workspace:open finalize")
    );

    // Only the IDE server contributes a workspace URL; other finalize handlers
    // contribute metadata or nothing at all.
    const workspaceUrl = onlyDefined(finalizeResults, "workspaceUrl", "workspace:open finalize");
    if (!workspaceUrl) {
      throw new Error("Finalize hook did not provide workspaceUrl");
    }

    const resolvedWorkspaceName = opening.workspaceName;
    const projectId = resolvedProjectId;

    const workspace: OpenWorkspaceResult = {
      ref: workspaceRef,
      projectId,
      name: resolvedWorkspaceName,
      ...description,
      metadata: mergedMetadata,
      path: workspacePath,
      url: workspaceUrl,
    };

    // The caller announces it: workspace:created, or for a hidden open
    // workspace:prepared.
    return { workspace, agentType, workspaceUrl };
  }
}
