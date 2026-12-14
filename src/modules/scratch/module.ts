/**
 * ScratchProjectModule - The scratch project type: one built-in project,
 * "Scratch", whose workspaces are plain empty directories for quick questions
 * that belong to no project.
 *
 * A second project type of the shape of `GitProjectModule` (see
 * `fake-project-type.test-utils.ts` for the minimal one): core keeps the
 * registry, the records and the metadata; this module says what exists.
 *
 * - The project lives in `<workspaces root>/Scratch`: a directory per
 *   workspace, named by the type (two random words, `names.ts`). Its ref is
 *   `ch::<machine>::scratch::scratch`. It is opened at every start and cannot
 *   be closed (`permanent`).
 * - A workspace's title is the `title` create option, the dialog's only field
 *   of its own: the type names its workspaces itself (`namesWorkspaces`), and
 *   project:get-option-choices answers with the name the next one gets.
 * - One workspace is kept open hidden (`workspace:open` with `hidden`): the
 *   warm one. Its name is the one get-option-choices answers with, so the New
 *   workspace dialog creates it by showing it — instantly, its editor and
 *   agent already up. Taken, the next one warms. A failing warm-up is retried
 *   (WARM_RETRY_DELAYS_MS), reported once per streak, then left until the
 *   next scratch workspace is created. Never shown, it is discarded: its
 *   directory is listed in `.warm`, and the next start deletes it before
 *   anything else sees it. Quitting waits (bounded) for a warm-up under way:
 *   its agent server, spawned once the agents had stopped, would outlive the
 *   app.
 *
 * Hook registrations:
 * - app:start           → register-project-types: the scratch type's description
 * - project:open        → resolve:  a payload naming the scratch type
 * - project:open        → discover: the workspace directories (leftover warm ones deleted first)
 * - app:ready           → restore:  the saved scratch project → its project:open payload
 * - app:shutdown        → drain:    no more warm-ups; the one under way finishes
 * - project:close       → resolve:  refuses: the project is permanent
 * - workspace:open      → create:   a new directory (titled), or a discovered one
 * - workspace:open      → show:     the warm workspace taken: its title
 * - project:get-option-choices → list: the name the next workspace gets
 * - workspace:delete    → preflight: objects to a directory that holds files
 * - workspace:delete    → delete:   removes the directory
 *
 * Events: app:started opens the project and warms; workspace:created and
 * workspace:deleted of the warm one warm the next; shortcut:key-pressed with
 * Shift+Enter (Alt+X shortcut mode) creates a scratch workspace without the
 * New workspace dialog — the warm one, under its name, when one is warm.
 */

import type { IntentModule } from "../../intents/lib/module";
import type { HookOutput } from "../../intents/lib/operation";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import type { FileSystemBoundary } from "../../boundaries/platform/filesystem";
import type { Logger } from "../../boundaries/platform/logging";
import type { ProjectRef, WorkspaceRef } from "../../intents/contract";
import { projectPathSchema, workspacePathSchema } from "../../intents/contract";
import { defineEvents, defineHooks } from "../../intents/declarations";
import { APP_START_OPERATION_ID } from "../../intents/app-start";
import { APP_READY_OPERATION_ID, EVENT_APP_STARTED } from "../../intents/app-ready";
import { APP_SHUTDOWN_OPERATION_ID } from "../../intents/app-shutdown";
import {
  INTENT_OPEN_PROJECT,
  OPEN_PROJECT_OPERATION_ID,
  type DiscoverHookResult,
  type OpenProjectIntent,
  type ResolveHookResult,
} from "../../intents/open-project";
import { CLOSE_PROJECT_OPERATION_ID } from "../../intents/close-project";
import {
  EVENT_WORKSPACE_CREATED,
  INTENT_OPEN_WORKSPACE,
  OPEN_WORKSPACE_OPERATION_ID,
  type CreateHookResult,
  type OpenWorkspaceIntent,
  type ShowHookResult,
} from "../../intents/open-workspace";
import {
  DELETE_WORKSPACE_OPERATION_ID,
  EVENT_WORKSPACE_DELETED,
  INTENT_DELETE_WORKSPACE,
  type DeleteHookResult,
  type DeleteWorkspaceIntent,
  type PreflightHookResult,
} from "../../intents/delete-workspace";
import {
  GET_WORKSPACE_STATUS_OPERATION_ID,
  type GetStatusHookResult,
} from "../../intents/get-workspace-status";
import {
  GET_OPTION_CHOICES_OPERATION_ID,
  type ListChoicesHookResult,
} from "../../intents/get-option-choices";
import type { ProjectTypeDescription } from "../../intents/project-type-options";
import { ApiError } from "../../api/errors";
import { Path } from "../../utils/path/path";
import { makeProjectRef, makeWorkspaceRef, parseProjectRef, projectRefOf } from "../../utils/ref";
import { toDiscoveredWorkspaces, type RegisteredWorkspace } from "../../utils/workspace-conversion";
import { getErrorMessage } from "../../shared/error-utils";
import type { WorkspacesRoot } from "../workspaces-root/workspaces-root";
import type { ProjectStoreModule } from "../project-store-module";
import {
  REQUIRES_FREE_NAME,
  type RegistryProject,
  type WorkspaceRegistry,
} from "../workspace-registry-module";
import { randomScratchName, type Random } from "./names";
import { EVENT_SHORTCUT_KEY_PRESSED } from "../../intents/shortcut-key";
import { SCRATCH_SHORTCUT_KEY } from "../shortcut-module";

/** The type name, as in the project's ref. */
export const SCRATCH_PROJECT_TYPE = "scratch";

/** What the type names its one project by. */
const SCRATCH_IDENTIFIER = "scratch";

/** The scratch project's ref. */
export const SCRATCH_PROJECT_REF: ProjectRef = makeProjectRef(
  SCRATCH_PROJECT_TYPE,
  SCRATCH_IDENTIFIER
);

/** Whether a project ref is the scratch project's. */
export function isScratchProject(projectRef: string): boolean {
  return parseProjectRef(projectRef)?.type === SCRATCH_PROJECT_TYPE;
}

/** "1 file", "5 files". */
function filesText(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

/** The metadata key a workspace's title is kept under. */
const TITLE_METADATA_KEY = "title";

/** The file, in the scratch directory, naming the warm workspaces not yet taken. */
const WARM_LIST_FILE = ".warm";

/** How long a failed warm-up waits before each retry; past the last it waits for a creation. */
export const WARM_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 300_000];

/** How long quitting waits for a warm-up under way. */
const DRAIN_TIMEOUT_MS = 30_000;

/** The scratch type's description: its one create option, its name, its permanence. */
export const SCRATCH_PROJECT_OPTIONS = {
  type: SCRATCH_PROJECT_TYPE,
  create: {
    title: {
      kind: "text",
      label: "Title",
      description: "The workspace's title (scratch workspaces only).",
      placeholder: "Optional",
    },
  },
  deleteObjections: "a workspace directory that holds files",
  namesWorkspaces: true,
  permanent: true,
} as const satisfies ProjectTypeDescription;

export interface ScratchProjectModuleDeps {
  /** Where the scratch directory lives (`<root>/Scratch`); read when the project opens. */
  readonly workspacesRoot: Pick<WorkspacesRoot, "current">;
  readonly fs: Pick<FileSystemBoundary, "mkdir" | "readdir" | "rm" | "readFile" | "writeFile">;
  readonly store: Pick<ProjectStoreModule, "isOpen">;
  readonly registry: WorkspaceRegistry;
  readonly dispatcher: Pick<Dispatcher, "dispatch">;
  /** Reports a failing warm-up (error tracking), once per streak of failures. */
  readonly reportError: (error: Error) => void;
  readonly logger: Logger;
  /** Random numbers for the names; injected for tests. */
  readonly random?: Random;
  /** How long quitting waits for a warm-up under way; injected for tests. */
  readonly drainTimeoutMs?: number;
}

export function createScratchProjectModule(deps: ScratchProjectModuleDeps): IntentModule {
  const { fs, registry, dispatcher, logger } = deps;

  // Its basename is the project's name in the sidebar.
  const scratchDir = (): Path => new Path(deps.workspacesRoot.current(), "Scratch");
  const projectPath = () => projectPathSchema.parse(scratchDir().toString());
  const project = (): RegistryProject => ({ ref: SCRATCH_PROJECT_REF, path: projectPath() });
  const refOf = (name: string): WorkspaceRef => makeWorkspaceRef(SCRATCH_PROJECT_REF, name);

  // ---------------------------------------------------------------------------
  // The warm workspace
  // ---------------------------------------------------------------------------

  /** The warm workspace's name, from its warm-up starting until it is taken or gone. */
  let warm: string | null = null;
  /** The name get-option-choices answers with while nothing is warm, until it is used. */
  let spareName: string | null = null;
  /** Failed warm-ups in a row; reported once, at the first. */
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let shuttingDown = false;
  /** Set by app:started: nothing warms while startup reopens the workspaces. */
  let started = false;
  /** The previous run's leftovers are swept (see sweepLeftovers). */
  let swept = false;

  function isTaken(name: string): boolean {
    const names = (registry.workspacesOf(SCRATCH_PROJECT_REF) ?? []).map((ws) =>
      ws.name.toLowerCase()
    );
    return (
      names.includes(name) || warm?.toLowerCase() === name || spareName?.toLowerCase() === name
    );
  }

  const freshName = (): string => randomScratchName(isTaken, deps.random);

  async function readWarmList(): Promise<string[]> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(new Path(scratchDir(), WARM_LIST_FILE)));
      return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === "string") : [];
    } catch {
      return [];
    }
  }

  async function writeWarmList(names: readonly string[]): Promise<void> {
    try {
      await fs.writeFile(new Path(scratchDir(), WARM_LIST_FILE), JSON.stringify(names));
    } catch (error) {
      logger.warn("Could not record the warm scratch workspaces", {
        error: getErrorMessage(error),
      });
    }
  }

  /** Remove a name from `.warm`: the workspace is taken, or gone. */
  async function unlistWarm(name: string): Promise<void> {
    const names = await readWarmList();
    if (names.includes(name)) await writeWarmList(names.filter((n) => n !== name));
  }

  /** A creation the shortcut started, until it settles: a second press waits for it. */
  let shortcutCreation: Promise<void> | null = null;

  /**
   * Create a scratch workspace as the dialog would, without it: under the name
   * the dialog would give (the warm workspace's, so it is taken over at once),
   * with the default agent and no title.
   */
  function createFromShortcut(): void {
    if (shortcutCreation !== null || shuttingDown) return;
    const name = warm ?? (spareName ??= freshName());
    shortcutCreation = dispatcher
      .dispatch<OpenWorkspaceIntent>({
        type: INTENT_OPEN_WORKSPACE,
        payload: { projectRef: SCRATCH_PROJECT_REF, workspaceName: name, source: "ui-ipc" },
      })
      .then(
        () => logger.info("Scratch workspace created from the shortcut", { name }),
        (error: unknown) =>
          logger.warn("Could not create a scratch workspace from the shortcut", {
            name,
            error: getErrorMessage(error),
          })
      )
      .finally(() => {
        shortcutCreation = null;
      });
  }

  /** Warm-ups under way: quitting waits for them (see drain). */
  const warming = new Set<Promise<void>>();

  /** Open the next warm workspace, unless one is warm, a retry is pending, or the app quits. */
  function warmUp(): Promise<void> {
    const run = warmOnce();
    warming.add(run);
    void run.finally(() => warming.delete(run));
    return run;
  }

  async function warmOnce(): Promise<void> {
    if (!started || shuttingDown || warm !== null || retryTimer !== undefined) return;
    const name = spareName ?? freshName();
    spareName = null;
    warm = name;
    await writeWarmList([...(await readWarmList()), name]);
    try {
      await dispatcher.dispatch<OpenWorkspaceIntent>({
        type: INTENT_OPEN_WORKSPACE,
        payload: {
          projectRef: SCRATCH_PROJECT_REF,
          workspaceName: name,
          hidden: true,
          source: "auto-workspace",
        },
      });
      failures = 0;
      logger.info("Scratch workspace warm", { name });
    } catch (error) {
      if (warm === name) warm = null;
      await discard(name);
      failures++;
      logger.warn("Could not warm a scratch workspace", {
        name,
        attempt: failures,
        error: getErrorMessage(error),
      });
      if (failures === 1)
        deps.reportError(error instanceof Error ? error : new Error(String(error)));
      const delay = WARM_RETRY_DELAYS_MS[failures - 1];
      if (delay !== undefined && !shuttingDown) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void warmUp();
        }, delay);
        retryTimer.unref?.();
      }
      // Past the last delay: wait for the next creation (see the events below).
    }
  }

  /** How many entries a workspace's folder holds: what deleting it loses. */
  async function fileCount(workspacePath: string): Promise<number> {
    try {
      return (await fs.readdir(new Path(workspacePath))).length;
    } catch {
      // Gone already: nothing to lose.
      return 0;
    }
  }

  /** Delete a warm workspace nobody took: tracked or not, its directory goes. */
  async function discard(name: string): Promise<void> {
    try {
      await dispatcher.dispatch<DeleteWorkspaceIntent>({
        type: INTENT_DELETE_WORKSPACE,
        payload: {
          workspaceRef: refOf(name),
          removeWorktree: true,
          force: true,
          skipSwitch: true,
          ignoreWarnings: true,
        },
      });
    } catch {
      // Never tracked (its open failed before): only the directory is left.
    }
    await fs.rm(new Path(scratchDir(), name), { recursive: true, force: true }).catch(() => {});
    await unlistWarm(name);
  }

  /**
   * Delete the warm workspaces a previous run left (it quit before they were
   * taken). Once per run, at the first discovery: project:open discovers again
   * for a project already open (app:started opens it after restore did), and by
   * then `.warm` lists this run's own warm workspace.
   */
  async function sweepLeftovers(): Promise<void> {
    if (swept) return;
    swept = true;
    const names = (await readWarmList()).filter((name) => name !== warm);
    if (names.length === 0) return;
    for (const name of names) {
      await fs.rm(new Path(scratchDir(), name), { recursive: true, force: true }).catch(() => {});
      // The editor's workspace file, which its delete would have removed.
      await fs
        .rm(new Path(scratchDir(), `${name}.code-workspace`), { force: true })
        .catch(() => {});
    }
    await writeWarmList(warm === null ? [] : [warm]);
    logger.info("Removed warm scratch workspaces left from the last run", { count: names.length });
  }

  /** A scratch workspace was created: a pause after failed warm-ups ends. */
  function resumeAfterCreation(): void {
    if (retryTimer !== undefined) return;
    if (failures >= WARM_RETRY_DELAYS_MS.length + 1) failures = 0;
    void warmUp();
  }

  // ---------------------------------------------------------------------------
  // Workspaces
  // ---------------------------------------------------------------------------

  /** The workspace directories in the scratch directory, as the registry holds them. */
  async function listWorkspaces(): Promise<RegisteredWorkspace[]> {
    let entries;
    try {
      entries = await fs.readdir(scratchDir());
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory && !entry.name.startsWith("."))
      .map((entry) => ({
        name: entry.name,
        path: new Path(scratchDir(), entry.name),
        metadata: {},
      }));
  }

  /** The workspace's title from the checked create options, if one was given. */
  function titleOf(options: Readonly<Record<string, unknown>> | undefined): string | undefined {
    const title = options?.["title"];
    return typeof title === "string" && title.trim() !== "" ? title.trim() : undefined;
  }

  return {
    name: "scratch",
    events: defineEvents({
      [EVENT_APP_STARTED]: {
        handler: async (): Promise<void> => {
          try {
            await dispatcher.dispatch<OpenProjectIntent>({
              type: INTENT_OPEN_PROJECT,
              payload: { path: projectPath(), type: SCRATCH_PROJECT_TYPE },
            });
          } catch (error) {
            logger.warn("Could not open the Scratch project", { error: getErrorMessage(error) });
            return;
          }
          started = true;
          void warmUp();
        },
      },
      [EVENT_WORKSPACE_CREATED]: {
        handler: async (event): Promise<void> => {
          const { workspaceRef, workspaceName, fresh } = event.payload;
          if (!isScratchProject(projectRefOf(workspaceRef))) return;
          if (spareName === workspaceName) spareName = null;
          if (warm === workspaceName) {
            warm = null;
            await unlistWarm(workspaceName);
          }
          // A reopen (startup, wake) creates nothing: no reason to warm.
          if (fresh) resumeAfterCreation();
        },
      },
      [EVENT_SHORTCUT_KEY_PRESSED]: {
        handler: async (event): Promise<void> => {
          if (event.payload.key === SCRATCH_SHORTCUT_KEY && started) createFromShortcut();
        },
      },
      [EVENT_WORKSPACE_DELETED]: {
        handler: async (event): Promise<void> => {
          const { workspaceRef } = event.payload;
          if (!isScratchProject(projectRefOf(workspaceRef)) || warm === null) return;
          if (workspaceRef !== refOf(warm)) return;
          // Deleted before it was taken (an open for another agent replaced it).
          const name = warm;
          warm = null;
          await unlistWarm(name);
          void warmUp();
        },
      },
    }),
    hooks: defineHooks({
      [APP_START_OPERATION_ID]: {
        "register-project-types": {
          handler: async () => ({ result: SCRATCH_PROJECT_OPTIONS }),
        },
      },

      // Drain, not stop: a warm-up under way spawns its agent server late in
      // workspace:open, so one finishing after the agents stopped would leave
      // that server running past the app. Waiting here lets stop find it.
      [APP_SHUTDOWN_OPERATION_ID]: {
        drain: {
          handler: async (): Promise<void> => {
            shuttingDown = true;
            clearTimeout(retryTimer);
            retryTimer = undefined;
            if (warming.size === 0) return;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timedOut = new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(true), deps.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
            });
            const finished = Promise.all([...warming]).then(() => false);
            if (await Promise.race([finished, timedOut])) {
              logger.warn("Shutting down with a scratch workspace still warming");
            }
            clearTimeout(timer);
          },
        },
      },

      [OPEN_PROJECT_OPERATION_ID]: {
        resolve: {
          handler: async (ctx): Promise<HookOutput<ResolveHookResult>> => {
            if (ctx.intent.payload.type !== SCRATCH_PROJECT_TYPE) return {};
            const path = projectPath();
            const resolved = {
              projectPath: path,
              type: SCRATCH_PROJECT_TYPE,
              config: {},
              identifier: SCRATCH_IDENTIFIER,
            };
            if (deps.store.isOpen(path)) return { result: { ...resolved, alreadyOpen: true } };
            await fs.mkdir(scratchDir());
            return { result: resolved };
          },
        },

        discover: {
          handler: async (ctx): Promise<HookOutput<DiscoverHookResult>> => {
            if (!isScratchProject(ctx.projectRef)) return {};
            await sweepLeftovers();
            const found = await listWorkspaces();
            registry.openProject(project());
            await Promise.all(found.map((ws) => registry.track(project(), ws)));
            return { result: { workspaces: toDiscoveredWorkspaces(found) } };
          },
        },
      },

      [APP_READY_OPERATION_ID]: {
        restore: {
          handler: async (ctx) => {
            if (ctx.type !== SCRATCH_PROJECT_TYPE) return { result: {} };
            return { result: { payload: { path: projectPath(), type: SCRATCH_PROJECT_TYPE } } };
          },
        },
      },

      [CLOSE_PROJECT_OPERATION_ID]: {
        resolve: {
          handler: async (ctx) => {
            if (!isScratchProject(ctx.projectRef)) return { result: {} };
            throw new ApiError("usage", "The Scratch project cannot be closed");
          },
        },
      },

      [OPEN_WORKSPACE_OPERATION_ID]: {
        create: {
          requires: REQUIRES_FREE_NAME,
          handler: async (ctx): Promise<HookOutput<CreateHookResult>> => {
            if (!isScratchProject(ctx.projectRef)) return {};
            const path = new Path(scratchDir(), ctx.workspaceName);
            const title = ctx.fresh ? titleOf(ctx.intent.payload.options) : undefined;
            const ws: RegisteredWorkspace = {
              name: ctx.workspaceName,
              path,
              metadata: title !== undefined ? { [TITLE_METADATA_KEY]: title } : {},
            };
            if (ctx.fresh) {
              await fs.mkdir(path);
              await registry.trackCreated(project(), ws);
            } else {
              await registry.track(project(), ws);
            }
            return {
              result: {
                workspacePath: workspacePathSchema.parse(path.toString()),
                metadata: ws.metadata,
              },
            };
          },
        },

        // The warm workspace is taken: it gets the title the dialog asked for.
        show: {
          handler: async (ctx): Promise<HookOutput<ShowHookResult>> => {
            if (!isScratchProject(ctx.projectRef)) return { result: {} };
            const title = titleOf(ctx.intent.payload.options);
            if (title !== undefined) {
              await registry.setMetadata(new Path(ctx.workspacePath), TITLE_METADATA_KEY, title);
            }
            return { result: {} };
          },
        },
      },

      [GET_OPTION_CHOICES_OPERATION_ID]: {
        list: {
          handler: async (ctx): Promise<HookOutput<ListChoicesHookResult>> => {
            if (!isScratchProject(ctx.projectRef)) return {};
            // The warm workspace's name, so the dialog takes it over; while
            // nothing is warm, one kept until it is used.
            const name = warm ?? (spareName ??= freshName());
            return { result: { name } };
          },
        },
      },

      // What a delete would lose, so the remove dialog warns of it.
      [GET_WORKSPACE_STATUS_OPERATION_ID]: {
        get: {
          handler: async (ctx): Promise<HookOutput<GetStatusHookResult>> => {
            if (!isScratchProject(projectRefOf(ctx.workspaceRef))) return {};
            const count = await fileCount(ctx.workspacePath);
            if (count === 0) return { result: {} };
            return { result: { statusDescription: `Holds ${filesText(count)}` } };
          },
        },
      },

      [DELETE_WORKSPACE_OPERATION_ID]: {
        preflight: {
          handler: async (ctx): Promise<HookOutput<PreflightHookResult>> => {
            if (!isScratchProject(ctx.projectRef)) return {};
            // Only removing the directory loses files; force is an explicit
            // teardown and ignoreWarnings the caller's opt-out — a confirmed
            // remove dialog sets it, so the user's "Remove" goes through.
            const { removeWorktree, force, ignoreWarnings } = ctx.intent.payload;
            if (!removeWorktree || force || ignoreWarnings === true) return { result: {} };
            const count = await fileCount(ctx.workspacePath);
            if (count === 0) return { result: {} };
            return { result: { blocked: true, reason: `it holds ${filesText(count)}` } };
          },
        },
        delete: {
          handler: async (ctx): Promise<HookOutput<DeleteHookResult>> => {
            if (!isScratchProject(ctx.projectRef)) return {};
            const path = new Path(ctx.workspacePath);
            if (!ctx.intent.payload.removeWorktree) {
              registry.untrack(path, "closed");
              return { result: {} };
            }
            try {
              await fs.rm(path, { recursive: true, force: true });
            } catch (error) {
              if (ctx.intent.payload.force) registry.untrack(path, "deleted");
              return { result: { error: getErrorMessage(error) } };
            }
            registry.untrack(path, "deleted");
            return { result: {} };
          },
        },
      },
    }),
  };
}
