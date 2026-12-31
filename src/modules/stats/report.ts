/**
 * Turns recorded events into the figures the dialog and `ch stats summary`
 * show. Pure: no clock, no database.
 */

import type {
  StatsBucket,
  StatsLifecycle,
  StatsLifecycleWeek,
  StatsProjectRow,
  StatsReport,
  StatsSeries,
  StatsTotals,
  StatsUnit,
  StatsWorkspaceSet,
} from "../../shared/stats-types";
import { addDays, countDays, countWeeks, dayOf, startOf, type DayRange } from "./days";
import type { StatsEventType, StatsPeriodEvent, StatsWorkspace } from "./store";

/** Up to this many days, a series is per hour by default. */
const HOURLY_DAYS = 7;
/** How many hours a square of the activity may cover. */
const BLOCK_HOURS = [0.5, 1, 2, 3, 4, 6, 8, 12, 24] as const;
/** At most this many squares side by side: a row is a weekday, week after week. */
const BLOCK_COLUMNS = 64;
/** Up to this many days, the bars are per day. */
const DAILY_DAYS = 60;
/** Up to this many workspaces are listed as they are. */
const LISTED_WORKSPACES = 10;
/** How much of a `YYYY-MM-DD` day names its year, its month and itself. */
const PERIOD_LENGTHS = [4, 7, 10] as const;

export interface StatsSource {
  /** The workspaces to report on; events of others are ignored. */
  readonly workspaces: readonly StatsWorkspace[];
  /** What held when the range starts and the range's events, oldest first within each workspace. */
  readonly events: readonly StatsPeriodEvent[];
}

interface Interval {
  readonly start: number;
  readonly end: number;
  /** How many agents worked: the time counts this often. 0 for background tasks alone, 1 for anything else. */
  readonly weight: number;
}

interface Period extends Interval {
  readonly instance: string;
}

// =============================================================================
// Periods
// =============================================================================

/**
 * The periods a pair of events marks, cut to [from, to). One that has not ended
 * lasts until `to`; one in which the number of agents changes is split there.
 */
function periodsOf(
  events: readonly StatsPeriodEvent[],
  start: StatsEventType,
  ends: readonly StatsEventType[],
  from: number,
  to: number
): readonly Period[] {
  const open = new Map<string, StatsPeriodEvent>();
  const periods: Period[] = [];
  const weightOf = (event: StatsPeriodEvent): number => event.agents ?? 1;
  const add = (began: StatsPeriodEvent, ended: number): void => {
    const period = {
      instance: began.instance,
      start: Math.max(began.time, from),
      end: Math.min(ended, to),
      weight: weightOf(began),
    };
    if (period.end > period.start) periods.push(period);
  };
  for (const event of events) {
    const began = open.get(event.instance);
    if (event.type === start) {
      if (began !== undefined && weightOf(began) === weightOf(event)) continue;
      if (began !== undefined) add(began, event.time);
      open.set(event.instance, event);
    } else if (began !== undefined && ends.includes(event.type)) {
      add(began, event.time);
      open.delete(event.instance);
    }
  }
  for (const began of open.values()) add(began, to);
  return periods;
}

/** The time covered by at least one interval, as intervals that do not overlap. */
function union(intervals: readonly Interval[]): readonly Interval[] {
  const merged: { start: number; end: number; weight: 1 }[] = [];
  for (const { start, end } of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end, weight: 1 });
  }
  return merged;
}

const lengthOf = (intervals: readonly Interval[]): number =>
  intervals.reduce((sum, { start, end, weight }) => sum + (end - start) * weight, 0);

interface Activity {
  readonly active: readonly Period[];
  readonly agent: readonly Period[];
}

/** The periods in which no agent worked, each counting once. */
const shellOf = (agent: readonly Period[]): readonly Period[] =>
  agent.filter(({ weight }) => weight === 0).map((period) => ({ ...period, weight: 1 }));

const totalsOf = ({ active, agent }: Activity): StatsTotals => ({
  active: lengthOf(active),
  agent: lengthOf(agent),
  busy: lengthOf(union(agent)),
  shell: lengthOf(shellOf(agent)),
});

function groupByInstance(periods: readonly Period[]): ReadonlyMap<string, readonly Period[]> {
  const groups = new Map<string, Period[]>();
  for (const period of periods) {
    const group = groups.get(period.instance);
    if (group === undefined) groups.set(period.instance, [period]);
    else group.push(period);
  }
  return groups;
}

// =============================================================================
// Buckets
// =============================================================================

type Slot = Omit<StatsBucket, keyof StatsTotals>;

/** The buckets of a range; per hour, each covers `hours`. Weeks count back from its last day; the first may be short. */
function slotsOf(range: DayRange, unit: StatsUnit, hours = 1): readonly Slot[] {
  const slots: Slot[] = [];
  if (unit === "week") {
    for (let to = range.to; to >= range.from; to = addDays(to, -7)) {
      const from = addDays(to, -6);
      slots.unshift({ from: from < range.from ? range.from : from, to });
    }
    return slots;
  }
  for (let day = range.from; day <= range.to; day = addDays(day, 1)) {
    if (unit === "day") slots.push({ from: day, to: day });
    else for (let hour = 0; hour < 24; hour += hours) slots.push({ from: day, to: day, hour });
  }
  return slots;
}

/** How much of the intervals falls into each bucket. `bounds` has one more entry than there are buckets. */
function spread(intervals: readonly Interval[], bounds: readonly number[]): readonly number[] {
  const sums = new Array<number>(bounds.length - 1).fill(0);
  for (const { start, end, weight } of intervals) {
    let low = 0;
    let high = sums.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (bounds[middle]! <= start) low = middle;
      else high = middle - 1;
    }
    for (let i = low; i < sums.length && bounds[i]! < end; i++) {
      sums[i]! += Math.max(0, Math.min(end, bounds[i + 1]!) - Math.max(start, bounds[i]!)) * weight;
    }
  }
  return sums;
}

function seriesOf(
  activity: Activity,
  range: DayRange,
  unit: StatsUnit,
  hours?: number
): StatsSeries {
  const slots = slotsOf(range, unit, hours);
  const bounds = [
    ...slots.map((slot) => startOf(slot.from, slot.hour)),
    startOf(addDays(range.to, 1)),
  ];
  const active = spread(activity.active, bounds);
  const agent = spread(activity.agent, bounds);
  const busy = spread(union(activity.agent), bounds);
  const shell = spread(shellOf(activity.agent), bounds);
  return {
    unit,
    buckets: slots.map((slot, i) => ({
      ...slot,
      active: active[i]!,
      agent: agent[i]!,
      busy: busy[i]!,
      shell: shell[i]!,
    })),
  };
}

// =============================================================================
// Projects
// =============================================================================

function projectsOf(
  workspaces: readonly StatsWorkspace[],
  activity: Activity,
  grouped: boolean
): readonly StatsProjectRow[] {
  const active = groupByInstance(activity.active);
  const agent = groupByInstance(activity.agent);
  const byProject = new Map<string, StatsWorkspace[]>();
  for (const workspace of workspaces) {
    if (!active.has(workspace.instance) && !agent.has(workspace.instance)) continue;
    const group = byProject.get(workspace.projectRef);
    if (group === undefined) byProject.set(workspace.projectRef, [workspace]);
    else group.push(workspace);
  }

  const mostActive = (a: StatsTotals, b: StatsTotals): number =>
    b.active - a.active || b.agent - a.agent;
  const of = (group: readonly StatsWorkspace[]): Activity => ({
    active: group.flatMap((workspace) => active.get(workspace.instance) ?? []),
    agent: group.flatMap((workspace) => agent.get(workspace.instance) ?? []),
  });

  const rowsOf = (group: readonly StatsWorkspace[]): StatsWorkspaceSet => ({
    groups: [],
    workspaces: group
      .map((workspace) => ({
        instance: workspace.instance,
        name: workspace.name,
        deleted: workspace.deletedAt !== null,
        ...totalsOf(of([workspace])),
      }))
      .sort(mostActive),
  });

  /** Too many to list are split by the year they were created in, then by month, then by day. */
  const setOf = (group: readonly StatsWorkspace[], level = 0): StatsWorkspaceSet => {
    const length = PERIOD_LENGTHS[level];
    if (!grouped || length === undefined || group.length <= LISTED_WORKSPACES) return rowsOf(group);
    const byPeriod = new Map<string, StatsWorkspace[]>();
    for (const workspace of group) {
      const period = dayOf(workspace.firstSeenAt).slice(0, length);
      const members = byPeriod.get(period);
      if (members === undefined) byPeriod.set(period, [workspace]);
      else members.push(workspace);
    }
    return {
      groups: [...byPeriod]
        .sort(([a], [b]) => (a < b ? 1 : -1))
        .map(([period, members]) => ({
          period,
          ...totalsOf(of(members)),
          ...setOf(members, level + 1),
        })),
      workspaces: [],
    };
  };

  return [...byProject]
    .map(([ref, group]) => ({
      ref,
      name: group[0]!.projectName,
      ...totalsOf(of(group)),
      ...setOf(group),
    }))
    .sort(mostActive);
}

// =============================================================================
// Lifecycle
// =============================================================================

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function lifecycleOf(
  source: StatsSource,
  range: DayRange,
  from: number,
  end: number
): StatsLifecycle {
  const { workspaces, events } = source;
  const rangeEnd = startOf(addDays(range.to, 1));
  const within = (time: number | null, start: number, stop: number): boolean =>
    time !== null && time >= start && time < stop;
  const countIn = (start: number, stop: number): { created: number; deleted: number } => ({
    created: workspaces.filter((workspace) => within(workspace.createdAt, start, stop)).length,
    deleted: workspaces.filter((workspace) => within(workspace.deletedAt, start, stop)).length,
  });

  const lifetimes = workspaces.flatMap(({ createdAt, deletedAt }) =>
    createdAt !== null && deletedAt !== null && within(deletedAt, from, rangeEnd)
      ? [deletedAt - createdAt]
      : []
  );
  const existed = workspaces.reduce(
    (sum, workspace) =>
      sum +
      Math.max(
        0,
        Math.min(workspace.deletedAt ?? end, end) - Math.max(workspace.firstSeenAt, from)
      ),
    0
  );
  const hibernated = lengthOf(
    periodsOf(events, "workspace.hibernated", ["workspace.woken", "workspace.deleted"], from, end)
  );

  const weeks: StatsLifecycleWeek[] = slotsOf(range, "week").map((slot) => ({
    from: slot.from,
    to: slot.to,
    ...countIn(startOf(slot.from), startOf(addDays(slot.to, 1))),
  }));

  return {
    ...countIn(from, rangeEnd),
    typicalLifetime: median(lifetimes),
    hibernated: existed > 0 ? Math.min(1, hibernated / existed) : null,
    weeks,
  };
}

// =============================================================================
// Report
// =============================================================================

/**
 * How many hours a square of the activity covers: as few as fit side by side, so
 * that small squares fill the dialog whatever the range.
 */
export function blockHours(range: DayRange): number {
  // Up to a week is a row per day, whichever weekday it starts with.
  const weeks = countDays(range.from, range.to) <= 7 ? 1 : countWeeks(range);
  return BLOCK_HOURS.find((hours) => (weeks * 24) / hours <= BLOCK_COLUMNS) ?? 24;
}

/** The unit a series is in by default: hours for up to a week, else days. */
export function activityUnit(days: number): StatsUnit {
  return days <= HOURLY_DAYS ? "hour" : "day";
}

/** The unit the bars are drawn in: days, or weeks when there would be too many. */
export function barUnit(days: number): StatsUnit {
  return days <= DAILY_DAYS ? "day" : "week";
}

export interface ReportOptions {
  /** The unit of `activity`, instead of blocks that suit the range. */
  readonly activity?: StatsUnit;
  /** Group a project's workspaces by when they were created when there are many. */
  readonly groupWorkspaces?: boolean;
}

/** What `source` says about the range, seen at `now`. */
export function buildReport(
  source: StatsSource,
  range: DayRange,
  now: number,
  options: ReportOptions = {}
): StatsReport {
  const from = startOf(range.from);
  const end = Math.max(from, Math.min(now, startOf(addDays(range.to, 1))));
  const known = new Set(source.workspaces.map((workspace) => workspace.instance));
  const events = source.events.filter((event) => known.has(event.instance));
  const activity: Activity = {
    active: periodsOf(events, "user.active", ["user.inactive"], from, end),
    agent: periodsOf(events, "agent.busy", ["agent.idle"], from, end),
  };
  const days = countDays(range.from, range.to);
  const block = blockHours(range);

  return {
    from: range.from,
    to: range.to,
    days,
    totals: totalsOf(activity),
    activity:
      options.activity !== undefined
        ? seriesOf(activity, range, options.activity)
        : seriesOf(activity, range, block === 24 ? "day" : "hour", block),
    bars: seriesOf(activity, range, barUnit(days)),
    projects: projectsOf(source.workspaces, activity, options.groupWorkspaces ?? false),
    lifecycle: lifecycleOf({ workspaces: source.workspaces, events }, range, from, end),
  };
}
