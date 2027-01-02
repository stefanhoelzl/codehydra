<!--
  WorkspaceRow.svelte

  One workspace in a project card: status glyph, title (or name), the
  project type's subtitle (git: the branch) and tags on the second line, with the process summary on the workspace's CPU and
  memory at that line's end, a short meta text at the first line's end (the
  hibernation age, how long the agent has been working, or the Alt+X shortcut),
  its questions as cards, and hover actions. Clicks are
  reported to the sidebar, which owns what they do.
-->
<script lang="ts">
  import type { UiNotification, UiWorkspaceRow } from "@shared/ui-state";
  import {
    describeRow,
    isAutomated,
    rowGlyph,
    rowStatusText,
    type RowAction,
  } from "$lib/utils/sidebar-model.js";
  import { describeHibernation } from "$lib/utils/hibernation-age.js";
  import { describeBusyTime } from "$lib/utils/busy-time.js";
  import { minuteNow, secondNow } from "$lib/utils/clock.svelte.js";
  import { describeProcessSummary, formatProcessBadge } from "$lib/utils/process-summary.js";
  import SidebarIcon from "./SidebarIcon.svelte";
  import Highlighted from "./Highlighted.svelte";
  import NoteCard from "./NoteCard.svelte";
  import Spinner from "./Spinner.svelte";
  import { noteIn, noteOut } from "./motion";

  interface Props {
    row: UiWorkspaceRow;
    /** The project's name, for the row's accessible name. */
    projectName: string;
    /** Normalized Find text (marks matches); empty outside Find. */
    query: string;
    /** The Find marker is on this row. */
    selected: boolean;
    /** This row's questions, newest on top. */
    questions: readonly UiNotification[];
    /** Shortcut-mode number (1–9, 0) or null. */
    shortcut: string | null;
    animate: boolean;
    onAction: (action: RowAction, row: UiWorkspaceRow) => void;
  }

  const { row, projectName, query, selected, questions, shortcut, animate, onAction }: Props =
    $props();

  const glyph = $derived(rowGlyph(row));
  const automated = $derived(isAutomated(row));
  const stateClass = $derived(
    glyph === "pending" ? (row.status === "deleting" ? "deleting" : "creating") : glyph
  );
  const label = $derived(row.title ?? row.name);
  const age = $derived(row.hibernated ? describeHibernation(row.hibernatedAt, minuteNow()) : null);
  // An awake row with the process summary on shows its CPU and memory on the
  // second line; a hibernated row has none.
  const processBadge = $derived(
    row.processes === undefined || row.hibernated ? null : formatProcessBadge(row.processes)
  );
  // A working row counts up from when its agent started working. Only a row
  // that can show the time reads the second clock: one without `changedAt`
  // keeps "working" and needs no tick.
  const busy = $derived(
    glyph === "busy" && row.agent.changedAt !== undefined
      ? describeBusyTime(row.agent.changedAt, secondNow())
      : null
  );
  const meta = $derived(
    row.hibernated ? (age?.short ?? "") : glyph === "busy" ? (busy?.short ?? "working") : ""
  );
  // The status cell is the row's button for assistive tech (a click anywhere in
  // the row switches, see ProjectCard): "alpha in web - 1 agent idle".
  const accessibleName = $derived(
    `${row.name} in ${projectName} - ${rowStatusText(
      row,
      age === null
        ? "Hibernated - click to wake"
        : `Hibernated ${age.relative} (${age.date}) - click to wake`
    )}${busy === null ? "" : ` for ${busy.spoken}`}`
  );
  const pendingText = $derived(
    row.status === "creating"
      ? "Creating worktree…"
      : row.status === "loading"
        ? "Opening…"
        : row.status === "deleting"
          ? "Removing…"
          : row.status === "open-failed"
            ? "Failed to open · click to retry"
            : row.status === "delete-failed"
              ? "Deletion failed"
              : null
  );
  const actions = $derived.by((): readonly RowAction[] => {
    if (row.status === "ready") return row.hibernated ? ["remove"] : ["hibernate", "remove"];
    if (row.status === "open-failed") return ["retry", "remove"];
    return [];
  });
  const ACTION_LABEL: Record<RowAction, string> = {
    hibernate: "Hibernate",
    remove: "Remove workspace",
    retry: "Retry",
    "retry-secrets": "Load secrets again",
  };
  const ACTION_ICON = {
    hibernate: "moon",
    remove: "trash",
    retry: "refresh",
    "retry-secrets": "key-off",
  } as const;
  // The row's tooltip: all it may show clipped, then what wakes it or the
  // process summary spelled out.
  const detail = $derived(
    automated && row.hibernated && row.wakeupScript !== undefined
      ? `Wakes automatically: ${row.wakeupScript}`
      : row.processes !== undefined
        ? describeProcessSummary(row.processes)
        : undefined
  );
  const tip = $derived([describeRow(row), ...(detail === undefined ? [] : [detail])].join("\n"));
</script>

<div
  class={[
    "ws",
    stateClass,
    {
      auto: automated,
      active: row.active,
      sel: selected,
      "has-key": row.secretsMissing !== undefined,
    },
  ]}
  data-key={row.key}
  title={tip}
  aria-current={row.active ? "true" : undefined}
>
  <button
    type="button"
    class="st"
    aria-label={accessibleName}
    aria-current={row.active ? "true" : undefined}
  >
    {#if glyph === "busy"}
      <Spinner
        tone="busy"
        title={busy === null ? "Agent working" : `Agent working since ${busy.since}`}
      />
    {:else if glyph === "idle"}
      <span
        class={["dot idle", { fresh: row.fresh }]}
        title={row.fresh ? "Agent finished since your last visit" : "Agent waiting for you"}
      ></span>
    {:else if glyph === "none"}
      <span class="dot none" title="No agent running"></span>
    {:else if glyph === "pending"}
      <Spinner class="pending" />
    {:else if glyph === "failed"}
      <span class="failed-icon"><SidebarIcon name="warn" /></span>
    {:else}
      <span class="moon"><SidebarIcon name="moon" /></span>
    {/if}
  </button>
  <div class="txt">
    <!-- The meta sits on the first line only, so every row's second line (and
         its process summary) runs to the row's right edge. -->
    <span class="head">
      <span class="title"><Highlighted text={label} {query} /></span>
      {#if shortcut !== null}
        <span class="meta"><kbd>{shortcut}</kbd></span>
      {:else if meta !== ""}
        <span
          class="meta"
          title={age === null ? undefined : `Hibernated ${age.relative} (${age.date})`}
        >
          {meta}
        </span>
      {/if}
      <span class="enter"><kbd>↵</kbd></span>
      {#if row.secretsMissing !== undefined}
        <button
          type="button"
          class="secrets"
          title={`Secrets not loaded: ${row.secretsMissing} · click to retry`}
          aria-label="Secrets not loaded - load them again"
          onclick={(event) => {
            event.stopPropagation();
            onAction("retry-secrets", row);
          }}
        >
          <SidebarIcon name="key-off" />
        </button>
      {/if}
    </span>
    {#if pendingText !== null}
      <span class="sub" title={row.status === "open-failed" ? row.openError : undefined}>
        <span class="sub-main">{pendingText}</span>
        {#if processBadge !== null}<span class="proc">{processBadge}</span>{/if}
      </span>
    {:else if row.title !== undefined || row.tags.length > 0 || processBadge !== null}
      <span class="sub">
        <span class="sub-main">
          {#if row.title !== undefined}
            {#if row.subtitleIcon !== undefined}<SidebarIcon
                name={row.subtitleIcon}
                class="sm"
              />{/if}<span class="mono">
              <Highlighted text={row.subtitle ?? row.name} {query} />
            </span>
          {/if}
          {#each row.tags as tag (tag.name)}
            <!-- No title of its own: it would hide the row's, which has every tag in full. -->
            <span class="tagp" style:--c={tag.color ?? "var(--ch-sb-fg-3)"}>
              <Highlighted text={tag.label ?? tag.name} {query} />
            </span>
          {/each}
        </span>
        {#if processBadge !== null}<span class="proc">{processBadge}</span>{/if}
      </span>
    {/if}
  </div>
  {#if questions.length > 0}
    <div class="wnotes">
      {#each questions as note (note.id)}
        <div in:noteIn={{ enabled: animate }} out:noteOut={{ enabled: animate }}>
          <NoteCard {note} inRow {animate} />
        </div>
      {/each}
    </div>
  {/if}
  {#if actions.length > 0}
    <div class="hover-acts">
      {#each actions as action (action)}
        <button
          type="button"
          class="ib"
          title={ACTION_LABEL[action]}
          aria-label={ACTION_LABEL[action]}
          data-act={action}
          onclick={(event) => {
            event.stopPropagation();
            onAction(action, row);
          }}
        >
          <SidebarIcon name={ACTION_ICON[action]} />
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .ws {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    row-gap: 0;
    align-items: flex-start;
    gap: 10px;
    padding: 7px 8px 7px 10px;
    margin: 1px 0;
    border-radius: 8px;
    cursor: pointer;
    scroll-margin: 6px;
    color: var(--ch-sb-fg);
  }
  .ws:hover {
    background: var(--ch-sb-s3);
  }
  .ws.active {
    background: var(--ch-sb-accent-soft);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ch-sb-accent) 35%, transparent);
  }
  .ws.active .title {
    color: var(--ch-sb-fg);
    font-weight: 600;
  }
  .ws.sel {
    box-shadow: inset 0 0 0 1.5px var(--ch-sb-marker);
  }
  .ws.sel::before {
    content: "";
    position: absolute;
    left: -4px;
    top: 50%;
    border: 4px solid transparent;
    border-left-color: var(--ch-sb-marker);
    transform: translateY(-50%);
  }
  .ws.sel .meta {
    display: none;
  }
  .enter {
    display: none;
    flex: none;
  }
  .ws.sel .enter {
    display: block;
  }
  .st {
    width: 16px;
    height: 18px;
    display: grid;
    place-items: center;
    flex: none;
    /* A button for assistive tech; it looks like the bare glyph. */
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: inherit;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .title {
    flex: 1;
    min-width: 0;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--ch-sb-fg-3);
    white-space: nowrap;
    overflow: hidden;
  }
  /* Branch and tags clip to leave the process summary its room. */
  .sub-main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
  }
  /* CPU and memory read as numbers, not as the row's status color. */
  .proc {
    flex: none;
    color: var(--ch-sb-fg-2);
    font-variant-numeric: tabular-nums;
  }
  .sub :global(.sb-icon.sm) {
    width: 11px;
    height: 11px;
  }
  .mono {
    font-family: "Cascadia Code", "JetBrains Mono", ui-monospace, monospace;
    font-size: 10.5px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta {
    flex: none;
    font-size: 11px;
    color: var(--ch-sb-fg-3);
    font-variant-numeric: tabular-nums;
    padding-top: 1px;
    white-space: nowrap;
  }
  .ws.idle .meta {
    color: var(--ch-sb-idle);
  }
  .hover-acts {
    position: absolute;
    right: 6px;
    top: 5px;
    display: none;
    gap: 6px;
  }
  .ws:hover .hover-acts {
    display: flex;
  }
  /* The secrets key stays visible at the line's end; the actions sit left of it. */
  .ws.has-key .hover-acts {
    right: 32px;
  }
  .ws:hover .meta,
  .ws:hover .enter {
    visibility: hidden;
  }
  .ib {
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    border-radius: 7px;
    color: var(--ch-sb-fg-2);
    border: 0;
    padding: 0;
    cursor: pointer;
    flex: none;
    background: var(--ch-sb-s2);
    box-shadow: 0 0 0 1px var(--ch-sb-line);
  }
  .ib:hover {
    background: var(--ch-sb-s3);
    color: var(--ch-sb-fg);
  }
  .ib[data-act="remove"] {
    color: var(--ch-sb-danger);
  }
  .ws.hibernated .title {
    color: var(--ch-sb-fg-3);
  }
  .ws.failed .sub {
    color: var(--ch-sb-danger);
  }
  /* Dimmed, but still a click target: it opens the removal panel, where a
     hanging hook can be cancelled. */
  .ws.deleting {
    opacity: 0.5;
  }
  .ws.hibernated.auto .title,
  .ws.hibernated.auto .moon,
  .ws.hibernated.auto .meta {
    color: var(--ch-sb-auto);
  }
  .wnotes {
    flex: 0 0 100%;
    padding-left: 26px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 3px;
  }
  .ws:has(.wnotes):hover .hover-acts {
    top: 5px;
  }

  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    display: block;
    box-sizing: border-box;
  }
  .dot.idle {
    background: var(--ch-sb-idle);
  }
  /* New since the user's last visit: the halo. A seen idle dot has none. */
  .dot.idle.fresh {
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ch-sb-idle) 20%, transparent);
  }
  .dot.none {
    border: 1.5px solid var(--ch-sb-fg-3);
  }
  .moon {
    color: var(--ch-sb-fg-3);
    display: grid;
  }
  .failed-icon {
    color: var(--ch-sb-danger);
    display: grid;
  }
  /* The secrets-missing key: a small warning-coloured button beside the title. */
  .secrets {
    flex: none;
    display: grid;
    place-items: center;
    padding: 1px 2px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--ch-sb-warn);
    cursor: pointer;
  }
  .secrets:hover {
    background: var(--ch-sb-s2);
  }
  .tagp {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 99px;
    color: var(--c);
    background: color-mix(in srgb, var(--c) 16%, transparent);
    flex: none;
  }
  :global([data-theme="light"]) .tagp {
    color: color-mix(in srgb, var(--c) 70%, black);
  }
  kbd {
    font:
      500 10px/1 "Segoe UI",
      system-ui;
    color: var(--ch-sb-fg-3);
    border: 1px solid var(--ch-sb-line-2);
    border-bottom-width: 2px;
    border-radius: 4px;
    padding: 2px 4px;
    background: var(--ch-sb-s2);
    white-space: nowrap;
  }

  /* the flying copy of a row (hibernate / wake) */
  :global(.ws.ghost) {
    background: var(--ch-sb-s2);
    box-shadow:
      0 10px 28px rgba(0, 0, 0, 0.35),
      inset 0 0 0 1px var(--ch-sb-line-2);
    border-radius: 8px;
  }
  :global(.ws.ghost.active) {
    background:
      linear-gradient(var(--ch-sb-accent-soft), var(--ch-sb-accent-soft)), var(--ch-sb-s2);
  }
</style>
