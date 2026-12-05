/**
 * What the address bar loads for what was typed into it.
 *
 * Pure; the home directory and the path-to-URL conversion are passed in so the
 * rules can be tested for any platform.
 */

export interface AddressEnv {
  readonly home: string;
  /** Absolute native path → `file://` URL. */
  readonly toFileUrl: (path: string) => string;
}

/** Hosts a dev server listens on, which speak plain http. */
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i;

/**
 * The URL to load for an address-bar entry, or null when it is nothing
 * loadable. A URL with a scheme loads as is; an absolute or `~` path as a local
 * file; a local host with http; anything that looks like a host with https.
 */
export function addressToUrl(input: string, env: AddressEnv): string | null {
  const text = input.trim();
  if (text === "") return null;

  // Two letters at least, so a Windows drive (`C:\x`) reads as a path.
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(text) || /^(about|data):/i.test(text)) {
    try {
      return new URL(text).href;
    } catch {
      return null;
    }
  }

  if (text === "~" || text.startsWith("~/") || text.startsWith("~\\")) {
    return env.toFileUrl(text === "~" ? env.home : `${env.home}/${text.slice(2)}`);
  }
  if (text.startsWith("/") || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\")) {
    return env.toFileUrl(text);
  }

  if (LOCAL_HOST.test(text) || /^[^\s/:]+:\d+([/?#]|$)/.test(text)) {
    return toUrl(`http://${text}`);
  }
  if (/^[^\s/]+\.[^\s/.]+([/?#:]|$)/.test(text)) return toUrl(`https://${text}`);
  return null;
}

function toUrl(text: string): string | null {
  try {
    return new URL(text).href;
  } catch {
    return null;
  }
}
