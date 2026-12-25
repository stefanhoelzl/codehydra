/**
 * What the address bar loads for what was typed into it.
 *
 * Pure; the home directory and the path-to-URL conversion are passed in so the
 * rules can be tested for any platform.
 */

import { parseBrowserAddress } from "../../../src/shared/browser-address";

export interface AddressEnv {
  readonly home: string;
  /** Absolute native path → `file://` URL. */
  readonly toFileUrl: (path: string) => string;
}

/**
 * The URL to load for an address-bar entry, or null when it is nothing
 * loadable. The bar stands in no directory, so a relative path is only ever a
 * host.
 */
export function addressToUrl(input: string, env: AddressEnv): string | null {
  const address = parseBrowserAddress(input.trim(), env.home);
  switch (address.kind) {
    case "url":
      return address.url;
    case "path":
      return env.toFileUrl(address.path);
    case "relative":
      return address.host;
    case "invalid":
      return null;
  }
}
