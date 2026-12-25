/**
 * A browser tab's webview: a toolbar over an iframe holding the page.
 *
 * The page is cross-origin, so everything the toolbar knows about it comes
 * from the script the main process injects into it (`browser-frames.ts`),
 * over `postMessage`. The tab keeps its own back/forward list from those
 * reports: `history.back()` from here would walk the whole window's joint
 * history, which includes the editor around it.
 */

import {
  BLANK_PAGE_HOST,
  BROWSER_MESSAGE_KEY,
  BROWSER_TAB_ATTRIBUTE,
  LOCAL_FILE_HOST,
} from "../../../src/shared/browser";
import type { TabState } from "./protocol";

/** Zoom steps Ctrl + and Ctrl - walk through. */
export const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

export interface WebviewHtmlOptions {
  readonly state: TabState;
  /** The page iframe's name: marks it as a browser page and carries the patterns. */
  readonly frameName: string;
  /** The webview's `cspSource`. */
  readonly cspSource: string;
  /** A fresh random nonce for the inline script. */
  readonly nonce: string;
}

/** JSON safe to embed in an inline `<script>`. */
function embed(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function webviewHtml(options: WebviewHtmlOptions): string {
  const { state, frameName, cspSource, nonce } = options;
  const csp = [
    "default-src 'none'",
    `style-src ${cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${cspSource} https: data:`,
    "frame-src *",
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
  body { display: flex; flex-direction: column; background: var(--vscode-editor-background); }
  .toolbar {
    display: flex; align-items: center; gap: 2px; padding: 3px 6px;
    background: var(--vscode-editor-background);
    border-bottom: 1px solid var(--vscode-panel-border, transparent);
  }
  .toolbar button {
    display: flex; align-items: center; justify-content: center;
    min-width: 26px; height: 24px; padding: 0 4px; border: none; border-radius: 4px;
    background: transparent; color: var(--vscode-icon-foreground, var(--vscode-foreground));
    cursor: pointer; font: inherit; font-size: 12px;
  }
  .toolbar button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
  .toolbar button:disabled { opacity: 0.4; cursor: default; }
  .toolbar button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  .toolbar svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
  #address {
    flex: 1; min-width: 0; height: 24px; padding: 0 8px; margin: 0 4px;
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    font-family: var(--vscode-font-family); font-size: 12px;
  }
  #address:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #zoom[hidden] { display: none; }
  #page { flex: 1; width: 100%; border: none; background: white; }
</style>
</head>
<body>
<div class="toolbar">
  <button id="back" title="Back (Alt+Left)" disabled><svg viewBox="0 0 16 16"><path d="M10 3 5 8l5 5"/></svg></button>
  <button id="forward" title="Forward (Alt+Right)" disabled><svg viewBox="0 0 16 16"><path d="m6 3 5 5-5 5"/></svg></button>
  <button id="reload" title="Reload"><svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5V5h-2.5"/></svg></button>
  <input id="address" type="text" spellcheck="false" aria-label="Address">
  <button id="zoom" title="Reset zoom (Ctrl+0)" hidden></button>
  <button id="external" title="Open in system browser"><svg viewBox="0 0 16 16"><path d="M9 3h4v4"/><path d="M13 3 7.5 8.5"/><path d="M11 9.5V13H3V5h3.5"/></svg></button>
</div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const KEY = ${embed(BROWSER_MESSAGE_KEY)};
  const LOCAL_HOST = ${embed(LOCAL_FILE_HOST)};
  const BLANK_HOST = ${embed(BLANK_PAGE_HOST)};
  const LEVELS = ${embed(ZOOM_LEVELS)};
  const initial = ${embed(state)};
  const saved = vscode.getState();
  const tab = initial.tab;
  let title = (saved && saved.title) || initial.title;
  let zoom = (saved && saved.zoom) || initial.zoom;
  let favicon = null;

  // The name must be set before the frame joins the document: the page's
  // window.name, which marks it as a browser page, is taken from it then.
  function createFrame(name) {
    const created = document.createElement("iframe");
    created.id = "page";
    created.name = name;
    // Names the tab to the main process (browser-cdp), which reads it off the
    // element: unlike window.name, the page can not change it.
    created.setAttribute(${embed(BROWSER_TAB_ATTRIBUTE)}, tab);
    created.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen");
    created.addEventListener("load", function () { alive = false; });
    document.body.insertBefore(created, document.body.querySelector("script"));
    return created;
  }
  let frame = createFrame(${embed(frameName)});
  const address = document.getElementById("address");
  const backButton = document.getElementById("back");
  const forwardButton = document.getElementById("forward");
  const zoomButton = document.getElementById("zoom");

  function toFrame(url) {
    if (url === "about:blank") return "https://" + BLANK_HOST + "/";
    try {
      const u = new URL(url);
      if (u.protocol === "file:" && u.host === "") return "https://" + LOCAL_HOST + u.pathname + u.search + u.hash;
    } catch (e) {}
    return url;
  }
  function fromFrame(url) {
    try {
      const u = new URL(url);
      if (u.protocol === "https:" && u.hostname === LOCAL_HOST) return "file://" + u.pathname + u.search + u.hash;
      if (u.protocol === "https:" && u.hostname === BLANK_HOST) return "about:blank";
    } catch (e) {}
    return url;
  }

  // The tab's own history: what it loaded and what the page reported.
  let entries = [];
  let index = -1;
  /** Set while a load this webview started has not reported yet: a redirect replaces it. */
  let loading = false;
  /** Whether the page's script is there to take commands (see reload). */
  let alive = false;
  /** The URL to reload once the page reports being on it (see protocol.ts, refetch). */
  let refetch = null;

  function current() { return index >= 0 ? entries[index] : ""; }
  function update() {
    backButton.disabled = index <= 0;
    forwardButton.disabled = index >= entries.length - 1;
    if (document.activeElement !== address) address.value = current();
    zoomButton.hidden = zoom === 1;
    zoomButton.textContent = Math.round(zoom * 100) + "%";
    vscode.setState({ tab: tab, url: current(), title: title, zoom: zoom });
  }
  function report() {
    vscode.postMessage({ type: "state", url: current(), title: title, favicon: favicon, zoom: zoom });
  }
  function go(url) {
    loading = true;
    alive = false;
    refetch = null;
    title = "";
    favicon = null;
    frame.src = toFrame(url);
  }
  function load(url) {
    entries = entries.slice(0, index + 1);
    entries.push(url);
    index = entries.length - 1;
    go(url);
    update();
    report();
  }
  function back() {
    if (index <= 0) return;
    index--;
    go(entries[index]);
    update();
    report();
  }
  function forward() {
    if (index >= entries.length - 1) return;
    index++;
    go(entries[index]);
    update();
    report();
  }
  function reload() {
    // In place when the page's script can do it (keeps the page's own URL,
    // POST excepted); otherwise load the current URL again.
    if (alive) toPage({ type: "reload" });
    else if (index >= 0) go(entries[index]);
  }
  function toPage(message) {
    message[KEY] = 1;
    try { frame.contentWindow.postMessage(message, "*"); } catch (e) {}
  }
  function setZoom(level) {
    zoom = level;
    toPage({ type: "zoom", level: zoom });
    update();
    report();
  }
  function stepZoom(step) {
    if (step === 0) return setZoom(1);
    let at = LEVELS.indexOf(zoom);
    if (at === -1) at = LEVELS.indexOf(1);
    setZoom(LEVELS[Math.max(0, Math.min(LEVELS.length - 1, at + step))]);
  }

  /** Whether a message came from the page or a frame inside it. */
  function fromPage(source) {
    let current = source;
    for (let depth = 0; current && depth < 50; depth++) {
      if (current === frame.contentWindow) return true;
      if (current === window) return false;
      let parent;
      try { parent = current.parent; } catch (e) { return true; }
      if (parent === current) return false;
      current = parent;
    }
    return true;
  }

  window.addEventListener("message", function (event) {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (event.source === frame.contentWindow && message[KEY] === 1) {
      if (message.type === "state") {
        const url = fromFrame(String(message.url));
        // The frame's initial empty document is not a page the tab went to.
        if (url.indexOf("about:") === 0) return;
        alive = true;
        if (index < 0) { entries = [url]; index = 0; }
        else if (url !== entries[index]) {
          if (loading) entries[index] = url;
          else { entries = entries.slice(0, index + 1); entries.push(url); index = entries.length - 1; }
        }
        loading = false;
        title = String(message.title || "");
        favicon = typeof message.favicon === "string" ? message.favicon : null;
        if (zoom !== 1) toPage({ type: "zoom", level: zoom });
        update();
        report();
        if (refetch === url) {
          refetch = null;
          reload();
        }
      } else if (message.type === "open" && typeof message.url === "string") {
        vscode.postMessage({ type: "open", url: fromFrame(message.url) });
      } else if (message.type === "zoom") {
        stepZoom(message.step);
      }
      return;
    }
    // From the extension, relayed by VS Code's webview host. The page and the
    // frames inside it can post here too; they are not trusted.
    if (fromPage(event.source)) return;
    if (message.type === "load" && typeof message.url === "string") {
      load(message.url);
      if (message.refetch === true) refetch = message.url;
    }
    else if (message.type === "reload") reload();
    else if (message.type === "frame-name" && typeof message.name === "string") {
      // A live frame keeps its name: replace it, and load the page again in the new one.
      const old = frame;
      frame = createFrame(message.name);
      old.remove();
      if (index >= 0) go(entries[index]);
    }
  });

  backButton.addEventListener("click", back);
  forwardButton.addEventListener("click", forward);
  document.getElementById("reload").addEventListener("click", reload);
  document.getElementById("external").addEventListener("click", function () {
    if (current()) vscode.postMessage({ type: "external", url: current() });
  });
  zoomButton.addEventListener("click", function () { stepZoom(0); });
  address.addEventListener("keydown", function (event) {
    if (event.key === "Enter") {
      event.preventDefault();
      vscode.postMessage({ type: "navigate", input: address.value });
      address.blur();
    } else if (event.key === "Escape") {
      address.value = current();
      address.blur();
    }
  });
  address.addEventListener("focus", function () { address.select(); });
  address.addEventListener("blur", function () { address.value = current(); });
  window.addEventListener("keydown", function (event) {
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      if (event.key === "ArrowLeft") { event.preventDefault(); back(); }
      else if (event.key === "ArrowRight") { event.preventDefault(); forward(); }
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.target === address) return;
    const step = event.key === "=" || event.key === "+" ? 1 : event.key === "-" ? -1 : event.key === "0" ? 0 : null;
    if (step === null) return;
    event.preventDefault();
    stepZoom(step);
  });

  const start = (saved && saved.url) || initial.url;
  if (start) load(start);
  else update();
})();
</script>
</body>
</html>`;
}
