/**
 * What an address means: the one set of rules behind the browser's address bar
 * (`extensions/browser`) and the `vscode.browser` operation (`ch ws browser`).
 *
 * Browser-compatible (no Node.js imports). It only reads the text; turning a
 * path into a URL, and looking whether one exists, is the caller's.
 */

export type BrowserAddress =
  | { readonly kind: "url"; readonly url: string }
  /** An absolute path, `~` expanded. */
  | { readonly kind: "path"; readonly path: string }
  /**
   * Not absolute, so a path only to a caller that stands in a directory. `host`
   * is the URL to load when it is not an existing path there (`example.com`);
   * null when it cannot be a host.
   */
  | { readonly kind: "relative"; readonly path: string; readonly host: string | null }
  /** It has a scheme but does not parse. */
  | { readonly kind: "invalid" };

/** Hosts a dev server listens on, which speak plain http. */
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i;

/** `host:port`, which reads as a scheme to the URL parser. */
const HOST_WITH_PORT = /^[^\s/:]+:\d+([/?#]|$)/;

const DOTTED_HOST = /^[^\s/]+\.[^\s/.]+([/?#:]|$)/;

/** A bare `report.html`: no host ends that way. */
const HTML_FILE = /^[^/\\]+\.html?$/i;

export function parseBrowserAddress(input: string, home: string): BrowserAddress {
  if (HOST_WITH_PORT.test(input)) {
    const url = parseUrl(`http://${input}`);
    if (url !== null) return { kind: "url", url };
  }

  // Two letters at least, so a Windows drive (`C:\x`) reads as a path.
  if (/^[a-z][a-z0-9+.-]+:/i.test(input)) {
    const url = parseUrl(input);
    return url === null ? { kind: "invalid" } : { kind: "url", url };
  }

  if (input === "~") return { kind: "path", path: home };
  if (/^~[\\/]/.test(input)) return { kind: "path", path: `${home}/${input.slice(2)}` };
  if (/^([\\/]|[a-z]:[\\/])/i.test(input)) return { kind: "path", path: input };

  return { kind: "relative", path: input, host: hostUrl(input) };
}

/** http for a local host, https for any other dotted name, else null. */
function hostUrl(text: string): string | null {
  if (LOCAL_HOST.test(text)) return parseUrl(`http://${text}`);
  if (DOTTED_HOST.test(text) && !HTML_FILE.test(text)) return parseUrl(`https://${text}`);
  return null;
}

function parseUrl(text: string): string | null {
  try {
    return new URL(text).href;
  } catch {
    return null;
  }
}
