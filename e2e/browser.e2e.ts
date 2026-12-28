/**
 * Local files in CodeHydra's browser (`ch ws browser`), against the real
 * bundle and Chromium.
 *
 * The fast tests cover the pieces: the browser rewriting `file://` to the
 * local-file host, and the interceptor answering that host from disk. What only
 * a real run proves is that they meet — that the browser extension is installed
 * and answers, and that Chromium lets the https webview frame the rewritten URL
 * where it refused `file:` outright and rendered a blank page.
 */
import { chromium, expect, test } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createTestGitRepo } from "../src/utils/testing/test-utils";
import { ch } from "./ch.ts";
import {
  appLogEntries,
  createWorkspace,
  openProject,
  useApp,
  waitForConnectionDetails,
  waitForWorkspaceFrame,
  workspacesDir,
  POLL_INTERVALS,
} from "./fixtures";

const app = useApp();

let repo: { path: string; cleanup: () => Promise<void> };
let site: string;

test.beforeAll(async () => {
  repo = await createTestGitRepo();

  // A page that needs every piece to work: a stylesheet and a module script
  // (served with the wrong type, neither applies) and a relative link.
  site = mkdtempSync(join(tmpdir(), "ch-local-site-"));
  writeFileSync(
    join(site, "index.html"),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css">' +
      '<script type="module" src="app.js"></script><h1 id="title">local page ü</h1>'
  );
  writeFileSync(join(site, "style.css"), "#title { color: rgb(255, 0, 0); }");
  writeFileSync(join(site, "app.js"), 'document.body.dataset.module = "ran";');
  mkdirSync(join(site, "docs"));
  writeFileSync(join(site, "docs", "notes.txt"), "notes");
});

test.afterAll(async () => {
  await repo?.cleanup();
  if (site) rmSync(site, { recursive: true, force: true });
});

/**
 * The page frame of the "local" tab, which loads the rewritten local-file URL.
 *
 * VS Code creates a tab's page only the first time the tab is shown, and the
 * agent terminal can come back to the front right after the tab opened (its
 * agent turning idle focuses it). While the frame is missing, bring the tab
 * forward again; the caller polls.
 */
async function localFrame() {
  try {
    return (await app().findTarget("file.codehydra.invalid")).frame;
  } catch (error) {
    ch(
      ["ws", "browser", "--tab", "local", "--foreground"],
      join(workspacesDir(repo.path), "local-page")
    );
    throw error;
  }
}

test("renders a file:// page with its stylesheet and scripts", async () => {
  await waitForConnectionDetails();
  await openProject(app(), repo.path);
  await createWorkspace(app(), "local-page");
  await waitForWorkspaceFrame(app(), "local-page");
  const workspace = join(workspacesDir(repo.path), "local-page");
  await expect
    .poll(() => existsSync(workspace), {
      intervals: POLL_INTERVALS,
      timeout: 60_000,
    })
    .toBe(true);
  // Editor commands go through the workspace's sidekick extension, which
  // connects some time after the frame shows; before that they fail. And once
  // connected, it sets a new workspace up: it closes every editor, then opens
  // the agent terminal. A tab opened before that close is closed with it, so
  // wait for the sidekick's own word that the terminal opened.
  await expect
    .poll(
      () =>
        appLogEntries().some(
          (e) =>
            e.message === "Agent terminal opened" &&
            e.scope?.["ws"] === "local-page" &&
            e.scope?.["origin"] === "sidekick"
        ),
      { intervals: POLL_INTERVALS, timeout: 120_000 }
    )
    .toBe(true);

  const run = ch(
    [
      "ws",
      "browser",
      "--tab",
      "local",
      "--foreground",
      pathToFileURL(join(site, "index.html")).href,
    ],
    workspace
  );
  expect(run.status, run.stderr).toBe(0);

  await expect
    .poll(
      async () =>
        (await localFrame().catch(() => null))
          ?.evaluate(() => ({
            title: document.getElementById("title")?.textContent ?? null,
            color: getComputedStyle(document.getElementById("title")!).color,
            module: document.body.dataset.module ?? null,
          }))
          .catch(() => null) ?? null,
      { intervals: POLL_INTERVALS, timeout: 60_000 }
    )
    .toEqual({ title: "local page ü", color: "rgb(255, 0, 0)", module: "ran" });
});

test("lists a directory without an index.html", async () => {
  const workspace = join(workspacesDir(repo.path), "local-page");
  // No trailing slash: the listing's relative links must still land inside it.
  // In front: a tab behind the agent terminal is hidden, and its links can't be clicked.
  const run = ch(
    ["ws", "browser", "--tab", "local", "--foreground", pathToFileURL(join(site, "docs")).href],
    workspace
  );
  expect(run.status, run.stderr).toBe(0);

  await expect
    .poll(
      async () =>
        (await localFrame().catch(() => null))
          ?.evaluate(() =>
            [...document.querySelectorAll("a")].map((a) =>
              new URL(a.href).pathname.split("/").pop()
            )
          )
          .catch(() => null) ?? null,
      { intervals: POLL_INTERVALS, timeout: 60_000 }
    )
    .toContain("notes.txt");

  // The link must be visible to click: the tab in front, whatever took it since.
  expect(ch(["ws", "browser", "--tab", "local", "--foreground"], workspace).status).toBe(0);
  const frame = await localFrame();
  await frame.click("text=notes.txt");
  // Mid-navigation the old document is gone and evaluate throws; poll past it.
  await expect
    .poll(() => frame.evaluate(() => document.body.innerText.trim()).catch(() => null), {
      intervals: POLL_INTERVALS,
    })
    .toBe("notes");
});

/**
 * "Open in system browser" on a local file. VS Code in a browser opens a URL
 * that is not http(s) by navigating its own window there; inside CodeHydra's
 * iframe that shut the workbench down and reloaded it, and nothing opened
 * (PostHog issue 01a13e96). Only a real run has VS Code's opener, the frame
 * script that catches it, and main's window-open handler meet.
 */
test("opens a local file in the OS, keeping the workspace", async () => {
  const workspace = join(workspacesDir(repo.path), "local-page");
  const page = pathToFileURL(join(site, "index.html")).href;

  // Record what would reach the OS instead of opening it on the machine.
  await app()
    .electron()
    .evaluate(({ shell }) => {
      const store = globalThis as unknown as { __chOpened?: string[] };
      store.__chOpened = [];
      shell.openExternal = (url: string): Promise<void> => {
        store.__chOpened?.push(url);
        return Promise.resolve();
      };
    });
  const opened = (): Promise<string[]> =>
    app()
      .electron()
      .evaluate(() => (globalThis as unknown as { __chOpened?: string[] }).__chOpened ?? []);

  // In front: the toolbar of a tab behind the agent terminal can't be clicked.
  const run = ch(["ws", "browser", "--tab", "local", "--foreground", page], workspace);
  expect(run.status, run.stderr).toBe(0);
  await expect
    .poll(
      async () =>
        (await localFrame().catch(() => null))
          ?.evaluate(() => document.getElementById("title")?.textContent ?? null)
          .catch(() => null) ?? null,
      { intervals: POLL_INTERVALS, timeout: 60_000 }
    )
    .toBe("local page ü");

  // A mark on the workbench's window: a reload of the frame would drop it.
  const workbench = (await app().findTarget("local-page")).frame;
  await workbench.evaluate(() => {
    (window as unknown as { __chMark?: boolean }).__chMark = true;
  });
  const clickedAt = new Date().toISOString();

  const toolbar = (await localFrame()).parentFrame();
  if (toolbar === null) throw new Error("The browser tab's page has no toolbar frame");
  await toolbar.click("#external");

  // VS Code may spell the drive letter in another case than Node does.
  const normalize = (url: string): string => decodeURIComponent(url).toLowerCase();
  await expect
    .poll(async () => (await opened()).map(normalize), {
      intervals: POLL_INTERVALS,
      timeout: 30_000,
    })
    .toContain(normalize(page));

  // The workbench neither left its page nor dropped its IDE connection (it
  // disconnected at once when it shut down; the reload came 15 s later).
  expect(
    await workbench.evaluate(() => (window as unknown as { __chMark?: boolean }).__chMark ?? false)
  ).toBe(true);
  expect(
    appLogEntries().filter(
      (e) =>
        (e.timestamp ?? "") >= clickedAt &&
        (e.message === "Workspace frame failed to load" ||
          // The IDE's own connection; `ch` and MCP clients log a `kind`.
          (e.message === "Client disconnected" &&
            e.scope?.["ws"] === "local-page" &&
            e.context?.["kind"] === undefined))
    )
  ).toEqual([]);
});

/**
 * Playwright driving a tab over the workspace's CDP endpoint
 * (`modules/browser-cdp`). Only a real run has the UI view's debugger, the
 * nested out-of-process frames, and real Playwright accepting a page iframe
 * as a top-level page.
 */
test("drives a tab with Playwright over the workspace's CDP endpoint", async () => {
  const workspace = join(workspacesDir(repo.path), "local-page");
  const page = pathToFileURL(join(site, "index.html")).href;
  const run = ch(["ws", "browser", "--tab", "local", "--foreground", page], workspace);
  expect(run.status, run.stderr).toBe(0);
  await expect
    .poll(
      async () =>
        (await localFrame().catch(() => null))
          ?.evaluate(() => document.getElementById("title")?.textContent ?? null)
          .catch(() => null) ?? null,
      { intervals: POLL_INTERVALS, timeout: 60_000 }
    )
    .toBe("local page ü");

  const endpoint = ch(["ws", "browser", "--cdp"], workspace);
  expect(endpoint.status, endpoint.stderr).toBe(0);
  const { url } = JSON.parse(endpoint.stdout) as { url: string };
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cdp\/[0-9a-f]+$/);

  const browser = await chromium.connectOverCDP(url);
  try {
    const context = browser.contexts()[0]!;
    const tab = context.pages().find((p) => p.url().endsWith("/index.html"));
    if (!tab)
      throw new Error(
        `No page for the tab: ${context
          .pages()
          .map((p) => p.url())
          .join(", ")}`
      );

    await tab.bringToFront();
    expect(await tab.textContent("#title")).toBe("local page ü");
    await tab.evaluate(() => {
      document.body.insertAdjacentHTML(
        "beforeend",
        '<input id="field"><button id="go" onclick="this.textContent = \'done\'">go</button>'
      );
    });
    await tab.fill("#field", "typed");
    await tab.click("#go");
    expect(await tab.inputValue("#field")).toBe("typed");
    expect(await tab.textContent("#go")).toBe("done");
    const shot = await tab.screenshot();
    expect(shot.subarray(1, 4).toString()).toBe("PNG");

    await tab.reload();
    expect(await tab.locator("#field").count()).toBe(0);
    expect(await tab.textContent("#title")).toBe("local page ü");

    // newPage opens a tab of its own; file:// goes where the tab would load it.
    const second = await context.newPage();
    await second.goto(pathToFileURL(join(site, "docs", "notes.txt")).href);
    expect(await second.evaluate(() => document.body.innerText.trim())).toBe("notes");
    await second.close();
    expect(context.pages()).toHaveLength(1);
  } finally {
    await browser.close();
  }
});

/**
 * Without `--tab` a URL has one tab: opening it again fetches the page again
 * there, also when the tab moved to another #fragment meanwhile, where going
 * back alone would only scroll the old content.
 */
test("opens the same url in the same tab, with fresh content", async () => {
  const workspace = join(workspacesDir(repo.path), "local-page");
  const file = join(site, "report.html");
  const url = `${pathToFileURL(file).href}#b`;
  const write = (text: string): void =>
    writeFileSync(file, `<!doctype html><title>report</title><h1 id="title">${text}</h1>`);
  const open = (): string => {
    const run = ch(["ws", "browser", "--foreground", url], workspace);
    expect(run.status, run.stderr).toBe(0);
    return (JSON.parse(run.stdout) as { tab: string }).tab;
  };
  const reportTabs = (): { tab: string; url: string }[] => {
    const run = ch(["ws", "browser", "--list"], workspace);
    expect(run.status, run.stderr).toBe(0);
    const { tabs } = JSON.parse(run.stdout) as {
      tabs: { tab: string; url: string }[];
    };
    return tabs.filter((t) => t.url.includes("/report.html"));
  };

  const endpoint = ch(["ws", "browser", "--cdp"], workspace);
  const browser = await chromium.connectOverCDP(
    (JSON.parse(endpoint.stdout) as { url: string }).url
  );
  try {
    const reportPage = () =>
      browser
        .contexts()[0]!
        .pages()
        .find((p) => p.url().includes("/report.html"));
    const shows = (text: string, tab: string) =>
      expect
        .poll(
          async () => {
            const page = reportPage();
            if (!page) {
              // Its page is created once the tab is shown; the agent terminal can take the front.
              ch(["ws", "browser", "--tab", tab, "--foreground"], workspace);
              return null;
            }
            return page
              .evaluate(
                () => `${document.getElementById("title")?.textContent ?? ""}${location.hash}`
              )
              .catch(() => null);
          },
          { intervals: POLL_INTERVALS, timeout: 60_000 }
        )
        .toBe(`${text}#b`);

    write("one");
    const tab = open();
    await shows("one", tab);

    write("two");
    expect(open()).toBe(tab);
    await shows("two", tab);

    await reportPage()!.evaluate(() => {
      location.hash = "#a";
    });
    await expect.poll(() => reportTabs()[0]?.url, { intervals: POLL_INTERVALS }).toMatch(/#a$/);
    write("three");
    expect(open()).toBe(tab);
    await shows("three", tab);

    expect(reportTabs()).toHaveLength(1);
  } finally {
    await browser.close();
  }
});

/**
 * DevTools in a split of the tab. Only a real run has the extracted frontend,
 * the sidekick handing its endpoint to the browser extension, and Chromium
 * letting both frames live in one webview.
 */
test("shows DevTools for the tab's page in a split of the tab", async () => {
  const workspace = join(workspacesDir(repo.path), "local-page");
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    const name = request.url === "/other" ? "other-page" : "first-page";
    response.end(
      `<!doctype html><h1 id="${name}">${name}</h1><script>console.log("log of ${name}")</script>`
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const first = `http://localhost:${port}/`;

  /** The tab's page, brought forward while it is not there (see localFrame). */
  const pageFrame = async (url: string) => {
    try {
      return (await app().findTarget(url)).frame;
    } catch (error) {
      ch(["ws", "browser", "--tab", "inspected", "--foreground"], workspace);
      throw error;
    }
  };
  /** Everything DevTools shows, shadow roots included. */
  const devtoolsText = async (): Promise<string> => {
    const { frame } = await app().findTarget("devtools_app.html");
    return frame.evaluate(() => {
      const read = (node: Node): string => {
        if (node instanceof Text) return node.data;
        if (node instanceof HTMLStyleElement) return "";
        const shadow = node instanceof Element && node.shadowRoot ? read(node.shadowRoot) : "";
        return shadow + [...node.childNodes].map(read).join("");
      };
      return read(document.body);
    });
  };
  const devtoolsShows = (text: string) =>
    expect
      .poll(() => devtoolsText().catch(() => ""), {
        intervals: POLL_INTERVALS,
        timeout: 60_000,
      })
      .toContain(text);

  try {
    const run = ch(["ws", "browser", "--tab", "inspected", "--foreground", first], workspace);
    expect(run.status, run.stderr).toBe(0);
    await expect
      .poll(async () => (await pageFrame(first).catch(() => null)) !== null, {
        intervals: POLL_INTERVALS,
        timeout: 60_000,
      })
      .toBe(true);
    const tab = (await pageFrame(first)).parentFrame();
    if (tab === null) throw new Error("The browser tab's page has no toolbar frame");

    await tab.click("#devtools");
    await devtoolsShows("first-page");

    // Beside the page, then below it.
    const boxes = () =>
      tab.evaluate(() => {
        const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
        const page = box("page");
        const devtools = box("devtools-frame");
        return {
          beside: devtools.left >= page.right && devtools.top === page.top,
          below: devtools.top >= page.bottom && devtools.left === page.left,
        };
      });
    expect(await boxes()).toEqual({ beside: true, below: false });
    await tab.click("#dock");
    expect(await boxes()).toEqual({ beside: false, below: true });

    // Dragging the divider up gives DevTools more room.
    const height = () =>
      tab.evaluate(() => document.getElementById("devtools-frame")!.getBoundingClientRect().height);
    const before = await height();
    const divider = (await tab.locator("#divider").boundingBox())!;
    const { mouse } = tab.page();
    await mouse.move(divider.x + 50, divider.y + 2);
    await mouse.down();
    await mouse.move(divider.x + 50, divider.y - 78, { steps: 4 });
    await mouse.up();
    expect(Math.abs((await height()) - before - 80)).toBeLessThan(10);

    // It follows the page to another site.
    await (
      await pageFrame(first)
    ).evaluate((url) => {
      location.href = url;
    }, `http://127.0.0.1:${port}/other`);
    await devtoolsShows("other-page");

    await tab.click("#devtools");
    expect(await tab.locator("#devtools-frame").count()).toBe(0);
  } finally {
    ch(["ws", "browser", "--tab", "inspected", "--foreground", "about:blank"], workspace);
    server.closeAllConnections();
    server.close();
  }
});
