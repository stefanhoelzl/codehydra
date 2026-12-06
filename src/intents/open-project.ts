/**
 * OpenProjectOperation - Orchestrates project opening.
 *
 * Runs 4 sequential hook points using collect() for isolated contexts:
 * 1. "resolve": clone if URL, validate git; the project's type, config + identifier → ResolveHookResult
 * 2. "register": generate ID, store state, persist type + config → RegisterHookResult
 * 3. "discover": find existing workspaces → DiscoverHookResult
 * 4. "backfill": fill in metadata the discovered workspaces lack, persisted by
 *    the handler → BackfillHookResult (the keys it wrote, merged into the
 *    workspaces before they are announced). Best-effort; skipped when the
 *    project was already open.
 *
 * The operation mediates data flow between hook points — only pure data
 * flows through contexts. Providers are module dependencies via closure.
 *
 * After hooks, emits project:opened (the discovered workspaces, none opened
 * yet), switches to the first awake workspace when nothing is active, then
 * dispatches workspace:open per awake workspace (best-effort, one at a time,
 * the active one first).
 *
 * Contract schemas (item 2): zod is the single source of truth. The payload/result/hook/event
 * schemas are declared once and hung on the operation's `schemas` field; the `Intent` and
 * result types are **derived** from that bundle via `IntentOf`/`z.infer` — never restated.
 */

import { z } from "zod/v4";
import type { DomainEvent } from "./lib/types";
import type { Operation, OperationContext, OperationSchemas, HookContext } from "./lib/operation";
import { type IntentOf } from "./lib/operation";
import type { Project } from "../shared/api/types";
import {
  projectSchema,
  projectIdSchema,
  projectPathSchema,
  projectRefSchema,
  discoveredWorkspaceSchema,
  hookCtxSchema,
} from "./contract";
import type { DiscoveredWorkspace, WorkspaceRef } from "./contract";
import { INTENT_OPEN_PROJECT } from "./contract";
import {
  INTENT_OPEN_WORKSPACE,
  type OpenWorkspaceIntent,
  type ExistingWorkspaceData,
} from "./open-workspace";
import { activeWorkspaceRef } from "./lib/active-workspace";
import { HIBERNATED_METADATA_KEY } from "./hibernate-workspace";
import { descriptionOf, toIpcWorkspaces } from "../utils/workspace-conversion";
import { makeProjectRef } from "../utils/ref";
import { Path } from "../utils/path/path";
import { compareDisplayNames } from "../shared/ui-state";
import { throwHookErrors, onlyDefined } from "./lib/hook-helpers";
import { getErrorMessage } from "../shared/error-utils";

// Defined in ./contract so open-workspace can import it without a module cycle;
// re-exported here so this stays the obvious place to find it.
export { INTENT_OPEN_PROJECT };
export const OPEN_PROJECT_OPERATION_ID = "open-project";

export const EVENT_PROJECT_OPENED = "project:opened" as const;
export const EVENT_PROJECT_OPEN_FAILED = "project:open-failed" as const;
export const EVENT_CLONE_PROGRESS = "clone:progress" as const;

// =============================================================================
// Contract schemas (single source of truth)
// =============================================================================

/**
 * A project type's name (e.g. "git"). The project store files each project
 * under it and routes the project back to that type's module.
 */
export const projectTypeSchema = z.string().min(1);

export const openProjectPayloadSchema = z
  .object({
    /** Absolute local filesystem path. Set by projects.open. */
    path: projectPathSchema.optional(),
    /** Git URL or shorthand (e.g. "org/repo"). Set by the creation module's clone sub-dialog. */
    git: z.string().optional(),
    /**
     * True when the user is adding this project right now (the creation module's
     * folder picker or clone sub-dialog). Absent for the same operation re-run on a
     * project already known: startup restore and auto-workspace.
     *
     * The distinction exists because those are the same intent with the same payload
     * otherwise, and the add-project worktree picker must only interrupt a person who
     * is standing at the dialog.
     */
    initial: z.boolean().optional(),
    /**
     * The project type to open `path` as, for a type whose projects are not
     * recognized from the path (scratch). Absent: whichever type claims the
     * path or URL (git). A type's handlers leave a payload naming another type alone.
     */
    type: projectTypeSchema.optional(),
  })
  .readonly();

/** `null` result = user canceled the folder dialog (select-folder returned no path). */
export const openProjectResultSchema = projectSchema.nullable();

// -----------------------------------------------------------------------------
// Hook result schemas
// -----------------------------------------------------------------------------

/** Result returned by handlers on the "select-folder" hook point. */
export const selectFolderHookResultSchema = z
  .object({
    folderPath: projectPathSchema.nullable(),
  })
  .readonly();

/** Result returned by handlers on the "prepare" hook point. */
export const prepareHookResultSchema = z
  .object({
    /** If true, user canceled — abort the open operation. */
    canceled: z.boolean().optional(),
  })
  .readonly();

/**
 * A project type's own description of a project. Opaque to core: the project
 * store persists it and hands it back, and only the type's module reads it.
 */
export const projectTypeConfigSchema = z.record(z.string(), z.unknown()).readonly();

export type ProjectType = z.infer<typeof projectTypeSchema>;
export type ProjectTypeConfig = z.infer<typeof projectTypeConfigSchema>;

/** Result returned by handlers on the "resolve" hook point. */
export const resolveHookResultSchema = z
  .object({
    /** Optional when using collect() — handler may skip via self-selection. */
    projectPath: projectPathSchema.optional(),
    remoteUrl: z.string().optional(),
    /** The project's type, from the module that resolved it. */
    type: projectTypeSchema.optional(),
    /** That type's opaque description of the project, persisted by the project store. */
    config: projectTypeConfigSchema.optional(),
    /**
     * What the type names the project by, derived from its config: the part of
     * the project's ref after its type (`ch::local::<type>::<identifier>`).
     */
    identifier: z.string().min(1).optional(),
    /** If true, the project is already open — skip workspace:open and event emission. */
    alreadyOpen: z.boolean().optional(),
  })
  .readonly();

/** Result returned by handlers on the "discover" hook point. */
export const discoverHookResultSchema = z
  .object({
    workspaces: z.array(discoveredWorkspaceSchema).readonly(),
    defaultBaseBranch: z.string().optional(),
  })
  .readonly();

/**
 * Result returned by handlers on the "backfill" hook point: the metadata each
 * handler wrote, by workspace name. Two handlers writing the same key of the
 * same workspace is a wiring bug.
 */
export const backfillHookResultSchema = z
  .object({
    metadata: z.record(z.string(), z.record(z.string(), z.string()).readonly()).readonly(),
  })
  .readonly();

/** Result returned by handlers on the "register" hook point. */
export const registerHookResultSchema = z
  .object({
    /** Optional when using collect() — handler may skip via self-selection. */
    projectId: projectIdSchema.optional(),
    name: z.string().optional(),
    /** If true, the project is already open — skip workspace:open and event emission. */
    alreadyOpen: z.boolean().optional(),
  })
  .readonly();

// -----------------------------------------------------------------------------
// Hook input enrichment + whole-context schemas
// -----------------------------------------------------------------------------

/** Operation-added enrichment for the "discover" hook point. */
const discoverEnrichmentSchema = z.object({
  projectPath: projectPathSchema,
  projectRef: projectRefSchema,
});

/** Runtime whole-context validation schema for "discover". */
export const discoverHookInputSchema = hookCtxSchema(
  openProjectPayloadSchema,
  discoverEnrichmentSchema.shape
);

/** Operation-added enrichment for the "backfill" hook point. */
const backfillEnrichmentSchema = z.object({
  projectPath: projectPathSchema,
  projectRef: projectRefSchema,
  projectId: projectIdSchema,
  workspaces: z.array(discoveredWorkspaceSchema).readonly(),
});

/** Runtime whole-context validation schema for "backfill". */
export const backfillHookInputSchema = hookCtxSchema(
  openProjectPayloadSchema,
  backfillEnrichmentSchema.shape
);

/** Operation-added enrichment for the "register" hook point. */
const registerEnrichmentSchema = z.object({
  projectPath: projectPathSchema,
  projectRef: projectRefSchema,
  remoteUrl: z.string().optional(),
  /** The type and config the "resolve" hook reported; the project store persists them. */
  type: projectTypeSchema.optional(),
  config: projectTypeConfigSchema.optional(),
});

/** Runtime whole-context validation schema for "register". */
export const registerHookInputSchema = hookCtxSchema(
  openProjectPayloadSchema,
  registerEnrichmentSchema.shape
);

// -----------------------------------------------------------------------------
// Event payload schemas (events this file owns)
// -----------------------------------------------------------------------------

export const projectOpenedPayloadSchema = z
  .object({
    project: projectSchema,
    /** Original intent path, for idempotency reset. */
    path: projectPathSchema.optional(),
    /** Original intent git URL, for idempotency reset. */
    git: z.string().optional(),
  })
  .readonly();

export const projectOpenFailedPayloadSchema = z
  .object({
    /** Original intent path, for idempotency reset. */
    path: projectPathSchema.optional(),
    /** Original intent git URL, for idempotency reset. */
    git: z.string().optional(),
    /** Reason the open failed (error message, "already-open" or "canceled"). */
    reason: z.string(),
  })
  .readonly();

export const cloneProgressPayloadSchema = z
  .object({
    stage: z.string(),
    progress: z.number(),
    name: z.string(),
    url: z.string(),
  })
  .readonly();

/**
 * Progress frame the "resolve" hook yields while cloning (data only, no closure) —
 * its `frames` schema, validated by the dispatcher. The operation adds the `url` it
 * knows and emits `clone:progress`.
 */
export const cloneProgressFrameSchema = z
  .object({
    stage: z.string(),
    progress: z.number(),
    name: z.string(),
  })
  .readonly();
export type CloneProgressFrame = z.infer<typeof cloneProgressFrameSchema>;

/** These hook points receive the bare (possibly folder-resolved) intent. */
const bareOpenHookInputSchema = hookCtxSchema(openProjectPayloadSchema, {});

/**
 * This operation's contract bundle. Exported so consumers (and tests) can take a typed view
 * of its hook points and events via `ResolvedHooks<typeof schemas>` / `EventOf<typeof schemas>`.
 */
export const schemas = {
  type: INTENT_OPEN_PROJECT,
  payload: openProjectPayloadSchema,
  result: openProjectResultSchema,
  hooks: {
    "select-folder": { input: bareOpenHookInputSchema, result: selectFolderHookResultSchema },
    prepare: { input: bareOpenHookInputSchema, result: prepareHookResultSchema },
    resolve: {
      input: bareOpenHookInputSchema,
      result: resolveHookResultSchema,
      frames: cloneProgressFrameSchema,
    },
    register: { input: registerHookInputSchema, result: registerHookResultSchema },
    discover: { input: discoverHookInputSchema, result: discoverHookResultSchema },
    backfill: { input: backfillHookInputSchema, result: backfillHookResultSchema },
  },
  events: {
    [EVENT_PROJECT_OPENED]: projectOpenedPayloadSchema,
    [EVENT_PROJECT_OPEN_FAILED]: projectOpenFailedPayloadSchema,
    [EVENT_CLONE_PROGRESS]: cloneProgressPayloadSchema,
  },
} satisfies OperationSchemas;

// =============================================================================
// Types derived from the schemas
// =============================================================================

export type OpenProjectPayload = z.infer<typeof openProjectPayloadSchema>;
export type OpenProjectIntent = IntentOf<typeof schemas>;

export type SelectFolderHookResult = z.infer<typeof selectFolderHookResultSchema>;
export type PrepareHookResult = z.infer<typeof prepareHookResultSchema>;
export type ResolveHookResult = z.infer<typeof resolveHookResultSchema>;
export type DiscoverHookResult = z.infer<typeof discoverHookResultSchema>;
export type BackfillHookResult = z.infer<typeof backfillHookResultSchema>;
export type RegisterHookResult = z.infer<typeof registerHookResultSchema>;

/** Input context for the "discover" hook point. */
export type DiscoverHookInput = HookContext & z.infer<typeof discoverEnrichmentSchema>;

/** Input context for the "backfill" hook point. */
export type BackfillHookInput = HookContext & z.infer<typeof backfillEnrichmentSchema>;

/** Input context for the "register" hook point. */
export type RegisterHookInput = HookContext & z.infer<typeof registerEnrichmentSchema>;

export type ProjectOpenedPayload = z.infer<typeof projectOpenedPayloadSchema>;
export type ProjectOpenFailedPayload = z.infer<typeof projectOpenFailedPayloadSchema>;
export type CloneProgressPayload = z.infer<typeof cloneProgressPayloadSchema>;

export interface ProjectOpenedEvent extends DomainEvent {
  readonly type: "project:opened";
  readonly payload: ProjectOpenedPayload;
}

export interface ProjectOpenFailedEvent extends DomainEvent {
  readonly type: typeof EVENT_PROJECT_OPEN_FAILED;
  readonly payload: ProjectOpenFailedPayload;
}

export interface CloneProgressEvent extends DomainEvent {
  readonly type: typeof EVENT_CLONE_PROGRESS;
  readonly payload: CloneProgressPayload;
}

// =============================================================================
// Operation
// =============================================================================

export class OpenProjectOperation implements Operation<typeof schemas> {
  readonly id = OPEN_PROJECT_OPERATION_ID;
  readonly schemas = schemas;

  async execute(ctx: OperationContext<OpenProjectIntent, typeof schemas>): Promise<Project | null> {
    const { intent } = ctx;

    // Intent-origin fields for idempotency reset events
    const origin = {
      ...(intent.payload.path !== undefined && { path: intent.payload.path }),
      ...(intent.payload.git !== undefined && { git: intent.payload.git }),
    };

    try {
      const project = await this.open(ctx, origin);
      if (project === null) {
        // Cancelled (folder dialog, or a prepare hook such as declining git init):
        // still release the idempotency key, or every later open of this path
        // would wait on it forever.
        ctx.emit({
          type: EVENT_PROJECT_OPEN_FAILED,
          payload: { ...origin, reason: "canceled" },
        } satisfies ProjectOpenFailedEvent);
      }
      return project;
    } catch (e) {
      // Emit failed event so idempotency key is released on error
      ctx.emit({
        type: EVENT_PROJECT_OPEN_FAILED,
        payload: {
          ...origin,
          reason: getErrorMessage(e),
        },
      } satisfies ProjectOpenFailedEvent);
      throw e;
    }
  }

  private async open(
    ctx: OperationContext<OpenProjectIntent, typeof schemas>,
    origin: Pick<ProjectOpenFailedPayload, "path" | "git">
  ): Promise<Project | null> {
    const { intent } = ctx;

    // 0. Select folder: when no path or git URL provided, run "select-folder" hook
    let effectiveIntent = intent;
    if (!intent.payload.path && !intent.payload.git) {
      const selectCtx: HookContext = { intent };
      const { results: selectResults, errors: selectErrors } = await ctx.hooks.collect(
        "select-folder",
        selectCtx
      );
      throwHookErrors(selectErrors, "project:open select-folder hooks failed");
      const folderPath = onlyDefined(selectResults, "folderPath", "project:open select-folder");
      if (!folderPath) {
        return null; // User canceled dialog
      }
      // Construct effective intent with the selected path
      effectiveIntent = {
        ...intent,
        payload: { ...intent.payload, path: folderPath },
      };
    }

    // 0.5. Prepare: give modules a chance to prepare the directory (e.g., git init)
    // Only runs for local paths, not git URLs
    if (effectiveIntent.payload.path && !effectiveIntent.payload.git) {
      const prepareCtx: HookContext = { intent: effectiveIntent };
      const { results: prepareResults, errors: prepareErrors } = await ctx.hooks.collect(
        "prepare",
        prepareCtx
      );
      throwHookErrors(prepareErrors, "project:open prepare hooks failed");
      if (prepareResults.some((r) => r.canceled)) return null;
    }

    // The resolve hook streams clone progress by yielding CloneProgressFrame data;
    // the operation adds the url it knows and emits clone:progress (operation owns emits).
    const gitUrl = effectiveIntent.payload.git ?? "";
    const emitCloneProgress = (frame: CloneProgressFrame): void => {
      void ctx.emit({
        type: EVENT_CLONE_PROGRESS,
        payload: { ...frame, url: gitUrl },
      } satisfies CloneProgressEvent);
    };

    // 1. Resolve: clone if URL, validate git, return projectPath + remoteUrl
    const resolveCtx: HookContext = { intent: effectiveIntent };
    const { results: resolveResults, errors: resolveErrors } = await ctx.hooks.collect(
      "resolve",
      resolveCtx,
      {
        onYield: emitCloneProgress,
      }
    );
    throwHookErrors(resolveErrors, "project:open resolve hooks failed");
    const projectPath = onlyDefined(resolveResults, "projectPath", "project:open resolve");
    const resolvedRemoteUrl = onlyDefined(resolveResults, "remoteUrl", "project:open resolve");
    const projectType = onlyDefined(resolveResults, "type", "project:open resolve");
    const projectConfig = onlyDefined(resolveResults, "config", "project:open resolve");
    const identifier = onlyDefined(resolveResults, "identifier", "project:open resolve");
    let alreadyOpen = resolveResults.some((r) => r.alreadyOpen);
    if (!projectPath) {
      throw new Error("Resolve hook did not provide projectPath");
    }
    if (projectType === undefined || identifier === undefined) {
      throw new Error(`No project type resolved for ${projectPath}`);
    }

    // The project's identity: its type, and what that type names it by
    const projectRef = makeProjectRef(projectType, identifier);

    // 2. Register: generate ID, store state, persist
    const registerCtx: RegisterHookInput = {
      intent: effectiveIntent,
      projectPath,
      projectRef,
      ...(resolvedRemoteUrl !== undefined && { remoteUrl: resolvedRemoteUrl }),
      ...(projectType !== undefined && { type: projectType }),
      ...(projectConfig !== undefined && { config: projectConfig }),
    };
    const { results: registerResults, errors: registerErrors } = await ctx.hooks.collect(
      "register",
      registerCtx
    );
    throwHookErrors(registerErrors, "project:open register hooks failed");
    const projectId = onlyDefined(registerResults, "projectId", "project:open register");
    const name = onlyDefined(registerResults, "name", "project:open register");
    if (registerResults.some((r) => r.alreadyOpen)) alreadyOpen = true;
    if (!projectId) {
      throw new Error("Register hook did not provide projectId");
    }

    // 3. Discover: find existing workspaces
    const discoverCtx: DiscoverHookInput = { intent: effectiveIntent, projectPath, projectRef };
    const { results: discoverResults, errors: discoverErrors } = await ctx.hooks.collect(
      "discover",
      discoverCtx
    );
    throwHookErrors(discoverErrors, "project:open discover hooks failed");
    const discovered = discoverResults.flatMap((r) => r.workspaces);
    const workspaces = alreadyOpen
      ? discovered
      : await this.backfill(ctx, {
          intent: effectiveIntent,
          projectPath,
          projectRef,
          projectId,
          workspaces: discovered,
        });
    const defaultBaseBranch = onlyDefined(
      discoverResults,
      "defaultBaseBranch",
      "project:open discover"
    );

    // Build Project return value
    let project: Project = {
      ref: projectRef,
      id: projectId,
      path: projectPath,
      name: name ?? new Path(projectPath).basename,
      workspaces: toIpcWorkspaces(workspaces, projectId, projectRef),
      ...(defaultBaseBranch !== undefined && { defaultBaseBranch }),
      ...(resolvedRemoteUrl !== undefined && { remoteUrl: resolvedRemoteUrl }),
    };

    // When already open, register + discover ran (idempotent) but skip side effects
    if (!alreadyOpen) {
      // Announce the project before opening anything: its rows appear at once,
      // each awake one loading until its workspace:created (or
      // workspace:create-failed) arrives. Opening every workspace takes a
      // while — git and an agent start each, one after another.
      const event: ProjectOpenedEvent = {
        type: EVENT_PROJECT_OPENED,
        payload: { project, ...origin },
      };
      ctx.emit(event);

      const urlByRef = await this.openDiscoveredWorkspaces(ctx, project);

      // The caller gets each opened workspace's IDE server URL.
      // Hibernated workspaces stay URL-less.
      project = {
        ...project,
        workspaces: project.workspaces.map((w) => {
          const url = urlByRef.get(w.ref);
          return url !== undefined ? { ...w, url } : w;
        }),
      };
    } else {
      // Project already open — emit failed event so idempotency key is released
      ctx.emit({
        type: EVENT_PROJECT_OPEN_FAILED,
        payload: { ...origin, reason: "already-open" },
      } satisfies ProjectOpenFailedEvent);
    }

    return project;
  }

  /**
   * Run the "backfill" hook point and merge what its handlers wrote into the
   * discovered workspaces' metadata, so the announcement carries it.
   * Best-effort: a failing handler (logged by the dispatcher) leaves its
   * workspaces as discovered.
   */
  private async backfill(
    ctx: OperationContext<OpenProjectIntent, typeof schemas>,
    backfillCtx: BackfillHookInput
  ): Promise<readonly DiscoveredWorkspace[]> {
    const { results } = await ctx.hooks.collect("backfill", backfillCtx);
    const written = new Map<string, Record<string, string>>();
    for (const result of results) {
      for (const [name, metadata] of Object.entries(result.metadata)) {
        const merged = written.get(name) ?? {};
        for (const [key, value] of Object.entries(metadata)) {
          if (key in merged) {
            throw new Error(`project:open backfill: two handlers wrote ${key} of ${name}`);
          }
          merged[key] = value;
        }
        written.set(name, merged);
      }
    }
    return backfillCtx.workspaces.map((workspace) => {
      const metadata = written.get(workspace.name);
      return metadata === undefined
        ? workspace
        : { ...workspace, metadata: { ...workspace.metadata, ...metadata } };
    });
  }

  /**
   * Open a just-announced project's awake workspaces, best-effort, and return
   * each opened workspace's IDE server URL by ref.
   */
  private async openDiscoveredWorkspaces(
    ctx: OperationContext<OpenProjectIntent, typeof schemas>,
    project: Project
  ): Promise<Map<WorkspaceRef, string>> {
    // Hibernated workspaces stay inert — no view + agent init runs; they
    // appear in the sidebar with the hibernation indicator. The rest open
    // in sidebar order, so the rows fill in top to bottom.
    const pending = project.workspaces
      .filter((w) => w.metadata[HIBERNATED_METADATA_KEY] !== "true")
      .sort((a, b) => compareDisplayNames(a.name, b.name));

    // Open one at a time (best-effort), the active workspace first: asked
    // before each open, so switching to a row still loading moves it to
    // the front of the queue.
    const urlByRef = new Map<WorkspaceRef, string>();
    while (pending.length > 0) {
      const activeRef = await activeWorkspaceRef(ctx.dispatch);
      const activeIndex = activeRef === null ? -1 : pending.findIndex((w) => w.ref === activeRef);
      const [workspace] = pending.splice(Math.max(activeIndex, 0), 1);
      if (workspace === undefined) break;
      try {
        const existingWorkspace: ExistingWorkspaceData = {
          path: workspace.path,
          name: workspace.name,
          ...descriptionOf(workspace),
          metadata: workspace.metadata,
        };

        const openWsIntent: OpenWorkspaceIntent = {
          type: INTENT_OPEN_WORKSPACE,
          payload: {
            workspaceName: workspace.name,
            existingWorkspace,
            projectRef: project.ref,
            stealFocus: false,
            source: "open-project",
          },
        };

        const opened = await ctx.dispatch(openWsIntent);
        if (opened?.url !== undefined) {
          urlByRef.set(opened.ref, opened.url);
        }
      } catch {
        // Best-effort: individual workspace:open failures don't fail the
        // project open (workspace:create-failed marks the row)
      }
    }

    return urlByRef;
  }
}
