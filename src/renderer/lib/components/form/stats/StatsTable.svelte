<!--
  StatsTable.svelte

  The time per project; a project unfolds to its workspaces, or to the years,
  months and days they were created in when there are many. A row without
  siblings starts unfolded.
-->
<script lang="ts">
  import type { StatsProjectRow, StatsTotals, StatsWorkspaceSet } from "@shared/stats-types";
  import Icon from "../../Icon.svelte";
  import { formatDuration, formatPeriod } from "./format";

  interface Props {
    projects: readonly StatsProjectRow[];
  }

  const { projects }: Props = $props();

  /** Rows the user folded or unfolded, by key. */
  let toggled = $state<Record<string, boolean>>({});

  const INDENT = 20;
</script>

{#snippet times(totals: StatsTotals)}
  <td>{formatDuration(totals.active)}</td>
  <td>{formatDuration(totals.agent)}</td>
  <td>{formatDuration(totals.busy)}</td>
  <td>{formatDuration(totals.shell)}</td>
{/snippet}

{#snippet foldable(
  key: string,
  label: string,
  totals: StatsTotals,
  content: StatsWorkspaceSet,
  depth: number,
  only: boolean
)}
  {const open = $derived(toggled[key] ?? only)}
  <tr>
    <td style:padding-left={`${depth * INDENT}px`}>
      <button
        type="button"
        aria-expanded={open}
        onclick={() => (toggled = { ...toggled, [key]: !open })}
      >
        <Icon name={open ? "chevron-down" : "chevron-right"} />
        {label}
      </button>
    </td>
    {@render times(totals)}
  </tr>
  {#if open}
    {#each content.groups as group (group.period)}
      {@render foldable(
        `${key} ${group.period}`,
        formatPeriod(group.period),
        group,
        group,
        depth + 1,
        content.groups.length === 1
      )}
    {/each}
    {#each content.workspaces as workspace (workspace.instance)}
      <tr class="workspace">
        <td style:padding-left={`${(depth + 1) * INDENT}px`}>
          {workspace.name}{#if workspace.deleted}<span class="tag">deleted</span>{/if}
        </td>
        {@render times(workspace)}
      </tr>
    {/each}
  {/if}
{/snippet}

<section>
  <header><h2>Projects and workspaces</h2></header>
  {#if projects.length === 0}
    <p class="empty">Nothing recorded in this time range.</p>
  {:else}
    <table>
      <thead>
        <tr>
          <th>Project</th>
          <th>Your time</th>
          <th>Agent time</th>
          <th>Agent busy</th>
          <th>Shell only</th>
        </tr>
      </thead>
      <tbody>
        {#each projects as project (project.ref)}
          {@render foldable(project.ref, project.name, project, project, 0, projects.length === 1)}
        {/each}
      </tbody>
    </table>
  {/if}
</section>

<style>
  table {
    width: 100%;
    border-collapse: collapse;
  }

  th,
  td {
    padding: 6px 8px;
    text-align: right;
    font-variant-numeric: tabular-nums;
    border-bottom: 1px solid var(--ch-border);
  }

  th {
    font-weight: 400;
    opacity: 0.7;
  }

  th:first-child {
    padding-left: 0;
  }

  th:first-child,
  td:first-child {
    text-align: left;
  }

  button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    font: inherit;
    color: inherit;
    background: none;
    border: none;
    cursor: pointer;
  }

  button:focus-visible {
    outline: 1px solid var(--ch-focus-border);
    outline-offset: 2px;
  }

  .workspace td {
    color: color-mix(in srgb, var(--ch-foreground) 75%, transparent);
  }

  .tag {
    margin-left: 6px;
    font-size: 12px;
    opacity: 0.7;
  }

  .empty {
    margin: 0;
    padding: 12px 0;
    opacity: 0.7;
  }
</style>
