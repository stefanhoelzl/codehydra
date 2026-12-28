/**
 * The browser's tab bookkeeping, against a fake host: which tab a URL lands
 * in, what each tab is told, and what the system-browser patterns divert.
 */
import { describe, it, expect } from "vitest";
import { BrowserManager, fallbackTitle, type BrowserHost, type BrowserPanel } from "./manager";
import type { FromWebview, TabState, ToWebview } from "./protocol";

interface FakePanel extends BrowserPanel {
  readonly state: TabState;
  readonly background: boolean;
  readonly column: number | undefined;
  readonly posted: ToWebview[];
  revealed: number;
  icon: string | null | undefined;
  send(message: FromWebview): void;
  close(): void;
}

function setup(
  options: {
    patterns?: string[];
    cdpUrl?: string;
    /** What the last session saved, and the labels of its tabs VS Code has not brought back. */
    persisted?: TabState[];
    dormant?: { label: string; column: number }[];
  } = {}
) {
  const panels: FakePanel[] = [];
  const external: string[] = [];
  const docks: string[] = [];
  let patterns = options.patterns ?? [];
  const dormant = [...(options.dormant ?? [])];
  let saved: readonly TabState[] = options.persisted ?? [];

  function fakePanel(state: TabState, background: boolean, column?: number): FakePanel {
    const messageListeners: ((message: FromWebview) => void)[] = [];
    const disposeListeners: (() => void)[] = [];
    const panel: FakePanel = {
      state,
      background,
      column,
      title: "",
      posted: [],
      revealed: 0,
      icon: undefined,
      setIcon(favicon) {
        panel.icon = favicon;
      },
      post(message) {
        panel.posted.push(message);
      },
      reveal() {
        panel.revealed++;
      },
      dispose() {
        panel.close();
      },
      onMessage(listener) {
        messageListeners.push(listener);
      },
      onDispose(listener) {
        disposeListeners.push(listener);
      },
      send(message) {
        for (const listener of messageListeners) listener(message);
      },
      close() {
        for (const listener of disposeListeners) listener();
      },
    };
    panels.push(panel);
    return panel;
  }

  const host: BrowserHost = {
    createPanel: fakePanel,
    openExternal: (url) => external.push(url),
    patterns: () => patterns,
    cdpUrl: () => Promise.resolve(options.cdpUrl ?? null),
    saveDock: (dock) => docks.push(dock),
    addressEnv: { home: "/home/me", toFileUrl: (path) => `file://${path}` },
    dormantLabels: () => dormant.map((d) => d.label),
    takeDormant(label) {
      const at = dormant.findIndex((d) => d.label === label);
      if (at === -1) return undefined;
      return dormant.splice(at, 1)[0]?.column;
    },
    persist(tabs) {
      saved = tabs;
    },
    persisted: () => saved,
  };
  const manager = new BrowserManager(host);
  return {
    manager,
    panels,
    external,
    docks,
    dormant,
    saved: () => saved,
    restore: (saved: Partial<TabState> | undefined) => {
      const state = manager.restoredState(saved);
      const panel = fakePanel(state, false);
      manager.adopt(panel, state);
      return panel;
    },
    setPatterns: (next: string[]) => {
      patterns = next;
    },
  };
}

const page = (url: string, title = "", zoom = 1): FromWebview => ({
  type: "state",
  url,
  title,
  favicon: null,
  zoom,
});

describe("BrowserManager.open", () => {
  it("opens every handle-less url in a new background tab with a generated handle", () => {
    const { manager, panels } = setup();

    expect(manager.open({ url: "http://127.0.0.1:5173/" })).toEqual({
      status: "opened",
      tab: "tab-1",
    });
    expect(manager.open({ url: "http://127.0.0.1:5173/" })).toEqual({
      status: "opened",
      tab: "tab-2",
    });

    expect(panels.map((p) => [p.state.tab, p.background])).toEqual([
      ["tab-1", true],
      ["tab-2", true],
    ]);
  });

  it("opens a new tab in front with foreground", () => {
    const { manager, panels } = setup();

    manager.open({ url: "http://127.0.0.1:5173/", foreground: true });

    expect(panels[0]?.background).toBe(false);
  });

  it("opens a tab under the handle the caller chose", () => {
    const { manager, panels } = setup();

    expect(manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" })).toEqual({
      status: "opened",
      tab: "devserver",
    });
    expect(panels[0]?.state).toEqual({
      tab: "devserver",
      url: "http://127.0.0.1:5173/",
      title: "",
      zoom: 1,
    });
    expect(panels[0]?.title).toBe("127.0.0.1:5173");
  });

  it("shows another url in the tab a handle names, without bringing it forward", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });

    manager.open({ url: "http://127.0.0.1:5173/about", tab: "devserver" });

    expect(panels).toHaveLength(1);
    expect(panels[0]?.posted).toEqual([{ type: "load", url: "http://127.0.0.1:5173/about" }]);
    expect(panels[0]?.revealed).toBe(0);
  });

  it("reloads the tab when it already shows the url", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });
    panels[0]?.send(page("http://127.0.0.1:5173/", "App"));

    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });

    expect(panels[0]?.posted).toEqual([{ type: "reload" }]);
  });

  it("fetches the page again when only the fragment differs", () => {
    const { manager, panels } = setup();
    manager.open({ url: "file:///r.html#b", tab: "report" });
    panels[0]?.send(page("file:///r.html#a"));

    manager.open({ url: "file:///r.html#b", tab: "report" });
    manager.open({ url: "file:///r.html", tab: "report" });

    expect(panels[0]?.posted).toEqual([
      { type: "load", url: "file:///r.html#b", refetch: true },
      // Dropping the fragment is a full load by itself.
      { type: "load", url: "file:///r.html" },
    ]);
  });

  it("compares against where the page actually is", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });
    panels[0]?.send(page("http://127.0.0.1:5173/login"));

    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });

    expect(panels[0]?.posted).toEqual([{ type: "load", url: "http://127.0.0.1:5173/" }]);
  });

  it("brings a tab forward with foreground and no url", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });

    expect(manager.open({ tab: "devserver", foreground: true })).toEqual({
      status: "opened",
      tab: "devserver",
    });
    expect(panels[0]?.revealed).toBe(1);
    expect(panels[0]?.posted).toEqual([]);
  });

  it("answers not-found for a handle with no tab and no url", () => {
    const { manager } = setup();

    expect(manager.open({ tab: "devserver", foreground: true })).toEqual({
      status: "not-found",
    });
  });

  it("reopens a closed tab under its handle", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });
    panels[0]?.close();

    expect(manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" })).toEqual({
      status: "opened",
      tab: "devserver",
    });
    expect(panels).toHaveLength(2);
  });

  it("frees a closed tab's generated handle", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://a.test/" });
    panels[0]?.close();

    expect(manager.open({ url: "http://b.test/" })).toEqual({ status: "opened", tab: "tab-1" });
  });

  it("sends a url matching the patterns to the system browser", () => {
    const { manager, panels, external } = setup({ patterns: ["github.com/login/*"] });

    expect(manager.open({ url: "https://github.com/login/oauth", tab: "x" })).toEqual({
      status: "external",
    });
    expect(external).toEqual(["https://github.com/login/oauth"]);
    expect(panels).toHaveLength(0);
  });
});

describe("BrowserManager.close", () => {
  it("closes an open tab by its handle and forgets it", () => {
    const { manager, panels, saved } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "app" });

    expect(manager.close("app")).toEqual({ status: "closed" });
    expect(manager.list()).toEqual([]);
    expect(saved()).toEqual([]);
    expect(panels).toHaveLength(1);
  });

  it("answers not-found for a handle no tab has", () => {
    const { manager } = setup();
    expect(manager.close("nope")).toEqual({ status: "not-found" });
  });
});

describe("BrowserManager tab messages", () => {
  it("follows the page: title, icon, url and zoom", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });

    panels[0]?.send({
      type: "state",
      url: "http://127.0.0.1:5173/about",
      title: "About",
      favicon: "http://127.0.0.1:5173/icon.png",
      zoom: 1.25,
    });

    expect(panels[0]?.title).toBe("About");
    expect(panels[0]?.icon).toBe("http://127.0.0.1:5173/icon.png");
    expect(manager.list()).toEqual([
      { tab: "devserver", url: "http://127.0.0.1:5173/about", title: "About" },
    ]);
  });

  it("falls back to the host for a page without a title", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/" });

    panels[0]?.send(page("http://127.0.0.1:5173/x", ""));

    expect(panels[0]?.title).toBe("127.0.0.1:5173");
  });

  it("opens a popup in a new tab in front", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/" });

    panels[0]?.send({ type: "open", url: "https://docs.example/" });

    expect(panels).toHaveLength(2);
    expect(panels[1]?.state.url).toBe("https://docs.example/");
    expect(panels[1]?.background).toBe(false);
  });

  it("sends a popup matching the patterns to the system browser", () => {
    const { manager, panels, external } = setup({ patterns: ["accounts.google.com"] });
    manager.open({ url: "http://127.0.0.1:5173/" });

    panels[0]?.send({ type: "open", url: "https://accounts.google.com/o/oauth2" });

    expect(panels).toHaveLength(1);
    expect(external).toEqual(["https://accounts.google.com/o/oauth2"]);
  });

  it("loads what the address bar resolves to", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://127.0.0.1:5173/" });

    panels[0]?.send({ type: "navigate", input: "localhost:3000/app" });
    panels[0]?.send({ type: "navigate", input: "~/site/index.html" });
    panels[0]?.send({ type: "navigate", input: "not a url" });

    expect(panels[0]?.posted).toEqual([
      { type: "load", url: "http://localhost:3000/app" },
      { type: "load", url: "file:///home/me/site/index.html" },
    ]);
  });

  it("opens the current page in the system browser on request", () => {
    const { manager, panels, external } = setup();
    manager.open({ url: "http://127.0.0.1:5173/" });

    panels[0]?.send({ type: "external", url: "http://127.0.0.1:5173/" });

    expect(external).toEqual(["http://127.0.0.1:5173/"]);
  });

  it("tells every tab a new frame name", () => {
    const { manager, panels } = setup();
    manager.open({ url: "http://a.test/" });
    manager.open({ url: "http://b.test/" });

    manager.broadcast({ type: "frame-name", name: "codehydra-browser" });

    expect(panels.map((p) => p.posted)).toEqual([
      [{ type: "frame-name", name: "codehydra-browser" }],
      [{ type: "frame-name", name: "codehydra-browser" }],
    ]);
  });
});

describe("BrowserManager restore", () => {
  it("brings a tab back under its handle, url and zoom", () => {
    const { manager, restore } = setup();

    const panel = restore({
      tab: "devserver",
      url: "http://127.0.0.1:5173/",
      title: "App",
      zoom: 1.5,
    });

    expect(panel.state).toEqual({
      tab: "devserver",
      url: "http://127.0.0.1:5173/",
      title: "App",
      zoom: 1.5,
    });
    expect(panel.title).toBe("App");
    expect(manager.open({ tab: "devserver", foreground: true })).toEqual({
      status: "opened",
      tab: "devserver",
    });
  });

  it("gives a restored tab a fresh handle when its own is taken", () => {
    const { manager, restore } = setup();
    manager.open({ url: "http://a.test/", tab: "devserver" });

    expect(restore({ tab: "devserver", url: "http://b.test/" }).state.tab).toBe("tab-1");
  });

  it("restores a tab with no saved state as an empty one", () => {
    const { restore } = setup();

    expect(restore(undefined).state).toEqual({ tab: "tab-1", url: "", title: "", zoom: 1 });
  });
});

describe("fallbackTitle", () => {
  it.each([
    ["http://127.0.0.1:5173/x", "127.0.0.1:5173"],
    ["file:///home/me/site/report%20v2.html", "report v2.html"],
    ["file:///", "/"],
    ["about:blank", "about:blank"],
    ["", "Browser"],
  ])("%s → %s", (url, title) => {
    expect(fallbackTitle(url)).toBe(title);
  });
});

describe("BrowserManager dormant tabs", () => {
  const devserver: TabState = {
    tab: "devserver",
    url: "http://127.0.0.1:5173/",
    title: "App",
    zoom: 1.5,
  };

  it("finds a tab VS Code has not brought back yet by its handle, in its place", () => {
    const { manager, panels, dormant } = setup({
      persisted: [devserver],
      dormant: [{ label: "App", column: 2 }],
    });

    expect(manager.open({ tab: "devserver", foreground: true })).toEqual({
      status: "opened",
      tab: "devserver",
    });
    expect(dormant).toEqual([]);
    expect(panels[0]?.state).toEqual(devserver);
    expect(panels[0]?.column).toBe(2);
    expect(panels[0]?.background).toBe(false);
  });

  it("shows a new url in a dormant tab", () => {
    const { manager, panels } = setup({
      persisted: [devserver],
      dormant: [{ label: "App", column: 1 }],
    });

    manager.open({ tab: "devserver", url: "http://127.0.0.1:5173/about" });

    expect(panels[0]?.state).toEqual({ ...devserver, url: "http://127.0.0.1:5173/about" });
  });

  it("closes a dormant tab by its handle", () => {
    const { manager, dormant, saved } = setup({
      persisted: [devserver],
      dormant: [{ label: "App", column: 1 }],
    });

    expect(manager.close("devserver")).toEqual({ status: "closed" });
    expect(dormant).toEqual([]);
    expect(saved()).toEqual([]);
    expect(manager.close("devserver")).toEqual({ status: "not-found" });
  });

  it("lists dormant tabs, but not ones closed without being shown", () => {
    const closed: TabState = { tab: "docs", url: "https://docs.example/", title: "", zoom: 1 };
    const { manager } = setup({
      persisted: [devserver, closed],
      dormant: [{ label: "App", column: 1 }],
    });

    expect(manager.list()).toEqual([
      { tab: "devserver", url: "http://127.0.0.1:5173/", title: "App" },
    ]);
  });

  it("does not hand out a dormant tab's handle", () => {
    const { manager } = setup({
      persisted: [{ ...devserver, tab: "tab-1" }],
      dormant: [{ label: "App", column: 1 }],
    });

    expect(manager.open({ url: "http://a.test/" })).toEqual({ status: "opened", tab: "tab-2" });
  });

  it("takes a dormant tab off the list once VS Code brings it back", () => {
    const { manager, restore, saved } = setup({
      persisted: [devserver],
      dormant: [{ label: "App", column: 1 }],
    });

    restore(devserver);

    expect(manager.list()).toEqual([
      { tab: "devserver", url: "http://127.0.0.1:5173/", title: "App" },
    ]);
    expect(saved()).toEqual([devserver]);
  });

  it("remembers every tab as it changes, and forgets closed ones", () => {
    const { manager, panels, saved } = setup();
    manager.open({ url: "http://127.0.0.1:5173/", tab: "devserver" });
    panels[0]?.send(page("http://127.0.0.1:5173/about", "About", 1.25));

    expect(saved()).toEqual([
      { tab: "devserver", url: "http://127.0.0.1:5173/about", title: "About", zoom: 1.25 },
    ]);

    panels[0]?.close();

    expect(saved()).toEqual([]);
  });
});

describe("BrowserManager restoring a tab never shown", () => {
  it("finds its handle and page among the remembered tabs by its label", () => {
    const home: TabState = { tab: "home", url: "file:///site/index.html", title: "", zoom: 1 };
    const { manager } = setup({ persisted: [home], dormant: [{ label: "index.html", column: 1 }] });

    expect(manager.restoredState(undefined, "index.html")).toEqual(home);
  });
});

describe("DevTools", () => {
  it("answers the toolbar button with the tab's own DevTools URL", async () => {
    const { manager, panels } = setup({ cdpUrl: "http://127.0.0.1:4000/cdp/abc" });
    manager.open({ url: "http://localhost:3000/", tab: "app" });

    panels[0]!.send({ type: "devtools" });
    await Promise.resolve();

    expect(panels[0]!.posted).toEqual([
      {
        type: "devtools",
        url: "http://127.0.0.1:4000/cdp/abc/devtools/frontend/devtools_app.html?ws=127.0.0.1:4000/cdp/abc/devtools/tab/app",
      },
    ]);
  });

  it("shows nothing without a CDP endpoint, or once the tab is closed", async () => {
    const without = setup();
    without.manager.open({ url: "http://localhost:3000/", tab: "app" });
    without.panels[0]!.send({ type: "devtools" });
    const closed = setup({ cdpUrl: "http://127.0.0.1:4000/cdp/abc" });
    closed.manager.open({ url: "http://localhost:3000/", tab: "app" });
    closed.panels[0]!.send({ type: "devtools" });
    closed.panels[0]!.close();
    await Promise.resolve();

    expect(without.panels[0]!.posted).toEqual([]);
    expect(closed.panels[0]!.posted).toEqual([]);
  });

  it("remembers the side DevTools was moved to", () => {
    const { manager, panels, docks } = setup();
    manager.open({ url: "http://localhost:3000/", tab: "app" });

    panels[0]!.send({ type: "dock", dock: "bottom" });

    expect(docks).toEqual(["bottom"]);
  });
});
