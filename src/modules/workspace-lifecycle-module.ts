/**
 * WorkspaceLifecycleModule — the single owner of transient per-workspace
 * lifecycle facts that are contributed to `workspace:resolve`.
 *
 * "Transient" means the fact has a start and an end within one dispatch;
 * "contributed to resolve" means other modules read it and nobody else stores
 * it. Persistent domain facts (hibernated, metadata, branch) and module-internal
 * plumbing stay with their owners.
 *
 * Two facts live here:
 * - `closing` — which teardown pipeline currently owns a workspace (see
 *   `workspaceClosingSchema` in intents/contract)
 * - which workspace is active — the `active` flag on resolve, and the ref
 *   `workspace:get-active` returns
 *
 * ## Why this exists
 *
 * Workspace teardown used to race the rest of the app. Nothing marked a
 * workspace as off-limits, so while `workspace:delete` was removing the git
 * worktree, other subsystems happily kept working in that directory — most
 * damagingly an in-flight `workspace:get-status` spawning `git status` with the
 * doomed worktree as its CWD. On Windows that makes `git worktree remove` fail
 * with "Permission denied" on the directory itself, which surfaces to the user
 * as a failed delete that succeeds on retry.
 *
 * The pattern was already present, privately, in api-server-module (a
 * `deletingWorkspaces` set gating sidekick reconnects). This module lifts it out
 * so every holder of a handle under the workspace can see the same fact.
 *
 * Hooks:
 * - resolve-workspace → resolve: contribute `closing` and `active`
 * - get-active-workspace → get: return the active ref
 * - switch-workspace → activate: record the new active surface
 * - delete-workspace → shutdown: claim the workspace ("delete", or "close" for
 *     the runtime-only teardown that project:close dispatches); clear active
 * - hibernate-workspace → shutdown: claim the workspace ("hibernate"); clear
 *     active
 * - open-workspace → create: note the open as in flight, until
 *     workspace:created or workspace:create-failed
 * - app-shutdown → drain: wait (bounded) until no "delete" claim is left, so
 *     quitting does not cut a confirmed deletion off half done, and until no
 *     open is in flight, so "stop" does not take the agent server from under it
 *
 * Interceptor:
 * - workspace:open from project:open → canceled once the app shuts down: the
 *     workspaces a project still has queued are opened by the next start
 *
 * Events:
 * - workspace:switched → track the active workspace
 * - workspace:deleted, workspace:delete-failed,
 *   workspace:hibernated, workspace:hibernate-failed → release the claim. All
 *   four are terminal and always emitted, which includes the confirm-cancel and
 *   hibernate-failure paths.
 *
 * ## Ordering
 *
 * The claim is taken in the "shutdown" hook point rather than at dispatch: the
 * remove-confirmation dialog runs its own dirty/unmerged check while it is open,
 * and claiming at dispatch would gate the very check the dialog exists to show.
 * Post-confirm is early enough — the teardown work that races the app all
 * happens after this point.
 *
 * Within "shutdown", handlers are unordered: the claim provides
 * `WORKSPACE_CLAIMED_CAPABILITY`, and every teardown that must start after it
 * requires it — directly (the agent resolver, the api-server's terminal close)
 * or through a capability those provide (the agents need `agent`, the frame
 * release `agent-stopped`).
 *
 * An unsatisfied requirement *skips* a handler silently, so the claim provides
 * on every path: it is a synchronous map write that cannot fail on a validated
 * path. Were it ever to throw, the teardown would abort before "release" and
 * "delete" anyway (see DeleteWorkspaceOperation), so skipping its dependents
 * loses nothing.
 */

import type { IntentModule } from "../intents/lib/module";
import type { IntentInterceptor } from "../intents/lib/dispatcher";
import type { Intent } from "../intents/lib/types";
import type { HookOutput } from "../intents/lib/operation";
import type { WorkspaceClosing, WorkspaceLocator, WorkspaceRef } from "../intents/contract";
import {
  GET_ACTIVE_WORKSPACE_OPERATION_ID,
  type GetActiveWorkspaceHookResult,
} from "../intents/get-active-workspace";
import {
  SWITCH_WORKSPACE_OPERATION_ID,
  EVENT_WORKSPACE_SWITCHED,
  type SwitchWorkspaceHookResult,
} from "../intents/switch-workspace";
import { RESOLVE_WORKSPACE_OPERATION_ID, type StateHookResult } from "../intents/resolve-workspace";
import {
  DELETE_WORKSPACE_OPERATION_ID,
  EVENT_WORKSPACE_DELETED,
  EVENT_WORKSPACE_DELETE_FAILED,
  type ShutdownHookResult,
} from "../intents/delete-workspace";
import {
  HIBERNATE_WORKSPACE_OPERATION_ID,
  EVENT_WORKSPACE_HIBERNATED,
  EVENT_WORKSPACE_HIBERNATE_FAILED,
  type HibernateShutdownHookResult,
} from "../intents/hibernate-workspace";
import {
  OPEN_WORKSPACE_OPERATION_ID,
  INTENT_OPEN_WORKSPACE,
  EVENT_WORKSPACE_CREATED,
  EVENT_WORKSPACE_CREATE_FAILED,
  type CreateHookResult,
} from "../intents/open-workspace";
import { APP_SHUTDOWN_OPERATION_ID } from "../intents/app-shutdown";
import { defineEvents, defineHooks, isIntent } from "../intents/declarations";
import { makeWorkspaceRef } from "../utils/ref";
import type { Logger } from "../boundaries/platform/logging-types";

/**
 * Capability the delete/hibernate "shutdown" claim provides. Teardown that must
 * not start before the workspace is marked closing requires it.
 */
export const WORKSPACE_CLAIMED_CAPABILITY = "workspace-claimed";

// =============================================================================
// Module Factory
// =============================================================================

/**
 * How long app:shutdown waits for confirmed deletions to finish. Long enough for
 * the release sweep's worst case (SIGTERM, 5s, SIGKILL, 5s) plus the worktree
 * removal; short enough that a hung deletion cannot keep a closed app alive.
 */
const DRAIN_TIMEOUT_MS = 30_000;

/**
 * How long app:shutdown waits for workspaces being opened. Short: nothing is
 * lost when one is cut off, and it may be waiting for a plugin hook that only
 * "stop" cancels.
 */
const OPEN_DRAIN_TIMEOUT_MS = 5_000;

export interface WorkspaceLifecycleModuleDeps {
  readonly logger: Logger;
  /** Overrides DRAIN_TIMEOUT_MS (tests). */
  readonly drainTimeoutMs?: number;
  /** Overrides OPEN_DRAIN_TIMEOUT_MS (tests). */
  readonly openDrainTimeoutMs?: number;
}

/** Create the workspace lifecycle module. */
export function createWorkspaceLifecycleModule(deps: WorkspaceLifecycleModuleDeps): IntentModule {
  const drainTimeoutMs = deps.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
  const openDrainTimeoutMs = deps.openDrainTimeoutMs ?? OPEN_DRAIN_TIMEOUT_MS;

  /** workspace ref → the teardown that owns it. */
  const closingWorkspaces = new Map<WorkspaceRef, WorkspaceClosing>();

  /**
   * Workspaces whose open pipeline is running. Hidden opens are left out: they
   * end without an event on failure, and their owner (scratch) waits for them.
   */
  const openingWorkspaces = new Set<WorkspaceRef>();

  /** Set once app:shutdown starts. */
  let shuttingDown = false;

  /** Notified whenever a claim or an open ends (app:shutdown "drain" waits on these). */
  const releaseListeners = new Set<() => void>();

  /**
   * The actual active surface, fed by the switch pipeline. Intentionally
   * distinct from `cachedActiveRef`, a UI-level cache that only a
   * workspace:switched moves, so it outlives a teardown. The resolve hook reports this value;
   * delete/hibernate shutdown clears it so a later wake's switch is not
   * short-circuited as "already active".
   */
  let activeWorkspaceRef: WorkspaceRef | null = null;

  /** UI-level cache returned by get-active-workspace. See above for why it differs. */
  let cachedActiveRef: WorkspaceLocator | null = null;

  /** Forget the active surface if it is `workspaceRef`. */
  function clearActiveIfMatches(workspaceRef: WorkspaceRef): void {
    if (activeWorkspaceRef === workspaceRef) {
      activeWorkspaceRef = null;
    }
  }

  function claim(workspaceRef: WorkspaceRef, reason: WorkspaceClosing): void {
    closingWorkspaces.set(workspaceRef, reason);
  }

  function release(workspaceRef: WorkspaceRef): void {
    closingWorkspaces.delete(workspaceRef);
    for (const listener of releaseListeners) listener();
  }

  function openEnded(workspaceRef: WorkspaceRef): void {
    openingWorkspaces.delete(workspaceRef);
    for (const listener of releaseListeners) listener();
  }

  function closingReasonFor(workspaceRef: WorkspaceRef): WorkspaceClosing | null {
    return closingWorkspaces.get(workspaceRef) ?? null;
  }

  /** Workspaces whose worktree removal is running. */
  function deletionsInFlight(): WorkspaceRef[] {
    return [...closingWorkspaces].filter(([, reason]) => reason === "delete").map(([ref]) => ref);
  }

  /**
   * Wait until `inFlight` is empty, or `timeoutMs` passes.
   * @returns what was still running when it gave up (empty when all finished)
   */
  async function waitUntilNone(
    inFlight: () => WorkspaceRef[],
    timeoutMs: number
  ): Promise<WorkspaceRef[]> {
    if (inFlight().length === 0) return [];
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        releaseListeners.delete(onRelease);
        resolve();
      };
      const onRelease = (): void => {
        if (inFlight().length === 0) done();
      };
      const timer = setTimeout(done, timeoutMs);
      releaseListeners.add(onRelease);
    });
    return inFlight();
  }

  /** Let `what` (for the log) finish before the app stops, for up to `timeoutMs`. */
  async function drain(
    what: string,
    inFlight: () => WorkspaceRef[],
    timeoutMs: number
  ): Promise<void> {
    const running = inFlight();
    if (running.length === 0) return;
    deps.logger.info(`Waiting for workspace ${what} before shutdown`, {
      workspaces: running.join(","),
    });
    const unfinished = await waitUntilNone(inFlight, timeoutMs);
    if (unfinished.length > 0) {
      deps.logger.warn(`Shutting down with workspace ${what} unfinished`, {
        workspaces: unfinished.join(","),
        timeoutMs,
      });
    }
  }

  // Only project:open's own opens: it expects one to come back empty, and its
  // queue would otherwise keep the drain busy workspace after workspace. Any
  // other open has a caller to answer, so it runs and is waited for.
  const cancelQueuedOpens: IntentInterceptor = {
    id: "cancel-queued-opens-on-shutdown",
    async before(intent: Intent): Promise<Intent | null> {
      const queued =
        isIntent(intent, INTENT_OPEN_WORKSPACE) && intent.payload.source === "open-project";
      return shuttingDown && queued ? null : intent;
    },
  };

  return {
    name: "workspace-lifecycle",
    interceptors: [cancelQueuedOpens],
    hooks: defineHooks({
      // -----------------------------------------------------------------
      // resolve-workspace → state: contribute `active` and `closing`.
      //
      // Omitted (rather than reported as null) when the workspace is not
      // closing: the operation defaults the field to null, and leaving the key
      // off keeps this module from overwriting a value another handler set.
      // -----------------------------------------------------------------
      [RESOLVE_WORKSPACE_OPERATION_ID]: {
        state: {
          handler: async (ctx): Promise<HookOutput<StateHookResult>> => {
            const { workspaceRef } = ctx;
            const reason = closingReasonFor(workspaceRef);
            return {
              result: {
                // Sourced from `activeWorkspaceRef` (the actual active
                // surface), not `cachedActiveRef` — the switch operation uses
                // this flag to decide whether to short-circuit, and the cache
                // deliberately lags during the hibernation overlay window.
                active: activeWorkspaceRef === workspaceRef,
                ...(reason !== null && { closing: reason }),
              },
            };
          },
        },
      },

      // -----------------------------------------------------------------
      // get-active-workspace → get: return the cached active ref.
      // -----------------------------------------------------------------
      [GET_ACTIVE_WORKSPACE_OPERATION_ID]: {
        get: {
          handler: async (): Promise<HookOutput<GetActiveWorkspaceHookResult>> => {
            return { result: { workspaceRef: cachedActiveRef } };
          },
        },
      },

      // -----------------------------------------------------------------
      // switch-workspace → activate: record the new active surface (no-op if
      // it is already active). The renderer swaps the visible iframe when the
      // workspace:switched event lands and routes focus itself, so nothing
      // visual happens here.
      // -----------------------------------------------------------------
      [SWITCH_WORKSPACE_OPERATION_ID]: {
        activate: {
          handler: async (ctx): Promise<HookOutput<SwitchWorkspaceHookResult>> => {
            const { workspaceRef, active } = ctx;

            // Deselect: clear the bookkeeping so a later switch back to this
            // workspace isn't short-circuited as already-active.
            if (workspaceRef === null) {
              activeWorkspaceRef = null;
              return { result: {} };
            }

            if (active) {
              return { result: {} };
            }

            activeWorkspaceRef = workspaceRef;
            return { result: { resolvedRef: workspaceRef } };
          },
        },
      },

      // -----------------------------------------------------------------
      // delete-workspace → shutdown: claim the workspace.
      //
      // `removeWorktree: false` is the runtime-only teardown project:close
      // dispatches — the directory survives, so it claims as "close" rather
      // than "delete".
      // -----------------------------------------------------------------
      [DELETE_WORKSPACE_OPERATION_ID]: {
        shutdown: {
          handler: async (ctx): Promise<HookOutput<ShutdownHookResult>> => {
            const { workspaceRef } = ctx;
            const { payload } = ctx.intent;
            claim(workspaceRef, payload.removeWorktree ? "delete" : "close");
            clearActiveIfMatches(workspaceRef);
            return { result: {}, provides: { [WORKSPACE_CLAIMED_CAPABILITY]: true } };
          },
        },
      },

      // -----------------------------------------------------------------
      // open-workspace → create: the pipeline's first hook point, so the open
      // counts as in flight before anything is started for the workspace.
      // -----------------------------------------------------------------
      [OPEN_WORKSPACE_OPERATION_ID]: {
        create: {
          handler: async (ctx): Promise<HookOutput<CreateHookResult>> => {
            if (ctx.intent.payload.hidden !== true) {
              openingWorkspaces.add(makeWorkspaceRef(ctx.projectRef, ctx.workspaceName));
            }
            return {};
          },
        },
      },

      // -----------------------------------------------------------------
      // app-shutdown → drain: let confirmed deletions and running opens finish.
      //
      // Quitting mid-deletion leaves the worktree, its branch and its
      // workspace file behind, and nothing resumes the deletion on the next
      // start: a deletion the user confirmed would quietly be undone. The
      // claim spans exactly the part that must not be cut off, from the
      // teardown to the terminal event — which comes after the deletion's last
      // auto-switch, so that switch still finds the app up.
      //
      // An open cut off by "stop" loses the agent server it is starting or has
      // just started: it fails with an error, or leaves a server behind that
      // was not there yet when the agents were stopped.
      // -----------------------------------------------------------------
      [APP_SHUTDOWN_OPERATION_ID]: {
        drain: {
          handler: async (): Promise<void> => {
            shuttingDown = true;
            await Promise.all([
              drain("deletions", deletionsInFlight, drainTimeoutMs),
              drain("opens", () => [...openingWorkspaces], openDrainTimeoutMs),
            ]);
          },
        },
      },

      // -----------------------------------------------------------------
      // hibernate-workspace → shutdown: claim the workspace.
      //
      // Clearing the active surface here covers a hibernating workspace you
      // are on (it stays active until the switch away): a later wake must not
      // be short-circuited as already-active.
      // -----------------------------------------------------------------
      [HIBERNATE_WORKSPACE_OPERATION_ID]: {
        shutdown: {
          handler: async (ctx): Promise<HookOutput<HibernateShutdownHookResult>> => {
            const { workspaceRef } = ctx;
            claim(workspaceRef, "hibernate");
            clearActiveIfMatches(workspaceRef);
            return { result: {}, provides: { [WORKSPACE_CLAIMED_CAPABILITY]: true } };
          },
        },
      },
    }),
    events: defineEvents({
      // Track the active workspace. `cachedActiveRef` is a UI-level cache; both
      // are cleared together on a null switch (nothing active).
      [EVENT_WORKSPACE_SWITCHED]: {
        handler: async (event): Promise<void> => {
          const payload = event.payload;
          if (payload === null) {
            cachedActiveRef = null;
            activeWorkspaceRef = null;
            return;
          }
          cachedActiveRef = {
            ref: payload.workspaceRef,
            projectId: payload.projectId,
            workspaceName: payload.workspaceName,
          };
          activeWorkspaceRef = payload.workspaceRef;
        },
      },
      [EVENT_WORKSPACE_CREATED]: {
        handler: async (event): Promise<void> => {
          openEnded(event.payload.workspaceRef);
        },
      },
      [EVENT_WORKSPACE_CREATE_FAILED]: {
        handler: async (event): Promise<void> => {
          const { projectRef, workspaceName } = event.payload;
          openEnded(makeWorkspaceRef(projectRef, workspaceName));
        },
      },
      // The worktree is gone (or the runtime teardown finished).
      [EVENT_WORKSPACE_DELETED]: {
        handler: async (event): Promise<void> => {
          release(event.payload.workspaceRef);
        },
      },
      // The workspace survived — blocked, or the user cancelled the dialog. It
      // must work again; leaving the claim set would gate its status reads and
      // its sidekick until the app restarts.
      [EVENT_WORKSPACE_DELETE_FAILED]: {
        handler: async (event): Promise<void> => {
          release(event.payload.workspaceRef);
        },
      },
      [EVENT_WORKSPACE_HIBERNATED]: {
        handler: async (event): Promise<void> => {
          release(event.payload.workspaceRef);
        },
      },
      [EVENT_WORKSPACE_HIBERNATE_FAILED]: {
        handler: async (event): Promise<void> => {
          release(event.payload.workspaceRef);
        },
      },
    }),
  };
}
