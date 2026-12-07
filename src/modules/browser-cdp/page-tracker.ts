/**
 * Which of the UI view's frames are CodeHydra browser pages, and where they are.
 *
 * Every workspace is an iframe of the UI view, a browser tab's webview an
 * iframe of its workspace, and the tab's page an iframe of that webview. Each
 * of them is cross-site to its parent, so Chromium gives each its own process
 * and its own CDP target. The tracker auto-attaches to all of them on the UI
 * view's shared CDP channel (recursively, flattened sessions) and classifies
 * every iframe target by its frame owner element in the parent:
 *
 * - a top-level frame owned by `<iframe data-key="<workspace ref>">` is a
 *   workspace (`WorkspaceFrames.svelte`);
 * - a frame owned by `<iframe data-codehydra-tab="<tab>">` is a browser page
 *   (the browser extension's webview), of the workspace above it.
 *
 * The tracker's own sessions are for discovery and geometry only; CDP clients
 * get sessions of their own (`client-session.ts`).
 */

import type { CdpChannel, CdpEvent } from "../../boundaries/shell/view";
import type { Logger } from "../../boundaries/platform/logging";
import type { WorkspaceRef } from "../../intents/contract";
import { asWorkspaceRef } from "../../utils/ref";
import { BROWSER_TAB_ATTRIBUTE, fromFrameUrl } from "../../shared/browser";
import { getErrorMessage } from "../../shared/error-utils";

/** The attribute of a workspace's iframe naming its workspace (`WorkspaceFrames.svelte`). */
export const WORKSPACE_FRAME_ATTRIBUTE = "data-key";

/** A browser page: a tab's page iframe, with its own CDP target. */
export interface BrowserPage {
  readonly targetId: string;
  readonly workspaceRef: WorkspaceRef;
  readonly tab: string;
  /** What the page shows, as a user reads it (`file:///…`, not the rewritten URL). */
  readonly url: string;
  readonly title: string;
}

/** Where a page is on screen, in the UI view's CSS pixels. */
export interface PageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Whether a page is on screen right now: its workspace shown, its tab in front. */
export type PageLocation =
  { readonly shown: true; readonly rect: PageRect } | { readonly shown: false };

export interface PageTrackerListener {
  added?(page: BrowserPage): void;
  removed?(page: BrowserPage): void;
  /** The channel detached: every page is gone, and every session with it. */
  reset?(): void;
}

interface TrackedTarget {
  readonly targetId: string;
  readonly type: string;
  /** The tracker's session of the parent target; undefined for a child of the UI page. */
  readonly parent: string | undefined;
  url: string;
  title: string;
  /** For a workspace frame: its workspace. */
  workspaceRef?: WorkspaceRef;
  /** Settles once the target is classified. */
  classified?: Promise<void>;
}

/** Runs on a frame owner element; answers its content box and whether it shows. */
const GEOMETRY_FUNCTION = `function () {
  var r = this.getBoundingClientRect();
  var s = getComputedStyle(this);
  var pl = parseFloat(s.paddingLeft) || 0, pr = parseFloat(s.paddingRight) || 0;
  var pt = parseFloat(s.paddingTop) || 0, pb = parseFloat(s.paddingBottom) || 0;
  var x = r.left + this.clientLeft + pl;
  var y = r.top + this.clientTop + pt;
  var width = this.clientWidth - pl - pr;
  var height = this.clientHeight - pt - pb;
  var visible = typeof this.checkVisibility !== "function" ||
    this.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  var shown = visible && width > 0 && height > 0 &&
    x < innerWidth && y < innerHeight && x + width > 0 && y + height > 0;
  return { shown: shown, x: x, y: y, width: width, height: height };
}`;

interface OwnerGeometry {
  readonly shown: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export class PageTracker {
  /** Tracked targets by the tracker's session. */
  private readonly targets = new Map<string, TrackedTarget>();
  /** The tracker's session of each tracked target. */
  private readonly sessionOfTarget = new Map<string, string>();
  private readonly pages = new Map<string, BrowserPage>();
  private readonly listeners = new Set<PageTrackerListener>();
  /** Classifications under way, so {@link settle} can wait for them. */
  private readonly pending = new Set<Promise<void>>();
  private started: Promise<void> | null = null;

  constructor(
    private readonly channel: CdpChannel,
    private readonly logger: Logger
  ) {}

  /** Start tracking (once); resolves when the frames there are now have been classified. */
  start(): Promise<void> {
    if (this.started) return this.started.then(() => this.settle());
    this.channel.onEvent((event) => this.onEvent(event));
    this.channel.onDetach(() => this.reset());
    this.channel.onAttach(() => {
      this.started = this.attach();
    });
    this.started = this.attach();
    return this.started.then(() => this.settle());
  }

  subscribe(listener: PageTrackerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  pagesOf(workspaceRef: WorkspaceRef): BrowserPage[] {
    return [...this.pages.values()].filter((page) => page.workspaceRef === workspaceRef);
  }

  page(targetId: string): BrowserPage | undefined {
    return this.pages.get(targetId);
  }

  /** Wait until no classification is under way (bounded: a stuck one gives up after 2 s). */
  async settle(): Promise<void> {
    const deadline = Date.now() + 2000;
    while (this.pending.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise((resolve) => setTimeout(resolve, deadline - Date.now())),
      ]);
    }
  }

  /** Where a page is, and whether it is on screen: its frame and every frame above it shown. */
  async locate(targetId: string): Promise<PageLocation> {
    let session = this.sessionOfTarget.get(targetId);
    if (session === undefined || !this.pages.has(targetId)) return { shown: false };
    let width = 0;
    let height = 0;
    let x = 0;
    let y = 0;
    let first = true;
    // From the page up: each frame's owner element, in its parent's document.
    for (;;) {
      const target = this.targets.get(session);
      if (!target) return { shown: false };
      const geometry = await this.ownerGeometry(target.targetId, target.parent);
      if (!geometry?.shown) return { shown: false };
      if (first) {
        width = geometry.width;
        height = geometry.height;
        first = false;
      }
      x += geometry.x;
      y += geometry.y;
      if (target.parent === undefined) break;
      session = target.parent;
    }
    return { shown: true, rect: { x, y, width, height } };
  }

  private async attach(): Promise<void> {
    try {
      await this.channel.send("Target.setDiscoverTargets", { discover: true });
      await this.autoAttach(undefined);
    } catch (error) {
      this.logger.warn("Could not start tracking browser pages", {
        error: getErrorMessage(error),
      });
    }
  }

  private autoAttach(session: string | undefined): Promise<unknown> {
    return this.channel.send(
      "Target.setAutoAttach",
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      session
    );
  }

  private reset(): void {
    const gone = [...this.pages.values()];
    this.targets.clear();
    this.sessionOfTarget.clear();
    this.pages.clear();
    for (const page of gone) this.emit("removed", page);
    for (const listener of [...this.listeners]) listener.reset?.();
  }

  private onEvent({ method, params, sessionId }: CdpEvent): void {
    switch (method) {
      case "Target.attachedToTarget":
        this.onAttached(params, sessionId);
        return;
      case "Target.detachedFromTarget":
        this.onDetached(str(params.sessionId));
        return;
      case "Target.targetInfoChanged":
        if (sessionId === undefined) this.onInfoChanged(params.targetInfo);
        return;
    }
  }

  private onAttached(params: Readonly<Record<string, unknown>>, parent: string | undefined): void {
    const session = str(params.sessionId);
    const info = params.targetInfo;
    if (session === "" || !isRecord(info)) return;
    const targetId = str(info.targetId);
    // Only children of the UI page or of a tracked target are ours: a CDP
    // client's own sessions (and what they auto-attach) are not.
    if (parent !== undefined && !this.targets.has(parent)) return;
    if (this.sessionOfTarget.has(targetId)) return;

    const target: TrackedTarget = {
      targetId,
      type: str(info.type),
      parent,
      url: str(info.url),
      title: str(info.title),
    };
    this.targets.set(session, target);
    this.sessionOfTarget.set(targetId, session);
    if (target.type !== "iframe" && target.type !== "page") return;

    this.autoAttach(session).catch(() => {
      // Gone already; its detach follows.
    });
    if (target.type === "iframe") {
      target.classified = this.classify(session, target);
      this.track(target.classified);
    }
  }

  private onDetached(session: string): void {
    const target = this.targets.get(session);
    if (!target) return;
    // Children go with their parent; Chromium reports only the parent at times.
    for (const [child, tracked] of [...this.targets]) {
      if (tracked.parent === session) this.onDetached(child);
    }
    this.targets.delete(session);
    if (this.sessionOfTarget.get(target.targetId) === session) {
      this.sessionOfTarget.delete(target.targetId);
    }
    const page = this.pages.get(target.targetId);
    if (page) {
      this.pages.delete(target.targetId);
      this.emit("removed", page);
    }
  }

  private onInfoChanged(info: unknown): void {
    if (!isRecord(info)) return;
    const targetId = str(info.targetId);
    const session = this.sessionOfTarget.get(targetId);
    const target = session === undefined ? undefined : this.targets.get(session);
    if (!target) return;
    target.url = str(info.url);
    target.title = str(info.title);
    const page = this.pages.get(targetId);
    if (page) {
      this.pages.set(targetId, { ...page, url: fromFrameUrl(target.url), title: target.title });
    }
  }

  private track(work: Promise<void>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  /** Read a frame's owner element in the parent; a workspace frame or a browser page. */
  private async classify(session: string, target: TrackedTarget): Promise<void> {
    let attributes: ReadonlyMap<string, string>;
    try {
      attributes = await this.ownerAttributes(target.targetId, target.parent);
    } catch {
      return; // Gone, or not a frame we can read: not ours either way.
    }
    if (this.targets.get(session) !== target) return;

    if (target.parent === undefined) {
      const ref = asWorkspaceRef(attributes.get(WORKSPACE_FRAME_ATTRIBUTE) ?? "");
      if (ref !== null) target.workspaceRef = ref;
      return;
    }
    const tab = attributes.get(BROWSER_TAB_ATTRIBUTE);
    if (tab === undefined || tab === "") return;
    const workspaceRef = await this.workspaceAbove(target);
    if (workspaceRef === undefined || this.targets.get(session) !== target) return;

    const page: BrowserPage = {
      targetId: target.targetId,
      workspaceRef,
      tab,
      url: fromFrameUrl(target.url),
      title: target.title,
    };
    this.pages.set(page.targetId, page);
    this.logger.debug("Browser page found", { workspace: workspaceRef, tab });
    this.emit("added", page);
  }

  /** The workspace of the top-level frame a target sits in, once that frame is classified. */
  private async workspaceAbove(target: TrackedTarget): Promise<WorkspaceRef | undefined> {
    let current: TrackedTarget | undefined = target;
    while (current?.parent !== undefined) current = this.targets.get(current.parent);
    if (!current) return undefined;
    await current.classified;
    return current.workspaceRef;
  }

  private async ownerAttributes(
    frameId: string,
    session: string | undefined
  ): Promise<ReadonlyMap<string, string>> {
    const owner = await this.channel.send("DOM.getFrameOwner", { frameId }, session);
    const backendNodeId = isRecord(owner) ? owner.backendNodeId : undefined;
    const described = await this.channel.send("DOM.describeNode", { backendNodeId }, session);
    const node = isRecord(described) ? described.node : undefined;
    const list = isRecord(node) && Array.isArray(node.attributes) ? node.attributes : [];
    const attributes = new Map<string, string>();
    for (let i = 0; i + 1 < list.length; i += 2) {
      attributes.set(str(list[i]), str(list[i + 1]));
    }
    return attributes;
  }

  private async ownerGeometry(
    frameId: string,
    session: string | undefined
  ): Promise<OwnerGeometry | null> {
    try {
      const owner = await this.channel.send("DOM.getFrameOwner", { frameId }, session);
      const backendNodeId = isRecord(owner) ? owner.backendNodeId : undefined;
      const resolved = await this.channel.send("DOM.resolveNode", { backendNodeId }, session);
      const object = isRecord(resolved) ? resolved.object : undefined;
      const objectId = isRecord(object) ? str(object.objectId) : "";
      if (objectId === "") return null;
      try {
        const called = await this.channel.send(
          "Runtime.callFunctionOn",
          { objectId, functionDeclaration: GEOMETRY_FUNCTION, returnByValue: true },
          session
        );
        const result = isRecord(called) ? called.result : undefined;
        const value = isRecord(result) ? result.value : undefined;
        if (!isRecord(value)) return null;
        return {
          shown: value.shown === true,
          x: Number(value.x) || 0,
          y: Number(value.y) || 0,
          width: Number(value.width) || 0,
          height: Number(value.height) || 0,
        };
      } finally {
        this.channel.send("Runtime.releaseObject", { objectId }, session).catch(() => {});
      }
    } catch {
      return null;
    }
  }

  private emit(kind: "added" | "removed", page: BrowserPage): void {
    for (const listener of [...this.listeners]) {
      try {
        listener[kind]?.(page);
      } catch (error) {
        this.logger.warn("Browser page listener failed", { error: getErrorMessage(error) });
      }
    }
  }
}
