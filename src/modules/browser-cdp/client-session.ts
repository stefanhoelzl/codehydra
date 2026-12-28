/**
 * One CDP client's connection to a workspace's browser pages.
 *
 * The client talks to what looks like a browser whose pages are the
 * workspace's browser tabs. Underneath, each page is an iframe of the UI view
 * with a CDP target of its own; the client gets its own flattened session on
 * it (`Target.attachToTarget` on the UI view's channel), so clients do not
 * share domain state with each other or with the tracker. What the client
 * sends on those sessions goes through, with a few rewrites:
 *
 * - The page is presented as a top-level `page` target: its root frame loses
 *   its `parentId`, and the root frame's own attach/detach events are dropped.
 * - Screenshots are cut out of the UI view (CDP captures top-level targets
 *   only), and only while the tab is on screen.
 * - `bringToFront` brings the workspace and the tab to the front; nothing else
 *   does. Raw input to a page that is not on screen fails; anything else that
 *   drives it reports a console warning saying why it stalls.
 * - `Page.reload`, which CDP has for top-level targets only, is run by the page.
 * - The viewport is the tab's size: emulating another one fails.
 *
 * Browser-level commands are answered here: the page list, attach/detach,
 * opening (`Target.createTarget`) and closing tabs.
 */

import type { CdpChannel, CdpEvent } from "../../boundaries/shell/view";
import type { Logger } from "../../boundaries/platform/logging";
import type { WorkspaceRef } from "../../intents/contract";
import { getErrorMessage } from "../../shared/error-utils";
import { BLANK_PAGE_HOST, LOCAL_FILE_HOST, fromFrameUrl, toFrameUrl } from "../../shared/browser";
import type { BrowserPage, PageLocation, PageRect, PageTracker } from "./page-tracker";

/** What the session needs done outside CDP. */
export interface PageActions {
  /** Bring the page's workspace and tab to the front. */
  reveal(page: BrowserPage): Promise<void>;
  /** Open a tab in the workspace, in front of its group; resolves with its page. */
  open(url: string): Promise<BrowserPage>;
  close(page: BrowserPage): Promise<void>;
  /** PNG of a part of the UI view; null when there is nothing to capture. */
  capture(rect: PageRect): Promise<Uint8Array | null>;
}

export interface ClientMessage {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

export interface ClientSessionDeps {
  readonly workspaceRef: WorkspaceRef;
  readonly channel: CdpChannel;
  readonly tracker: PageTracker;
  readonly actions: PageActions;
  /** Send a JSON message to the client. */
  readonly send: (message: Record<string, unknown>) => void;
  /** Called around every input the client dispatches, so it is not taken for the user's. */
  readonly onInput: () => void;
  /** Hang up on the client. */
  readonly hangUp: () => void;
  /** The Chromium version the browser reports. */
  readonly product: string;
  readonly logger: Logger;
  /** How often bringToFront looks at the tab (default {@link REVEAL_POLL_MS}). */
  readonly revealPollMs?: number;
}

/** The message a client gets when it drives a page that is not on screen. */
export const BACKGROUND_TAB_HINT =
  "CodeHydra: this browser tab is not on screen (its workspace is not shown, or another tab is in front), " +
  "so clicks, typing and screenshots cannot reach it. Call page.bringToFront() first.";

/** The browser context every page is in; not listed by Target.getBrowserContexts, like Chromium's default. */
const DEFAULT_CONTEXT_ID = "codehydra-default";

/** Raw input: fails outright on a page that is not on screen. */
const INPUT_METHODS = new Set([
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.dispatchTouchEvent",
  "Input.insertText",
  "Input.dispatchDragEvent",
]);

/** What Playwright and Puppeteer run while waiting for an element to act on. */
const DRIVING_METHODS = new Set([
  "Runtime.callFunctionOn",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getContentQuads",
  "DOM.getBoxModel",
]);

/** Commands that would change the whole window, not the page. */
const VIEWPORT_METHODS = new Set([
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setVisibleSize",
  "Browser.setWindowBounds",
]);

/** How long a page's on-screen state is trusted before it is looked up again. */
const LOCATION_TTL_MS = 250;
/** How often the background hint repeats for one page at most. */
const HINT_INTERVAL_MS = 5000;
/** How long bringToFront waits for the tab to show. */
const REVEAL_TIMEOUT_MS = 5000;
/** How often bringToFront looks; the frame must keep its rect across one look. */
const REVEAL_POLL_MS = 150;

function sameRect(a: PageRect, b: PageRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** A failure reported to the client as the command's error. */
class CommandError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** One of the client's sessions on a page (or on a frame inside it). */
interface OwnedSession {
  /** The page it belongs to. */
  readonly targetId: string;
  /** True for the page itself, false for a frame inside it the client attached to. */
  readonly root: boolean;
}

export class ClientSession {
  private readonly sessions = new Map<string, OwnedSession>();
  /** The client's root session of each page it is attached to. */
  private readonly pageSessions = new Map<string, string>();
  private readonly attaching = new Map<string, Promise<string>>();
  private autoAttach = false;
  private discover = false;
  private closed = false;
  private readonly locations = new Map<string, { at: number; location: Promise<PageLocation> }>();
  private readonly hinted = new Map<string, number>();
  private readonly unsubscribe: (() => void)[] = [];

  constructor(private readonly deps: ClientSessionDeps) {
    this.unsubscribe.push(
      deps.channel.onEvent((event) => this.onChannelEvent(event)),
      deps.tracker.subscribe({
        added: (page) => this.onPageAdded(page),
        removed: (page) => this.onPageRemoved(page),
        reset: () => this.hangUp(),
      })
    );
  }

  /** Handle one message from the client. */
  async handle(message: ClientMessage): Promise<void> {
    const { id, method, sessionId } = message;
    const params = message.params ?? {};
    try {
      const result =
        sessionId === undefined
          ? await this.browserCommand(method, params)
          : await this.sessionCommand(method, params, sessionId);
      this.reply({ id, result: result ?? {}, ...(sessionId !== undefined && { sessionId }) });
    } catch (error) {
      this.reply({
        id,
        error: { code: -32000, message: getErrorMessage(error) },
        ...(sessionId !== undefined && { sessionId }),
      });
    }
  }

  /** The client went away: drop its sessions. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.unsubscribe) off();
    for (const sessionId of this.pageSessions.values()) {
      this.deps.channel.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
    this.pageSessions.clear();
    this.sessions.clear();
  }

  // ---------------------------------------------------------------------------
  // Browser-level commands
  // ---------------------------------------------------------------------------

  private async browserCommand(
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    switch (method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: this.deps.product,
          revision: "",
          userAgent: "",
          jsVersion: "",
        };
      case "Browser.close":
        // Disconnects this client; CodeHydra's browser stays.
        setTimeout(() => this.hangUp(), 0);
        return {};
      case "Browser.setDownloadBehavior":
        // Downloads ask where to save them, as they do for the user.
        return {};
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      // Like Chromium, both report the pages there are now before they answer:
      // Playwright counts the pages it has once setAutoAttach returns.
      case "Target.setDiscoverTargets": {
        const discover = params.discover === true;
        if (discover && !this.discover) {
          for (const page of this.pages()) {
            this.event("Target.targetCreated", {
              targetInfo: this.info(page, this.pageSessions.has(page.targetId)),
            });
          }
        }
        this.discover = discover;
        return {};
      }
      case "Target.setAutoAttach": {
        if (params.autoAttach === true && params.flatten !== true) {
          throw new CommandError(
            "CodeHydra's browser supports flattened sessions only (flatten: true)."
          );
        }
        const was = this.autoAttach;
        this.autoAttach = params.autoAttach === true;
        if (this.autoAttach && !was) {
          await Promise.allSettled(this.pages().map((page) => this.attach(page)));
        }
        return {};
      }
      case "Target.getTargets":
        return {
          targetInfos: this.pages().map((page) =>
            this.info(page, this.pageSessions.has(page.targetId))
          ),
        };
      case "Target.getTargetInfo": {
        const page =
          typeof params.targetId === "string" ? this.ownPage(params.targetId) : undefined;
        if (page) return { targetInfo: this.info(page, this.pageSessions.has(page.targetId)) };
        if (params.targetId !== undefined) throw new CommandError("No such target.");
        return {
          targetInfo: {
            targetId: "browser",
            type: "browser",
            title: "",
            url: "",
            attached: true,
            canAccessOpener: false,
          },
        };
      }
      case "Target.attachToTarget": {
        if (params.flatten !== true) {
          throw new CommandError(
            "CodeHydra's browser supports flattened sessions only (flatten: true)."
          );
        }
        const page = this.requirePage(params.targetId);
        return { sessionId: await this.attach(page) };
      }
      case "Target.detachFromTarget": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        const owned = this.sessions.get(sessionId);
        if (!owned?.root) throw new CommandError("No such session.");
        await this.detach(owned.targetId, true);
        return {};
      }
      case "Target.activateTarget":
        await this.bringToFront(this.requirePage(params.targetId));
        return {};
      case "Target.createTarget": {
        if (params.newWindow === true || typeof params.browserContextId === "string") {
          throw new CommandError(
            "CodeHydra's browser has one context and no windows: open pages with newPage()."
          );
        }
        const url =
          typeof params.url === "string" && params.url !== "" ? params.url : "about:blank";
        const page = await this.deps.actions.open(url);
        return { targetId: page.targetId };
      }
      case "Target.closeTarget":
        await this.deps.actions.close(this.requirePage(params.targetId));
        return { success: true };
      case "Target.createBrowserContext":
      case "Target.disposeBrowserContext":
        throw new CommandError("CodeHydra's browser has only its default context.");
      default:
        throw new CommandError(`${method} is not supported by CodeHydra's browser.`);
    }
  }

  // ---------------------------------------------------------------------------
  // Page-session commands
  // ---------------------------------------------------------------------------

  private async sessionCommand(
    method: string,
    params: Record<string, unknown>,
    sessionId: string
  ): Promise<unknown> {
    const owned = this.sessions.get(sessionId);
    if (!owned) throw new CommandError("No such session.");
    const page = this.deps.tracker.page(owned.targetId);
    if (!page) throw new CommandError("The page is gone.");

    if (owned.root) {
      switch (method) {
        case "Page.captureScreenshot":
          return this.screenshot(page, params);
        case "Page.bringToFront":
          await this.bringToFront(page);
          return {};
        case "Page.close":
          await this.deps.actions.close(page);
          return {};
        case "Page.reload":
          // The page reloads itself, so `ignoreCache` has no effect.
          await this.deps.channel.send(
            "Runtime.evaluate",
            { expression: "location.reload()" },
            sessionId
          );
          return {};
        case "Emulation.clearDeviceMetricsOverride":
          return {};
      }
    }
    if (VIEWPORT_METHODS.has(method)) {
      throw new CommandError(
        "A CodeHydra browser tab's viewport is the tab's size: it cannot be changed or emulated."
      );
    }
    if (method.startsWith("Browser.")) {
      throw new CommandError(`${method} is not supported on a page of CodeHydra's browser.`);
    }
    if (INPUT_METHODS.has(method) && !(await this.location(page)).shown) {
      throw new CommandError(BACKGROUND_TAB_HINT);
    }
    if (DRIVING_METHODS.has(method)) void this.hintIfHidden(page, sessionId);

    // A page can not load file: (or a blank page of its own) in a webview: go
    // where the tab itself would (shared/browser.ts, toFrameUrl).
    const forwarded =
      URL_COMMANDS.has(method) && typeof params.url === "string"
        ? { ...params, url: toFrameUrl(params.url) }
        : params;
    const isInput = INPUT_METHODS.has(method);
    if (isInput) this.deps.onInput();
    const result = clientUrls(method, await this.deps.channel.send(method, forwarded, sessionId));
    if (isInput) this.deps.onInput();
    if (method === "Page.getFrameTree" && owned.root) return rootFrameTree(result);
    return result;
  }

  private async screenshot(page: BrowserPage, params: Record<string, unknown>): Promise<unknown> {
    const location = await this.location(page, true);
    if (!location.shown) throw new CommandError(BACKGROUND_TAB_HINT);
    const frame = location.rect;
    let rect: PageRect = frame;
    const clip = params.clip;
    if (isRecord(clip)) {
      const x = Number(clip.x) || 0;
      const y = Number(clip.y) || 0;
      const width = Number(clip.width) || 0;
      const height = Number(clip.height) || 0;
      if (x < -1 || y < -1 || x + width > frame.width + 1 || y + height > frame.height + 1) {
        throw new CommandError(
          "CodeHydra's browser captures what the tab shows: full-page screenshots and clips beyond it are not supported."
        );
      }
      rect = { x: frame.x + x, y: frame.y + y, width, height };
    }
    if (params.format !== undefined && params.format !== "png") {
      throw new CommandError("CodeHydra's browser takes PNG screenshots only.");
    }
    const png = await this.deps.actions.capture(rect);
    if (png === null) throw new CommandError("The tab could not be captured.");
    return { data: Buffer.from(png).toString("base64") };
  }

  /**
   * Reveal the tab, then wait until it shows and its frame has stopped
   * changing size: a workspace coming back lays its editor out over a few
   * frames, and the page only gets its real size at the end.
   */
  private async bringToFront(page: BrowserPage): Promise<void> {
    await this.deps.actions.reveal(page);
    const deadline = Date.now() + REVEAL_TIMEOUT_MS;
    let previous: PageRect | null = null;
    for (;;) {
      const location = await this.location(page, true);
      if (location.shown) {
        if (previous !== null && sameRect(previous, location.rect)) return;
        previous = location.rect;
      } else {
        previous = null;
      }
      if (Date.now() > deadline) throw new CommandError("The tab did not come to the front.");
      await new Promise((resolve) => setTimeout(resolve, this.deps.revealPollMs ?? REVEAL_POLL_MS));
    }
  }

  private location(page: BrowserPage, fresh = false): Promise<PageLocation> {
    const cached = this.locations.get(page.targetId);
    if (!fresh && cached && Date.now() - cached.at < LOCATION_TTL_MS) return cached.location;
    const location = this.deps.tracker.locate(page.targetId);
    this.locations.set(page.targetId, { at: Date.now(), location });
    return location;
  }

  private async hintIfHidden(page: BrowserPage, sessionId: string): Promise<void> {
    const last = this.hinted.get(page.targetId) ?? 0;
    if (Date.now() - last < HINT_INTERVAL_MS) return;
    if ((await this.location(page)).shown) return;
    this.hinted.set(page.targetId, Date.now());
    this.event(
      "Log.entryAdded",
      {
        entry: {
          source: "other",
          level: "warning",
          text: BACKGROUND_TAB_HINT,
          timestamp: Date.now(),
        },
      },
      sessionId
    );
  }

  // ---------------------------------------------------------------------------
  // Pages and sessions
  // ---------------------------------------------------------------------------

  private pages(): BrowserPage[] {
    return this.deps.tracker.pagesOf(this.deps.workspaceRef);
  }

  private ownPage(targetId: string): BrowserPage | undefined {
    const page = this.deps.tracker.page(targetId);
    return page?.workspaceRef === this.deps.workspaceRef ? page : undefined;
  }

  private requirePage(targetId: unknown): BrowserPage {
    const page = typeof targetId === "string" ? this.ownPage(targetId) : undefined;
    if (!page) throw new CommandError("No such target.");
    return page;
  }

  private info(page: BrowserPage, attached: boolean): Record<string, unknown> {
    return {
      targetId: page.targetId,
      type: "page",
      title: page.title,
      url: page.url,
      attached,
      canAccessOpener: false,
      // The one (default) context; Playwright requires a context id.
      browserContextId: DEFAULT_CONTEXT_ID,
    };
  }

  /** The client's own session on a page, created once. */
  attach(page: BrowserPage): Promise<string> {
    const existing = this.pageSessions.get(page.targetId);
    if (existing !== undefined) return Promise.resolve(existing);
    let attaching = this.attaching.get(page.targetId);
    if (!attaching) {
      attaching = this.createSession(page).finally(() => this.attaching.delete(page.targetId));
      this.attaching.set(page.targetId, attaching);
    }
    return attaching;
  }

  private async createSession(page: BrowserPage): Promise<string> {
    const result = await this.deps.channel.send("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    });
    const sessionId =
      isRecord(result) && typeof result.sessionId === "string" ? result.sessionId : "";
    if (sessionId === "") throw new CommandError("Could not attach to the page.");
    if (this.closed || !this.deps.tracker.page(page.targetId)) {
      this.deps.channel.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      throw new CommandError("The page is gone.");
    }
    this.pageSessions.set(page.targetId, sessionId);
    this.sessions.set(sessionId, { targetId: page.targetId, root: true });
    this.event("Target.attachedToTarget", {
      sessionId,
      targetInfo: this.info(page, true),
      waitingForDebugger: false,
    });
    return sessionId;
  }

  private async detach(targetId: string, release: boolean): Promise<void> {
    const sessionId = this.pageSessions.get(targetId);
    if (sessionId === undefined) return;
    this.pageSessions.delete(targetId);
    for (const [owned, info] of [...this.sessions]) {
      if (info.targetId === targetId) this.sessions.delete(owned);
    }
    this.event("Target.detachedFromTarget", { sessionId, targetId });
    if (release)
      await this.deps.channel.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }

  private onPageAdded(page: BrowserPage): void {
    if (page.workspaceRef !== this.deps.workspaceRef || this.closed) return;
    if (this.discover) this.event("Target.targetCreated", { targetInfo: this.info(page, false) });
    if (this.autoAttach) {
      this.attach(page).catch((error: unknown) => {
        this.deps.logger.debug("Could not attach a client to a new page", {
          error: getErrorMessage(error),
        });
      });
    }
  }

  private onPageRemoved(page: BrowserPage): void {
    if (page.workspaceRef !== this.deps.workspaceRef || this.closed) return;
    this.locations.delete(page.targetId);
    void this.detach(page.targetId, false);
    if (this.discover) this.event("Target.targetDestroyed", { targetId: page.targetId });
  }

  /** Events on the client's sessions go to it, rewritten where the page poses as top-level. */
  private onChannelEvent(event: CdpEvent): void {
    const { method, sessionId } = event;
    if (sessionId === undefined || this.closed) return;
    const owned = this.sessions.get(sessionId);
    if (!owned) return;
    const params = clientUrls(method, event.params) as Readonly<Record<string, unknown>>;

    if (method === "Target.attachedToTarget" && typeof params.sessionId === "string") {
      this.sessions.set(params.sessionId, { targetId: owned.targetId, root: false });
    } else if (method === "Target.detachedFromTarget" && typeof params.sessionId === "string") {
      this.sessions.delete(params.sessionId);
    }

    if (owned.root) {
      const rootFrame = owned.targetId;
      if (
        (method === "Page.frameAttached" || method === "Page.frameDetached") &&
        params.frameId === rootFrame
      ) {
        return;
      }
      if (
        method === "Page.frameNavigated" &&
        isRecord(params.frame) &&
        params.frame.id === rootFrame
      ) {
        this.event(method, { ...params, frame: withoutParent(params.frame) }, sessionId);
        return;
      }
    }
    this.event(method, params, sessionId);
  }

  private event(
    method: string,
    params: Readonly<Record<string, unknown>>,
    sessionId?: string
  ): void {
    if (this.closed) return;
    this.deps.send({ method, params, ...(sessionId !== undefined && { sessionId }) });
  }

  private reply(message: Record<string, unknown>): void {
    if (this.closed) return;
    this.deps.send(message);
  }

  private hangUp(): void {
    this.close();
    this.deps.hangUp();
  }
}

/** Commands whose `url` the client gives as it reads it (`file:///…`, `about:blank`). */
const URL_COMMANDS = new Set(["Page.navigate", "Fetch.continueRequest"]);

/** Domains whose URLs the client gets as a user reads them. */
const URL_DOMAINS = ["Page.", "Network.", "Fetch.", "Target."];

const LOCAL_FILE_ORIGIN = `https://${LOCAL_FILE_HOST}/`;
const BLANK_PAGE_URL = `https://${BLANK_PAGE_HOST}/`;

/**
 * A result or event with every rewritten URL (shared/browser.ts, toFrameUrl)
 * turned back into the one the client asked for: a local file's `file:///…`,
 * and (for frames) `about:blank`. The page itself still sees the rewritten
 * one in `location.href`.
 */
function clientUrls(method: string, value: unknown): unknown {
  if (!URL_DOMAINS.some((domain) => method.startsWith(domain))) return value;
  const blank = method.startsWith("Page.") || method.startsWith("Target.");
  const map = (item: unknown): unknown => {
    if (typeof item === "string") {
      if (item.startsWith(LOCAL_FILE_ORIGIN)) return fromFrameUrl(item);
      return blank && item === BLANK_PAGE_URL ? "about:blank" : item;
    }
    if (Array.isArray(item)) return item.map(map);
    if (isRecord(item)) {
      return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, map(inner)]));
    }
    return item;
  };
  return map(value);
}

/** A page's frame tree with its root frame made top-level. */
function rootFrameTree(result: unknown): unknown {
  if (!isRecord(result) || !isRecord(result.frameTree) || !isRecord(result.frameTree.frame)) {
    return result;
  }
  return {
    ...result,
    frameTree: { ...result.frameTree, frame: withoutParent(result.frameTree.frame) },
  };
}

/** A CDP frame as a top-level frame: without its `parentId`. */
function withoutParent(frame: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...frame };
  delete copy.parentId;
  return copy;
}
