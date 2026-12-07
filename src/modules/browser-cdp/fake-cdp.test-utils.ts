/**
 * A behavioral fake of the UI view's CDP channel: a tree of out-of-process
 * frames (workspace iframes, webviews, browser pages), each a target with
 * flattened sessions, an owner element with attributes and a geometry.
 *
 * It answers what the browser-cdp module asks — auto-attach, attach/detach,
 * frame owners and their attributes and geometry, the frame tree — and
 * records every other command, answering `{}` (or what a test set).
 */

import type { CdpChannel, CdpEvent } from "../../boundaries/shell/view";

export interface FakeFrameGeometry {
  shown: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FakeFrame {
  readonly targetId: string;
  /** The parent frame's target; null for a child of the UI page. */
  readonly parent: string | null;
  readonly attributes: Record<string, string>;
  url: string;
  title: string;
  geometry: FakeFrameGeometry;
}

export interface FakeCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string | undefined;
}

interface Session {
  readonly targetId: string;
  autoAttach: boolean;
}

export class FakeCdpBrowser implements CdpChannel {
  attached = true;
  readonly frames = new Map<string, FakeFrame>();
  readonly calls: FakeCall[] = [];
  /** Answers for commands the fake does not model, by method. */
  readonly answers = new Map<string, (call: FakeCall) => unknown>();
  private readonly sessions = new Map<string, Session>();
  private rootAutoAttach = false;
  private nextSession = 1;
  private readonly eventListeners = new Set<(event: CdpEvent) => void>();
  private readonly attachListeners = new Set<() => void>();
  private readonly detachListeners = new Set<() => void>();

  // ---------------------------------------------------------------------------
  // Building the tree
  // ---------------------------------------------------------------------------

  /** A workspace iframe of the UI page. */
  addWorkspace(targetId: string, workspaceRef: string, shown = true): FakeFrame {
    return this.addFrame({
      targetId,
      parent: null,
      attributes: { "data-key": workspaceRef },
      url: "http://127.0.0.1:9000/?workspace=x",
      geometry: { shown, x: 50, y: 10, width: 1000, height: 800 },
    });
  }

  /** A browser tab: its webview inside a workspace, and the page inside that. */
  addTab(
    workspaceTarget: string,
    tab: string,
    pageTarget: string,
    options: { url?: string; title?: string; shown?: boolean } = {}
  ): FakeFrame {
    const webview = `${pageTarget}-webview`;
    this.addFrame({
      targetId: webview,
      parent: workspaceTarget,
      attributes: { class: "webview" },
      url: "https://abc.vscode-cdn.net/index.html",
      geometry: { shown: options.shown ?? true, x: 100, y: 40, width: 800, height: 600 },
    });
    return this.addFrame({
      targetId: pageTarget,
      parent: webview,
      attributes: { name: "codehydra-browser", "data-codehydra-tab": tab },
      url: options.url ?? "http://localhost:3000/",
      title: options.title ?? "App",
      geometry: { shown: true, x: 0, y: 30, width: 800, height: 570 },
    });
  }

  addFrame(frame: {
    targetId: string;
    parent: string | null;
    attributes: Record<string, string>;
    url: string;
    title?: string;
    geometry: FakeFrameGeometry;
  }): FakeFrame {
    const added: FakeFrame = { title: "", ...frame };
    this.frames.set(added.targetId, added);
    if (added.parent === null) {
      if (this.rootAutoAttach) this.attachNew(added.targetId, undefined);
    } else {
      for (const [sessionId, session] of [...this.sessions]) {
        if (session.targetId === added.parent && session.autoAttach) {
          this.attachNew(added.targetId, sessionId);
        }
      }
    }
    return added;
  }

  /** Remove a frame and everything inside it, detaching their sessions. */
  removeFrame(targetId: string): void {
    for (const child of [...this.frames.values()]) {
      if (child.parent === targetId) this.removeFrame(child.targetId);
    }
    this.frames.delete(targetId);
    for (const [sessionId, session] of [...this.sessions]) {
      if (session.targetId !== targetId) continue;
      this.sessions.delete(sessionId);
      this.emit({
        method: "Target.detachedFromTarget",
        params: { sessionId, targetId },
        sessionId: this.parentSessionOf(sessionId),
      });
    }
  }

  /** An event on every session attached to a target. */
  emitOnTarget(targetId: string, method: string, params: Record<string, unknown>): void {
    for (const [sessionId, session] of this.sessions) {
      if (session.targetId === targetId) this.emit({ method, params, sessionId });
    }
  }

  /** The sessions attached to a target. */
  sessionsOf(targetId: string): string[] {
    return [...this.sessions].filter(([, s]) => s.targetId === targetId).map(([id]) => id);
  }

  /** DevTools took the debugger. */
  detach(): void {
    this.attached = false;
    this.sessions.clear();
    this.rootAutoAttach = false;
    for (const listener of [...this.detachListeners]) listener();
  }

  // ---------------------------------------------------------------------------
  // CdpChannel
  // ---------------------------------------------------------------------------

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<unknown> {
    const call: FakeCall = { method, params, sessionId };
    this.calls.push(call);
    if (!this.attached) throw new Error("not attached");
    if (sessionId !== undefined && !this.sessions.has(sessionId)) {
      throw new Error(`Session with given id not found: ${sessionId}`);
    }
    const own = sessionId === undefined ? null : (this.sessions.get(sessionId)?.targetId ?? null);

    switch (method) {
      case "Target.setDiscoverTargets":
        return {};
      case "Target.setAutoAttach": {
        if (sessionId === undefined) {
          this.rootAutoAttach = true;
        } else {
          this.sessions.get(sessionId)!.autoAttach = true;
        }
        for (const frame of [...this.frames.values()]) {
          if (frame.parent === own) this.attachNew(frame.targetId, sessionId);
        }
        return {};
      }
      case "Target.attachToTarget": {
        const targetId = String(params.targetId);
        if (!this.frames.has(targetId)) throw new Error("No target with given id found");
        return { sessionId: this.attachNew(targetId, undefined) };
      }
      case "Target.detachFromTarget": {
        const detached = String(params.sessionId);
        const session = this.sessions.get(detached);
        if (!session) throw new Error("No session with given id");
        this.sessions.delete(detached);
        this.emit({
          method: "Target.detachedFromTarget",
          params: { sessionId: detached, targetId: session.targetId },
          sessionId: undefined,
        });
        return {};
      }
      case "DOM.getFrameOwner": {
        const frame = this.frames.get(String(params.frameId));
        if (!frame || frame.parent !== own)
          throw new Error("Frame with the given id was not found.");
        return { backendNodeId: this.nodeId(frame.targetId) };
      }
      case "DOM.describeNode": {
        const frame = this.frameOfNode(params.backendNodeId);
        return {
          node: { nodeName: "IFRAME", attributes: Object.entries(frame.attributes).flat() },
        };
      }
      case "DOM.resolveNode": {
        const frame = this.frameOfNode(params.backendNodeId);
        return { object: { type: "object", objectId: `object:${frame.targetId}` } };
      }
      case "Runtime.callFunctionOn": {
        const objectId = String(params.objectId ?? "");
        if (objectId.startsWith("object:")) {
          const frame = this.frames.get(objectId.slice("object:".length));
          if (!frame) throw new Error("Could not find object with given id");
          return { result: { type: "object", value: { ...frame.geometry } } };
        }
        return this.answer(call);
      }
      case "Page.getFrameTree": {
        const frame = own === null ? undefined : this.frames.get(own);
        if (!frame) throw new Error("No frame");
        return {
          frameTree: {
            frame: {
              id: frame.targetId,
              parentId: frame.parent ?? "root-frame",
              loaderId: "loader",
              url: frame.url,
              securityOrigin: frame.url,
              mimeType: "text/html",
            },
          },
        };
      }
      default:
        return this.answer(call);
    }
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onAttach(listener: () => void): () => void {
    this.attachListeners.add(listener);
    return () => this.attachListeners.delete(listener);
  }

  onDetach(listener: () => void): () => void {
    this.detachListeners.add(listener);
    return () => this.detachListeners.delete(listener);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private answer(call: FakeCall): unknown {
    const answer = this.answers.get(call.method);
    return answer ? answer(call) : {};
  }

  private attachNew(targetId: string, parentSession: string | undefined): string {
    const sessionId = `session-${this.nextSession++}`;
    this.sessions.set(sessionId, { targetId, autoAttach: false });
    this.parents.set(sessionId, parentSession);
    const frame = this.frames.get(targetId)!;
    this.emit({
      method: "Target.attachedToTarget",
      params: {
        sessionId,
        targetInfo: {
          targetId,
          type: "iframe",
          title: frame.title,
          url: frame.url,
          attached: true,
        },
        waitingForDebugger: false,
      },
      sessionId: parentSession,
    });
    return sessionId;
  }

  private readonly parents = new Map<string, string | undefined>();

  private parentSessionOf(sessionId: string): string | undefined {
    return this.parents.get(sessionId);
  }

  private readonly nodes: string[] = [];

  private nodeId(targetId: string): number {
    let index = this.nodes.indexOf(targetId);
    if (index === -1) index = this.nodes.push(targetId) - 1;
    return index + 1;
  }

  private frameOfNode(backendNodeId: unknown): FakeFrame {
    const targetId = this.nodes[Number(backendNodeId) - 1];
    const frame = targetId === undefined ? undefined : this.frames.get(targetId);
    if (!frame) throw new Error("No node with given id found");
    return frame;
  }

  private emit(event: CdpEvent): void {
    for (const listener of [...this.eventListeners]) listener(event);
  }
}
