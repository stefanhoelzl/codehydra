<!--
  Form.svelte

  Generic declarative form renderer: renders a DialogConfig's sections
  through the shared Section dispatcher (one leaf component per section type;
  GroupSection re-enters the dispatcher for its items) and owns everything
  form-global:

  - field values (and dropdown display text), reconciled against config pushes
  - the field-change channel (per-field debounce, cancel-on-submit)
  - autofocus placement and focus-follow on config updates
  - primary-action resolution (Enter submit) and action/change event emission
  - the form-global keyboard contract: Escape clicks the first enabled
    cancel-role button (a modal with none swallows Escape; a panel falls back
    to a "dismiss" event the session owner interprets), Cmd/Ctrl+Enter fires
    the primary action, Tab/Shift+Tab is trapped at the form boundary

  Leaves are controlled components: they receive their narrowed section config
  plus current value and report raw interactions back via callbacks; Form
  decides timing and payloads. Every button click emits an action event with
  the button's id and the full field-values snapshot.

  Surface-agnostic: the wrapping surface (e.g. DialogView's modal card, or the
  panel shell) provides the chrome and text alignment. Form only lays the
  sections out in a vertical flow. `config.layout` switches the section
  layout: "centered" (default) is the centered stack; "form" is left-aligned
  labeled rows.

  `config.search` adds a search box, hidden until the user types outside a
  text field (or presses Ctrl/Cmd+F), that hides non-matching sections (see
  ./search.ts). Escape with a query clears it before it cancels.
-->
<script lang="ts">
  import type {
    DialogConfig,
    DialogSection,
    DialogKind,
    DialogUserEvent,
  } from "@shared/dialog-types";
  import { onMount, onDestroy, tick, untrack } from "svelte";
  import { sendDialogEvent } from "$lib/api";
  import { trapTabKey, getFocusables } from "$lib/utils/focus-trap";
  import Section from "./Section.svelte";
  import { reconcileField, suggestionLabel } from "./reconcile-field";
  import { visibleSections } from "./search";
  import type {
    ButtonItem,
    CheckboxSectionConfig,
    DropdownSectionConfig,
    FieldSectionConfig,
    StatsSectionConfig,
  } from "./types";
  import type { StatsQuery } from "@shared/stats-types";

  let formRef: HTMLElement | undefined;
  let searchRef: HTMLInputElement | undefined = $state();

  interface Props {
    dialogId: string;
    config: DialogConfig;
    /**
     * Presentation kind. Governs Escape when no enabled cancel-role button
     * exists: "modeless" (creation) emits a dismiss event (reset); "modal" and
     * "panel" swallow it (no-op).
     */
    kind?: DialogKind;
    /**
     * Whether this form is the surface entitled to place DOM focus — the
     * topmost open surface, see `$lib/utils/focus-owner`. A form that does not
     * own focus never MOVES it: no mount autofocus, no autofocus-follow, no
     * orphan-restore. That is what keeps a panel appearing behind an open
     * modal (deletion progress, the mid-session loading spinner, the creation
     * ground state) from yanking the caret out of it. Ownership arriving later
     * — the surface above closed — places focus then (see the transfer effect).
     *
     * Defaults to true: a surface that never loses ownership (a lone modal)
     * need not pass it.
     */
    focusOwned?: boolean;
  }

  const { dialogId, config, kind = "modal", focusOwned = true }: Props = $props();

  /**
   * All field sections of the config in declaration order — top-level
   * input/radio/dropdown sections plus input/dropdown items nested in groups.
   */
  function fieldSectionsOf(cfg: DialogConfig): FieldSectionConfig[] {
    const fields: FieldSectionConfig[] = [];
    for (const section of cfg.sections) {
      if (
        section.type === "input" ||
        section.type === "radio" ||
        section.type === "dropdown" ||
        section.type === "checkbox"
      ) {
        fields.push(section);
      } else if (section.type === "group") {
        for (const item of section.items) {
          if (item.type === "input" || item.type === "dropdown") {
            fields.push(item);
          }
        }
      } else if (section.type === "setting-row") {
        // A settings row wraps real field controls; collect them so their
        // values flow through the form exactly like top-level fields.
        for (const item of section.fields) {
          fields.push(item);
        }
      }
    }
    return fields;
  }

  // Section layout: "centered" (default) keeps the centered stack; "form" lays
  // fields out as left-aligned labeled rows with right-aligned actions.
  const layout = $derived(config.layout ?? "centered");

  /**
   * Index of a trailing button-only group (the footer/action row), or -1. When
   * present on a modal form dialog (the settings dialog), the sections above it
   * scroll in a body and the footer is pinned at the card's bottom.
   */
  const footerIndex = $derived.by(() => {
    const secs = config.sections;
    const last = secs[secs.length - 1];
    if (last && last.type === "group" && last.items.every((i) => i.type === "button")) {
      return secs.length - 1;
    }
    return -1;
  });

  /** The statistics fill the card, with a header and a scrolling body of their own. */
  const fillsCard = $derived(config.sections.some((section) => section.type === "stats"));

  const splitFooter = $derived(kind === "modal" && layout === "form" && footerIndex >= 0);

  /**
   * Stable keys for the sections each-block, so a config push that inserts or
   * removes sections (e.g. async warnings arriving above the button row) does
   * NOT recreate the DOM of the sections below it — recreating the focused
   * control drops focus to <body>, where the form-global keyboard contract
   * can't see it. Field sections key on their unique id; groups on their
   * items' ids; anonymous sections (text/progress/table) fall back to
   * type + occurrence — they shift on insertions but never hold focus.
   * The occurrence counter also guarantees key uniqueness.
   */
  function sectionKeysOf(sections: readonly (DialogSection | ButtonItem)[]): string[] {
    const counters: Record<string, number> = {};
    return sections.map((section) => {
      const base =
        section.type === "input" ||
        section.type === "radio" ||
        section.type === "dropdown" ||
        section.type === "checkbox"
          ? `field:${section.id}`
          : section.type === "group"
            ? `group:${section.items.map((item) => item.id).join("+")}`
            : section.type === "setting-row"
              ? `setting:${section.fields.map((field) => field.id).join("+")}`
              : section.type;
      const occurrence = counters[base] ?? 0;
      counters[base] = occurrence + 1;
      return occurrence === 0 ? base : `${base}:${occurrence}`;
    });
  }

  const sectionKeys = $derived(sectionKeysOf(config.sections));

  // ---- Search (config.search) ----
  // Renderer-only: the query never leaves the form. Filtered-out sections stay
  // mounted (hidden), so their field values survive and every snapshot still
  // carries them.
  const searchEnabled = $derived(config.search === true);
  let searchQuery = $state("");
  /** The search box is revealed (it stays hidden until used). */
  let searchOpen = $state(false);

  const sectionVisible = $derived(
    searchEnabled ? visibleSections(config.sections, searchQuery) : config.sections.map(() => true)
  );

  /** A query is active and only pinned sections (if any) survived it. */
  const noMatches = $derived(
    searchEnabled &&
      searchQuery.trim() !== "" &&
      config.sections.every(
        (section, index) => section.pinned === true || sectionVisible[index] !== true
      )
  );

  /**
   * Reveal the search box and focus it. `initial` (a typed character) becomes
   * the query; without it (Ctrl/Cmd+F) the current query is selected.
   */
  async function openSearch(initial?: string): Promise<void> {
    if (initial !== undefined) searchQuery = initial;
    searchOpen = true;
    await tick();
    if (!searchRef) return;
    searchRef.focus();
    if (initial !== undefined) {
      searchRef.setSelectionRange(searchQuery.length, searchQuery.length);
    } else {
      searchRef.select();
    }
  }

  /** Clear the query, hide the box and park focus on the form root. */
  function clearSearch(): void {
    // Focus first: hiding the box while it holds focus would drop focus to
    // <body>, out of the keyboard contract's reach.
    formRef?.focus();
    searchQuery = "";
    searchOpen = false;
  }

  /**
   * Whether a keystroke lands in a control that takes typed text (an editable
   * input, textarea or contenteditable) — typing there is the control's, not a
   * search. A read-only input (a non-searchable dropdown) does not count.
   */
  function isTextEntryTarget(event: KeyboardEvent): boolean {
    const target = event.composedPath()[0];
    if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
    if (target instanceof HTMLInputElement) {
      const textTypes = ["text", "search", "password", "email", "url", "tel", "number"];
      return textTypes.includes(target.type) && !target.readOnly && !target.disabled;
    }
    if (target instanceof HTMLElement) {
      if (target.isContentEditable) return true;
      // A text web component whose shadow input was not reported (closed root).
      const tag = target.tagName.toLowerCase();
      return tag === "vscode-textfield" || tag === "vscode-textarea";
    }
    return false;
  }

  /** A plain printable character (no Ctrl/Cmd/Alt chord), excluding Space. */
  function isTypedCharacter(event: KeyboardEvent): boolean {
    return (
      event.key.length === 1 &&
      event.key !== " " &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    );
  }

  // Track all field values (radio + dropdown + input) keyed by field id.
  let fieldValues = $state<Record<string, string>>({});

  // Dropdown display text keyed by field id: what the combobox input shows,
  // which can differ from the reported value after a suggestion pick (the
  // input displays the suggestion's label while the field reports its value).
  let dropdownDisplay = $state<Record<string, string>>({});

  // Last backend-pushed `value` adopted per controlled field. A deliberately
  // non-reactive record: only the reconcile effect reads/writes it, to decide
  // whether a config's `value` is new (adopt) or a re-send (preserve edits).
  const adoptedValues: Record<string, string> = {};

  // Reconcile field values whenever the config changes: rebuild the maps so
  // they mirror the current field sections (dropping removed-field keys) while
  // preserving values for fields that remain. The per-type rules live in
  // `reconcileField`. Existing values are read via untrack to avoid a
  // write -> retrigger loop.
  $effect(() => {
    const next: Record<string, string> = {};
    const nextDisplay: Record<string, string> = {};
    for (const section of fieldSectionsOf(config)) {
      const existing = untrack(() => ({
        value: fieldValues[section.id],
        display: dropdownDisplay[section.id],
      }));
      const result = reconcileField(section, existing, adoptedValues[section.id]);
      next[section.id] = result.value;
      if (result.display !== undefined) nextDisplay[section.id] = result.display;
      if (result.adopt !== undefined) adoptedValues[section.id] = result.adopt;
    }
    fieldValues = next;
    dropdownDisplay = nextDisplay;
  });

  // ---- Field-change channel ----
  // Per-field debounce timers, keyed by field id. A deliberately non-reactive
  // plain record (never read in a reactive context). Emission is driven ONLY by
  // user-interaction handlers (clicks, keystrokes), never by the reconcile
  // effect above — so backend-driven config updates never re-emit (no loop).
  const changeTimers: Record<string, ReturnType<typeof setTimeout>> = {};

  // The deferred focus timer (mount auto-focus / refocus, both a setTimeout(0)).
  // Tracked so it can be canceled on unmount: its callback reads reactive state
  // (`layout` → `config.layout`), and a config-less teardown flush leaves the
  // prop getter dereferencing an undefined dialog — firing this after destroy
  // threw the "reading 'config'" crash. At most one is pending at a time.
  let focusTimer: ReturnType<typeof setTimeout> | undefined;

  // The deferred orphan-focus check (see the autofocus-follow effect), tracked
  // like focusTimer so it never fires after unmount. Separate from focusTimer:
  // the check itself schedules a focus, and must not cancel one in flight.
  let orphanTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Effective debounce (ms) for a field's change-event opt-in, or null when the
   * field does not opt in. Default debounce per field type: continuous editing
   * (input, dropdown typing) 200ms, discrete fields (radio, checkbox) 0ms
   * (immediate). Dropdown suggestion picks bypass this entirely (see
   * handleDropdownSelect).
   */
  function changeDebounceMs(section: FieldSectionConfig): number | null {
    const cfg = section.changeEvent;
    if (!cfg) return null;
    const fallback = section.type === "radio" || section.type === "checkbox" ? 0 : 200;
    if (cfg === true) return fallback;
    return cfg.debounceMs ?? fallback;
  }

  /** Whether the dialog still has a field with this id. */
  function hasField(fieldId: string): boolean {
    return fieldSectionsOf(config).some((s) => s.id === fieldId);
  }

  /** Send a field-change event with the full keyed-values snapshot. */
  function emitChange(fieldId: string): void {
    // A config update may have removed the field while its timer was pending.
    if (!hasField(fieldId)) return;
    const event: DialogUserEvent = {
      kind: "change",
      dialogId,
      fieldId,
      data: getValues(),
    };
    sendDialogEvent(event);
  }

  /**
   * Emit a change event for a field per its opt-in: immediately when the
   * effective debounce is 0, otherwise on the trailing edge of a per-field
   * timer. No-op for fields that did not opt in.
   */
  function scheduleChange(section: FieldSectionConfig): void {
    const debounce = changeDebounceMs(section);
    if (debounce === null) return;
    const fieldId = section.id;
    const pending = changeTimers[fieldId];
    if (pending !== undefined) {
      clearTimeout(pending);
      delete changeTimers[fieldId];
    }
    if (debounce <= 0) {
      emitChange(fieldId);
      return;
    }
    changeTimers[fieldId] = setTimeout(() => {
      delete changeTimers[fieldId];
      emitChange(fieldId);
    }, debounce);
  }

  /** Cancel all pending change timers (on submit or unmount). */
  function cancelChangeTimers(): void {
    for (const [fieldId, timer] of Object.entries(changeTimers)) {
      clearTimeout(timer);
      delete changeTimers[fieldId];
    }
  }

  onDestroy(() => {
    cancelChangeTimers();
    if (focusTimer !== undefined) clearTimeout(focusTimer);
    if (orphanTimer !== undefined) clearTimeout(orphanTimer);
  });

  /**
   * Defer `run` to the next tick, tracking the handle so unmount can cancel it.
   * Focus placement always waits a tick (for mount / DOM settle); a pending one
   * must not fire after the component is torn down (see `focusTimer`).
   */
  function scheduleFocus(run: () => void): void {
    if (focusTimer !== undefined) clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      focusTimer = undefined;
      run();
    }, 0);
  }

  /** Defer the orphan-focus check to the next tick, cancelable on unmount. */
  function scheduleOrphanCheck(run: () => void): void {
    if (orphanTimer !== undefined) clearTimeout(orphanTimer);
    orphanTimer = setTimeout(() => {
      orphanTimer = undefined;
      run();
    }, 0);
  }

  /**
   * Focus the control marked data-autofocus (after a tick for mounting).
   * No-op while this form does not own focus — re-checked when the deferred
   * callback fires, since ownership can change within the tick.
   */
  function focusAutofocusTarget(): void {
    if (!focusOwned) return;
    scheduleFocus(() => {
      if (!focusOwned) return;
      const target = formRef?.querySelector<HTMLElement>("[data-autofocus]");
      target?.focus();
    });
  }

  /**
   * Place focus on this form's entry control: an explicit autofocus control
   * wins, else the computed default target (first enabled field, else the
   * primary button). In the form layout (settings) the default target is
   * skipped — focusing the first field would open its dropdown list — so an
   * unflagged form-layout config focuses the form root instead: no control is
   * active, but the keyboard contract (Escape, Tab, type-to-search) is live
   * rather than left with whatever held focus before (the workspace).
   *
   * Used for both mount and ownership transfer, so a form with no explicit
   * autofocus flag (e.g. the bug report dialog) still regains its caret when
   * the surface above it closes. Ownership-gated like focusAutofocusTarget.
   */
  function placeFocus(): void {
    if (!focusOwned) return;
    scheduleFocus(() => {
      if (!focusOwned) return;
      const explicit = formRef?.querySelector<HTMLElement>("[data-autofocus]");
      if (explicit) {
        explicit.focus();
        return;
      }
      if (layout === "form") {
        formRef?.focus();
        return;
      }
      defaultFocusTarget()?.focus();
    });
  }

  /** The id of the control carrying the autofocus flag, or null. */
  function autofocusIdOf(cfg: DialogConfig): string | null {
    for (const section of cfg.sections) {
      if (section.type === "group") {
        for (const item of section.items) {
          if (item.autofocus) return item.id;
        }
      } else if (
        (section.type === "input" ||
          section.type === "dropdown" ||
          section.type === "radio" ||
          section.type === "checkbox") &&
        section.autofocus
      ) {
        return section.id;
      }
    }
    return null;
  }

  /**
   * The mount-time default focus target when no control carries an explicit
   * autofocus flag: the first enabled field control (a focusable element that
   * is not a footer/side-flow button — vscode-button), else the primary
   * button. Field controls cover inputs, dropdowns, checkboxes, and the
   * selected radio card (the only tabbable card), so this subsumes the old
   * "focus the selected radio card" fallback. Runs at mount only — config
   * updates never re-home focus unless an explicit flag moves (see below).
   */
  function defaultFocusTarget(): HTMLElement | null {
    if (!formRef) return null;
    const firstField = getFocusables(formRef).find(
      (el) => el.tagName.toLowerCase() !== "vscode-button"
    );
    if (firstField) return firstField;
    return formRef.querySelector<HTMLElement>("vscode-button[data-primary]:not([disabled])");
  }

  // Auto-focus on mount — but only when this form owns focus. A panel mounting
  // underneath an open modal must leave the modal's caret alone.
  onMount(() => {
    placeFocus();
  });

  // Ownership transfer: when this form BECOMES the focus owner (the modal or
  // panel stacked above it closed), place focus — it would otherwise sit on
  // <body>, where the form-global keyboard contract (Escape, Tab trap) can no
  // longer see it. Losing ownership never blurs; the surface taking over
  // places its own focus.
  //
  // Gated on an actual CHANGE, not just an effect run: a config re-send
  // re-reads every prop, and re-placing focus on each of those would undo the
  // user's own focus moves (the "re-sends never steal focus" contract above).
  // The first run only records the initial ownership — mount focus is
  // onMount's job.
  let hadFocusOwnership: boolean | undefined = undefined;
  $effect(() => {
    const owned = focusOwned;
    if (owned === hadFocusOwnership) return;
    const isFirstRun = hadFocusOwnership === undefined;
    hadFocusOwnership = owned;
    if (isFirstRun || !owned) return;
    placeFocus();
  });

  // Focus follows when a config update MOVES the autofocus flag to a
  // different control (e.g. picker button -> name field once a project
  // exists). Re-sends of the same target never steal focus; the initial
  // target is handled by onMount.
  let lastAutofocusId: string | null | undefined;
  $effect(() => {
    const id = autofocusIdOf(config);
    if (lastAutofocusId === undefined) {
      lastAutofocusId = id;
      return;
    }
    if (id !== null && id !== lastAutofocusId) {
      focusAutofocusTarget();
    }
    lastAutofocusId = id;

    // Safety net: stable section keys keep the focused control's DOM alive
    // across ordinary shape changes, but an update can still replace the
    // node holding focus (the control's section left the config, or its
    // group's identity changed), dropping focus to <body> — where the form's
    // keyboard contract (Escape, Tab trap) can no longer see it. When an
    // update orphans focus, restore the autofocus target. Focus parked
    // anywhere real (a field, the workspace iframe) is left alone.
    if (id !== null) {
      scheduleOrphanCheck(() => {
        const active = document.activeElement;
        if (active === document.body || active === null) {
          focusAutofocusTarget();
        }
      });
    }
  });

  /** Snapshot every field's current value, keyed by field id. */
  function getValues(): Record<string, string> {
    const values: Record<string, string> = {};
    for (const section of fieldSectionsOf(config)) {
      values[section.id] = fieldValues[section.id] ?? "";
    }
    return values;
  }

  /**
   * A field reported a new value (input typing, radio selection): track it and
   * emit a change event per the field's opt-in (debounced for typing,
   * immediate for radio).
   */
  function handleFieldValue(section: FieldSectionConfig, value: string): void {
    fieldValues = { ...fieldValues, [section.id]: value };
    scheduleChange(section);
  }

  /**
   * A suggestion was picked (or free text committed via Enter/Tab): report the
   * picked value, display its label, and emit immediately — a pick is a
   * discrete action, so it bypasses the typing debounce (cancelling any
   * pending typing emit so the backend never sees stale text after the pick).
   */
  function handleDropdownSelect(section: DropdownSectionConfig, value: string): void {
    fieldValues = { ...fieldValues, [section.id]: value };
    dropdownDisplay = { ...dropdownDisplay, [section.id]: suggestionLabel(section, value) };
    if (!section.changeEvent) return;
    const pending = changeTimers[section.id];
    if (pending !== undefined) {
      clearTimeout(pending);
      delete changeTimers[section.id];
    }
    emitChange(section.id);
  }

  /**
   * The user typed in a dropdown. In free-text mode the typed text IS the
   * field value (debounced change). In strict mode typing only filters the
   * suggestion list — purely presentational, never reported.
   */
  function handleDropdownInput(section: DropdownSectionConfig, text: string): void {
    if (!section.freeText) return;
    fieldValues = { ...fieldValues, [section.id]: text };
    dropdownDisplay = { ...dropdownDisplay, [section.id]: text };
    scheduleChange(section);
  }

  /**
   * A checkbox was toggled: track the new state as "true"/"false" and emit a
   * change event per the field's opt-in (immediate — a toggle is discrete).
   */
  function handleCheckboxToggle(section: CheckboxSectionConfig, checked: boolean): void {
    handleFieldValue(section, checked ? "true" : "false");
  }

  /**
   * Activate the form's primary button: the first button declared with an
   * explicit variant "primary". Without one this does nothing — a positional
   * fallback could land on a field-attached side-flow button.
   */
  function triggerPrimaryAction(): void {
    const primaryButton = findPrimaryButton(config);
    if (primaryButton) handleButton(primaryButton);
  }

  /** Handle a button click: emit an action event with the values snapshot. */
  function handleButton(button: ButtonItem): void {
    if (button.disabled || button.busy) return;
    // The action event carries the full snapshot, so any pending debounced
    // change is redundant — cancel it to avoid a stray emit after submit.
    cancelChangeTimers();
    const event: DialogUserEvent = {
      dialogId,
      actionId: button.id,
      data: getValues(),
    };
    sendDialogEvent(event);
  }

  /** The statistics' controls want another report: a change event carrying the query. */
  function handleStatsQuery(section: StatsSectionConfig, query: StatsQuery): void {
    sendDialogEvent({ kind: "change", dialogId, fieldId: section.id, data: { ...query } });
  }

  /**
   * The button Enter activates from a radio group: the first button declared
   * with an explicit variant "primary". Without one, Enter does nothing — a
   * positional fallback could land on a field-attached side-flow button.
   */
  function findPrimaryButton(cfg: DialogConfig): ButtonItem | undefined {
    for (const section of cfg.sections) {
      if (section.type !== "group") continue;
      for (const item of section.items) {
        if (item.type === "button" && item.variant === "primary") return item;
      }
    }
    return undefined;
  }

  /**
   * The button Escape activates: the first enabled (non-disabled, non-busy)
   * button declared with role "cancel". Returns undefined when there is none
   * (or the only cancel-role button is currently unavailable) — Escape then
   * swallows on a modal, or dismisses on a panel.
   */
  function findCancelButton(cfg: DialogConfig): ButtonItem | undefined {
    for (const section of cfg.sections) {
      // The statistics bring a close button of their own.
      if (section.type === "stats") {
        return { type: "button", id: section.closeId, role: "cancel" };
      }
      if (section.type !== "group") continue;
      for (const item of section.items) {
        if (item.type === "button" && item.role === "cancel" && !item.disabled && !item.busy) {
          return item;
        }
      }
    }
    return undefined;
  }

  /**
   * Form-global keyboard contract, on the bubble phase so field-level handlers
   * run first — e.g. an open dropdown consumes Escape (stopPropagation) to
   * close itself; only a second Escape reaches the form and dismisses the
   * session. Must be a template handler: Svelte delegates template keydowns to
   * the app root and replays them target-to-root, so only a delegated handler
   * keeps that ordering with the field components' handlers.
   * - Escape clicks the first enabled cancel-role button (identical to a real
   *   click). With none, "modeless" (creation) emits a "dismiss" event the
   *   session owner interprets as reset; "modal" and "panel" swallow it (no-op).
   * - Cmd/Ctrl+Enter activates the primary button from anywhere in the form.
   * - Tab/Shift+Tab is trapped at the form boundary so focus never leaks out.
   */
  function handleKeydown(event: KeyboardEvent): void {
    // Cmd/Ctrl+Enter is the form-global submit gesture and is handled FIRST,
    // before the defaultPrevented guard: some focusable web components (notably
    // vscode-checkbox) preventDefault Enter without submitting, which would
    // otherwise swallow the gesture. Field-level handlers only ever submit on
    // PLAIN Enter, so the form is the sole owner of the modified-Enter submit —
    // no double-submit.
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      triggerPrimaryAction();
      return;
    }
    // Ctrl/Cmd+F reveals the search box from anywhere in the form, text
    // fields included (where plain typing belongs to the field).
    if (
      searchEnabled &&
      event.key.toLowerCase() === "f" &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      void openSearch();
      return;
    }
    // A field-level handler that consumed the key (dropdown Enter/Escape,
    // input Enter) marks it defaultPrevented — stay out for the rest.
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      // An active search is cleared first; the next Escape cancels.
      if (searchEnabled && searchQuery !== "") {
        clearSearch();
        return;
      }
      const cancel = findCancelButton(config);
      if (cancel) {
        handleButton(cancel);
      } else if (kind === "modeless") {
        const dismiss: DialogUserEvent = { kind: "dismiss", dialogId };
        sendDialogEvent(dismiss);
      }
      // "modal"/"panel" with no enabled cancel-role button: Escape is a no-op.
      return;
    }
    // Type-to-search: a character typed outside any text-entry control
    // reveals the search box and starts the query with it.
    if (searchEnabled && isTypedCharacter(event) && !isTextEntryTarget(event)) {
      event.preventDefault();
      void openSearch(event.key);
      return;
    }
    if (formRef) {
      trapTabKey(event, formRef);
    }
  }
</script>

<!-- role="none": the form root is pure layout; the keydown handler is the
     form-global keyboard contract, not a widget interaction. -->
<div
  class={[
    "form",
    { "layout-form": layout === "form", "split-footer": splitFooter, "fills-card": fillsCard },
  ]}
  role="none"
  tabindex="-1"
  bind:this={formRef}
  onkeydown={handleKeydown}
>
  <!-- The recursive section snippet: GroupSection renders its items through
       it, re-entering the dispatcher without importing it (acyclic imports). -->
  {#snippet renderSection(section: DialogSection | ButtonItem)}
    <Section
      {section}
      {layout}
      values={fieldValues}
      displays={dropdownDisplay}
      renderItem={renderSection}
      onInput={handleFieldValue}
      onSelect={handleFieldValue}
      onPick={handleDropdownSelect}
      onType={handleDropdownInput}
      onToggle={handleCheckboxToggle}
      onAction={handleButton}
      onQuery={handleStatsQuery}
      onSubmit={triggerPrimaryAction}
    />
  {/snippet}
  <!-- A section the search filtered out stays mounted (its field values
       survive) but hidden; the slot is layout-transparent otherwise. -->
  {#snippet renderSlot(section: DialogSection, sectionIndex: number)}
    <div class="section-slot" hidden={sectionVisible[sectionIndex] === false || undefined}>
      {@render renderSection(section)}
    </div>
  {/snippet}
  {#snippet searchBox()}
    {#if searchOpen}
      <div class="form-search">
        <vscode-icon name="search" aria-hidden="true"></vscode-icon>
        <input
          class="search-input"
          type="text"
          placeholder="Search"
          aria-label="Search"
          bind:this={searchRef}
          bind:value={searchQuery}
          onblur={() => {
            if (searchQuery === "") searchOpen = false;
          }}
        />
      </div>
    {/if}
  {/snippet}
  {#snippet noMatchesLine()}
    {#if noMatches}
      <p class="search-empty">No matches for "{searchQuery.trim()}"</p>
    {/if}
  {/snippet}
  {#if splitFooter}
    <!-- Search box (pinned above) + scrolling body (everything above the
         footer) + a pinned footer row. -->
    {@render searchBox()}
    <div class="form-body">
      {#each config.sections.slice(0, footerIndex) as section, sectionIndex (sectionKeys[sectionIndex])}
        {@render renderSlot(section, sectionIndex)}
      {/each}
      {@render noMatchesLine()}
    </div>
    <div class="form-footer">
      {@render renderSlot(config.sections[footerIndex]!, footerIndex)}
    </div>
  {:else}
    {@render searchBox()}
    {#each config.sections as section, sectionIndex (sectionKeys[sectionIndex])}
      {@render renderSlot(section, sectionIndex)}
    {/each}
    {@render noMatchesLine()}
  {/if}
</div>

<style>
  /* ---- Form root (inner layout) ---- */
  /* Surface chrome + text alignment come from the wrapping surface (e.g. the
     modal card in DialogView). Form only stacks sections vertically. */

  .form {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
  }

  /* The root takes focus (tabindex -1) only so the keyboard contract works
     when no control is focused; it is not a control, so no focus ring. */
  .form:focus {
    outline: none;
  }

  /* One per section: transparent to the layout, so the section lays out as a
     direct child of the form/body; hidden when the search filtered it out. */
  .section-slot {
    display: contents;
  }

  .section-slot[hidden] {
    display: none;
  }

  /* ---- Search (config.search) ---- */

  .form-search {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    align-self: stretch;
    padding: 0.25rem 0.5rem;
    background: var(--ch-input-bg);
    border: 1px solid var(--ch-input-border);
    border-radius: var(--ch-radius-sm, 6px);
  }

  .form-search:focus-within {
    border-color: var(--ch-focus-border);
  }

  .form.split-footer .form-search {
    margin: 1rem 2rem 0;
  }

  .search-input {
    flex: 1;
    min-width: 0;
    padding: 0.25rem 0;
    font-family: inherit;
    font-size: 0.875rem;
    color: var(--ch-foreground);
    background: transparent;
    border: none;
    outline: none;
  }

  .search-input::placeholder {
    color: var(--ch-foreground);
    opacity: 0.5;
  }

  .search-empty {
    margin: 0;
    opacity: 0.6;
  }

  /* Form-layout mode: left-aligned labeled rows. */
  .form.layout-form {
    align-items: stretch;
    text-align: left;
  }

  /* Split-footer mode (modal settings dialog): the form fills the card, its
     body scrolls, and the footer row stays pinned at the bottom. The card
     (DialogView) drops its own padding in this mode, so the body/footer carry
     it. */
  .form.split-footer {
    flex: 1;
    min-height: 0;
    gap: 0;
  }

  .form.fills-card {
    flex: 1;
    min-height: 0;
    align-items: stretch;
    text-align: left;
  }

  .form.split-footer .form-body {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 2rem 2rem 0.75rem;
  }

  .form.split-footer .form-footer {
    padding: 1rem 2rem;
    border-top: 1px solid var(--ch-border);
  }

  /* Group headings in the settings dialog are section labels, not a dialog
     title — smaller than the default heading. Uppercase + muted to read as a
     group header. :global reaches the TextSection child's element. */
  .form.split-footer :global(.section-heading) {
    font-size: 0.8rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    opacity: 0.6;
    margin-top: 0.75rem;
  }

  /* Theme-aware scrollbar for the scrolling body (Chromium/Electron). Defaults
     to VS Code's scrollbar-slider colors, which follow the active theme, so it
     is not a bright bar on dark backgrounds. */
  .form.split-footer .form-body {
    scrollbar-color: var(--vscode-scrollbarSlider-background, rgba(121, 121, 121, 0.4)) transparent;
  }

  .form.split-footer .form-body::-webkit-scrollbar {
    width: 10px;
  }

  .form.split-footer .form-body::-webkit-scrollbar-thumb {
    background: var(--vscode-scrollbarSlider-background, rgba(121, 121, 121, 0.4));
    border-radius: 5px;
  }

  .form.split-footer .form-body::-webkit-scrollbar-thumb:hover {
    background: var(--vscode-scrollbarSlider-hoverBackground, rgba(100, 100, 100, 0.7));
  }

  .form.split-footer .form-body::-webkit-scrollbar-track {
    background: transparent;
  }
</style>
