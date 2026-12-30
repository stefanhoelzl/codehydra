<!--
  StatsActivity.svelte

  The statistics' activity squares: one square per hour with a row per day for
  up to a week, else one per day with a column per week (Monday on top), shaded
  by how much of the chosen metric falls into it. Wider than the dialog, it
  scrolls sideways, starting at the latest day.
-->
<script lang="ts">
  import type { StatsBucket, StatsSeries, StatsTotals } from "@shared/stats-types";
  import {
    dateOf,
    formatBucket,
    formatDuration,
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
  ];

  const GAP = 3;
  const TOP = 18;
  const HOUR_SIZE = 22;
  const HOUR_LEFT = 76;
  const DAY_LEFT = 34;
  /** The width squares are sized to fit into. */
  const FIT_WIDTH = 840;
  const LEVELS = [0, 1, 2, 3, 4] as const;

  let metric = $state<Metric>("active");

  const buckets = $derived(series.buckets);
  const hourly = $derived(series.unit === "hour");
  const max = $derived(Math.max(0, ...buckets.map((bucket) => bucket[metric])));

  interface Label {
    readonly x: number;
    readonly y: number;
    readonly text: string;
  }

  const layout = $derived.by(() => {
    const labels: Label[] = [];
    if (hourly) {
      const step = HOUR_SIZE + GAP;
      for (let hour = 0; hour < 24; hour += 3) {
        labels.push({
          x: HOUR_LEFT + hour * step,
          y: 10,
          text: `${String(hour).padStart(2, "0")}:00`,
        });
      }
      const rows = buckets.length / 24;
      for (let row = 0; row < rows; row++) {
        labels.push({
          x: 0,
          y: TOP + row * step + 15,
          text: formatWeekday(buckets[row * 24]!.from),
        });
      }
      return {
        size: HOUR_SIZE,
        width: HOUR_LEFT + 24 * step,
        height: TOP + rows * step,
        at: (index: number) => ({
          x: HOUR_LEFT + (index % 24) * step,
          y: TOP + Math.floor(index / 24) * step,
        }),
        labels,
      };
    }

    const first = buckets[0]?.from;
    const offset = first === undefined ? 0 : weekdayOf(first);
    const columns = Math.ceil((offset + buckets.length) / 7);
    const size = Math.max(9, Math.min(14, Math.floor((FIT_WIDTH - DAY_LEFT) / columns) - GAP));
    const step = size + GAP;
    ["Mon", "", "Wed", "", "Fri"].forEach((text, row) => {
      if (text !== "") labels.push({ x: 0, y: TOP + row * step + size - 2, text });
    });
    // A month is named where it starts. The first one shown is, too, unless the
    // next one's name would run into it.
    const startsMonth = (bucket: StatsBucket): boolean => dateOf(bucket.from).getUTCDate() === 1;
    const ahead = buckets.slice(1, 11).some(startsMonth);
    let lastX = Number.NEGATIVE_INFINITY;
    buckets.forEach((bucket, index) => {
      if (!startsMonth(bucket) && !(index === 0 && !ahead)) return;
      const x = DAY_LEFT + Math.floor((offset + index) / 7) * step;
      if (x - lastX <= 30) return;
      labels.push({ x, y: 10, text: formatMonth(bucket.from) });
      lastX = x;
    });
    return {
      size,
      width: DAY_LEFT + columns * step,
      height: TOP + 7 * step,
      at: (index: number) => ({
        x: DAY_LEFT + Math.floor((offset + index) / 7) * step,
        y: TOP + ((offset + index) % 7) * step,
      }),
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

<section class:agents={metric !== "active"}>
  <header>
    <h2>Activity</h2>
    <Segments
      label="Activity shows"
      options={METRICS}
      value={metric}
      onPick={(id) => (metric = id)}
    />
  </header>
  <div class="scroller" bind:this={scroller}>
    <svg
      width={layout.width}
      height={layout.height}
      role="img"
      aria-label={`Activity per ${series.unit}`}
    >
      {#each layout.labels as label (`${label.x}:${label.y}`)}
        <text x={label.x} y={label.y}>{label.text}</text>
      {/each}
      {#each buckets as bucket, index (`${bucket.from}:${bucket.hour ?? ""}`)}
        {@const { x, y } = layout.at(index)}
        {@const value = bucket[metric]}
        {@const level = levelOf(value, max)}
        <rect
          class="square l{level}"
          {x}
          {y}
          width={layout.size}
          height={layout.size}
          rx="3"
          data-tip={`${level === 0 ? "No activity" : formatDuration(value)}\n${formatBucket(bucket, withYear)}`}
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
  section {
    --metric: var(--ch-stats-user);
  }

  section.agents {
    --metric: var(--ch-stats-agent);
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
