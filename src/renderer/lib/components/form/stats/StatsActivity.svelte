<!--
  StatsActivity.svelte

  The statistics' activity squares, shaded by how much of the chosen metric falls
  into each. Up to a week, a row is a day; for longer, a weekday (Monday on top),
  one week after the other. The backend picks how much time a square covers, so
  that small squares fill the width; past that they scroll sideways, starting at
  the latest day.
-->
<script lang="ts">
  import type { StatsBucket, StatsSeries, StatsTotals } from "@shared/stats-types";
  import {
    dateOf,
    formatBucket,
    formatDay,
    formatDuration,
    formatHour,
    formatMonth,
    formatWeekday,
    levelOf,
    weekdayOf,
  } from "./format";
  import Segments from "./Segments.svelte";

  interface Props {
    series: StatsSeries;
    /** Name the year in tooltips: the range is long enough to be ambiguous. */
    withYear: boolean;
  }

  const { series, withYear }: Props = $props();

  type Metric = keyof StatsTotals;

  const METRICS: readonly { id: Metric; label: string }[] = [
    { id: "active", label: "Your time" },
    { id: "agent", label: "Agent time" },
    { id: "busy", label: "Agent busy" },
    { id: "shell", label: "Shell only" },
  ];

  const GAP = 3;
  /** Added between two weeks, when a day has several squares. */
  const WEEK_GAP = 3;
  const TOP = 18;
  const MIN_SIZE = 8;
  const MAX_SIZE = 22;
  /** Room for the row labels: a date, or a weekday. */
  const DATE_LEFT = 76;
  const WEEKDAY_LEFT = 34;
  /** Weeks at least this wide are labelled one by one, narrower ones by month. */
  const LABELLED_WEEK = 48;
  /** The width to fill before it is measured. */
  const DEFAULT_WIDTH = 840;
  const LEVELS = [0, 1, 2, 3, 4] as const;

  let metric = $state<Metric>("active");
  let measured = $state(0);

  const buckets = $derived(series.buckets);
  const max = $derived(Math.max(0, ...buckets.map((bucket) => bucket[metric])));
  /** Squares per day. */
  const perDay = $derived(
    Math.max(1, buckets.filter((bucket) => bucket.from === buckets[0]?.from).length)
  );

  interface Label {
    readonly x: number;
    readonly y: number;
    readonly text: string;
  }

  const layout = $derived.by(() => {
    const days = buckets.filter((_, index) => index % perDay === 0);
    const oneWeek = days.length <= 7;
    const offset = oneWeek || days[0] === undefined ? 0 : weekdayOf(days[0].from);
    const weeks = oneWeek ? 1 : Math.ceil((offset + days.length) / 7);
    const columns = weeks * perDay;
    const left = oneWeek ? DATE_LEFT : WEEKDAY_LEFT;
    const weekGap = perDay > 1 ? WEEK_GAP : 0;
    const room = (measured || DEFAULT_WIDTH) - left + GAP - (weeks - 1) * weekGap;
    const step = Math.max(MIN_SIZE + GAP, room / Math.max(1, columns));
    // On whole pixels, so that every gap looks the same.
    const xOf = (column: number): number =>
      left + Math.round(column * step) + Math.floor(column / perDay) * weekGap;
    const endOf = (column: number): number =>
      left + Math.round((column + 1) * step) - GAP + Math.floor(column / perDay) * weekGap;
    const size = Math.min(MAX_SIZE, Math.floor(step) - GAP);
    const yOf = (row: number): number => TOP + row * (size + GAP);
    const rows = oneWeek ? days.length : 7;

    const labels: Label[] = [];
    const nameRow = (row: number, text: string): void => {
      labels.push({ x: 0, y: yOf(row) + size / 2 + 4, text });
    };
    if (oneWeek) {
      days.forEach((day, row) => nameRow(row, formatWeekday(day.from)));
      for (let part = 0; part < perDay; part += perDay / 8) {
        labels.push({ x: xOf(part), y: 10, text: formatHour((part * 24) / perDay) });
      }
    } else {
      ["Mon", "Wed", "Fri"].forEach((text, index) => nameRow(index * 2, text));
      const weekOf = (day: number): number => Math.floor((offset + day) / 7);
      if (perDay * step >= LABELLED_WEEK) {
        days.forEach((day, index) => {
          if (index > 0 && (offset + index) % 7 !== 0) return;
          labels.push({ x: xOf(weekOf(index) * perDay), y: 10, text: formatDay(day.from) });
        });
      } else {
        // A month is named where it starts. The first one shown is, too, unless
        // the next one's name would run into it.
        const startsMonth = (day: StatsBucket): boolean => dateOf(day.from).getUTCDate() === 1;
        const ahead = days.slice(1, 11).some(startsMonth);
        let lastX = Number.NEGATIVE_INFINITY;
        days.forEach((day, index) => {
          if (!startsMonth(day) && !(index === 0 && !ahead)) return;
          const x = xOf(weekOf(index) * perDay);
          if (x - lastX <= 30) return;
          labels.push({ x, y: 10, text: formatMonth(day.from) });
          lastX = x;
        });
      }
    }
    return {
      size,
      width: endOf(columns - 1),
      height: yOf(rows),
      at: (index: number) => {
        const day = offset + Math.floor(index / perDay);
        const column = (oneWeek ? 0 : Math.floor(day / 7) * perDay) + (index % perDay);
        const x = xOf(column);
        return { x, y: yOf(oneWeek ? day : day % 7), width: endOf(column) - x };
      },
      labels,
    };
  });

  let scroller: HTMLDivElement | undefined = $state();

  // Show the latest days first whenever the squares' number changes.
  $effect(() => {
    void layout.width;
    if (scroller) scroller.scrollLeft = scroller.scrollWidth;
  });
</script>

<section class={metric}>
  <header>
    <h2>Activity</h2>
    <Segments
      label="Activity shows"
      options={METRICS}
      value={metric}
      onPick={(id) => (metric = id)}
    />
  </header>
  <div class="scroller" bind:this={scroller} bind:clientWidth={measured}>
    <svg width={layout.width} height={layout.height} role="img" aria-label="Activity">
      {#each layout.labels as label (`${label.x}:${label.y}`)}
        <text x={label.x} y={label.y}>{label.text}</text>
      {/each}
      {#each buckets as bucket, index (`${bucket.from}:${bucket.hour ?? ""}`)}
        {const { x, y, width } = $derived(layout.at(index))}
        {const value = $derived(bucket[metric])}
        {const level = $derived(levelOf(value, max))}
        <rect
          class="square l{level}"
          {x}
          {y}
          {width}
          height={layout.size}
          rx="3"
          data-tip={`${level === 0 ? "No activity" : formatDuration(value)}\n${formatBucket(bucket, withYear, 24 / perDay)}`}
        />
      {/each}
    </svg>
  </div>
  <div class="scale" aria-hidden="true">
    Less
    {#each LEVELS as level (level)}
      <svg width="12" height="12">
        <rect class="square l{level}" width="12" height="12" rx="3" />
      </svg>
    {/each}
    More
  </div>
</section>

<style>
  .active {
    --metric: var(--ch-stats-user);
  }

  .agent {
    --metric: var(--ch-stats-agent);
  }

  .busy {
    --metric: var(--ch-stats-busy);
  }

  .shell {
    --metric: var(--ch-stats-shell);
  }

  .scroller {
    overflow-x: auto;
  }

  .scroller > svg {
    display: block;
  }

  .square.l0 {
    fill: var(--ch-list-hover-bg);
  }

  .square.l1 {
    fill: color-mix(in srgb, var(--metric) 28%, var(--ch-surface-1));
  }

  .square.l2 {
    fill: color-mix(in srgb, var(--metric) 50%, var(--ch-surface-1));
  }

  .square.l3 {
    fill: color-mix(in srgb, var(--metric) 74%, var(--ch-surface-1));
  }

  .square.l4 {
    fill: var(--metric);
  }

  .scale {
    display: flex;
    align-items: center;
    gap: 3px;
    margin-top: 8px;
    font-size: 12px;
    color: color-mix(in srgb, var(--ch-foreground) 60%, transparent);
  }
</style>
