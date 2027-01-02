<!--
  StatsBars.svelte

  The four times side by side, a group of bars per day (per week for a long
  range).
-->
<script lang="ts">
  import type { StatsSeries, StatsTotals } from "@shared/stats-types";
  import { barPath, formatBucket, formatDay, formatDuration, hourTicks } from "./format";

  interface Props {
    series: StatsSeries;
    withYear: boolean;
  }

  const { series, withYear }: Props = $props();

  const WIDTH = 850;
  const LEFT = 36;
  const TOP = 8;
  const PLOT = 132;
  const HEIGHT = 170;
  const HOUR = 3_600_000;

  const METRICS: readonly { id: keyof StatsTotals; label: string }[] = [
    { id: "active", label: "You" },
    { id: "agent", label: "Agents" },
    { id: "busy", label: "Busy" },
    { id: "shell", label: "Shell" },
  ];

  const buckets = $derived(series.buckets);
  const ticks = $derived(
    hourTicks(Math.max(0, ...buckets.flatMap((bucket) => METRICS.map(({ id }) => bucket[id]))))
  );
  const slot = $derived((WIDTH - LEFT) / Math.max(1, buckets.length));
  /** Between two bars of a group. */
  const gap = $derived(slot < 40 ? 1 : 2);
  const bar = $derived(Math.min(16, (slot * 0.84 - gap * (METRICS.length - 1)) / METRICS.length));
  const group = $derived(METRICS.length * bar + (METRICS.length - 1) * gap);
  const labelEvery = $derived(Math.ceil(buckets.length / 8));

  const heightOf = (time: number): number => (time / HOUR / ticks.at(-1)!) * PLOT;
</script>

<section>
  <header>
    <h2>Time per {series.unit}</h2>
    {#each METRICS as { id, label } (id)}
      <span class="key {id}"><i></i>{label}</span>
    {/each}
  </header>
  <svg
    class="wide"
    viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
    role="img"
    aria-label={`Your time, agent time, busy time and shell-only time per ${series.unit}`}
  >
    {#each ticks as tick (tick)}
      {const y = $derived(TOP + PLOT - heightOf(tick * HOUR))}
      <line x1={LEFT} x2={WIDTH} y1={y} y2={y} />
      <text x="0" y={y + 4}>{tick}h</text>
    {/each}
    {#each buckets as bucket, index (bucket.from)}
      {const center = $derived(LEFT + slot * (index + 0.5))}
      {#each METRICS as { id }, position (id)}
        <path
          class={id}
          d={barPath(
            center - group / 2 + position * (bar + gap),
            TOP + PLOT,
            bar,
            heightOf(bucket[id])
          )}
        />
      {/each}
      <rect
        class="hit"
        x={LEFT + slot * index}
        y={TOP}
        width={slot}
        height={PLOT}
        data-tip={[
          formatBucket(bucket, withYear),
          ...METRICS.map(({ id, label }) => `${label} ${formatDuration(bucket[id])}`),
        ].join("\n")}
      />
      {#if index % labelEvery === 0}
        <text x={center} y={HEIGHT - 10} text-anchor="middle">{formatDay(bucket.from)}</text>
      {/if}
    {/each}
  </svg>
</section>

<style>
  .key {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: color-mix(in srgb, var(--ch-foreground) 80%, transparent);
  }

  .key i {
    width: 10px;
    height: 10px;
    background: var(--metric);
    border-radius: 3px;
  }

  path {
    fill: var(--metric);
  }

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

  line {
    stroke: var(--ch-border);
  }

  .hit {
    fill: transparent;
  }
</style>
