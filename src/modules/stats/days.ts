/**
 * Local calendar days, written `YYYY-MM-DD`, and the time ranges statistics
 * are asked for.
 *
 * Boundaries come from the `Date` constructor rather than from adding 24 hours,
 * so a day with a clock change is as long as it was.
 */

import type { StatsRange } from "../../shared/stats-types";

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (value: number): string => String(value).padStart(2, "0");

/** The day `offset` days after the given one, at `hour` o'clock (9.5: half past nine). */
function dateAt(day: string, offset = 0, hour = 0): Date {
  const match = DAY_PATTERN.exec(day);
  if (match === null) throw new Error(`Not a day: "${day}"`);
  const minutes = (hour % 1) * 60;
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + offset,
    Math.floor(hour),
    minutes
  );
}

export function dayOf(time: number | Date): string {
  const date = new Date(time);
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Whether `value` names a day that exists (not 2026-02-30). */
export function isDay(value: string): boolean {
  return DAY_PATTERN.test(value) && dayOf(dateAt(value)) === value;
}

export function addDays(day: string, count: number): string {
  return dayOf(dateAt(day, count));
}

/** When an hour of a day starts, in epoch milliseconds. */
export function startOf(day: string, hour = 0): number {
  return dateAt(day, 0, hour).getTime();
}

/** How many weeks, Monday to Sunday, the range touches. */
export function countWeeks({ from, to }: DayRange): number {
  const sinceMonday = (dateAt(from).getDay() + 6) % 7;
  return Math.ceil((sinceMonday + countDays(from, to)) / 7);
}

/** Days from `from` to `to`, both counted. */
export function countDays(from: string, to: string): number {
  // Rounded: the days between two midnights are off by an hour across a clock change.
  return Math.round((startOf(to) - startOf(from)) / 86_400_000) + 1;
}

/** An epoch time as local ISO 8601 with its UTC offset. */
export function localIso(time: number): string {
  const date = new Date(time);
  const offset = -date.getTimezoneOffset();
  const ahead = Math.abs(offset);
  return (
    `${dayOf(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${offset < 0 ? "-" : "+"}${pad(Math.floor(ahead / 60))}:${pad(ahead % 60)}`
  );
}

/** Days, both inclusive. */
export interface DayRange {
  readonly from: string;
  readonly to: string;
}

/**
 * A range of the user's own, cut to where anything can be recorded: a mistyped
 * year must not ask for thousands of years of empty days.
 */
export function clampRange(range: DayRange, today: string, earliest: string | null): DayRange {
  const to = range.to < today ? range.to : today;
  const first = earliest ?? today;
  const from = range.from > first ? range.from : first;
  return { from: from < to ? from : to, to };
}

const PRESET_DAYS = { today: 1, "7d": 7, "30d": 30, "90d": 90, "1y": 365 } as const;

/** The days a preset covers. `earliest` is the first day with anything recorded. */
export function presetRange(
  range: Exclude<StatsRange, "custom">,
  today: string,
  earliest: string | null
): DayRange {
  if (range !== "all") return { from: addDays(today, 1 - PRESET_DAYS[range]), to: today };
  return { from: earliest !== null && earliest < today ? earliest : today, to: today };
}
