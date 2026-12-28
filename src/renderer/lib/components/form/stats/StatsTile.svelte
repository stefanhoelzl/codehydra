<!-- StatsTile.svelte: one figure, with what it is above it and a note below. -->
<script lang="ts">
  interface Props {
    label: string;
    value: string;
    note?: string;
  }

  const { label, value, note = "" }: Props = $props();
</script>

<div class="tile">
  <div class="label">{label}</div>
  <div class="value">{value}</div>
  <div class="note">{note}</div>
</div>

<style>
  .label {
    opacity: 0.75;
  }

  .value {
    font-size: 24px;
    font-weight: 600;
    line-height: 1.3;
  }

  .note {
    font-size: 12px;
    opacity: 0.6;
  }
</style>
