<!--
  Segments.svelte

  A row of buttons of which one is on: the statistics' time ranges and metrics.
-->
<script lang="ts" module>
  export interface SegmentsProps<Id extends string> {
    /** Accessible name of the group. */
    label: string;
    options: readonly { readonly id: Id; readonly label: string }[];
    value: Id;
    onPick: (id: Id) => void;
  }
</script>

<script lang="ts" generics="Id extends string">
  const { label, options, value, onPick }: SegmentsProps<Id> = $props();
</script>

<div class="segments" role="group" aria-label={label}>
  {#each options as option (option.id)}
    <button type="button" aria-pressed={option.id === value} onclick={() => onPick(option.id)}>
      {option.label}
    </button>
  {/each}
</div>

<style>
  .segments {
    display: inline-flex;
    padding: 2px;
    background: var(--ch-input-bg);
    border: 1px solid var(--ch-border);
    border-radius: var(--ch-radius-sm, 6px);
  }

  button {
    padding: 3px 10px;
    font: inherit;
    color: var(--ch-foreground);
    background: none;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    opacity: 0.7;
  }

  button:hover {
    opacity: 1;
  }

  button[aria-pressed="true"] {
    background: var(--ch-list-hover-bg);
    opacity: 1;
  }

  button:focus-visible {
    outline: 1px solid var(--ch-focus-border);
    opacity: 1;
  }

  :global(:root[data-theme="light"]) button[aria-pressed="true"] {
    background: var(--ch-surface-1);
    box-shadow: 0 0 0 1px var(--ch-input-hover-border);
  }
</style>
