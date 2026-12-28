/**
 * CodeHydra's browser: what the bundled browser extension (`extensions/browser`),
 * the main process and the `vscode.browser` operation agree on.
 *
 * A browser tab is a webview holding the page in an iframe. The page is
 * cross-origin to everything around it, so the main process injects a script
 * into it (`browser-frames.ts`) that talks to the webview with `postMessage`.
 * The iframe's name marks it as a browser page for that script and for the
 * main process, and carries the tab's system-browser patterns, which the main
 * process needs to catch redirects only it sees.
 *
 * Browser-compatible (no Node.js imports).
 */

/** The synthetic host `file://` URLs are rewritten to; the IDE server module serves it from disk. */
export const LOCAL_FILE_HOST = "file.codehydra.invalid";

/**
 * The synthetic host `about:blank` is rewritten to; the IDE server module
 * answers it with an empty page. A blank page on the webview's own origin would
 * share its process, and so would not be a page CDP clients can reach
 * (`modules/browser-cdp`).
 */
export const BLANK_PAGE_HOST = "blank.codehydra.invalid";

/**
 * The page iframe's attribute naming its tab. The main process reads it off the
 * element (`modules/browser-cdp`); the page can not change it.
 */
export const BROWSER_TAB_ATTRIBUTE = "data-codehydra-tab";

/** The browser extension's commands. */
export const BROWSER_OPEN_COMMAND = "codehydra.browser.open";
export const BROWSER_LIST_COMMAND = "codehydra.browser.list";
/** Close a tab: `{ tab }`, answering {@link BrowserCloseResult}. */
export const BROWSER_CLOSE_COMMAND = "codehydra.browser.close";

/**
 * The sidekick's command answering the workspace's CDP endpoint URL, or null
 * when it has none. The browser extension builds a tab's DevTools URL from it.
 */
export const BROWSER_CDP_URL_COMMAND = "codehydra.browser.cdpUrl";

/** The workspace environment variable holding the workspace's CDP endpoint. */
export const BROWSER_CDP_ENV_VAR = "CODEHYDRA_BROWSER_CDP_URL";

/** Path below the CDP endpoint of the DevTools frontend's files. */
export const DEVTOOLS_FRONTEND_PATH = "devtools/frontend/";
/** Path below the CDP endpoint of the WebSocket on one tab's page; the tab's handle follows. */
export const DEVTOOLS_TAB_PATH = "devtools/tab/";

/** The URL showing DevTools for a tab, from the workspace's CDP endpoint URL. */
export function devtoolsUrl(cdpUrl: string, tab: string): string {
  const socket = `${cdpUrl.replace(/^http:\/\//, "")}/${DEVTOOLS_TAB_PATH}${tab}`;
  return `${cdpUrl}/${DEVTOOLS_FRONTEND_PATH}devtools_app.html?ws=${socket}`;
}

/** What a tab handle may look like: letters, digits, `-` and `_`. */
export const BROWSER_TAB_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The handle of the tab a URL opens in when the caller names none: always the
 * same for the same URL (its `#fragment` ignored), so opening the page again
 * finds the tab. Takes an absolute, normalized URL.
 */
export function browserTabName(url: string): string {
  // FNV-1a, 32 bits: synchronous, and there is no Node.js crypto here.
  const page = withoutFragment(url);
  let hash = 0x811c9dc5;
  for (let i = 0; i < page.length; i++) {
    hash = Math.imul(hash ^ page.charCodeAt(i), 0x01000193);
  }
  return `tab-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/** Arguments of {@link BROWSER_OPEN_COMMAND}. */
export interface BrowserOpenArgs {
  /** Absolute URL to show; omitted to only bring `tab` forward. */
  readonly url?: string;
  /** Tab handle to show it in; a new handle is generated when omitted. */
  readonly tab?: string;
  /** Make the tab the visible one in its group. Keyboard focus stays where it is. */
  readonly foreground?: boolean;
}

/** Result of {@link BROWSER_OPEN_COMMAND}. */
export type BrowserOpenResult =
  | { readonly status: "opened"; readonly tab: string }
  /** The URL matched a system-browser pattern and went to the OS browser. */
  | { readonly status: "external" }
  /** No URL, and no open tab has the handle. */
  | { readonly status: "not-found" };

/** Arguments of {@link BROWSER_CLOSE_COMMAND}. */
export interface BrowserCloseArgs {
  readonly tab: string;
}

/** Result of {@link BROWSER_CLOSE_COMMAND}. */
export type BrowserCloseResult = { readonly status: "closed" } | { readonly status: "not-found" };

/** One open tab, as {@link BROWSER_LIST_COMMAND} reports it. */
export interface BrowserTabInfo {
  readonly tab: string;
  readonly url: string;
  readonly title: string;
}

// =============================================================================
// Page <-> webview messages
// =============================================================================

/** Marks a `postMessage` payload as ours; pages post plenty of their own. */
export const BROWSER_MESSAGE_KEY = "__codehydraBrowser";

/** What the injected page script reports to its webview. */
export type BrowserPageMessage =
  | {
      readonly type: "state";
      readonly url: string;
      readonly title: string;
      readonly favicon: string | null;
    }
  /** A popup or a link meant for a new tab. */
  | { readonly type: "open"; readonly url: string }
  /** Ctrl + / Ctrl - / Ctrl 0 pressed inside the page: +1, -1, or 0 to reset. */
  | { readonly type: "zoom"; readonly step: 1 | -1 | 0 };

/** What the webview asks the injected page script to do. */
export type BrowserPageCommand =
  { readonly type: "reload" } | { readonly type: "zoom"; readonly level: number };

// =============================================================================
// Frame names
// =============================================================================

/** Every browser page iframe's name starts with this. */
export const BROWSER_FRAME_NAME_PREFIX = "codehydra-browser";

/** The iframe name for a page, carrying the system-browser patterns. */
export function browserFrameName(patterns: readonly string[]): string {
  return patterns.length === 0
    ? BROWSER_FRAME_NAME_PREFIX
    : `${BROWSER_FRAME_NAME_PREFIX}:${JSON.stringify(patterns)}`;
}

/**
 * The system-browser patterns a frame name carries, or `null` when the frame is
 * not a browser page. A name the page itself overwrote reads as not a page.
 */
export function browserFramePatterns(name: string): readonly string[] | null {
  if (name === BROWSER_FRAME_NAME_PREFIX) return [];
  if (!name.startsWith(`${BROWSER_FRAME_NAME_PREFIX}:`)) return null;
  try {
    const parsed: unknown = JSON.parse(name.slice(BROWSER_FRAME_NAME_PREFIX.length + 1));
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((p): p is string => typeof p === "string");
  } catch {
    return null;
  }
}

// =============================================================================
// URLs
// =============================================================================

/**
 * The URL a page iframe actually loads. A webview cannot frame `file:`, so a
 * local file goes to {@link LOCAL_FILE_HOST}, keeping its path so relative
 * links resolve. A `file:` URL with a host (UNC) is left alone.
 */
export function toFrameUrl(url: string): string {
  if (url === "about:blank") return `https://${BLANK_PAGE_HOST}/`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "file:" || parsed.host !== "") return url;
  return `https://${LOCAL_FILE_HOST}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** The URL to show for what a page iframe loaded: the inverse of {@link toFrameUrl}. */
export function fromFrameUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol === "https:" && parsed.hostname === BLANK_PAGE_HOST) return "about:blank";
  if (parsed.protocol !== "https:" || parsed.hostname !== LOCAL_FILE_HOST) return url;
  return `file://${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function withoutFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

/** Compare two URLs ignoring their `#fragment`. */
export function sameDocumentUrl(a: string, b: string): boolean {
  return withoutFragment(a) === withoutFragment(b);
}

// =============================================================================
// System-browser patterns
// =============================================================================

function globToRegExp(glob: string, flags: string): RegExp {
  const body = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`, flags);
}

/**
 * Whether a pattern matches a URL. A pattern is a host glob, optionally with a
 * path glob: `*.github.com`, `localhost:8080`, `github.com/login/*`. `*` matches
 * anything, including dots and slashes. A host with a port is matched against
 * host and port, one without against the host name alone. A leading
 * `https://` is ignored. Only http(s) URLs match.
 */
export function matchesBrowserPattern(url: string, pattern: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const trimmed = pattern.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  if (trimmed === "") return false;
  const slash = trimmed.indexOf("/");
  const hostGlob = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const pathGlob = slash === -1 ? null : trimmed.slice(slash);

  const host = hostGlob.includes(":") ? parsed.host : parsed.hostname;
  if (!globToRegExp(hostGlob, "i").test(host)) return false;
  return pathGlob === null || globToRegExp(pathGlob, "").test(parsed.pathname);
}

/** Whether any of the patterns matches the URL. */
export function matchesAnyBrowserPattern(url: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesBrowserPattern(url, pattern));
}
