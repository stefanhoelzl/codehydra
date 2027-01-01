/**
 * Durations as a person types them: a whole number and one unit — `90s`,
 * `30m`, `12h`, `10d`, `2w`. What `--timeout` takes.
 */

const DURATION = /^(\d+)([smhdw])$/;

/** Each unit a duration may be given in, largest first, with its seconds. */
const UNITS = [
  ["w", 7 * 24 * 60 * 60],
  ["d", 24 * 60 * 60],
  ["h", 60 * 60],
  ["m", 60],
  ["s", 1],
] as const;

/** A duration in seconds, or undefined for text that is not one (or is zero). */
export function parseDuration(text: string): number | undefined {
  const match = DURATION.exec(text.trim());
  const unit = UNITS.find(([name]) => name === match?.[2]);
  const seconds = match && unit ? Number(match[1]) * unit[1] : 0;
  return seconds > 0 ? seconds : undefined;
}

/** Seconds as the largest whole unit up to days: `14d`, `36h`, `90m`, `45s`. */
export function formatDuration(seconds: number): string {
  const [name, size] = UNITS.find(([unit, size]) => unit !== "w" && seconds % size === 0) ?? [
    "s",
    1,
  ];
  return `${seconds / size}${name}`;
}
