/**
 * The browser CDP endpoint, end to end over a real HTTP server and WebSocket,
 * against a fake of the UI view's CDP channel ({@link FakeCdpBrowser}): what a
 * Playwright-like client sees of a workspace's browser tabs.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { z } from "zod/v4";

import { createMockDispatcher } from "../../intents/lib/dispatcher.test-utils";
import type { Dispatcher } from "../../intents/lib/dispatcher";
import type {
  HookContext,
  IntentOf,
  Operation,
  OperationContext,
  OperationSchemas,
} from "../../intents/lib/operation";
import type { DomainEvent } from "../../intents/lib/types";
import { OPEN_WORKSPACE_OPERATION_ID, type PrepareHookInput } from "../../intents/open-workspace";
import { INTENT_VSCODE_COMMAND, type VscodeCommandIntent } from "../../intents/vscode-command";
import {
  INTENT_SWITCH_WORKSPACE,
  type SwitchWorkspaceIntent,
} from "../../intents/switch-workspace";
import { INTENT_WAKE_WORKSPACE, type WakeWorkspaceIntent } from "../../intents/wake-workspace";
import { EVENT_WORKSPACE_HIBERNATED } from "../../intents/hibernate-workspace";
import { EVENT_WORKSPACE_DELETED } from "../../intents/delete-workspace";
import type { WorkspaceRef } from "../../intents/contract";
import {
  createViewBoundaryMock,
  type MockViewBoundary,
} from "../../boundaries/shell/view.state-mock";
import { createWindowHandle, type ViewHandle } from "../../boundaries/shell/types";
import { createFileSystemMock, file } from "../../boundaries/platform/filesystem.state-mock";
import { Path } from "../../utils/path/path";
import { SILENT_LOGGER } from "../../boundaries/platform/logging.test-utils";
import { workspaceRefIn } from "../../shared/test-fixtures";
import type { HttpMount } from "../api-server-module";
import {
  createBrowserCdpModule,
  BROWSER_CDP_ENV_VAR,
  type BrowserCdpModuleHandle,
} from "./browser-cdp-module";
import { BACKGROUND_TAB_HINT } from "./client-session";
import { FakeCdpBrowser } from "./fake-cdp.test-utils";

const WS1 = workspaceRefIn("/repo", "feature");
const WS2 = workspaceRefIn("/repo", "other");

function fakeOperation<I extends { type: string; payload: unknown }, R>(
  type: I["type"],
  id: string,
  answer: (intent: I) => R | Promise<R>
) {
  const schemas = {
    type,
    payload: z.custom<I["payload"]>(),
    result: z.custom<R>(),
  } satisfies OperationSchemas;
  return new (class implements Operation<typeof schemas> {
    readonly id = id;
    readonly schemas = schemas;
    async execute(ctx: OperationContext<IntentOf<typeof schemas>, typeof schemas>): Promise<R> {
      return answer(ctx.intent as unknown as I);
    }
  })();
}

/** A minimal CDP client, as Playwright talks: ids, sessions, events. */
class TestClient {
  readonly events: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  /** Everything received, in order (replies and events). */
  readonly received: Record<string, unknown>[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, (message: Record<string, unknown>) => void>();
  private readonly closedPromise: Promise<number>;

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      this.received.push(message);
      if (typeof message.id === "number") {
        this.pending.get(message.id)?.(message);
        this.pending.delete(message.id);
      } else {
        this.events.push(message as TestClient["events"][number]);
      }
    });
    this.closedPromise = new Promise((resolve) => socket.on("close", (code) => resolve(code)));
  }

  static async connect(url: string): Promise<TestClient> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return new TestClient(socket);
  }

  /** Send a command; resolves with its result, rejects with its error message. */
  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<Record<string, unknown>> {
    const reply = await this.raw(method, params, sessionId);
    if (reply.error) throw new Error((reply.error as { message: string }).message);
    return reply.result as Record<string, unknown>;
  }

  raw(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.socket.send(
        JSON.stringify({ id, method, params, ...(sessionId !== undefined && { sessionId }) })
      );
    });
  }

  event(method: string): Record<string, unknown> | undefined {
    return this.events.find((event) => event.method === method)?.params;
  }

  async waitForEvent(method: string, timeoutMs = 1000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.events.find((event) => event.method === method);
      if (found) return found.params;
      if (Date.now() > deadline) throw new Error(`No ${method} event`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  closed(): Promise<number> {
    return this.closedPromise;
  }

  close(): void {
    this.socket.close();
  }
}

interface Harness {
  /** How often the module told of input a client dispatched. */
  agentInputs: number;
  browser: FakeCdpBrowser;
  views: MockViewBoundary;
  dispatcher: Dispatcher;
  cdp: BrowserCdpModuleHandle;
  baseUrl: (ref: WorkspaceRef) => string;
  wsUrl: (ref: WorkspaceRef) => string;
  commands: VscodeCommandIntent["payload"][];
  switches: SwitchWorkspaceIntent["payload"][];
  wakes: WakeWorkspaceIntent["payload"][];
  /** What `codehydra.browser.open` does with a url (the fake's tab appears). */
  onOpen: (args: { url?: string; tab?: string; foreground?: boolean }) => unknown;
  clients: TestClient[];
  connect: (ref?: WorkspaceRef) => Promise<TestClient>;
}

let harness: Harness;
let server: Server;

async function setup(): Promise<Harness> {
  const browser = new FakeCdpBrowser();
  browser.addWorkspace("ws1-frame", WS1);
  browser.addWorkspace("ws2-frame", WS2, false);
  browser.addTab("ws1-frame", "tab-1", "page-1", { url: "http://localhost:3000/", title: "App" });
  browser.addTab("ws2-frame", "tab-1", "page-other");

  const views = createViewBoundaryMock();
  const handle: ViewHandle = views.adoptWindowWebContents(createWindowHandle("window-1"));
  views.$.setCdpChannel(handle, browser);

  let mount: HttpMount | null = null;
  server = createServer((request, response) => mount?.request(request, response));
  server.on("upgrade", (request, socket, head) => mount?.upgrade(request, socket, head));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const dispatcher = createMockDispatcher();
  const commands: VscodeCommandIntent["payload"][] = [];
  const switches: SwitchWorkspaceIntent["payload"][] = [];
  const wakes: WakeWorkspaceIntent["payload"][] = [];
  const partial: Partial<Harness> = { commands, switches, wakes, clients: [] };
  partial.onOpen = () => ({ status: "opened", tab: "tab-1" });
  dispatcher.registerOperation(
    fakeOperation<VscodeCommandIntent, unknown>(
      INTENT_VSCODE_COMMAND,
      "vscode-command",
      (intent) => {
        commands.push(intent.payload);
        if (intent.payload.command === "codehydra.browser.open") {
          const [args] = (intent.payload.args ?? []) as [
            { url?: string; tab?: string; foreground?: boolean },
          ];
          return result.onOpen(args);
        }
        return { status: "closed" };
      }
    )
  );
  dispatcher.registerOperation(
    fakeOperation<SwitchWorkspaceIntent, unknown>(
      INTENT_SWITCH_WORKSPACE,
      "switch-workspace",
      (intent) => {
        switches.push(intent.payload);
        return undefined;
      }
    )
  );
  dispatcher.registerOperation(
    fakeOperation<WakeWorkspaceIntent, unknown>(
      INTENT_WAKE_WORKSPACE,
      "wake-workspace",
      (intent) => {
        wakes.push(intent.payload);
        return {};
      }
    )
  );

  const cdp = createBrowserCdpModule({
    viewLayer: views,
    viewManager: { getUIViewHandle: () => handle },
    apiServer: {
      port: () => port,
      mountHttp: (m) => {
        mount = m;
      },
    },
    dispatcher,
    fileSystem: createFileSystemMock({
      entries: {
        "/assets/devtools/devtools_app.html": file("<title>DevTools</title>"),
        "/assets/devtools/core/sdk/sdk.js": file("export {};"),
        "/assets/secret.txt": file("secret"),
      },
    }),
    devtoolsDir: new Path("/assets/devtools"),
    onAgentInput: () => {
      result.agentInputs++;
    },
    logger: SILENT_LOGGER,
    revealPollMs: 1,
  });

  const result: Harness = {
    ...(partial as Harness),
    agentInputs: 0,
    browser,
    views,
    dispatcher,
    cdp,
    baseUrl: (ref) => cdp.api.url(ref)!,
    wsUrl: (ref) => `${cdp.api.url(ref)!.replace("http:", "ws:")}/devtools/browser`,
    connect: async (ref = WS1) => {
      const client = await TestClient.connect(result.wsUrl(ref));
      result.clients.push(client);
      return client;
    },
  };
  return result;
}

/** A client attached to every page, as Playwright connects. */
async function connectAttached(
  ref: WorkspaceRef = WS1
): Promise<{ client: TestClient; session: string }> {
  const client = await harness.connect(ref);
  await client.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  const attached = client.event("Target.attachedToTarget");
  return { client, session: String(attached?.sessionId) };
}

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

function runHook(ref: WorkspaceRef): Promise<unknown> {
  const handler = harness.cdp.module.hooks![OPEN_WORKSPACE_OPERATION_ID]!["prepare"]!.handler as (
    ctx: HookContext
  ) => Promise<unknown>;
  return handler({ workspaceRef: ref } as unknown as PrepareHookInput);
}

function deliver(type: string, workspaceRef: WorkspaceRef): Promise<void> {
  const handler = harness.cdp.module.events![type]!.handler as (
    event: DomainEvent
  ) => Promise<void>;
  return handler({ type, payload: { workspaceRef } } as DomainEvent);
}

beforeEach(async () => {
  harness = await setup();
});

afterEach(async () => {
  for (const client of harness.clients) client.socket.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("BrowserCdpModule endpoint", () => {
  it("gives every workspace's environment its own endpoint URL", async () => {
    const first = (await runHook(WS1)) as { result: { env: Record<string, string> } };
    const second = (await runHook(WS2)) as { result: { env: Record<string, string> } };

    const url = first.result.env[BROWSER_CDP_ENV_VAR];
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]{48}$/);
    expect(harness.cdp.api.url(WS1)).toBe(url);
    expect(second.result.env[BROWSER_CDP_ENV_VAR]).not.toBe(url);
  });

  it("answers /json/version with the browser WebSocket under the workspace's path", async () => {
    const { status, body } = await getJson(`${harness.baseUrl(WS1)}/json/version/`);

    expect(status).toBe(200);
    expect(body).toMatchObject({
      "Protocol-Version": "1.3",
      webSocketDebuggerUrl: harness.wsUrl(WS1),
    });
  });

  it("refuses a token it did not hand out", async () => {
    const url = harness.baseUrl(WS1).replace(/\/cdp\/.*/, "/cdp/0000/json/version");
    expect((await getJson(url)).status).toBe(404);
  });

  it("lists only the workspace's own pages", async () => {
    const { body } = await getJson(`${harness.baseUrl(WS1)}/json/list`);

    expect(body).toEqual([
      { id: "page-1", type: "page", title: "App", url: "http://localhost:3000/", description: "" },
    ]);
  });

  it("wakes a hibernated workspace when a client connects", async () => {
    harness.baseUrl(WS2);
    await deliver(EVENT_WORKSPACE_HIBERNATED, WS2);

    await harness.connect(WS2);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(harness.wakes).toEqual([{ workspaceRef: WS2, stealFocus: false, source: "api-server" }]);
  });

  it("forgets a deleted workspace's endpoint and drops its clients", async () => {
    const base = harness.baseUrl(WS1);
    const client = await harness.connect(WS1);

    await deliver(EVENT_WORKSPACE_DELETED, WS1);

    await client.closed();
    expect((await getJson(`${base}/json/version`)).status).toBe(404);
  });
});

describe("BrowserCdpModule pages", () => {
  it("attaches a client to the workspace's pages as top-level pages before it answers", async () => {
    const client = await harness.connect();

    await client.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    const attached = client.events.filter((event) => event.method === "Target.attachedToTarget");
    expect(attached).toHaveLength(1);
    expect(attached[0]?.params.targetInfo).toMatchObject({
      targetId: "page-1",
      type: "page",
      url: "http://localhost:3000/",
      browserContextId: expect.any(String),
    });
    const replyIndex = client.received.findIndex((message) => message.id !== undefined);
    const attachIndex = client.received.findIndex(
      (message) => message.method === "Target.attachedToTarget"
    );
    expect(attachIndex).toBeLessThan(replyIndex);
  });

  it("gives the client a session of its own, not the tracker's", async () => {
    const { client, session } = await connectAttached();

    await client.send("Runtime.evaluate", { expression: "1" }, session);

    const evaluate = harness.browser.calls.find((call) => call.method === "Runtime.evaluate");
    expect(evaluate?.sessionId).toBe(session);
    expect(harness.browser.sessionsOf("page-1")).toHaveLength(2);
  });

  it("presents the page's frame as the top frame", async () => {
    const { client, session } = await connectAttached();

    const { frameTree } = await client.send("Page.getFrameTree", {}, session);
    harness.browser.emitOnTarget("page-1", "Page.frameAttached", {
      frameId: "page-1",
      parentFrameId: "x",
    });
    harness.browser.emitOnTarget("page-1", "Page.frameNavigated", {
      frame: { id: "page-1", parentId: "x", url: "http://localhost:3000/b" },
    });

    expect((frameTree as { frame: Record<string, unknown> }).frame).not.toHaveProperty("parentId");
    // Events arrive in order: by the time the navigation is in, the attach would be.
    expect(await client.waitForEvent("Page.frameNavigated")).toEqual({
      frame: { id: "page-1", url: "http://localhost:3000/b" },
    });
    expect(client.event("Page.frameAttached")).toBeUndefined();
  });

  it("navigates to a local file the way the tab loads one", async () => {
    const { client, session } = await connectAttached();

    await client.send("Page.navigate", { url: "file:///home/me/site/index.html" }, session);

    const navigate = harness.browser.calls.find((call) => call.method === "Page.navigate");
    expect(navigate?.params.url).toBe("https://file.codehydra.invalid/home/me/site/index.html");
  });

  it("reports local files and blank pages by the URLs the client asked for", async () => {
    const { client, session } = await connectAttached();

    harness.browser.emitOnTarget("page-1", "Network.requestWillBeSent", {
      request: { url: "https://file.codehydra.invalid/home/me/site/app.js" },
      documentURL: "https://file.codehydra.invalid/home/me/site/index.html",
    });
    harness.browser.emitOnTarget("page-1", "Page.frameNavigated", {
      frame: { id: "page-1", url: "https://blank.codehydra.invalid/" },
    });

    expect(await client.waitForEvent("Network.requestWillBeSent")).toEqual({
      request: { url: "file:///home/me/site/app.js" },
      documentURL: "file:///home/me/site/index.html",
    });
    expect(await client.waitForEvent("Page.frameNavigated")).toEqual({
      frame: { id: "page-1", url: "about:blank" },
    });
    expect(session).not.toBe("");
  });

  it("detaches the client when the tab closes", async () => {
    const { client, session } = await connectAttached();

    harness.browser.removeFrame("page-1-webview");

    expect(await client.waitForEvent("Target.detachedFromTarget")).toEqual({
      sessionId: session,
      targetId: "page-1",
    });
  });

  it("attaches the client to a tab that opens later", async () => {
    const { client } = await connectAttached();

    harness.browser.addTab("ws1-frame", "tab-2", "page-2");

    const attached = await waitFor(
      () => client.events.filter((event) => event.method === "Target.attachedToTarget")[1]
    );
    expect(attached.params.targetInfo).toMatchObject({ targetId: "page-2", type: "page" });
  });

  it("opens a tab in front for newPage and answers with its target", async () => {
    const { client } = await connectAttached();
    harness.onOpen = () => {
      harness.browser.addTab("ws1-frame", "tab-2", "page-2", {
        url: "https://blank.codehydra.invalid/",
      });
      return { status: "opened", tab: "tab-2" };
    };

    const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });

    expect(targetId).toBe("page-2");
    expect(harness.commands.at(-1)).toMatchObject({
      workspaceRef: WS1,
      command: "codehydra.browser.open",
      args: [{ url: "about:blank", foreground: true }],
    });
  });

  it("closes the tab for closeTarget", async () => {
    const { client } = await connectAttached();

    await client.send("Target.closeTarget", { targetId: "page-1" });

    expect(harness.commands.at(-1)).toMatchObject({
      command: "codehydra.browser.close",
      args: [{ tab: "tab-1" }],
    });
  });

  it("hangs up when DevTools takes the debugger", async () => {
    const { client } = await connectAttached();

    harness.browser.detach();

    expect(await client.closed()).toBe(1001);
  });
});

describe("BrowserCdpModule screen", () => {
  it("cuts a screenshot of the page out of the window", async () => {
    const { client, session } = await connectAttached();

    const { data } = await client.send("Page.captureScreenshot", { format: "png" }, session);

    expect(typeof data).toBe("string");
    // workspace (50,10) + webview (100,40) + page (0,30)
    expect(harness.views.$.captures.at(-1)).toEqual({ x: 150, y: 80, width: 800, height: 570 });
  });

  it("cuts a clip out of the page", async () => {
    const { client, session } = await connectAttached();

    await client.send(
      "Page.captureScreenshot",
      { clip: { x: 10, y: 20, width: 100, height: 50, scale: 1 } },
      session
    );

    expect(harness.views.$.captures.at(-1)).toEqual({ x: 160, y: 100, width: 100, height: 50 });
  });

  it("refuses screenshots and input while the tab is not on screen, and says why", async () => {
    harness.browser.frames.get("page-1-webview")!.geometry.shown = false;
    const { client, session } = await connectAttached();

    const shot = await client.raw("Page.captureScreenshot", {}, session);
    const input = await client.raw(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: 1, y: 1 },
      session
    );

    expect(shot.error).toMatchObject({ message: BACKGROUND_TAB_HINT });
    expect(input.error).toMatchObject({ message: BACKGROUND_TAB_HINT });
    expect(harness.views.$.captures).toEqual([]);
    expect(harness.browser.calls.some((call) => call.method === "Input.dispatchMouseEvent")).toBe(
      false
    );
  });

  it("tells of a client's input, so that it is not taken for the user's", async () => {
    const { client, session } = await connectAttached();
    await client.send("Runtime.evaluate", { expression: "1" }, session);
    expect(harness.agentInputs).toBe(0);

    await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, session);
    expect(harness.agentInputs).toBe(2);
  });

  it("warns once in the console when the page is driven in the background", async () => {
    harness.browser.frames.get("ws1-frame")!.geometry.shown = false;
    const { client, session } = await connectAttached();

    await client.send("Runtime.callFunctionOn", { functionDeclaration: "() => 1" }, session);
    await client.send("Runtime.callFunctionOn", { functionDeclaration: "() => 1" }, session);
    await waitFor(() => client.event("Log.entryAdded"));

    const warnings = client.events.filter((event) => event.method === "Log.entryAdded");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      sessionId: session,
      params: { entry: { level: "warning", text: BACKGROUND_TAB_HINT } },
    });
  });

  it("brings the workspace and the tab to the front for bringToFront", async () => {
    const webview = harness.browser.frames.get("page-1-webview")!;
    webview.geometry.shown = false;
    const { client, session } = await connectAttached();
    harness.onOpen = () => {
      webview.geometry.shown = true;
      return { status: "opened", tab: "tab-1" };
    };

    await client.send("Page.bringToFront", {}, session);

    expect(harness.switches).toEqual([{ workspaceRef: WS1, focus: false }]);
    expect(harness.commands.at(-1)).toMatchObject({
      command: "codehydra.browser.open",
      args: [{ tab: "tab-1", foreground: true }],
    });
  });

  it("refuses to change the viewport", async () => {
    const { client, session } = await connectAttached();

    const reply = await client.raw(
      "Emulation.setDeviceMetricsOverride",
      { width: 300, height: 200, deviceScaleFactor: 1, mobile: false },
      session
    );

    expect(reply.error).toBeDefined();
    expect(
      harness.browser.calls.some((call) => call.method === "Emulation.setDeviceMetricsOverride")
    ).toBe(false);
  });
});

describe("BrowserCdpModule DevTools", () => {
  const tabUrl = (tab: string): string =>
    `${harness.baseUrl(WS1).replace("http:", "ws:")}/devtools/tab/${tab}`;

  async function connectTab(tab: string): Promise<TestClient> {
    const client = await TestClient.connect(tabUrl(tab));
    harness.clients.push(client);
    return client;
  }

  it("serves the DevTools frontend, in a process of its own", async () => {
    const base = `${harness.baseUrl(WS1)}/devtools/frontend`;
    const page = await fetch(`${base}/devtools_app.html?ws=x`);
    const script = await fetch(`${base}/core/sdk/sdk.js`);

    expect(await page.text()).toBe("<title>DevTools</title>");
    expect(page.headers.get("content-type")).toBe("text/html");
    expect(page.headers.get("origin-agent-cluster")).toBe("?1");
    expect(script.headers.get("content-type")).toBe("text/javascript");
  });

  it("serves nothing outside the frontend's directory", async () => {
    const base = `${harness.baseUrl(WS1)}/devtools/frontend`;

    expect((await getJson(`${base}/missing.js`)).status).toBe(404);
    expect((await getJson(`${base}/%2e%2e%2fsecret.txt`)).status).toBe(404);
    expect((await getJson(`${base}/..%2fsecret.txt`)).status).toBe(404);
  });

  it("speaks for the tab's page without session ids", async () => {
    const client = await connectTab("tab-1");

    const { frameTree } = await client.send("Page.getFrameTree");
    harness.browser.emitOnTarget("page-1", "Runtime.consoleAPICalled", { type: "log" });

    expect(frameTree).toMatchObject({ frame: { id: "page-1" } });
    const event = await waitFor(() => client.events[0]);
    expect(event).toEqual({ method: "Runtime.consoleAPICalled", params: { type: "log" } });
  });

  it("keeps the sessions of frames inside the page", async () => {
    const client = await connectTab("tab-1");
    harness.browser.addFrame({
      targetId: "inner",
      parent: "page-1",
      attributes: {},
      url: "https://ads.example/",
      geometry: { shown: true, x: 0, y: 0, width: 10, height: 10 },
    });

    await client.send("Target.setAutoAttach", { autoAttach: true, flatten: true });
    const { sessionId } = await client.waitForEvent("Target.attachedToTarget");
    await client.send("Runtime.enable", {}, String(sessionId));

    expect(harness.browser.calls.at(-1)).toMatchObject({ method: "Runtime.enable", sessionId });
  });

  it("hangs up when the page goes away", async () => {
    const client = await connectTab("tab-1");
    await client.send("Runtime.enable");

    harness.browser.removeFrame("page-1");

    expect(await client.closed()).toBe(1001);
  });

  it("refuses a malformed tab name", async () => {
    await expect(TestClient.connect(tabUrl("a%20b"))).rejects.toThrow();
  });

  it("reloads the page from inside: CDP reloads top-level targets only", async () => {
    const client = await connectTab("tab-1");

    await client.send("Page.reload", { ignoreCache: true });

    expect(harness.browser.calls.at(-1)).toMatchObject({
      method: "Runtime.evaluate",
      params: { expression: "location.reload()" },
    });
  });
});

async function waitFor<T>(read: () => T | undefined, timeoutMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
