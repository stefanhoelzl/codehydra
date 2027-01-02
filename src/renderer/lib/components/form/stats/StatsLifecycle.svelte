<!--
  StatsLifecycle.svelte

  How workspaces come and go: counts, how long they live, and for two weeks and
  more a bar up for the created and down for the deleted ones of each week.
-->
<script lang="ts">
  import type { StatsLifecycle } from "@shared/stats-types";
  import { barPath, formatDay, formatLifetime } from "./format";
  import StatsTile from "./StatsTile.svelte";

  interface Props {
    lifecycle: StatsLifecycle;
    days: number;
    withYear: boolean;
  }

  const { lifecycle, days, withYear }: Props = $props();

  const WIDTH = 850;
  const LEFT = 60;
  /** The taller half's height at most. */
  const HALF = 66;

  const weeks = $derived(lifecycle.weeks);
  const mostCreated = $derived(Math.max(1, ...weeks.map((week) => week.created)));
  const mostDeleted = $derived(Math.max(1, ...weeks.map((week) => week.deleted)));
  const unit = $derived(Math.min(11, HALF / Math.max(mostCreated, mostDeleted)));
  const base = $derived(Math.max(14, mostCreated * unit + 6));
  const height = $derived(base + Math.max(14, mostDeleted * unit) + 26);
  const slot = $derived((WIDTH - LEFT) / Math.max(1, weeks.length));
  const bar = $derived(Math.min(24, slot * 0.5));
  const labelEvery = $derived(Math.ceil(weeks.length / 8));
</script>

<section>
  <header><h2>Workspace lifecycle</h2></header>
  <div class="tiles">
    <StatsTile label="Created" value={String(lifecycle.created)} />
    <StatsTile label="Deleted" value={String(lifecycle.deleted)} />
    <StatsTile
      label="Typical lifetime"
      value={lifecycle.typicalLifetime === null ? "–" : formatLifetime(lifecycle.typicalLifetime)}
      note="median of deleted ones"
    />
    <StatsTile
      label="Hibernated"
      value={lifecycle.hibernated === null ? "–" : `${Math.round(lifecycle.hibernated * 100)}%`}
      note="of their lifetime"
    />
  </div>
  {#if days >= 14}
    <svg
      class="wide"
      viewBox={`0 0 ${WIDTH} ${height}`}
      role="img"
      aria-label="Workspaces created and deleted per week"
    >
      <line x1={LEFT} x2={WIDTH} y1={base} y2={base} />
      <text x="0" y={base - 4}>Created</text>
      <text x="0" y={base + 12}>Deleted</text>
      {#each weeks as week, index (week.from)}
        {const center = $derived(LEFT + slot * (index + 0.5))}
        <path d={barPath(center - bar / 2, base - 1, bar, week.created * unit)} />
        <path
          class="deleted"
          transform={`translate(0 ${2 * base}) scale(1 -1)`}
          d={barPath(center - bar / 2, base - 1, bar, week.deleted * unit)}
        />
        <rect
          class="hit"
          x={center - slot / 2}
          y="0"
          width={slot}
          height={height - 18}
          data-tip={`Week from ${formatDay(week.from, withYear)}\n${week.created} created\n${week.deleted} deleted`}
        />
        {#if index % labelEvery === 0}
          <text x={center} y={height - 4} text-anchor="middle">{formatDay(week.from)}</text>
        {/if}
      {/each}
    </svg>
  {/if}
</section>

<style>
  .tiles {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 0 24px;
  }

  svg {
    margin-top: 18px;
  }

  line {
    stroke: var(--ch-input-hover-border);
  }

  path {
    fill: var(--ch-stats-neutral);
  }

  .deleted {
    opacity: 0.55;
  }

  .hit {
    fill: transparent;
  }
</style>
