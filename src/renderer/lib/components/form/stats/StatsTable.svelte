<!--
  StatsTable.svelte

  The time per project; a project unfolds to its workspaces. The only project
  there is starts unfolded.
-->
<script lang="ts">
  import type { StatsProjectRow } from "@shared/stats-types";
  import Icon from "../../Icon.svelte";
  import { formatDuration } from "./format";

  interface Props {
    projects: readonly StatsProjectRow[];
  }

  const { projects }: Props = $props();

  /** Projects the user folded or unfolded, by ref. */
  let toggled = $state<Record<string, boolean>>({});

  const isOpen = (ref: string): boolean => toggled[ref] ?? projects.length === 1;
</script>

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
        </tr>
      </thead>
      <tbody>
        {#each projects as project (project.ref)}
          {@const open = isOpen(project.ref)}
          <tr>
            <td>
              <button
                type="button"
                aria-expanded={open}
                onclick={() => (toggled = { ...toggled, [project.ref]: !open })}
              >
                <Icon name={open ? "chevron-down" : "chevron-right"} />
                {project.name}
              </button>
            </td>
            <td>{formatDuration(project.active)}</td>
            <td>{formatDuration(project.agent)}</td>
            <td>{formatDuration(project.busy)}</td>
          </tr>
          {#if open}
            {#each project.workspaces as workspace (workspace.instance)}
              <tr class="workspace">
                <td>
                  {workspace.name}{#if workspace.deleted}<span class="tag">deleted</span>{/if}
                </td>
                <td>{formatDuration(workspace.active)}</td>
                <td>{formatDuration(workspace.agent)}</td>
                <td>{formatDuration(workspace.busy)}</td>
              </tr>
            {/each}
          {/if}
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

  th:first-child,
  td:first-child {
    padding-left: 0;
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

  .workspace td:first-child {
    padding-left: 20px;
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
