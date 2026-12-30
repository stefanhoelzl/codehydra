/**
 * Running plugin hooks, and the Cancel each one is offered.
 *
 * The plugin module registers every blocking hook for the length of its process
 * (`track`). An `open` hook's Cancel lives on the loading surface — the startup
 * screen or the active workspace's loading panel, both projected by the startup
 * surface from `openHooks()` — or, when no loading surface shows it, on a sidebar
 * notification this collaborator reconciles: one per hook, or one for all hooks
 * of a `group` (the password manager's runs). A `delete` hook's Cancel lives on
 * the deletion panel, which calls `cancelFor`.
 */

import type { WorkspaceRef } from "../../intents/contract";
import type { NotificationConfig } from "../../shared/notification-types";
import type { NotificationManager } from "./sessions";

/**
 * A blocking plugin hook that is running, and how to stop it.
 *
 * Registered by the hooks module for the length of one process, so every
 * surface that could leave the user staring at a hook that never ends has a
 * Cancel to offer.
 */
export interface RunningHook {
  readonly workspaceRef: WorkspaceRef;
  readonly workspaceName: string;
  /** The hook's on-disk entry name — what the user sees. */
  readonly entry: string;
  /**
   * Where its Cancel lives. An `open` hook is offered on the loading surface
   * (the startup screen, the active workspace's loading panel) or, when none
   * shows it, on a sidebar notification. A `delete` hook is offered by the
   * deletion panel, which calls `cancelRunningHooks`.
   */
  readonly phase: "open" | "delete";
  /**
   * Hooks of one group share a sidebar notification and a row on the startup
   * screen, titled by the group, whose Cancel cancels them all. Absent: its own.
   */
  readonly group?: string;
  /** Kill it. Idempotent; the run then fails as a canceled hook. */
  cancel(): void;
}

/** How long a background hook runs before it gets a notification. */
const HOOK_NOTIFICATION_DELAY_MS = 1500;

/**
 * How long a group's card outlives its last hook: workspaces open one after
 * another, and the card would flicker between them.
 */
const GROUP_CARD_LINGER_MS = 2000;
/** How many workspaces a group names; of more, it names one less and counts the rest. */
const MAX_GROUP_NAMES = 3;

/** The workspaces of a group's hooks: `a, b and 3 more`. */
export function workspaceNames(hooks: readonly RunningHook[]): string {
  const names = [...new Map(hooks.map((hook) => [hook.workspaceRef, hook.workspaceName])).values()];
  if (names.length <= MAX_GROUP_NAMES) return names.join(", ");
  const shown = names.slice(0, MAX_GROUP_NAMES - 1);
  return `${shown.join(", ")} and ${names.length - shown.length} more`;
}

/** Everything known about one running hook. */
interface TrackedHook {
  readonly hook: RunningHook;
  /** The grace-period timer, until it fires (`open` hooks only). */
  timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Old enough for a notification. Most hooks finish in well under a second,
   * and a card per background creation that flashes and vanishes would be
   * noise; only one still running after the grace period gets a card.
   */
  notifiable: boolean;
  /** The sidebar card standing in for it while no loading surface shows it. */
  cardId: string | undefined;
  /** Canceled, but its process may still be ending: a group's card is done with it. */
  canceled: boolean;
}

/** The card a group's hooks share. */
interface GroupCard {
  readonly id: string;
  message: string;
  /** Closes the card, once the group has no hook left. */
  linger: ReturnType<typeof setTimeout> | undefined;
}

export interface RunningHooksDeps {
  readonly notifications: Pick<NotificationManager, "show" | "showAndWait" | "close" | "isOpen">;
  readonly scheduleUpdate: () => void;
  /** What a card calls the workspace's project. */
  readonly projectName: (workspaceRef: WorkspaceRef) => string;
}

export interface RunningHooks {
  /** Offer a Cancel for a running hook until the returned function is called. */
  track(hook: RunningHook): () => void;
  /** Cancel every running hook of a workspace (the deletion panel's Cancel). */
  cancelFor(workspaceRef: WorkspaceRef): void;
  /** Cancel one hook by its registration id (a loading surface's Cancel). */
  cancel(id: number): void;
  /** Cancel every running `open` hook of a group. */
  cancelGroup(group: string): void;
  /** The running `open` hooks, by registration id. */
  openHooks(): Array<[number, RunningHook]>;
  /**
   * Give each running open hook that no loading surface shows (`covered` says
   * which are shown) a notification with its own Cancel — a background
   * creation, a wake or project open of a workspace that is not the active one.
   * Without it the hook could only be stopped by killing its process. Closes
   * the card of a hook that has become covered. A group's card shows while any
   * of its hooks is not covered, and names them all, as its Cancel stops them
   * all. Reconciled on every push.
   */
  reconcileNotifications(covered: (hook: RunningHook) => boolean): void;
}

export function createRunningHooks(deps: RunningHooksDeps): RunningHooks {
  const { notifications, scheduleUpdate } = deps;
  const hooks = new Map<number, TrackedHook>();
  const groupCards = new Map<string, GroupCard>();
  let nextId = 0;

  function cancelHook(tracked: TrackedHook): void {
    tracked.canceled = true;
    tracked.hook.cancel();
    scheduleUpdate();
  }

  function cancelGroup(group: string): void {
    for (const tracked of [...hooks.values()]) {
      if (tracked.hook.phase === "open" && tracked.hook.group === group) cancelHook(tracked);
    }
  }

  function spinnerCard(title: string, message: string): NotificationConfig {
    return {
      type: "spinner",
      title,
      message,
      actions: [{ id: "cancel", label: "Cancel", variant: "secondary" }],
    };
  }

  function closeGroupCard(group: string, card: GroupCard): void {
    clearTimeout(card.linger);
    if (groupCards.get(group) === card) groupCards.delete(group);
    notifications.close(card.id);
  }

  function showGroupCard(group: string, message: string): void {
    const config = spinnerCard(group, message);
    const id = notifications.show({ config });
    const card: GroupCard = { id, message, linger: undefined };
    groupCards.set(group, card);
    void notifications.showAndWait({ config, id }, {}).then((choice) => {
      clearTimeout(card.linger);
      if (groupCards.get(group) === card) groupCards.delete(group);
      if (choice === "cancel") cancelGroup(group);
    });
  }

  function reconcileGroup(group: string, covered: (hook: RunningHook) => boolean): void {
    const card = groupCards.get(group);
    // Just answered: its answer, still on the way, settles the rest.
    if (card !== undefined && !notifications.isOpen(card.id)) return;
    const members = [...hooks.values()].filter(
      ({ hook, canceled }) => hook.phase === "open" && hook.group === group && !canceled
    );
    if (members.length === 0) {
      if (card !== undefined) {
        card.linger ??= setTimeout(() => closeGroupCard(group, card), GROUP_CARD_LINGER_MS);
      }
      return;
    }
    if (card !== undefined) {
      clearTimeout(card.linger);
      card.linger = undefined;
    }
    const uncovered = members.filter(({ hook }) => !covered(hook));
    if (uncovered.length === 0) {
      if (card !== undefined) closeGroupCard(group, card);
      return;
    }
    const message = workspaceNames(members.map(({ hook }) => hook));
    if (card === undefined) {
      if (uncovered.some(({ notifiable }) => notifiable)) showGroupCard(group, message);
    } else if (card.message !== message) {
      card.message = message;
      notifications.show({ config: spinnerCard(group, message), id: card.id });
    }
  }

  function showCard(tracked: TrackedHook): string {
    const { hook } = tracked;
    const config = spinnerCard(
      `Running ${hook.entry}`,
      `${hook.workspaceName} in ${deps.projectName(hook.workspaceRef)}`
    );
    // Open, then wait on that same card: the wait takes the card's only hold,
    // so `close` ends it, and a click answers it.
    const cardId = notifications.show({ config });
    void notifications.showAndWait({ config, id: cardId }, {}).then((choice) => {
      if (choice === "cancel") cancelHook(tracked);
    });
    return cardId;
  }

  return {
    track(hook) {
      const id = nextId++;
      const tracked: TrackedHook = {
        hook,
        timer: undefined,
        notifiable: false,
        cardId: undefined,
        canceled: false,
      };
      if (hook.phase === "open") {
        tracked.timer = setTimeout(() => {
          tracked.timer = undefined;
          tracked.notifiable = true;
          scheduleUpdate();
        }, HOOK_NOTIFICATION_DELAY_MS);
      }
      hooks.set(id, tracked);
      scheduleUpdate();
      return () => {
        if (hooks.get(id) !== tracked) return;
        hooks.delete(id);
        clearTimeout(tracked.timer);
        // No-op when the user already dismissed the card.
        if (tracked.cardId !== undefined) notifications.close(tracked.cardId);
        scheduleUpdate();
      };
    },

    cancelFor(workspaceRef) {
      for (const tracked of [...hooks.values()]) {
        if (tracked.hook.workspaceRef === workspaceRef) cancelHook(tracked);
      }
    },

    cancel(id) {
      const tracked = hooks.get(id);
      if (tracked !== undefined) cancelHook(tracked);
    },

    cancelGroup,

    openHooks() {
      const open: Array<[number, RunningHook]> = [];
      for (const [id, { hook }] of hooks) {
        if (hook.phase === "open") open.push([id, hook]);
      }
      return open;
    },

    reconcileNotifications(covered) {
      const groups = new Set(groupCards.keys());
      for (const tracked of hooks.values()) {
        if (tracked.hook.phase !== "open") continue;
        if (tracked.hook.group !== undefined) {
          groups.add(tracked.hook.group);
          continue;
        }
        const isCovered = covered(tracked.hook);
        if (tracked.cardId !== undefined) {
          if (isCovered) {
            // No-op when the user already dismissed the card.
            notifications.close(tracked.cardId);
            tracked.cardId = undefined;
          }
          continue;
        }
        if (tracked.notifiable && !isCovered) tracked.cardId = showCard(tracked);
      }
      for (const group of groups) reconcileGroup(group, covered);
    },
  };
}
