<!--
  StatsSection.svelte

  The statistics dialog's content: a header with the project filter, the time
  ranges and the close button, over a scrolling report. The controls only ask
  (onQuery); what they show is what the backend answered with.
-->
<script lang="ts">
  import type { StatsQuery, StatsRange } from "@shared/stats-types";
  import Icon from "../../Icon.svelte";
  import type { StatsSectionConfig } from "../types";
  import Segments from "./Segments.svelte";
  import StatsActivity from "./StatsActivity.svelte";
  import StatsBars from "./StatsBars.svelte";
  import StatsLifecycle from "./StatsLifecycle.svelte";
  import StatsTable from "./StatsTable.svelte";
  import StatsTile from "./StatsTile.svelte";
  import { formatDuration, formatTotal } from "./format";

  interface Props {
    section: StatsSectionConfig;
    onQuery: (query: StatsQuery) => void;
    onClose: () => void;
  }

  const { section: pushed, onQuery, onClose }: Props = $props();

  // Every state push, whatever it is about, brings a new copy of the section,
  // and agents at work cause one every few seconds. Compared by content, so that
  // the charts are only redrawn for another report.
  const content = $derived(JSON.stringify(pushed));
  const section = $derived(JSON.parse(content) as StatsSectionConfig);

  const RANGES: readonly { id: StatsRange; label: string }[] = [
    { id: "today", label: "Today" },
    { id: "7d", label: "7 days" },
    { id: "30d", label: "30 days" },
    { id: "90d", label: "90 days" },
    { id: "1y", label: "1 year" },
    { id: "all", label: "All time" },
    { id: "custom", label: "Custom" },
  ];

  const query = $derived(section.query);
  const report = $derived(section.report);
  /** From this long on, a day without its year could be either of two. */
  const withYear = $derived(report.days > 300);

  let projectSelect: (HTMLElement & { value: string; open: boolean }) | undefined = $state();

  // Listened to on the element itself: its change event does not bubble, which
  // Svelte's delegated `onchange` needs, and it keeps Escape to itself even
  // while its list is closed, when Escape should close the dialog.
  $effect(() => {
    const select = projectSelect;
    if (!select) return;
    const pick = (): void => {
      if (select.value !== query.project) onQuery({ ...query, project: select.value });
    };
    const escape = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !select.open) onClose();
    };
    select.addEventListener("change", pick);
    select.addEventListener("keydown", escape, true);
    return () => {
      select.removeEventListener("change", pick);
      select.removeEventListener("keydown", escape, true);
    };
  });

  /** A date was picked: one past the other end takes that end along. */
  function pickDate(end: "from" | "to", event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const day = input.value;
    // Empty, or out of bounds: a year still being typed.
    if (day === "" || day < section.earliest || day > section.today) return;
    const from = end === "from" ? day : query.from < day ? query.from : day;
    const to = end === "to" ? day : query.to > day ? query.to : day;
    onQuery({ ...query, range: "custom", from, to });
  }

  // ---- Tooltip ----
  // One for the whole report: the marks carry their text in `data-tip`, the
  // first line of it the title.

  interface Tip {
    readonly lines: readonly string[];
    readonly x: number;
    readonly y: number;
  }

  const MARGIN = 8;

  let body: HTMLDivElement | undefined = $state();
  let tip = $state<Tip | null>(null);
  let tipWidth = $state(0);
  let tipHeight = $state(0);

  $effect(() => {
    const el = body;
    if (!el) return;
    const move = (event: MouseEvent): void => {
      const text = (event.target as Element | null)
        ?.closest("[data-tip]")
        ?.getAttribute("data-tip");
      tip = text ? { lines: text.split("\n"), x: event.clientX, y: event.clientY } : null;
    };
    const hide = (): void => {
      tip = null;
    };
    el.addEventListener("mousemove", move);
    el.addEventListener("mouseleave", hide);
    el.addEventListener("scroll", hide, true);
    return () => {
      el.removeEventListener("mousemove", move);
      el.removeEventListener("mouseleave", hide);
      el.removeEventListener("scroll", hide, true);
    };
  });
</script>

<div class="stats">
  <header class="controls">
    <h1>Statistics</h1>
    <vscode-single-select aria-label="Project" value={query.project} bind:this={projectSelect}>
      <vscode-option value="" selected={query.project === ""}>All projects</vscode-option>
      {#each section.projects as project (project.ref)}
        <vscode-option value={project.ref} selected={query.project === project.ref}>
          {project.name}
        </vscode-option>
      {/each}
    </vscode-single-select>
    <Segments
      label="Time range"
      options={RANGES}
      value={query.range}
      onPick={(range) => onQuery({ ...query, range })}
    />
    <button type="button" class="close" title="Close" aria-label="Close" onclick={onClose}>
      <Icon name="close" />
    </button>
    {#if query.range === "custom"}
      <div class="custom">
        <label>
          From
          <input
            type="date"
            value={query.from}
            min={section.earliest}
            max={section.today}
            onchange={(event) => pickDate("from", event)}
          />
        </label>
        <label>
          to
          <input
            type="date"
            value={query.to}
            min={section.earliest}
            max={section.today}
            onchange={(event) => pickDate("to", event)}
          />
        </label>
      </div>
    {/if}
  </header>

  <div class="body" bind:this={body}>
    <section class="totals">
      <StatsTile
        label="Your active time"
        value={formatTotal(report.totals.active)}
        note={report.days > 1
          ? `${formatDuration(report.totals.active / report.days)} per day`
          : ""}
      />
      <StatsTile
        label="Agent time"
        value={formatTotal(report.totals.agent)}
        note="summed over agents"
      />
      <StatsTile
        label="Agent busy"
        value={formatTotal(report.totals.busy)}
        note="at least one workspace"
      />
      <StatsTile
        label="Shell only"
        value={formatTotal(report.totals.shell)}
        note="no agent working"
      />
    </section>
    <StatsActivity series={report.activity} {withYear} />
    <StatsBars series={report.bars} {withYear} />
    <StatsTable projects={report.projects} />
    <StatsLifecycle lifecycle={report.lifecycle} days={report.days} {withYear} />
  </div>
</div>

{#if tip}
  <div
    class="tip"
    role="tooltip"
    bind:offsetWidth={tipWidth}
    bind:offsetHeight={tipHeight}
    style:left={`${Math.max(MARGIN, Math.min(tip.x + 12, window.innerWidth - tipWidth - MARGIN))}px`}
    style:top={`${Math.max(MARGIN, tip.y - tipHeight - 10)}px`}
  >
    {#each tip.lines as line, index (index)}
      <div class={{ title: index === 0 }}>{line}</div>
    {/each}
  </div>
{/if}

<style>
  .stats {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    font-size: 13px;
    line-height: 1.45;
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 16px 24px;
    border-bottom: 1px solid var(--ch-border);
  }

  h1 {
    margin: 0 auto 0 0;
    font-size: 16px;
    font-weight: 600;
  }

  vscode-single-select {
    width: 160px;
  }

  .close {
    display: inline-flex;
    padding: 4px;
    color: inherit;
    background: none;
    border: none;
    border-radius: 4px;
    cursor: pointer;
  }

  .close:hover {
    background: var(--ch-list-hover-bg);
  }

  .close:focus-visible {
    outline: 1px solid var(--ch-focus-border);
  }

  .custom {
    display: flex;
    flex-basis: 100%;
    justify-content: flex-end;
    gap: 12px;
  }

  input[type="date"] {
    margin-left: 4px;
    padding: 4px 8px;
    font: inherit;
    color: var(--ch-foreground);
    color-scheme: dark;
    background: var(--ch-input-bg);
    border: 1px solid var(--ch-input-border);
    border-radius: var(--ch-radius-sm, 6px);
  }

  :global(:root[data-theme="light"]) input[type="date"] {
    color-scheme: light;
  }

  .body {
    flex: 1;
    min-height: 0;
    padding: 0 24px 24px;
    overflow-y: auto;
    scrollbar-color: var(--vscode-scrollbarSlider-background, rgba(121, 121, 121, 0.4)) transparent;
  }

  .totals {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 0 24px;
  }

  /* What the report's parts have in common. */
  .body :global(section) {
    padding-top: 24px;
  }

  .body :global(section > header) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
    min-height: 28px;
    margin-bottom: 12px;
  }

  .body :global(h2) {
    margin: 0 auto 0 0;
    font-size: 13px;
    font-weight: 600;
  }

  .body :global(svg.wide) {
    display: block;
    width: 100%;
    overflow: visible;
  }

  .body :global(svg text) {
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    fill: color-mix(in srgb, var(--ch-foreground) 60%, transparent);
  }

  .tip {
    position: fixed;
    z-index: 1;
    padding: 7px 10px;
    font-size: 12px;
    line-height: 1.45;
    white-space: nowrap;
    pointer-events: none;
    background: var(--ch-surface-2);
    border: 1px solid var(--ch-input-hover-border);
    border-radius: var(--ch-radius-sm, 6px);
    box-shadow: var(--ch-shadow);
  }

  .tip .title {
    font-weight: 600;
  }
</style>
