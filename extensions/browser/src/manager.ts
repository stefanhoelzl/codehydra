/**
 * The browser's tabs: which handle names which tab, what each shows, and what
 * opening a URL does. Knows nothing of the VS Code API; `extension.ts` supplies
 * the panels through {@link BrowserHost}.
 *
 * A tab restored after the editor reloads stays dormant until it is first
 * shown: VS Code brings a webview back only then. The manager remembers every
 * tab (`persist`), so a dormant tab's handle still finds it — by replacing the
 * dormant tab with a live one in the same place.
 */

import {
  devtoolsUrl,
  matchesAnyBrowserPattern,
  sameDocumentUrl,
  type BrowserCloseResult,
  type BrowserOpenArgs,
  type BrowserOpenResult,
  type BrowserTabInfo,
} from "../../../src/shared/browser";
import { addressToUrl, type AddressEnv } from "./address";
import type { DevtoolsDock, FromWebview, TabState, ToWebview } from "./protocol";

/** One tab's webview panel, as the manager drives it. */
export interface BrowserPanel {
  title: string;
  /** The page's favicon (as the iframe loads it), or null for the default icon. */
  setIcon(favicon: string | null): void;
  post(message: ToWebview): void;
  /** Make it the visible tab of its group, leaving keyboard focus where it is. */
  reveal(): void;
  /** Close the tab (its onDispose listeners run). */
  dispose(): void;
  onMessage(listener: (message: FromWebview) => void): void;
  onDispose(listener: () => void): void;
}

/** What the manager needs from VS Code. */
export interface BrowserHost {
  /**
   * A panel for a new tab, in the given editor group (the active one when
   * omitted). With `background` the group's current tab stays in front.
   */
  createPanel(state: TabState, background: boolean, column?: number): BrowserPanel;
  openExternal(url: string): void;
  /** The system-browser patterns (`codehydra.browser.openExternally`). */
  patterns(): readonly string[];
  /** The workspace's CDP endpoint; null when there is none (the user has been told). */
  cdpUrl(): Promise<string | null>;
  /** Remember where DevTools sits, for new tabs. */
  saveDock(dock: DevtoolsDock): void;
  readonly addressEnv: AddressEnv;
  /** Labels of the browser tabs VS Code restored but has not brought back yet. */
  dormantLabels(): readonly string[];
  /** Close a dormant tab with this label; answers its editor group, or undefined if none. */
  takeDormant(label: string): number | undefined;
  /** Remember every tab, for the next time the editor loads. */
  persist(tabs: readonly TabState[]): void;
  /** What {@link persist} saved last time. */
  persisted(): readonly TabState[];
}

/** A tab's label before its page reports a title: the host, or a file's name. */
export function fallbackTitle(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") {
      const segments = decodeURIComponent(parsed.pathname).split("/").filter(Boolean);
      return segments.at(-1) ?? "/";
    }
    if (parsed.host !== "") return parsed.host;
  } catch {
    // Not a URL; show it as typed.
  }
  return url === "" ? "Browser" : url;
}

/** The label a tab shows. */
function labelOf(state: TabState): string {
  return state.title || fallbackTitle(state.url);
}

interface OpenTab {
  state: TabState;
  readonly panel: BrowserPanel;
}

export class BrowserManager {
  private readonly tabs = new Map<string, OpenTab>();
  /** Tabs from the last session VS Code has not brought back yet, by handle. */
  private readonly dormant = new Map<string, TabState>();

  constructor(private readonly host: BrowserHost) {
    for (const state of host.persisted()) this.dormant.set(state.tab, state);
  }

  /** Show a URL in a tab, or bring a tab forward; see `BROWSER_OPEN_COMMAND`. */
  open(args: BrowserOpenArgs): BrowserOpenResult {
    const { url } = args;
    if (url !== undefined && matchesAnyBrowserPattern(url, this.host.patterns())) {
      this.host.openExternal(url);
      return { status: "external" };
    }

    const existing = args.tab === undefined ? undefined : this.tabs.get(args.tab);
    if (existing) {
      if (url !== undefined) this.show(existing, url);
      if (args.foreground === true) existing.panel.reveal();
      return { status: "opened", tab: existing.state.tab };
    }

    const asleep = args.tab === undefined ? undefined : this.wake(args.tab);
    if (asleep) {
      const state: TabState = url === undefined ? asleep.state : { ...asleep.state, url };
      this.adopt(this.host.createPanel(state, args.foreground !== true, asleep.column), state);
      return { status: "opened", tab: state.tab };
    }

    if (url === undefined) return { status: "not-found" };
    const state: TabState = { tab: args.tab ?? this.nextName(), url, title: "", zoom: 1 };
    this.adopt(this.host.createPanel(state, args.foreground !== true), state);
    return { status: "opened", tab: state.tab };
  }

  /** Close a tab, open or dormant; see `BROWSER_CLOSE_COMMAND`. */
  close(tab: string): BrowserCloseResult {
    const open = this.tabs.get(tab);
    if (open) {
      open.panel.dispose();
      return { status: "closed" };
    }
    const state = this.dormant.get(tab);
    if (state) {
      this.dormant.delete(tab);
      this.host.takeDormant(labelOf(state));
      this.persist();
      return { status: "closed" };
    }
    return { status: "not-found" };
  }

  list(): BrowserTabInfo[] {
    this.pruneDormant();
    return [...[...this.tabs.values()].map((tab) => tab.state), ...this.dormant.values()].map(
      (state) => ({ tab: state.tab, url: state.url, title: state.title })
    );
  }

  /**
   * A tab VS Code brought back after a reload of the editor. Its handle is kept
   * unless an open tab took it meanwhile. Returns the state to build its
   * webview from.
   *
   * A tab that was never shown saved no webview state: it is found among the
   * remembered tabs by its label (`label`, the panel's title).
   */
  restoredState(saved: Partial<TabState> | undefined, label?: string): TabState {
    if (typeof saved?.tab !== "string" && label !== undefined) {
      saved = [...this.dormant.values()].find((state) => labelOf(state) === label) ?? saved;
    }
    const tab =
      typeof saved?.tab === "string" && !this.tabs.has(saved.tab) ? saved.tab : this.nextName();
    this.dormant.delete(tab);
    return {
      tab,
      url: typeof saved?.url === "string" ? saved.url : "",
      title: typeof saved?.title === "string" ? saved.title : "",
      zoom: typeof saved?.zoom === "number" && saved.zoom > 0 ? saved.zoom : 1,
    };
  }

  /** Track a panel built for `state` (a new tab, or one {@link restoredState} answered for). */
  adopt(panel: BrowserPanel, state: TabState): void {
    const entry: OpenTab = { state, panel };
    this.tabs.set(state.tab, entry);
    panel.title = labelOf(state);
    panel.setIcon(null);
    panel.onMessage((message) => this.onMessage(entry, message));
    panel.onDispose(() => {
      if (this.tabs.get(state.tab) === entry) this.tabs.delete(state.tab);
      this.persist();
    });
    this.persist();
  }

  /** Tell every tab its iframe's new name (the patterns changed). */
  broadcast(message: ToWebview): void {
    for (const { panel } of this.tabs.values()) panel.post(message);
  }

  private show(entry: OpenTab, url: string): void {
    if (url === entry.state.url) {
      entry.panel.post({ type: "reload" });
      return;
    }
    // Going to another #fragment of the page only scrolls it, showing old content.
    const scrolls = url.includes("#") && sameDocumentUrl(url, entry.state.url);
    entry.panel.post({ type: "load", url, ...(scrolls && { refetch: true }) });
  }

  /** Replace a dormant tab with this handle by nothing, answering where it was. */
  private wake(tab: string): { state: TabState; column: number } | undefined {
    const state = this.dormant.get(tab);
    if (!state) return undefined;
    this.dormant.delete(tab);
    const column = this.host.takeDormant(labelOf(state));
    return column === undefined ? undefined : { state, column };
  }

  /** Forget dormant tabs the user closed without ever showing them. */
  private pruneDormant(): void {
    const labels = this.host.dormantLabels();
    for (const [tab, state] of this.dormant) {
      if (!labels.includes(labelOf(state))) this.dormant.delete(tab);
    }
  }

  private persist(): void {
    this.host.persist([
      ...[...this.tabs.values()].map((tab) => tab.state),
      ...this.dormant.values(),
    ]);
  }

  private onMessage(entry: OpenTab, message: FromWebview): void {
    switch (message.type) {
      case "state": {
        entry.state = {
          ...entry.state,
          url: message.url,
          title: message.title,
          zoom: message.zoom,
        };
        entry.panel.title = labelOf(entry.state);
        entry.panel.setIcon(message.favicon);
        this.persist();
        return;
      }
      case "open":
        this.open({ url: message.url, foreground: true });
        return;
      case "navigate": {
        const url = addressToUrl(message.input, this.host.addressEnv);
        if (url === null) return;
        if (matchesAnyBrowserPattern(url, this.host.patterns())) {
          this.host.openExternal(url);
          return;
        }
        entry.panel.post({ type: "load", url });
        return;
      }
      case "external":
        this.host.openExternal(message.url);
        return;
      case "devtools":
        void this.showDevtools(entry);
        return;
      case "dock":
        this.host.saveDock(message.dock);
        return;
    }
  }

  private async showDevtools(entry: OpenTab): Promise<void> {
    const cdpUrl = await this.host.cdpUrl();
    // The tab may have been closed meanwhile.
    if (cdpUrl === null || this.tabs.get(entry.state.tab) !== entry) return;
    entry.panel.post({ type: "devtools", url: devtoolsUrl(cdpUrl, entry.state.tab) });
  }

  private nextName(): string {
    let n = 1;
    while (this.tabs.has(`tab-${n}`) || this.dormant.has(`tab-${n}`)) n++;
    return `tab-${n}`;
  }
}
