/**
 * BrowserCdpModule — a Chrome DevTools Protocol endpoint per workspace for its
 * browser tabs, so Playwright (`chromium.connectOverCDP`), Puppeteer and CDP
 * MCP servers can drive them.
 *
 * The endpoint lives on the API server's port, under a secret path per
 * workspace: `http://127.0.0.1:<port>/cdp/<token>`. The token names the
 * workspace and is the only credential; it is made fresh each app run. Every
 * workspace's environment carries its URL as `CODEHYDRA_BROWSER_CDP_URL`, and
 * `ch ws browser --cdp` prints it.
 *
 * The split of a browser tab showing DevTools for its page is a client too: the
 * endpoint serves Chromium's DevTools frontend (`devtools/frontend/…`, see
 * scripts/extract-devtools.ts), which connects to a WebSocket speaking for that
 * one page (`devtools/tab/<tab>`, {@link TabConnection}).
 *
 * Pages are found by the {@link PageTracker}; each client connection is a
 * {@link ClientSession}. Connecting to a hibernated workspace wakes it.
 */

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import mime from "mime";
import { WebSocketServer, type RawData, type WebSocket } from "ws";

import type { IntentModule } from "../../intents/lib/module";
import type { HookOutput } from "../../intents/lib/operation";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import { defineEvents, defineHooks } from "../../intents/declarations";
import { OPEN_WORKSPACE_OPERATION_ID, type PrepareHookResult } from "../../intents/open-workspace";
import { EVENT_WORKSPACE_HIBERNATED } from "../../intents/hibernate-workspace";
import {
  EVENT_WORKSPACE_WOKEN,
  INTENT_WAKE_WORKSPACE,
  type WakeWorkspaceIntent,
} from "../../intents/wake-workspace";
import { EVENT_WORKSPACE_DELETED } from "../../intents/delete-workspace";
import {
  INTENT_SWITCH_WORKSPACE,
  type SwitchWorkspaceIntent,
} from "../../intents/switch-workspace";
import { INTENT_VSCODE_COMMAND, type VscodeCommandIntent } from "../../intents/vscode-command";
import type { WorkspaceRef } from "../../intents/contract";
import type { ViewBoundary } from "../../boundaries/shell/view";
import type { IViewManager } from "../../boundaries/shell/view-manager.interface";
import type { Logger } from "../../boundaries/platform/logging";
import type { HttpMount } from "../api-server-module";
import {
  BROWSER_CDP_ENV_VAR,
  BROWSER_CLOSE_COMMAND,
  BROWSER_OPEN_COMMAND,
  BROWSER_TAB_PATTERN,
  DEVTOOLS_FRONTEND_PATH,
  DEVTOOLS_TAB_PATH,
  type BrowserCloseArgs,
  type BrowserOpenArgs,
  type BrowserOpenResult,
} from "../../shared/browser";
import { getErrorMessage } from "../../shared/error-utils";
import type { FileSystemBoundary } from "../../boundaries/platform/filesystem";
import { Path } from "../../utils/path/path";
import { TabConnection } from "./tab-connection";
import { PageTracker, type BrowserPage } from "./page-tracker";
import {
  ClientSession,
  type ClientMessage,
  type ClientSessionDeps,
  type PageActions,
} from "./client-session";

export { BROWSER_CDP_ENV_VAR };

/** The path prefix of every endpoint on the API server's port. */
const CDP_PREFIX = "/cdp/";

/** A file of the DevTools frontend, relative to its directory. */
const DEVTOOLS_FILE_PATTERN = /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/;

/** How long opening a tab waits for its page to appear. */
const OPEN_TIMEOUT_MS = 15_000;

export interface BrowserCdpModuleDeps {
  readonly viewLayer: Pick<ViewBoundary, "cdp" | "capturePNG">;
  readonly viewManager: Pick<IViewManager, "getUIViewHandle">;
  readonly apiServer: {
    port(): number | null;
    mountHttp(mount: HttpMount): void;
  };
  readonly dispatcher: Dispatcher;
  readonly fileSystem: Pick<FileSystemBoundary, "readFileBuffer">;
  /** Where the DevTools frontend is (`devtools` under the runtime root). */
  readonly devtoolsDir: Path;
  /** An agent sends a click or a key press to a page (called before and after it arrives). */
  readonly onAgentInput?: () => void;
  readonly logger: Logger;
  /** How often bringToFront looks at the tab; tests make it fast. */
  readonly revealPollMs?: number;
}

export interface BrowserCdp {
  /** The workspace's endpoint URL; null while the API server is not up. */
  url(workspaceRef: WorkspaceRef): string | null;
}

export interface BrowserCdpModuleHandle {
  readonly module: IntentModule;
  readonly api: BrowserCdp;
}

interface Client {
  readonly workspaceRef: WorkspaceRef;
  readonly socket: WebSocket;
  session: Pick<ClientSession, "handle" | "close"> | null;
}

export function createBrowserCdpModule(deps: BrowserCdpModuleDeps): BrowserCdpModuleHandle {
  const { logger, dispatcher } = deps;
  const tokens = new Map<string, WorkspaceRef>();
  const tokenOf = new Map<WorkspaceRef, string>();
  const hibernated = new Set<WorkspaceRef>();
  const clients = new Set<Client>();
  const product = `Chrome/${process.versions.chrome ?? ""}`;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
  let tracker: PageTracker | null = null;

  function tokenFor(workspaceRef: WorkspaceRef): string {
    let token = tokenOf.get(workspaceRef);
    if (token === undefined) {
      token = randomBytes(24).toString("hex");
      tokenOf.set(workspaceRef, token);
      tokens.set(token, workspaceRef);
    }
    return token;
  }

  function url(workspaceRef: WorkspaceRef): string | null {
    const port = deps.apiServer.port();
    if (port === null) return null;
    return `http://127.0.0.1:${port}${CDP_PREFIX}${tokenFor(workspaceRef)}`;
  }

  /** The tracker, started on first use. */
  async function pages(): Promise<PageTracker> {
    if (!tracker) {
      const channel = deps.viewLayer.cdp(deps.viewManager.getUIViewHandle());
      tracker = new PageTracker(channel, logger);
    }
    await tracker.start();
    return tracker;
  }

  // ---------------------------------------------------------------------------
  // What clients make happen outside CDP
  // ---------------------------------------------------------------------------

  async function command(
    workspaceRef: WorkspaceRef,
    name: string,
    args: unknown[]
  ): Promise<unknown> {
    return await dispatcher.dispatch<VscodeCommandIntent>({
      type: INTENT_VSCODE_COMMAND,
      payload: { workspaceRef, command: name, args },
    });
  }

  function waitForPage(
    pageTracker: PageTracker,
    workspaceRef: WorkspaceRef,
    tab: string
  ): Promise<BrowserPage> {
    const match = (page: BrowserPage): boolean =>
      page.workspaceRef === workspaceRef && page.tab === tab;
    const existing = pageTracker.pagesOf(workspaceRef).find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`Tab ${tab} did not load a page.`));
      }, OPEN_TIMEOUT_MS);
      const unsubscribe = pageTracker.subscribe({
        added: (page) => {
          if (!match(page)) return;
          clearTimeout(timer);
          unsubscribe();
          resolve(page);
        },
      });
    });
  }

  function actionsFor(workspaceRef: WorkspaceRef, pageTracker: PageTracker): PageActions {
    return {
      async reveal(page) {
        const switched = dispatcher.dispatch<SwitchWorkspaceIntent>({
          type: INTENT_SWITCH_WORKSPACE,
          payload: { workspaceRef: page.workspaceRef, focus: false },
        });
        if (!(await switched.accepted)) {
          throw new Error("The workspace could not be shown: the New workspace form is open.");
        }
        await switched;
        const args: BrowserOpenArgs = { tab: page.tab, foreground: true };
        await command(page.workspaceRef, BROWSER_OPEN_COMMAND, [args]);
      },
      async open(target) {
        const args: BrowserOpenArgs = { url: target, foreground: true };
        const result = (await command(workspaceRef, BROWSER_OPEN_COMMAND, [args])) as
          BrowserOpenResult | null | undefined;
        if (result?.status !== "opened") {
          throw new Error(
            result?.status === "external"
              ? "The url opens in the system browser (codehydra.browser.openExternally)."
              : "The workspace's browser did not answer."
          );
        }
        return waitForPage(pageTracker, workspaceRef, result.tab);
      },
      async close(page) {
        const args: BrowserCloseArgs = { tab: page.tab };
        await command(page.workspaceRef, BROWSER_CLOSE_COMMAND, [args]);
      },
      async capture(rect) {
        return deps.viewLayer.capturePNG(deps.viewManager.getUIViewHandle(), rect);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // HTTP and WebSocket
  // ---------------------------------------------------------------------------

  /** `/cdp/<token>/<rest>` → the workspace and the rest; null for an unknown token. */
  function route(request: IncomingMessage): { workspaceRef: WorkspaceRef; rest: string } | null {
    const path = (request.url ?? "").split("?", 1)[0] ?? "";
    const [token = "", ...rest] = path.slice(CDP_PREFIX.length).split("/");
    const workspaceRef = tokens.get(token);
    if (workspaceRef === undefined) return null;
    return { workspaceRef, rest: rest.filter((segment) => segment !== "").join("/") };
  }

  function json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  }

  /** One file of the DevTools frontend. */
  async function serveDevtools(response: ServerResponse, file: string): Promise<void> {
    if (!DEVTOOLS_FILE_PATTERN.test(file)) {
      json(response, 404, { error: "Not found" });
      return;
    }
    let body: Buffer;
    try {
      body = await deps.fileSystem.readFileBuffer(new Path(deps.devtoolsDir, file));
    } catch (error) {
      logger.warn("Could not read a DevTools file", { file, error: getErrorMessage(error) });
      json(response, 404, { error: "Not found" });
      return;
    }
    response.writeHead(200, {
      "content-type": mime.getType(file) ?? "application/octet-stream",
      "cache-control": "private, max-age=86400",
      // A process of its own: a page on 127.0.0.1 is same-site with this one,
      // and would otherwise share its process with the DevTools debugging it.
      "origin-agent-cluster": "?1",
    });
    response.end(body);
  }

  function wake(workspaceRef: WorkspaceRef): void {
    if (!hibernated.has(workspaceRef)) return;
    logger.info("Waking the workspace for a CDP client", { workspace: workspaceRef });
    dispatcher
      .dispatch<WakeWorkspaceIntent>({
        type: INTENT_WAKE_WORKSPACE,
        payload: { workspaceRef, stealFocus: false, source: "api-server" },
      })
      .catch((error: unknown) => {
        logger.warn("Could not wake the workspace for a CDP client", {
          workspace: workspaceRef,
          error: getErrorMessage(error),
        });
      });
  }

  async function request(req: IncomingMessage, response: ServerResponse): Promise<void> {
    const routed = route(req);
    if (!routed || req.method !== "GET") {
      json(response, 404, { error: "Not found" });
      return;
    }
    const { workspaceRef, rest } = routed;
    const base = url(workspaceRef) ?? "";
    if (rest === "json/version") {
      json(response, 200, {
        Browser: product,
        "Protocol-Version": "1.3",
        "User-Agent": "",
        "V8-Version": process.versions.v8 ?? "",
        "WebKit-Version": "",
        webSocketDebuggerUrl: `${base.replace(/^http:/, "ws:")}/devtools/browser`,
      });
      return;
    }
    if (rest === "json" || rest === "json/list") {
      wake(workspaceRef);
      const pageTracker = await pages();
      json(
        response,
        200,
        pageTracker.pagesOf(workspaceRef).map((page) => ({
          id: page.targetId,
          type: "page",
          title: page.title,
          url: page.url,
          description: "",
        }))
      );
      return;
    }
    if (rest.startsWith(DEVTOOLS_FRONTEND_PATH)) {
      await serveDevtools(response, rest.slice(DEVTOOLS_FRONTEND_PATH.length));
      return;
    }
    json(response, 404, { error: "Not found" });
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const routed = route(req);
    const tab = routed?.rest.startsWith(DEVTOOLS_TAB_PATH)
      ? routed.rest.slice(DEVTOOLS_TAB_PATH.length)
      : null;
    const known =
      tab === null
        ? routed?.rest.startsWith("devtools/browser") === true
        : BROWSER_TAB_PATTERN.test(tab);
    if (!routed || !known) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const { workspaceRef } = routed;
    wss.handleUpgrade(req, socket, head, (ws) => connect(workspaceRef, ws, tab));
  }

  /** Serve a client: the whole workspace, or with `tab` that tab's page alone. */
  function connect(workspaceRef: WorkspaceRef, socket: WebSocket, tab: string | null): void {
    logger.info("CDP client connected", { workspace: workspaceRef, tab });
    wake(workspaceRef);
    const client: Client = { workspaceRef, socket, session: null };
    clients.add(client);
    const queue: ClientMessage[] = [];

    socket.on("message", (data: RawData) => {
      const message = parseMessage(data);
      if (!message) return;
      if (client.session) void client.session.handle(message);
      else queue.push(message);
    });
    socket.on("close", () => {
      clients.delete(client);
      client.session?.close();
      logger.info("CDP client disconnected", { workspace: workspaceRef });
    });

    pages()
      .then(async (pageTracker) => {
        const page = tab === null ? null : await waitForPage(pageTracker, workspaceRef, tab);
        if (socket.readyState !== socket.OPEN) return;
        const sessionDeps: ClientSessionDeps = {
          workspaceRef,
          channel: deps.viewLayer.cdp(deps.viewManager.getUIViewHandle()),
          tracker: pageTracker,
          actions: actionsFor(workspaceRef, pageTracker),
          send: (message) => {
            if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
          },
          onInput: () => deps.onAgentInput?.(),
          hangUp: () => socket.close(1001, "CodeHydra's browser went away"),
          product,
          ...(deps.revealPollMs !== undefined && { revealPollMs: deps.revealPollMs }),
          logger,
        };
        client.session =
          page === null
            ? new ClientSession(sessionDeps)
            : await TabConnection.open(page, sessionDeps);
        // Closed while the page was being attached.
        if (!clients.has(client)) client.session.close();
        for (const message of queue.splice(0)) void client.session.handle(message);
      })
      .catch((error: unknown) => {
        logger.warn("CDP client could not start", { error: getErrorMessage(error) });
        socket.close(1011, "CodeHydra's browser is not available");
      });
  }

  function disconnect(workspaceRef: WorkspaceRef | null): void {
    for (const client of [...clients]) {
      if (workspaceRef !== null && client.workspaceRef !== workspaceRef) continue;
      client.session?.close();
      client.socket.terminate();
      clients.delete(client);
    }
  }

  deps.apiServer.mountHttp({
    prefix: CDP_PREFIX,
    request: (req, response) => {
      request(req, response).catch((error: unknown) => {
        logger.warn("CDP request failed", { error: getErrorMessage(error) });
        if (!response.headersSent) json(response, 500, { error: "Internal error" });
      });
    },
    upgrade,
    close: () => disconnect(null),
  });

  // ---------------------------------------------------------------------------
  // Module
  // ---------------------------------------------------------------------------

  const module: IntentModule = {
    name: "browser-cdp",
    hooks: defineHooks({
      [OPEN_WORKSPACE_OPERATION_ID]: {
        prepare: {
          handler: async (ctx): Promise<HookOutput<PrepareHookResult>> => {
            hibernated.delete(ctx.workspaceRef);
            const endpoint = url(ctx.workspaceRef);
            return {
              result: endpoint === null ? {} : { env: { [BROWSER_CDP_ENV_VAR]: endpoint } },
            };
          },
        },
      },
    }),
    events: defineEvents({
      [EVENT_WORKSPACE_HIBERNATED]: {
        handler: async (event): Promise<void> => {
          hibernated.add(event.payload.workspaceRef);
        },
      },
      [EVENT_WORKSPACE_WOKEN]: {
        handler: async (event): Promise<void> => {
          hibernated.delete(event.payload.workspaceRef);
        },
      },
      [EVENT_WORKSPACE_DELETED]: {
        handler: async (event): Promise<void> => {
          const ref = event.payload.workspaceRef;
          hibernated.delete(ref);
          disconnect(ref);
          const token = tokenOf.get(ref);
          if (token !== undefined) tokens.delete(token);
          tokenOf.delete(ref);
        },
      },
    }),
  };

  return { module, api: { url } };
}

function parseMessage(data: RawData): ClientMessage | null {
  let parsed: unknown;
  try {
    const buffer = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    const text = buffer.toString("utf8");
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { id, method, params, sessionId } = parsed as Record<string, unknown>;
  if (typeof id !== "number" || typeof method !== "string") return null;
  return {
    id,
    method,
    ...(typeof params === "object" &&
      params !== null && { params: params as Record<string, unknown> }),
    ...(typeof sessionId === "string" && { sessionId }),
  };
}
