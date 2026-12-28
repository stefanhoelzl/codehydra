/**
 * ViewBoundary - Abstraction over Electron's WebContentsView.
 *
 * Provides an injectable interface for view management, enabling:
 * - Unit testing with behavioral mocks
 * - Boundary testing against real WebContentsView
 * - Handle-based access pattern (no direct Electron types exposed)
 */

import { getErrorMessage } from "../../shared/error-utils";
import type { Unsubscribe } from "../../shared/types";
import type { ViewHandle, Rectangle, WindowHandle } from "./types";
import { createViewHandle } from "./types";
import { guardedUnsubscribe } from "./subscription";
import { ShellError } from "../../shared/errors/shell-errors";
import type { Logger } from "../platform/logging";
import type { WindowBoundary } from "./window";

// ============================================================================
// Types
// ============================================================================

/**
 * Details about a window.open() request.
 */
export interface WindowOpenDetails {
  readonly url: string;
  readonly frameName: string;
  readonly disposition:
    "default" | "foreground-tab" | "background-tab" | "new-window" | "save-to-disk" | "other";
}

/**
 * Action to take for window.open() requests.
 */
export type WindowOpenAction = { action: "allow" } | { action: "deny" };

/**
 * Handler for window.open() requests.
 */
export type WindowOpenHandler = (details: WindowOpenDetails) => WindowOpenAction;

/**
 * Details about a render-process-gone event.
 */
export interface RenderProcessGoneDetails {
  /** Reason as reported by Electron (e.g. "crashed", "killed", "oom"). */
  readonly reason: string;
  /** Process exit code, if known. */
  readonly exitCode: number;
}

/**
 * A committed navigation of one of a view's top-level child frames — an iframe
 * directly in the view's page, not one nested inside such an iframe.
 */
export interface ChildFrameNavigation {
  /** The URL the frame navigated to. */
  readonly url: string;
  /** HTTP status of the response; 0 for navigations without one. */
  readonly httpResponseCode: number;
}

/**
 * A top-level child frame whose load failed — the counterpart of
 * {@link ChildFrameNavigation} for a navigation that never committed.
 */
export interface ChildFrameLoadFailure {
  /** The URL the frame tried to load. */
  readonly url: string;
  /** Chromium net error code (negative; -3 is ERR_ABORTED). */
  readonly errorCode: number;
  /** Chromium's description of the error, for display only. */
  readonly errorDescription: string;
}

/**
 * A child frame, at any depth, about to navigate or being redirected — before
 * anything commits, so the navigation can still be cancelled.
 */
export interface ChildFrameWillNavigate {
  /** The URL the frame is about to load (the redirect target for a redirect). */
  readonly url: string;
  /** The navigating frame's name (its iframe's `name`); `""` when unreadable. */
  readonly frameName: string;
}

/**
 * Details about an uncaught JavaScript exception in a view's page.
 */
export interface UncaughtExceptionDetails {
  /** Human-readable message (e.g. "Error: boom"). */
  readonly message: string;
  /** Stack trace in V8 `error.stack` format; empty string when unavailable. */
  readonly stack: string;
  /** True when the exception came from an unhandled promise rejection. */
  readonly isPromiseRejection: boolean;
}

/**
 * Keyboard input descriptor (no Electron types).
 */
/** One Chrome DevTools Protocol event from a view's debugger. */
export interface CdpEvent {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  /** The flattened session it came on; undefined for the view's own page. */
  readonly sessionId: string | undefined;
}

/**
 * A view's Chrome DevTools Protocol connection (`webContents.debugger`),
 * shared by everyone who needs it: a webContents takes one debugger client.
 *
 * DevTools opened on the view takes the connection over: the channel reports
 * a detach, and an attach again once DevTools closes. Sessions opened before a
 * detach are gone after it.
 */
export interface CdpChannel {
  /** Whether the debugger is attached right now. */
  readonly attached: boolean;
  /**
   * Send a command, on a flattened session when `sessionId` is given. Rejects
   * when the command fails or the debugger is not attached.
   */
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  onEvent(listener: (event: CdpEvent) => void): Unsubscribe;
  /** The debugger attached again (DevTools closed). */
  onAttach(listener: () => void): Unsubscribe;
  /** The debugger detached (DevTools opened, or the view went away). */
  onDetach(listener: () => void): Unsubscribe;
}

export interface KeyboardInput {
  readonly type: "keyDown" | "keyUp";
  readonly key: string;
  readonly isAutoRepeat: boolean;
  readonly control: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
}

// ============================================================================
// Interface
// ============================================================================

/**
 * Abstraction over Electron's WebContentsView.
 *
 * Uses opaque ViewHandle references instead of exposing WebContentsView directly.
 * This allows testing without Electron dependencies and ensures all view
 * access goes through this abstraction.
 */
export interface ViewBoundary {
  // Lifecycle
  /**
   * Adopt a window's own webContents as a view handle, so the UI's webContents
   * concerns (load, IPC, keyboard, devtools, capture, exceptions) route through
   * this abstraction without owning a child WebContentsView. The window's page
   * auto-fills the window, so there is nothing to size or attach.
   *
   * The returned handle does not own the webContents: destroy() unregisters it
   * but does not close it (the window owns its lifecycle).
   *
   * @param windowHandle - Handle to the BrowserWindow whose webContents to adopt
   * @returns Handle addressing the window's webContents
   */
  adoptWindowWebContents(windowHandle: WindowHandle): ViewHandle;

  /**
   * Destroy a view.
   *
   * @param handle - Handle to the view
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  destroy(handle: ViewHandle): void;

  /**
   * Destroy all views.
   */
  destroyAll(): void;

  // Navigation
  /**
   * Load a URL in the view.
   *
   * @param handle - Handle to the view
   * @param url - URL to load
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  loadURL(handle: ViewHandle, url: string): Promise<void>;

  // Focus
  /**
   * Focus the view.
   *
   * @param handle - Handle to the view
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  focus(handle: ViewHandle): void;

  // Events
  /**
   * Set a handler for window.open() requests.
   *
   * @param handle - Handle to the view
   * @param handler - Handler function, or null to use default behavior
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  setWindowOpenHandler(handle: ViewHandle, handler: WindowOpenHandler | null): void;

  // Execution
  /**
   * Execute JavaScript in the view's renderer process.
   *
   * @param handle - Handle to the view
   * @param code - JavaScript code to execute
   * @returns Promise resolving with the result of the executed code
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  executeJavaScript(handle: ViewHandle, code: string): Promise<unknown>;

  /**
   * Capture a PNG screenshot of the view's current visual content.
   *
   * Best-effort: returns null if the view has no rendered content, is detached,
   * or capture fails for any reason. Does not throw.
   *
   * @param handle - Handle to the view
   * @param rect - Optional region (view-local CSS pixels) to clip the capture to
   * @returns PNG-encoded bytes, or null on failure / no content
   */
  capturePNG(handle: ViewHandle, rect?: Rectangle): Promise<Buffer | null>;

  // IPC
  /**
   * Send a message to the view's renderer process.
   *
   * @param handle - Handle to the view
   * @param channel - IPC channel name
   * @param args - Arguments to send
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  send(handle: ViewHandle, channel: string, ...args: unknown[]): void;

  /**
   * Subscribe to fire-and-forget IPC messages sent from the view's renderer
   * (via `ipcRenderer.send`), scoped to this view's webContents. The Electron
   * event is swallowed; the listener receives only the message arguments.
   *
   * @param handle - Handle to the view
   * @param channel - IPC channel name
   * @param listener - Called with the message arguments on each send
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onIpc(handle: ViewHandle, channel: string, listener: (...args: unknown[]) => void): Unsubscribe;

  // Events (continued)
  /**
   * Subscribe to before-input-event for keyboard interception.
   *
   * @param handle - Handle to the view
   * @param callback - Called with keyboard input and a preventDefault function
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onBeforeInputEvent(
    handle: ViewHandle,
    callback: (input: KeyboardInput, preventDefault: () => void) => void
  ): Unsubscribe;

  /**
   * Subscribe to mouse input anywhere in the view, its nested frames and
   * webviews included: moves, presses and releases. Scrolling is not reported
   * for nested frames. Input an agent dispatches over CDP is, like the user's.
   *
   * Called for every mouse move, so the callback must be cheap.
   *
   * @param handle - Handle to the view
   * @param callback - Called on each input
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onMouseInput(handle: ViewHandle, callback: () => void): Unsubscribe;

  /**
   * Subscribe to view destruction.
   *
   * @param handle - Handle to the view
   * @param callback - Called when the view is destroyed
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onDestroyed(handle: ViewHandle, callback: () => void): Unsubscribe;

  /**
   * Subscribe to render-process-gone events (renderer crash / killed / OOM).
   *
   * @param handle - Handle to the view
   * @param callback - Called with the reason and exit code
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onRenderProcessGone(
    handle: ViewHandle,
    callback: (details: RenderProcessGoneDetails) => void
  ): Unsubscribe;

  /**
   * Subscribe to uncaught JavaScript exceptions (and unhandled promise
   * rejections) thrown inside the view's page.
   *
   * Implemented via the Chrome DevTools Protocol (webContents.debugger +
   * Runtime.exceptionThrown), so it needs no code inside the page and fires
   * even for errors thrown before the page's own handlers could register.
   *
   * Known limitation: opening DevTools for the view takes over the CDP
   * session and detaches the debugger — exceptions thrown while DevTools is
   * open are not delivered. The subscription re-attaches when DevTools closes.
   *
   * @param handle - Handle to the view
   * @param callback - Called with exception details
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onUncaughtException(
    handle: ViewHandle,
    callback: (details: UncaughtExceptionDetails) => void
  ): Unsubscribe;

  /**
   * The view's shared CDP channel, attached on first use. Exception reporting
   * ({@link onUncaughtException}) runs on the same channel.
   *
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  cdp(handle: ViewHandle): CdpChannel;

  /**
   * Subscribe to renderer unresponsive events (event loop hang).
   *
   * @param handle - Handle to the view
   * @param callback - Called when the renderer stops responding
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onUnresponsive(handle: ViewHandle, callback: () => void): Unsubscribe;

  /**
   * Check if a view handle refers to a valid, non-destroyed view.
   *
   * @param handle - Handle to the view
   * @returns True if the view exists and is not destroyed
   */
  isAvailable(handle: ViewHandle): boolean;

  // DevTools
  /**
   * Open DevTools for a view.
   *
   * @param handle - Handle to the view
   * @param options - DevTools options
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  openDevTools(handle: ViewHandle, options?: { mode?: string }): void;

  /**
   * Close DevTools for a view.
   *
   * @param handle - Handle to the view
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  closeDevTools(handle: ViewHandle): void;

  /**
   * Check if DevTools are open for a view.
   *
   * @param handle - Handle to the view
   * @returns True if DevTools are open
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  isDevToolsOpened(handle: ViewHandle): boolean;

  /**
   * Install a script in every child frame (non-top) that finishes loading
   * inside this view. The script runs same-origin inside each child frame.
   *
   * Used to inject in-frame helpers that can't be installed from the host
   * document due to cross-origin restrictions (e.g., focus trackers that
   * need to observe and call focus on elements inside the iframe).
   *
   * The subscription is established immediately and applies to every future
   * frame load — call once during view setup.
   *
   * @param handle - Handle to the host view
   * @param script - JavaScript source to execute in each child frame
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  installChildFrameScript(handle: ViewHandle, script: string): void;

  /**
   * Subscribe to navigations a child frame (at any depth) is about to start,
   * renderer-initiated or by server redirect. Calling `preventDefault` cancels
   * the navigation; the frame stays on its current document.
   *
   * @param handle - Handle to the host view
   * @param callback - Called with the target URL and the frame's name
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onChildFrameWillNavigate(
    handle: ViewHandle,
    callback: (details: ChildFrameWillNavigate, preventDefault: () => void) => void
  ): Unsubscribe;

  /**
   * Subscribe to committed navigations of this view's top-level child frames.
   *
   * Frames nested deeper (a webview inside a workspace iframe) are skipped:
   * they come and go with the IDE's own UI and say nothing about the frame the
   * app mounted.
   *
   * @param handle - Handle to the host view
   * @param callback - Called with the navigated URL and response code
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onChildFrameNavigate(
    handle: ViewHandle,
    callback: (details: ChildFrameNavigation) => void
  ): Unsubscribe;

  /**
   * Subscribe to failed loads of this view's top-level child frames. Nested
   * frames are skipped, as in {@link onChildFrameNavigate}.
   *
   * @param handle - Handle to the host view
   * @param callback - Called with the URL and Chromium's error
   * @returns Unsubscribe function
   * @throws ShellError with code VIEW_NOT_FOUND if handle is invalid
   */
  onChildFrameLoadFailed(
    handle: ViewHandle,
    callback: (details: ChildFrameLoadFailure) => void
  ): Unsubscribe;

  /**
   * Ids of this view's top-level child frames whose renderer process is gone.
   *
   * When a child frame's process dies, Electron emits nothing — not
   * `render-process-gone` (primary frame only), not `child-process-gone`
   * (renderers excluded). The frame stays in the page's frame tree, showing a
   * blank "sad frame", and its main-process object reports itself destroyed.
   * This reads that state; callers poll it. The ids are stable for the frame's
   * lifetime (a reload keeps the id), so a caller can match one read to the
   * next.
   *
   * Never throws: a frame list caught mid-teardown reads as no dead frames,
   * and an unknown handle as none at all.
   *
   * @param handle - Handle to the host view
   */
  getDeadChildFrameIds(handle: ViewHandle): readonly number[];

  // Cleanup
  /**
   * Dispose of all resources.
   */
  dispose(): Promise<void>;
}

// ============================================================================
// Default Implementation
// ============================================================================

import { webFrameMain, type WebContents } from "electron";

interface ViewState {
  webContents: WebContents;
  label: string;
}

/** Minimal slice of CDP's Runtime.exceptionThrown payload. */
interface CdpExceptionDetails {
  readonly text?: string;
  readonly exception?: { readonly description?: string; readonly value?: unknown };
  readonly stackTrace?: {
    readonly callFrames?: readonly {
      readonly functionName: string;
      readonly url: string;
      readonly lineNumber: number;
      readonly columnNumber: number;
    }[];
  };
}

/**
 * Map a CDP exceptionDetails payload to UncaughtExceptionDetails.
 *
 * For thrown Error objects, `exception.description` is already in V8
 * `error.stack` format (message line + frames). For non-Error throws the
 * frames are synthesized from `stackTrace`.
 */
function toUncaughtExceptionDetails(
  cdp: CdpExceptionDetails | undefined
): UncaughtExceptionDetails {
  const text = cdp?.text ?? "Uncaught";
  // The one place CodeHydra reads an error's text (docs/PATTERNS.md, Error
  // Classification): ExceptionDetails has no field marking a rejection, and
  // `text` is V8's fixed "Uncaught" / "Uncaught (in promise)", never localized.
  const isPromiseRejection = text.includes("(in promise)");
  const description = cdp?.exception?.description ?? "";
  const firstLine = description.split("\n", 1)[0] ?? "";
  const thrownValue = cdp?.exception?.value;
  const message =
    firstLine !== ""
      ? firstLine
      : thrownValue !== undefined
        ? `${text} ${String(thrownValue)}`
        : text;
  const stack = description.includes("\n")
    ? description
    : (cdp?.stackTrace?.callFrames ?? [])
        .map(
          (f) =>
            `    at ${f.functionName || "<anonymous>"} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`
        )
        .join("\n");
  return { message, stack, isPromiseRejection };
}

/**
 * Default implementation of ViewBoundary using Electron's WebContentsView.
 */
export class DefaultViewBoundary implements ViewBoundary {
  private readonly views = new Map<string, ViewState>();
  private readonly exceptionCallbacks = new Map<
    string,
    Set<(details: UncaughtExceptionDetails) => void>
  >();
  private readonly channels = new Map<string, CdpChannel>();
  private nextId = 1;

  constructor(
    private readonly windowLayer: WindowBoundary,
    private readonly logger: Logger
  ) {}

  adoptWindowWebContents(windowHandle: WindowHandle): ViewHandle {
    const id = `view-${this.nextId++}`;
    const webContents = this.windowLayer.getWebContents(windowHandle);
    const label = "ui";

    this.views.set(id, {
      webContents,
      label,
    });

    webContents.on("blur", () => {
      this.logger.debug(`blur ${label}`);
    });
    webContents.on("focus", () => {
      this.logger.debug(`focus ${label}`);
    });

    // Never let a page frame veto the window close.
    //
    // Every workspace iframe shares this webContents, so any of them can cancel
    // an OS close request from a `beforeunload` handler — and Electron's default
    // answer to that veto is to silently drop the close: no dialog, no close, no
    // log line. The embedded VSCodium workbench vetoes routinely: its web
    // lifecycle service prevents unload whenever a modifier key is held down
    // (`window.confirmBeforeClose` defaults to "keyboardOnly" on web), which is
    // every Alt+F4 that beats its own Alt keyUp. The `close` event fires, the
    // window stays, and the user presses again until one attempt happens to race
    // the other way.
    //
    // preventDefault() means "ignore the veto and unload anyway", so the close
    // proceeds to `window-all-closed` → app:shutdown, which is what runs the
    // orderly teardown.
    webContents.on("will-prevent-unload", (event) => {
      this.logger.debug(`unload veto ignored ${label}`);
      event.preventDefault();
    });

    const handle = createViewHandle(id);
    this.logger.debug("Window webContents adopted as view", {
      id,
      windowId: windowHandle.id,
    });
    return handle;
  }

  destroy(handle: ViewHandle): void {
    // Validate the handle. An adopted window webContents is owned by the window
    // and closed with it, so destroy() only unregisters our tracking.
    this.getView(handle);

    this.views.delete(handle.id);
    this.exceptionCallbacks.delete(handle.id);
    this.channels.delete(handle.id);

    this.logger.debug("View destroyed", { id: handle.id });
  }

  destroyAll(): void {
    for (const [id] of this.views) {
      this.destroy(createViewHandle(id));
    }
  }

  async loadURL(handle: ViewHandle, url: string): Promise<void> {
    const state = this.getView(handle);
    try {
      await state.webContents.loadURL(url);
    } catch (error) {
      // Swallow the rejection so fire-and-forget callers don't raise an
      // unhandled rejection. Nothing retries: the sole caller loads the UI
      // page itself (UiViewManager.loadUI), and a UI that fails to come up
      // surfaces through the renderer crash guard, not here. Workspace
      // iframes never route through this — they navigate in the renderer.
      const message = getErrorMessage(error);
      this.logger.warn("Navigation failed", {
        id: handle.id,
        url,
        error: message,
      });
    }
  }

  async capturePNG(handle: ViewHandle, rect?: Rectangle): Promise<Buffer | null> {
    try {
      const state = this.getView(handle);
      const wc = state.webContents;
      if (!wc || wc.isDestroyed()) return null;
      const image = await (rect
        ? wc.capturePage({
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          })
        : wc.capturePage());
      if (image.isEmpty()) return null;
      return image.toPNG();
    } catch (error) {
      this.logger.debug("capturePNG failed", {
        id: handle.id,
        error: getErrorMessage(error),
      });
      return null;
    }
  }

  focus(handle: ViewHandle): void {
    const state = this.getView(handle);
    state.webContents.focus();
  }

  setWindowOpenHandler(handle: ViewHandle, handler: WindowOpenHandler | null): void {
    const state = this.getView(handle);

    if (handler === null) {
      state.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    } else {
      state.webContents.setWindowOpenHandler((details) => {
        return handler({
          url: details.url,
          frameName: details.frameName,
          disposition: details.disposition as WindowOpenDetails["disposition"],
        });
      });
    }
  }

  executeJavaScript(handle: ViewHandle, code: string): Promise<unknown> {
    const state = this.getView(handle);
    // userGesture=true so scripted cross-origin iframe focus
    // (iframe.contentWindow.focus()) isn't silently blocked by Chromium.
    return state.webContents.executeJavaScript(code, true);
  }

  send(handle: ViewHandle, channel: string, ...args: unknown[]): void {
    const state = this.getView(handle);
    const wc = state.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.send(channel, ...args);
    }
  }

  onIpc(handle: ViewHandle, channel: string, listener: (...args: unknown[]) => void): Unsubscribe {
    const state = this.getView(handle);
    const handler = (_event: Electron.IpcMainEvent, ...args: unknown[]): void => {
      listener(...args);
    };
    state.webContents.ipc.on(channel, handler);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.ipc.removeListener(channel, handler)
    );
  }

  onBeforeInputEvent(
    handle: ViewHandle,
    callback: (input: KeyboardInput, preventDefault: () => void) => void
  ): Unsubscribe {
    const state = this.getView(handle);
    const handler = (event: Electron.Event, electronInput: Electron.Input) => {
      const input: KeyboardInput = {
        type: electronInput.type as "keyDown" | "keyUp",
        key: electronInput.key,
        isAutoRepeat: electronInput.isAutoRepeat,
        control: electronInput.control,
        shift: electronInput.shift,
        alt: electronInput.alt,
        meta: electronInput.meta,
      };
      callback(input, () => event.preventDefault());
    };
    state.webContents.on("before-input-event", handler);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("before-input-event", handler)
    );
  }

  onMouseInput(handle: ViewHandle, callback: () => void): Unsubscribe {
    const state = this.getView(handle);
    const handler = (): void => callback();
    state.webContents.on("before-mouse-event", handler);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("before-mouse-event", handler)
    );
  }

  onDestroyed(handle: ViewHandle, callback: () => void): Unsubscribe {
    const state = this.getView(handle);
    state.webContents.on("destroyed", callback);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("destroyed", callback)
    );
  }

  onRenderProcessGone(
    handle: ViewHandle,
    callback: (details: RenderProcessGoneDetails) => void
  ): Unsubscribe {
    const state = this.getView(handle);
    const handler = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
      callback({ reason: details.reason, exitCode: details.exitCode });
    };
    state.webContents.on("render-process-gone", handler);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("render-process-gone", handler)
    );
  }

  onUncaughtException(
    handle: ViewHandle,
    callback: (details: UncaughtExceptionDetails) => void
  ): Unsubscribe {
    this.getView(handle);
    let callbacks = this.exceptionCallbacks.get(handle.id);
    if (!callbacks) {
      callbacks = new Set();
      this.exceptionCallbacks.set(handle.id, callbacks);
      this.wireExceptions(handle);
    }
    callbacks.add(callback);
    return () => {
      callbacks.delete(callback);
    };
  }

  /**
   * Enable the Runtime domain on the view's own page (again after every
   * attach) and fan its Runtime.exceptionThrown events out to the registered
   * callbacks. Events of other sessions on the channel (CodeHydra's browser
   * pages, see browser-cdp) are not the view's.
   */
  private wireExceptions(handle: ViewHandle): void {
    const id = handle.id;
    const channel = this.cdp(handle);
    const enable = (): void => {
      channel.send("Runtime.enable").catch((error: unknown) => {
        this.logger.warn("Failed to enable exception reporting", {
          id,
          error: getErrorMessage(error),
        });
      });
    };
    channel.onEvent(({ method, params, sessionId }) => {
      if (method !== "Runtime.exceptionThrown" || sessionId !== undefined) return;
      const cdp = (params as { exceptionDetails?: CdpExceptionDetails }).exceptionDetails;
      const details = toUncaughtExceptionDetails(cdp);
      for (const callback of this.exceptionCallbacks.get(id) ?? []) {
        callback(details);
      }
    });
    channel.onAttach(enable);
    if (channel.attached) enable();
  }

  cdp(handle: ViewHandle): CdpChannel {
    const state = this.getView(handle);
    const existing = this.channels.get(handle.id);
    if (existing) return existing;

    const wc = state.webContents;
    const eventListeners = new Set<(event: CdpEvent) => void>();
    const attachListeners = new Set<() => void>();
    const detachListeners = new Set<() => void>();
    const fire = (listeners: Set<() => void>, what: string): void => {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          this.logger.warn(`CDP ${what} listener failed`, {
            id: handle.id,
            error: getErrorMessage(error),
          });
        }
      }
    };

    const attach = (): boolean => {
      if (wc.isDestroyed()) return false;
      if (wc.debugger.isAttached()) return true;
      try {
        wc.debugger.attach("1.3");
        return true;
      } catch (error) {
        this.logger.warn("Failed to attach the CDP debugger", {
          id: handle.id,
          error: getErrorMessage(error),
        });
        return false;
      }
    };

    wc.debugger.on("message", (_event, method, params, sessionId) => {
      const event: CdpEvent = {
        method,
        params: (params ?? {}) as Record<string, unknown>,
        sessionId: sessionId === "" ? undefined : sessionId,
      };
      for (const listener of [...eventListeners]) {
        // A native emit: let nothing escape it (see installChildFrameScript).
        try {
          listener(event);
        } catch (error) {
          this.logger.warn("CDP event listener failed", {
            id: handle.id,
            method,
            error: getErrorMessage(error),
          });
        }
      }
    });
    wc.debugger.on("detach", () => fire(detachListeners, "detach"));
    // Opening DevTools for this view takes over the debugger and detaches it;
    // attach again once DevTools closes.
    wc.on("devtools-closed", () => {
      if (attach()) fire(attachListeners, "attach");
    });

    const channel: CdpChannel = {
      get attached() {
        return !wc.isDestroyed() && wc.debugger.isAttached();
      },
      send: async (method, params, sessionId) => {
        if (wc.isDestroyed() || !wc.debugger.isAttached()) {
          throw new ShellError("VIEW_DESTROYED", "The CDP debugger is not attached", handle.id);
        }
        return wc.debugger.sendCommand(method, params, sessionId);
      },
      onEvent: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onAttach: (listener) => {
        attachListeners.add(listener);
        return () => attachListeners.delete(listener);
      },
      onDetach: (listener) => {
        detachListeners.add(listener);
        return () => detachListeners.delete(listener);
      },
    };
    this.channels.set(handle.id, channel);
    attach();
    return channel;
  }

  onUnresponsive(handle: ViewHandle, callback: () => void): Unsubscribe {
    const state = this.getView(handle);
    state.webContents.on("unresponsive", callback);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("unresponsive", callback)
    );
  }

  isAvailable(handle: ViewHandle): boolean {
    const state = this.views.get(handle.id);
    if (!state) return false;
    const wc = state.webContents;
    return !!wc && !wc.isDestroyed();
  }

  openDevTools(handle: ViewHandle, options?: { mode?: string }): void {
    const state = this.getView(handle);
    state.webContents.openDevTools(options as Electron.OpenDevToolsOptions);
  }

  closeDevTools(handle: ViewHandle): void {
    const state = this.getView(handle);
    state.webContents.closeDevTools();
  }

  isDevToolsOpened(handle: ViewHandle): boolean {
    const state = this.getView(handle);
    return state.webContents.isDevToolsOpened();
  }

  async dispose(): Promise<void> {
    this.destroyAll();
  }

  installChildFrameScript(handle: ViewHandle, script: string): void {
    const state = this.getView(handle);
    const wc = state.webContents;
    wc.on("did-frame-finish-load", (_event, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame) return;
      // Look the frame up by id rather than scanning mainFrame.framesInSubtree:
      // that getter yields `undefined` outright (no throw) when *any* frame in
      // the subtree is mid-deletion, because Electron's vector->JS conversion
      // bails on the whole array. With many workspace iframes coming and going
      // under one webContents, a sibling teardown would take down an unrelated
      // frame's injection — and the app with it (see the catch below).
      try {
        const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
        if (!frame) return;
        frame.executeJavaScript(script).catch(() => {
          // Frame may be gone before the script runs ("Script not run")
        });
      } catch (error) {
        // Frame teardown races also surface as throws ("Render frame was
        // disposed before WebFrameMain could be accessed"). This handler runs
        // on a native emit with no caller to catch it, so anything escaping
        // here becomes an uncaughtException — which error-report-module turns
        // into exit(1). Injection is best-effort; a lost tracker is not fatal.
        this.logger.debug("Child frame script injection skipped", {
          id: handle.id,
          error: getErrorMessage(error),
        });
      }
    });
  }

  onChildFrameWillNavigate(
    handle: ViewHandle,
    callback: (details: ChildFrameWillNavigate, preventDefault: () => void) => void
  ): Unsubscribe {
    const state = this.getView(handle);
    // Both events carry the same params: the frame and the URL it will load.
    // A redirect is a server-side hop of a navigation already under way;
    // cancelling it cancels the whole navigation.
    const handler = (
      event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>
    ): void => {
      if (event.isMainFrame) return;
      // Same rules as the script injection: let nothing escape a native emit.
      let frameName = "";
      try {
        frameName = event.frame?.name ?? "";
      } catch {
        // A frame mid-teardown throws on access; it has no name worth reading.
      }
      try {
        callback({ url: event.url, frameName }, () => event.preventDefault());
      } catch (error) {
        this.logger.debug("Child frame will-navigate skipped", {
          id: handle.id,
          error: getErrorMessage(error),
        });
      }
    };
    state.webContents.on("will-frame-navigate", handler);
    state.webContents.on("will-redirect", handler);
    return guardedUnsubscribe(state.webContents, () => {
      state.webContents.off("will-frame-navigate", handler);
      state.webContents.off("will-redirect", handler);
    });
  }

  onChildFrameNavigate(
    handle: ViewHandle,
    callback: (details: ChildFrameNavigation) => void
  ): Unsubscribe {
    const state = this.getView(handle);
    const handler = (
      _event: Electron.Event,
      url: string,
      httpResponseCode: number,
      _httpStatusText: string,
      isMainFrame: boolean,
      frameProcessId: number,
      frameRoutingId: number
    ): void => {
      if (isMainFrame) return;
      // Same rules as the script injection above: look the frame up by id, and
      // let nothing escape a native emit.
      try {
        const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
        // A top-level child's parent is the main frame, which has no parent.
        if (!frame?.parent || frame.parent.parent !== null) return;
        callback({ url, httpResponseCode });
      } catch (error) {
        this.logger.debug("Child frame navigation skipped", {
          id: handle.id,
          error: getErrorMessage(error),
        });
      }
    };
    state.webContents.on("did-frame-navigate", handler);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("did-frame-navigate", handler)
    );
  }

  onChildFrameLoadFailed(
    handle: ViewHandle,
    callback: (details: ChildFrameLoadFailure) => void
  ): Unsubscribe {
    const state = this.getView(handle);
    const handler = (
      _event: Electron.Event,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean,
      frameProcessId: number,
      frameRoutingId: number
    ): void => {
      if (isMainFrame) return;
      // Same rules as onChildFrameNavigate: look the frame up by id, and let
      // nothing escape a native emit.
      try {
        const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
        if (!frame?.parent || frame.parent.parent !== null) return;
        callback({ url: validatedURL, errorCode, errorDescription });
      } catch (error) {
        this.logger.debug("Child frame load failure skipped", {
          id: handle.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    state.webContents.on("did-fail-load", handler);
    return guardedUnsubscribe(state.webContents, () =>
      state.webContents.off("did-fail-load", handler)
    );
  }

  getDeadChildFrameIds(handle: ViewHandle): readonly number[] {
    const wc = this.views.get(handle.id)?.webContents;
    if (!wc || wc.isDestroyed()) return [];
    try {
      // `frames` comes back `undefined` rather than throwing when a frame is
      // mid-deletion (the same vector->JS conversion as framesInSubtree, see
      // installChildFrameScript). That is a teardown, not a death: read none
      // and let the next poll look again.
      const frames: unknown = wc.mainFrame.frames;
      if (!Array.isArray(frames)) return [];
      const dead: number[] = [];
      for (const frame of frames as Electron.WebFrameMain[]) {
        // isDestroyed() and frameTreeNodeId stay readable on a frame whose
        // process died; url, osProcessId and friends throw.
        if (frame.isDestroyed()) dead.push(frame.frameTreeNodeId);
      }
      return dead;
    } catch (error) {
      this.logger.debug("Child frame liveness read skipped", {
        id: handle.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private getView(handle: ViewHandle): ViewState {
    const state = this.views.get(handle.id);
    if (!state) {
      throw new ShellError("VIEW_NOT_FOUND", `View ${handle.id} not found`, handle.id);
    }
    const wc = state.webContents;
    if (!wc || wc.isDestroyed()) {
      this.views.delete(handle.id);
      throw new ShellError("VIEW_DESTROYED", `View ${handle.id} was destroyed`, handle.id);
    }
    return state;
  }
}
