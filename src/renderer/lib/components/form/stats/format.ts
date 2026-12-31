/**
 * How the statistics dialog writes days and durations, and scales its charts.
 */
import type { StatsBucket } from "@shared/stats-types";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** `45m`, `3h 05m`. */
export function formatDuration(time: number): string {
  const minutes = Math.round(time / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Like {@link formatDuration}, but whole hours from 10 hours on. */
export function formatTotal(time: number): string {
  if (time < 600 * MINUTE) return formatDuration(time);
  return `${Math.round(time / (60 * MINUTE)).toLocaleString("en-US")}h`;
}

/** `5h 20m`, `1 day`, `12 days`. */
export function formatLifetime(time: number): string {
  if (time < DAY) return formatDuration(time);
  const days = Math.round(time / DAY);
  return days === 1 ? "1 day" : `${days} days`;
}

/** A `YYYY-MM-DD` day as a UTC date: only ever formatted and compared in UTC. */
export function dateOf(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

// Made once: `toLocaleDateString` makes a formatter per call, and a report
// writes hundreds of days.
const formatter = (options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
const DAY_MONTH = formatter({ day: "numeric", month: "short" });
const DAY_MONTH_YEAR = formatter({ day: "numeric", month: "short", year: "numeric" });
const WEEKDAY = formatter({ weekday: "short" });
const MONTH = formatter({ month: "short" });
const LONG_MONTH = formatter({ month: "long" });

/** `27 Dec`, with the year when asked for. */
export function formatDay(day: string, withYear = false): string {
  return (withYear ? DAY_MONTH_YEAR : DAY_MONTH).format(dateOf(day));
}

/** `Sun 27 Dec`, with the year when asked for. */
export function formatWeekday(day: string, withYear = false): string {
  return `${WEEKDAY.format(dateOf(day))} ${formatDay(day, withYear)}`;
}

export function formatMonth(day: string): string {
  return MONTH.format(dateOf(day));
}

/** A year, month or day (`2026`, `2026-12`, `2026-12-27`) inside the one above it. */
export function formatPeriod(period: string): string {
  if (period.length === 4) return period;
  if (period.length === 7) return LONG_MONTH.format(dateOf(`${period}-01`));
  return formatWeekday(period);
}

/** Days since Monday, 0-6. */
export function weekdayOf(day: string): number {
  return (dateOf(day).getUTCDay() + 6) % 7;
}

/** `09:00`, `09:30` for 9.5. */
export function formatHour(value: number): string {
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${pad(Math.floor(value))}:${pad((value % 1) * 60)}`;
}

/** What a bucket covers, in words. `hours` is how long one with an `hour` is. */
export function formatBucket(
  bucket: Pick<StatsBucket, "from" | "to" | "hour">,
  withYear = false,
  hours = 1
): string {
  if (bucket.hour !== undefined) {
    return `${formatWeekday(bucket.from, withYear)}, ${formatHour(bucket.hour)} to ${formatHour(bucket.hour + hours)}`;
  }
  if (bucket.from === bucket.to) return formatWeekday(bucket.from, withYear);
  return `${formatDay(bucket.from, withYear)} to ${formatDay(bucket.to, withYear)}`;
}

/** Shade 0 (nothing) to 4 (the most of any bucket shown). */
export function levelOf(value: number, max: number): number {
  if (value < MINUTE || max <= 0) return 0;
  return Math.min(4, Math.ceil((value / max) * 4));
}

const HOUR_STEPS = [0.5, 1, 2, 3, 5, 10, 20, 50, 100, 200, 500, 1000];

/** Gridline positions in hours, 0 first, the last at or above `max` (a duration). */
export function hourTicks(max: number): readonly number[] {
  const hours = Math.max(1, max / (60 * MINUTE));
  const step = HOUR_STEPS.find((candidate) => hours / candidate <= 4) ?? Math.ceil(hours / 4);
  const count = Math.ceil(hours / step);
  return Array.from({ length: count + 1 }, (_, i) => i * step);
}

/** A bar standing on `bottom`, its top corners rounded. Empty for no height. */
export function barPath(x: number, bottom: number, width: number, height: number): string {
  if (height < 0.5) return "";
  const r = Math.min(4, width / 2, height);
  const top = bottom - height;
  return (
    `M${x} ${bottom}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + width - r}` +
    `Q${x + width} ${top} ${x + width} ${top + r}V${bottom}Z`
  );
}
