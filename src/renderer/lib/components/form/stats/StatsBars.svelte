<!--
  StatsBars.svelte

  The user's time beside the agents' time, a pair of bars per day (per week for
  a long range).
-->
<script lang="ts">
  import type { StatsSeries } from "@shared/stats-types";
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

  const buckets = $derived(series.buckets);
  const ticks = $derived(
    hourTicks(Math.max(0, ...buckets.map((bucket) => Math.max(bucket.active, bucket.agent))))
  );
  const slot = $derived((WIDTH - LEFT) / Math.max(1, buckets.length));
  const bar = $derived(Math.min(24, (slot - 2) * 0.36));
  const labelEvery = $derived(Math.ceil(buckets.length / 8));

  const heightOf = (time: number): number => (time / HOUR / ticks.at(-1)!) * PLOT;
</script>

<section>
  <header>
    <h2>You and agents per {series.unit}</h2>
    <span class="key"><i class="user"></i>You</span>
    <span class="key"><i class="agent"></i>Agents</span>
  </header>
  <svg
    class="wide"
    viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
    role="img"
    aria-label={`Your time and agent time per ${series.unit}`}
  >
    {#each ticks as tick (tick)}
      {@const y = TOP + PLOT - heightOf(tick * HOUR)}
      <line x1={LEFT} x2={WIDTH} y1={y} y2={y} />
      <text x="0" y={y + 4}>{tick}h</text>
    {/each}
    {#each buckets as bucket, index (bucket.from)}
      {@const center = LEFT + slot * (index + 0.5)}
      <path class="user" d={barPath(center - bar - 1, TOP + PLOT, bar, heightOf(bucket.active))} />
      <path class="agent" d={barPath(center + 1, TOP + PLOT, bar, heightOf(bucket.agent))} />
      <rect
        class="hit"
        x={LEFT + slot * index}
        y={TOP}
        width={slot}
        height={PLOT}
        data-tip={`${formatBucket(bucket, withYear)}\nYou ${formatDuration(bucket.active)}\nAgents ${formatDuration(bucket.agent)}`}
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
    border-radius: 3px;
  }

  i.user {
    background: var(--ch-stats-user);
  }

  i.agent {
    background: var(--ch-stats-agent);
  }

  path.user {
    fill: var(--ch-stats-user);
  }

  path.agent {
    fill: var(--ch-stats-agent);
  }

  line {
    stroke: var(--ch-border);
  }

  .hit {
    fill: transparent;
  }
</style>
