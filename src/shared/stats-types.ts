/**
 * What the statistics dialog shows: a report over a range of days.
 * Shared between main and renderer.
 *
 * NOTE: This file must be browser-compatible (no Node.js imports).
 *
 * Durations are milliseconds. Days are the user's local calendar days, written
 * `YYYY-MM-DD` so that both sides mean the same day without agreeing on a time
 * zone.
 */

/** The preset time ranges, and `custom` for a `from`/`to` pair. */
export const STATS_RANGES = ["today", "7d", "30d", "90d", "1y", "all", "custom"] as const;
export type StatsRange = (typeof STATS_RANGES)[number];

/** The things measured. */
export interface StatsTotals {
  /** Time the user was active. */
  readonly active: number;
  /** Time agents worked, summed over every agent, sub-agents included. */
  readonly agent: number;
  /** Time at least one workspace was busy. */
  readonly busy: number;
  /** Time only shells kept workspaces busy, no agent working; summed over workspaces. */
  readonly shell: number;
}

export type StatsUnit = "hour" | "day" | "week";

/** One square or pair of bars. */
export interface StatsBucket extends StatsTotals {
  /** First day it covers. */
  readonly from: string;
  /** Last day it covers (the same day, except for a week). */
  readonly to: string;
  /**
   * Hour of the day it starts at (0-23.5), for a bucket shorter than a day. It
   * lasts until the next one; a day's buckets are all as long.
   */
  readonly hour?: number;
}

export interface StatsSeries {
  readonly unit: StatsUnit;
  readonly buckets: readonly StatsBucket[];
}

export interface StatsWorkspaceRow extends StatsTotals {
  /** Tells a workspace from an earlier one of the same name. */
  readonly instance: string;
  readonly name: string;
  readonly deleted: boolean;
}

/** Workspaces, either as they are or, when there are many, by when they were created. */
export interface StatsWorkspaceSet {
  /** Latest first; empty when the workspaces are not grouped. */
  readonly groups: readonly StatsWorkspaceGroup[];
  /** Most active first; empty when they are in `groups`. */
  readonly workspaces: readonly StatsWorkspaceRow[];
}

/** The workspaces created in one year, month or day. */
export interface StatsWorkspaceGroup extends StatsTotals, StatsWorkspaceSet {
  /** `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  readonly period: string;
}

export interface StatsProjectRow extends StatsTotals, StatsWorkspaceSet {
  readonly ref: string;
  readonly name: string;
}

/** Workspaces created and deleted in one week. */
export interface StatsLifecycleWeek {
  readonly from: string;
  readonly to: string;
  readonly created: number;
  readonly deleted: number;
}

export interface StatsLifecycle {
  readonly created: number;
  readonly deleted: number;
  /** Median lifetime of the workspaces deleted in the range; null when none was. */
  readonly typicalLifetime: number | null;
  /** Share (0-1) of their lifetime workspaces spent hibernated; null without any. */
  readonly hibernated: number | null;
  readonly weeks: readonly StatsLifecycleWeek[];
}

export interface StatsReport {
  /** First and last day covered, both inclusive. */
  readonly from: string;
  readonly to: string;
  readonly days: number;
  readonly totals: StatsTotals;
  /** Buckets of half an hour up to a day, longer for a longer range. */
  readonly activity: StatsSeries;
  /** One bucket per day, or per week for more than 60 days. */
  readonly bars: StatsSeries;
  readonly projects: readonly StatsProjectRow[];
  readonly lifecycle: StatsLifecycle;
}

/** What the dialog is showing. */
export interface StatsQuery {
  readonly range: StatsRange;
  readonly from: string;
  readonly to: string;
  /** A project ref, or "" for all projects. */
  readonly project: string;
}
