/**
 * The statistics database: an append-only event log, the workspaces it is
 * about, and when CodeHydra last ran.
 *
 * Everything is kept forever. A workspace is known by an instance id of its
 * own, not by its ref: a new workspace may reuse a deleted one's name, and the
 * two are counted apart.
 */

import { randomUUID } from "node:crypto";
import type { DatabaseConnection, SqlRow } from "../../boundaries/platform/database";
import type { ProjectRef, WorkspaceRef } from "../../intents/contract";
import { projectNameOf, projectRefOf, workspaceNameOf } from "../../utils/ref";

export const STATS_EVENT_TYPES = [
  "user.active",
  "user.inactive",
  "agent.busy",
  "agent.idle",
  "workspace.created",
  "workspace.deleted",
  "workspace.hibernated",
  "workspace.woken",
] as const;
export type StatsEventType = (typeof STATS_EVENT_TYPES)[number];

export interface StatsEvent {
  /** Epoch milliseconds. */
  readonly time: number;
  readonly type: StatsEventType;
  /** The workspace's instance id. */
  readonly instance: string;
  /** The time is a guess: CodeHydra was not running (or asleep) when it happened. */
  readonly estimated: boolean;
  /** Of `agent.busy`: how many agents work from here on, 0 for background tasks alone. Null for every other type. */
  readonly agents: number | null;
}

/** What the figures need of an event. */
export type StatsPeriodEvent = Omit<StatsEvent, "estimated">;

/** With its place among events of the same time. */
interface NumberedEvent extends StatsPeriodEvent {
  readonly id: number;
}

const chronological = (a: NumberedEvent, b: NumberedEvent): number =>
  a.time - b.time || a.id - b.id;

export interface StatsWorkspace {
  readonly instance: string;
  readonly ref: WorkspaceRef;
  readonly name: string;
  readonly projectRef: ProjectRef;
  readonly projectName: string;
  /** When it was created; null when that was before statistics were recorded. */
  readonly createdAt: number | null;
  /** When it was first seen: `createdAt`, when that is known. */
  readonly firstSeenAt: number;
  readonly deletedAt: number | null;
}

/** The two kinds of period an event starts, by the event that starts one. */
export type PeriodStart = "user.active" | "agent.busy";

/** The event that ends each kind of period. */
export const PERIOD_END = {
  "user.active": "user.inactive",
  "agent.busy": "agent.idle",
} as const satisfies Record<PeriodStart, StatsEventType>;

/** Events that supersede each other: the latest of a group is what holds. */
const STATE_GROUPS: readonly (readonly StatsEventType[])[] = [
  ["user.active", "user.inactive"],
  ["agent.busy", "agent.idle"],
  ["workspace.hibernated", "workspace.woken", "workspace.deleted"],
];
const STATE_TYPES = STATE_GROUPS.flat();

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS projects (
    ref TEXT PRIMARY KEY,
    name TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS workspaces (
    instance TEXT PRIMARY KEY,
    ref TEXT NOT NULL,
    created_at INTEGER,
    first_seen_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS workspaces_ref ON workspaces (ref);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    time INTEGER NOT NULL,
    type TEXT NOT NULL,
    instance TEXT NOT NULL,
    estimated INTEGER NOT NULL DEFAULT 0,
    agents INTEGER
  );
  CREATE INDEX IF NOT EXISTS events_time ON events (time);
  DROP INDEX IF EXISTS events_type;
  CREATE INDEX IF NOT EXISTS events_history ON events (instance, type, time, id, agents);
  CREATE TABLE IF NOT EXISTS alive (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    time INTEGER NOT NULL
  );
`;

export class StatsStore {
  /** Instance of each workspace that exists, by ref. */
  private readonly live = new Map<WorkspaceRef, string>();

  constructor(private readonly db: DatabaseConnection) {
    db.exec(SCHEMA);
    for (const row of db.all("SELECT ref, instance FROM workspaces WHERE deleted_at IS NULL")) {
      this.live.set(row.ref as WorkspaceRef, String(row.instance));
    }
  }

  // ---------------------------------------------------------------------------
  // Recording
  // ---------------------------------------------------------------------------

  transaction(work: () => void): void {
    this.db.transaction(work);
  }

  nameProject(ref: ProjectRef, name: string): void {
    this.db.run(
      "INSERT INTO projects (ref, name) VALUES (?, ?) ON CONFLICT (ref) DO UPDATE SET name = excluded.name",
      ref,
      name
    );
  }

  /** The instance of a workspace that exists, if it has been seen. */
  instanceOf(ref: WorkspaceRef): string | undefined {
    return this.live.get(ref);
  }

  /** Add a workspace. `createdAt` is null for one that existed already. */
  addWorkspace(ref: WorkspaceRef, firstSeenAt: number, createdAt: number | null): string {
    const instance = randomUUID();
    this.db.run(
      "INSERT INTO workspaces (instance, ref, created_at, first_seen_at) VALUES (?, ?, ?, ?)",
      instance,
      ref,
      createdAt,
      firstSeenAt
    );
    this.live.set(ref, instance);
    return instance;
  }

  markDeleted(ref: WorkspaceRef, time: number): void {
    const instance = this.live.get(ref);
    if (instance === undefined) return;
    this.db.run("UPDATE workspaces SET deleted_at = ? WHERE instance = ?", time, instance);
    this.live.delete(ref);
  }

  record(
    type: StatsEventType,
    instance: string,
    time: number,
    estimated = false,
    agents: number | null = null
  ): void {
    this.db.run(
      "INSERT INTO events (time, type, instance, estimated, agents) VALUES (?, ?, ?, ?, ?)",
      time,
      type,
      instance,
      estimated ? 1 : 0,
      agents
    );
  }

  /** Save that CodeHydra was running at `time`. */
  saveAlive(time: number): void {
    this.db.run(
      "INSERT INTO alive (id, time) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET time = excluded.time",
      time
    );
  }

  /**
   * End the periods an earlier run left open, at the last moment it is known to
   * have been running.
   */
  closeOpenPeriods(): void {
    const alive = Number(this.db.all("SELECT time FROM alive")[0]?.time ?? 0);
    const last = Number(this.db.all("SELECT MAX(time) AS time FROM events")[0]?.time ?? 0);
    const end = Math.max(alive, last);
    for (const event of this.stateBefore(Number.MAX_SAFE_INTEGER)) {
      if (event.type === "user.active" || event.type === "agent.busy") {
        this.record(PERIOD_END[event.type], event.instance, end, true);
      }
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** Every workspace ever seen, deleted ones included. */
  workspaces(): readonly StatsWorkspace[] {
    const names = new Map(
      this.db.all("SELECT ref, name FROM projects").map((row) => [row.ref, String(row.name)])
    );
    return this.db.all("SELECT * FROM workspaces ORDER BY first_seen_at").map((row) => {
      const ref = row.ref as WorkspaceRef;
      const projectRef = projectRefOf(ref);
      return {
        instance: String(row.instance),
        ref,
        name: workspaceNameOf(ref),
        projectRef,
        projectName: names.get(projectRef) ?? projectNameOf(projectRef),
        createdAt: row.created_at as number | null,
        firstSeenAt: Number(row.first_seen_at),
        deletedAt: row.deleted_at as number | null,
      };
    });
  }

  /** The events in [from, to), oldest first. */
  eventsBetween(from: number, to: number): readonly StatsEvent[] {
    return this.db
      .all("SELECT * FROM events WHERE time >= ? AND time < ? ORDER BY time, id", from, to)
      .map(toEvent);
  }

  /**
   * What the figures of [from, to) are made from: what held when it starts, then
   * its events. Oldest first within each workspace, but one workspace after the
   * other: read from the index alone, a row per workspace and type, this takes a
   * fraction of the time a row per event does.
   */
  historyOf(from: number, to: number): readonly StatsPeriodEvent[] {
    const byInstance = new Map<string, NumberedEvent[]>();
    const add = (event: NumberedEvent): void => {
      const events = byInstance.get(event.instance);
      if (events === undefined) byInstance.set(event.instance, [event]);
      else events.push(event);
    };
    for (const event of this.stateBefore(from)) add(event);
    const rows = this.db.all(
      `WITH types (type) AS (VALUES ${STATE_TYPES.map(() => "(?)").join(", ")})
       SELECT instance, type, (
         SELECT group_concat(time || ',' || id || ',' || ifnull(agents, -1)) FROM events
         WHERE instance = workspaces.instance AND type = types.type AND time >= ? AND time < ?
       ) AS history
       FROM workspaces CROSS JOIN types`,
      ...STATE_TYPES,
      from,
      to
    );
    for (const row of rows) {
      if (row.history === null) continue;
      const instance = String(row.instance);
      const type = row.type as StatsEventType;
      const values = JSON.parse(`[${row.history}]`) as readonly number[];
      for (let i = 0; i < values.length; i += 3) {
        const agents = values[i + 2]!;
        add({
          time: values[i]!,
          id: values[i + 1]!,
          type,
          instance,
          agents: agents < 0 ? null : agents,
        });
      }
    }
    return [...byInstance.values()].flatMap((events) => events.sort(chronological));
  }

  /** What held just before `time`: each workspace's latest event of every kind of state. */
  private stateBefore(time: number): readonly NumberedEvent[] {
    // One index lookup per workspace and type, however many events there are.
    const rows = this.db.all(
      `WITH types (type) AS (VALUES ${STATE_TYPES.map(() => "(?)").join(", ")})
       SELECT events.id, events.time, events.type, events.instance, events.agents
       FROM workspaces CROSS JOIN types
       CROSS JOIN events ON events.id = (
         SELECT id FROM events
         WHERE instance = workspaces.instance AND type = types.type AND time < ?
         ORDER BY time DESC, id DESC LIMIT 1
       )`,
      ...STATE_TYPES,
      time
    );
    const latest = new Map<string, NumberedEvent>();
    for (const row of rows) {
      const event: NumberedEvent = {
        id: Number(row.id),
        time: Number(row.time),
        type: row.type as StatsEventType,
        instance: String(row.instance),
        agents: row.agents as number | null,
      };
      const group = STATE_GROUPS.findIndex((types) => types.includes(event.type));
      const key = `${group} ${event.instance}`;
      const other = latest.get(key);
      if (other === undefined || chronological(other, event) < 0) latest.set(key, event);
    }
    return [...latest.values()];
  }

  /** When the first event happened, or null when there is none. */
  firstEventAt(): number | null {
    return (this.db.all("SELECT MIN(time) AS time FROM events")[0]?.time ?? null) as number | null;
  }
}

function toEvent(row: SqlRow): StatsEvent {
  return {
    time: Number(row.time),
    type: row.type as StatsEventType,
    instance: String(row.instance),
    estimated: row.estimated === 1,
    agents: row.agents as number | null,
  };
}
