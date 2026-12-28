/**
 * Messages between a browser tab's webview and the extension.
 *
 * URLs here are always the ones a user reads (`file:///a/b.html`); only the
 * webview's iframe ever sees the rewritten local-file URL.
 */

/** What a tab remembers across a reload of the editor (the webview's saved state). */
export interface TabState {
  readonly tab: string;
  /** The page the tab is on; "" for a tab that never loaded one. */
  readonly url: string;
  readonly title: string;
  readonly zoom: number;
}

/** Where DevTools sits in a tab's split: beside the page, or below it. */
export type DevtoolsDock = "right" | "bottom";

/** Webview → extension. */
export type FromWebview =
  /** The page changed: a load, an in-page navigation, a new title or favicon, a zoom. */
  | {
      readonly type: "state";
      readonly url: string;
      readonly title: string;
      /** The favicon as the iframe loads it, or null for the default. */
      readonly favicon: string | null;
      readonly zoom: number;
    }
  /** The page asked for a new tab (a popup or a link meant for one). */
  | { readonly type: "open"; readonly url: string }
  /** Something typed into the address bar. */
  | { readonly type: "navigate"; readonly input: string }
  /** The toolbar's "open in system browser" button. */
  | { readonly type: "external"; readonly url: string }
  /** The toolbar's DevTools button: asks for the URL to show in the split. */
  | { readonly type: "devtools" }
  /** DevTools moved to the other side; new tabs start with it there. */
  | { readonly type: "dock"; readonly dock: DevtoolsDock };

/** Extension → webview. */
export type ToWebview =
  /** `refetch`: fetch the page again even where going to the URL only scrolls it. */
  | { readonly type: "load"; readonly url: string; readonly refetch?: true }
  | { readonly type: "reload" }
  /** Show DevTools for the tab's page. */
  | { readonly type: "devtools"; readonly url: string }
  /** The iframe's name changed: the system-browser patterns did. */
  | { readonly type: "frame-name"; readonly name: string };
