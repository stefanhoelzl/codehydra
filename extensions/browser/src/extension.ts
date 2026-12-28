/**
 * CodeHydra's browser: browser tabs in the editor, one webview per page.
 *
 * `codehydra.browser.open` and `codehydra.browser.list` are what the
 * `vscode.browser` operation (`ch ws browser`, MCP `workspace_open_browser`)
 * calls; the tab logic is in `manager.ts`, the tab itself in `webview-html.ts`.
 */

import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  BROWSER_CDP_URL_COMMAND,
  BROWSER_CLOSE_COMMAND,
  BROWSER_LIST_COMMAND,
  BROWSER_OPEN_COMMAND,
  browserFrameName,
  browserTabName,
  type BrowserCloseArgs,
  type BrowserCloseResult,
  type BrowserOpenArgs,
  type BrowserOpenResult,
} from "../../../src/shared/browser";
import { addressToUrl } from "./address";
import { BrowserManager, type BrowserHost, type BrowserPanel } from "./manager";
import type { DevtoolsDock, FromWebview, TabState } from "./protocol";
import { webviewHtml } from "./webview-html";

const VIEW_TYPE = "codehydra.browser";
const PATTERNS_SETTING = "codehydra.browser.openExternally";
/** workspaceState key: every tab, so a handle finds a tab VS Code has not brought back yet. */
const TABS_KEY = "codehydra.browser.tabs";
/** globalState key: where DevTools sits in a new tab. */
const DOCK_KEY = "codehydra.browser.devtoolsDock";

function patterns(): readonly string[] {
  const value = vscode.workspace.getConfiguration().get<unknown>(PATTERNS_SETTING);
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
}

/**
 * Show a tab again after a new tab took the front of its group, without moving
 * focus. VS Code opens a webview panel as its group's active tab, always;
 * there is no way to open one behind. Tabs that cannot be re-shown (another
 * extension's webview) stay behind the new one.
 */
async function reshow(
  tab: vscode.Tab,
  column: vscode.ViewColumn,
  ownPanel: vscode.WebviewPanel | undefined
): Promise<void> {
  const input: unknown = tab.input;
  const options = { viewColumn: column, preserveFocus: true, preview: tab.isPreview };
  if (input instanceof vscode.TabInputText) {
    await vscode.commands.executeCommand("vscode.open", input.uri, options);
  } else if (input instanceof vscode.TabInputTextDiff) {
    await vscode.commands.executeCommand(
      "vscode.diff",
      input.original,
      input.modified,
      tab.label,
      options
    );
  } else if (input instanceof vscode.TabInputCustom) {
    await vscode.commands.executeCommand("vscode.openWith", input.uri, input.viewType, options);
  } else if (input instanceof vscode.TabInputNotebook) {
    await vscode.commands.executeCommand("vscode.openWith", input.uri, input.notebookType, options);
  } else if (input instanceof vscode.TabInputTerminal) {
    vscode.window.terminals.find((terminal) => terminal.name === tab.label)?.show(true);
  } else if (input instanceof vscode.TabInputWebview) {
    ownPanel?.reveal(column, true);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  const globe = vscode.Uri.joinPath(media, "globe.svg");
  const panels = new Set<vscode.WebviewPanel>();

  /** Fill a panel's webview and wrap it for the manager. */
  function wrap(panel: vscode.WebviewPanel, state: TabState): BrowserPanel {
    panels.add(panel);
    panel.onDidDispose(() => panels.delete(panel));
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    panel.webview.html = webviewHtml({
      state,
      dock: context.globalState.get<DevtoolsDock>(DOCK_KEY) ?? "right",
      frameName: browserFrameName(patterns()),
      cspSource: panel.webview.cspSource,
      nonce: randomBytes(16).toString("base64"),
    });
    return {
      get title() {
        return panel.title;
      },
      set title(value: string) {
        panel.title = value;
      },
      setIcon(favicon) {
        let icon = globe;
        if (favicon !== null) {
          try {
            icon = vscode.Uri.parse(favicon, true);
          } catch {
            // Not a URI VS Code takes; keep the globe.
          }
        }
        panel.iconPath = icon;
      },
      post(message) {
        void panel.webview.postMessage(message);
      },
      reveal() {
        panel.reveal(panel.viewColumn, true);
      },
      dispose() {
        panel.dispose();
      },
      onMessage(listener) {
        panel.webview.onDidReceiveMessage((message: FromWebview) => listener(message));
      },
      onDispose(listener) {
        panel.onDidDispose(listener);
      },
    };
  }

  /** Browser tabs VS Code restored but has not brought back (deserialized) yet. */
  function dormantTabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .filter(
        (tab) =>
          tab.input instanceof vscode.TabInputWebview &&
          tab.input.viewType.endsWith(VIEW_TYPE) &&
          ![...panels].some(
            (panel) => panel.title === tab.label && panel.viewColumn === tab.group.viewColumn
          )
      );
  }

  const host: BrowserHost = {
    createPanel(state, background, column) {
      const group =
        vscode.window.tabGroups.all.find((g) => g.viewColumn === column) ??
        vscode.window.tabGroups.activeTabGroup;
      column = group.viewColumn;
      const previous = group.activeTab;
      const previousPanel = [...panels].find((p) => p.active && p.viewColumn === column);
      const panel = vscode.window.createWebviewPanel(
        VIEW_TYPE,
        state.title || "Browser",
        { viewColumn: column, preserveFocus: true },
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] }
      );
      const wrapped = wrap(panel, state);
      if (background && previous) void reshow(previous, column, previousPanel);
      return wrapped;
    },
    openExternal(url) {
      void vscode.env.openExternal(vscode.Uri.parse(url, true));
    },
    patterns,
    async cdpUrl() {
      const url = await Promise.resolve(
        vscode.commands.executeCommand<unknown>(BROWSER_CDP_URL_COMMAND)
      ).catch(() => null);
      if (typeof url === "string") return url;
      void vscode.window.showErrorMessage(
        "DevTools is not available: this editor is not connected to CodeHydra."
      );
      return null;
    },
    saveDock(dock) {
      void context.globalState.update(DOCK_KEY, dock);
    },
    addressEnv: { home: homedir(), toFileUrl: (path) => pathToFileURL(path).href },
    dormantLabels: () => dormantTabs().map((tab) => tab.label),
    takeDormant(label) {
      const tab = dormantTabs().find((t) => t.label === label);
      if (!tab) return undefined;
      void vscode.window.tabGroups.close(tab, true);
      return tab.group.viewColumn;
    },
    persist(tabs) {
      void context.workspaceState.update(TABS_KEY, tabs);
    },
    persisted: () => context.workspaceState.get<TabState[]>(TABS_KEY) ?? [],
  };

  const manager = new BrowserManager(host);

  context.subscriptions.push(
    vscode.commands.registerCommand(
      BROWSER_OPEN_COMMAND,
      async (args?: BrowserOpenArgs): Promise<BrowserOpenResult | undefined> => {
        if (args !== undefined) return manager.open(args);
        // From the command palette.
        const input = await vscode.window.showInputBox({
          prompt: "URL or path to open",
          placeHolder: "http://localhost:3000",
        });
        const url = input === undefined ? null : addressToUrl(input, host.addressEnv);
        if (url === null) return undefined;
        return manager.open({ url, tab: browserTabName(url), foreground: true });
      }
    ),
    vscode.commands.registerCommand(BROWSER_LIST_COMMAND, () => manager.list()),
    vscode.commands.registerCommand(
      BROWSER_CLOSE_COMMAND,
      (args?: BrowserCloseArgs): BrowserCloseResult =>
        typeof args?.tab === "string" ? manager.close(args.tab) : { status: "not-found" }
    ),
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      deserializeWebviewPanel(panel: vscode.WebviewPanel, saved: unknown): Promise<void> {
        const state = manager.restoredState(saved as Partial<TabState> | undefined, panel.title);
        manager.adopt(wrap(panel, state), state);
        return Promise.resolve();
      },
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(PATTERNS_SETTING)) return;
      manager.broadcast({ type: "frame-name", name: browserFrameName(patterns()) });
    })
  );
}

export function deactivate(): void {
  // Nothing to tear down: the panels go with the editor.
}
