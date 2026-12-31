/**
 * Turns what happens in the app into the statistics' events.
 *
 * Two kinds of period, each with a start and an end event:
 *
 * - `user.active` / `user.inactive` — a workspace is selected, the window has
 *   focus, and the last key press, click or mouse move is at most
 *   {@link INPUT_TIMEOUT_MS} ago. The time goes to the selected workspace.
 * - `agent.busy` / `agent.idle` — per workspace, with how many agents work: 0
 *   while only background tasks keep it busy. When only their number changes, another `agent.busy` says so.
 *
 * Every period that starts also ends. A clean quit ends the open ones at once.
 * After a sleep or a crash nobody saw the end, so they end at the last moment
 * the app is known to have been running, marked as estimated: a timestamp is
 * saved every {@link ALIVE_INTERVAL_MS}, and a jump in it means a sleep.
 */

import type { ProjectRef, WorkspaceRef } from "../../intents/contract";
import type { StatsEventType, StatsStore } from "./store";

/** How long after the last input the user still counts as active. */
export const INPUT_TIMEOUT_MS = 2 * 60_000;
/** How often the time is saved. */
export const ALIVE_INTERVAL_MS = 60_000;
/**
 * A gap this long between two saved times means the machine slept: well over
 * the interval, so a busy moment in the app is not taken for one.
 */
export const SLEEP_GAP_MS = 150_000;
/** How long after an agent's click or key press input is taken to be its own. */
export const AGENT_INPUT_MS = 500;

export class StatsRecorder {
  private selected: WorkspaceRef | null = null;
  private focused = false;
  private lastInputAt = Number.NEGATIVE_INFINITY;
  private agentInputAt = Number.NEGATIVE_INFINITY;
  /** The workspace whose `user.active` period is open. */
  private activeIn: WorkspaceRef | null = null;
  /** The workspaces whose `agent.busy` period is open, and how many agents work there. */
  private readonly busy = new Map<WorkspaceRef, number>();
  /** The last moment the app is known to have been running. */
  private aliveAt: number;
  private readonly aliveTimer: ReturnType<typeof setInterval>;
  private inputTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly store: StatsStore,
    /** Runs a timer's work; the caller reports what it throws. */
    private readonly guard: (work: () => void) => void,
    private readonly now: () => number = Date.now
  ) {
    store.closeOpenPeriods();
    this.aliveAt = now();
    store.saveAlive(this.aliveAt);
    this.aliveTimer = setInterval(() => this.guard(() => this.checkAlive()), ALIVE_INTERVAL_MS);
  }

  // ---------------------------------------------------------------------------
  // The user
  // ---------------------------------------------------------------------------

  setFocused(focused: boolean): void {
    this.focused = focused;
    this.updateActive();
  }

  /** Select a workspace, or none (the New workspace form). */
  select(workspace: WorkspaceRef | null): void {
    this.selected = workspace;
    this.updateActive();
  }

  /** The user pressed a key, clicked or moved the mouse. Called very often. */
  input(): void {
    const now = this.now();
    const sinceAgent = now - this.agentInputAt;
    if (sinceAgent >= 0 && sinceAgent < AGENT_INPUT_MS) return;
    // While active, only the timeout needs to know; it looks when it fires.
    const expired = now - this.lastInputAt >= INPUT_TIMEOUT_MS;
    if (this.activeIn !== null && !expired) {
      this.lastInputAt = now;
      return;
    }
    this.checkAlive();
    this.updateActive();
    this.lastInputAt = now;
    this.updateActive();
  }

  /** An agent sent input to a browser tab: what arrives now is not the user's. */
  agentInput(): void {
    this.agentInputAt = this.now();
  }

  private updateActive(): void {
    this.checkAlive();
    const now = this.now();
    const present = this.focused && now - this.lastInputAt < INPUT_TIMEOUT_MS;
    const next = present ? this.selected : null;
    if (next !== this.activeIn) {
      this.store.transaction(() => {
        if (this.activeIn !== null) this.record("user.inactive", this.activeIn, now);
        if (next !== null) this.record("user.active", next, now);
      });
      this.activeIn = next;
    }
    this.scheduleTimeout(now);
  }

  private scheduleTimeout(now: number): void {
    if (this.inputTimer !== undefined) clearTimeout(this.inputTimer);
    this.inputTimer = undefined;
    if (this.activeIn === null) return;
    this.inputTimer = setTimeout(
      () => this.guard(() => this.updateActive()),
      Math.max(0, this.lastInputAt + INPUT_TIMEOUT_MS - now)
    );
  }

  // ---------------------------------------------------------------------------
  // Agents
  // ---------------------------------------------------------------------------

  /**
   * Agents work in a workspace. `agents` is undefined when the report does not
   * say how many (`ch ws status set busy`): as many as before, or one.
   */
  setBusy(workspace: WorkspaceRef, agents: number | undefined): void {
    const before = this.busy.get(workspace);
    const now = agents ?? before ?? 1;
    if (now === before) return;
    this.checkAlive();
    this.record("agent.busy", workspace, this.now(), false, now);
    this.busy.set(workspace, now);
  }

  setIdle(workspace: WorkspaceRef): void {
    if (!this.busy.has(workspace)) return;
    this.checkAlive();
    this.record("agent.idle", workspace, this.now());
    this.busy.delete(workspace);
  }

  // ---------------------------------------------------------------------------
  // Workspaces
  // ---------------------------------------------------------------------------

  nameProject(ref: ProjectRef, name: string): void {
    this.store.nameProject(ref, name);
  }

  /** A workspace that exists already: known from now on, without a creation. */
  discovered(workspace: WorkspaceRef, hibernated: boolean): void {
    if (this.store.instanceOf(workspace) !== undefined) return;
    const now = this.now();
    this.store.transaction(() => {
      const instance = this.store.addWorkspace(workspace, now, null);
      // It was hibernated at some time before: from here on is what counts.
      if (hibernated) this.store.record("workspace.hibernated", instance, now, true);
    });
  }

  created(workspace: WorkspaceRef): void {
    this.checkAlive();
    const now = this.now();
    this.store.transaction(() => {
      // Its predecessor of the same name went away unseen.
      const previous = this.store.instanceOf(workspace);
      if (previous !== undefined) {
        this.store.record("workspace.deleted", previous, now, true);
        this.store.markDeleted(workspace, now);
      }
      const instance = this.store.addWorkspace(workspace, now, now);
      this.store.record("workspace.created", instance, now);
    });
  }

  hibernated(workspace: WorkspaceRef): void {
    this.checkAlive();
    this.record("workspace.hibernated", workspace, this.now());
  }

  woken(workspace: WorkspaceRef): void {
    this.checkAlive();
    this.record("workspace.woken", workspace, this.now());
  }

  /** A workspace is gone from the app: deleted, or closed with its project. */
  removed(workspace: WorkspaceRef, deleted: boolean): void {
    this.checkAlive();
    this.setIdle(workspace);
    if (this.selected === workspace) this.select(null);
    // Never seen: it was hidden all its life.
    if (!deleted || this.store.instanceOf(workspace) === undefined) return;
    const now = this.now();
    this.store.transaction(() => {
      this.record("workspace.deleted", workspace, now);
      this.store.markDeleted(workspace, now);
    });
  }

  // ---------------------------------------------------------------------------
  // Running, sleeping, quitting
  // ---------------------------------------------------------------------------

  /** Save the time, and split the open periods when the machine slept since the last one. */
  checkAlive(): void {
    const now = this.now();
    const last = this.aliveAt;
    if (now - last > SLEEP_GAP_MS) {
      const active = this.activeIn;
      this.store.transaction(() => {
        if (active !== null) this.record("user.inactive", active, last, true);
        for (const [workspace, agents] of this.busy) {
          this.record("agent.idle", workspace, last, true);
          this.record("agent.busy", workspace, now, false, agents);
        }
      });
      this.activeIn = null;
      this.lastInputAt = Number.NEGATIVE_INFINITY;
    } else if (now >= last && now - last < ALIVE_INTERVAL_MS) {
      return;
    }
    this.aliveAt = now;
    this.store.saveAlive(now);
  }

  /** End the open periods now. Nothing may be recorded afterwards. */
  stop(): void {
    clearInterval(this.aliveTimer);
    this.focused = false;
    this.updateActive();
    for (const workspace of [...this.busy.keys()]) this.setIdle(workspace);
    this.store.saveAlive(this.now());
  }

  private record(
    type: StatsEventType,
    workspace: WorkspaceRef,
    time: number,
    estimated = false,
    agents: number | null = null
  ): void {
    const instance =
      this.store.instanceOf(workspace) ?? this.store.addWorkspace(workspace, time, null);
    this.store.record(type, instance, time, estimated, agents);
    // An event proves the app was running as well as a saved time does, and an
    // estimated end must never come before the start it ends.
    if (!estimated) this.aliveAt = Math.max(this.aliveAt, time);
  }
}
