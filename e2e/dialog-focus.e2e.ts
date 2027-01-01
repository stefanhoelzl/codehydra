/**
 * A workspace starting up behind a dialog must not take the keyboard from it.
 *
 * The workbench focuses its editor as it finishes starting (`restoreParts`),
 * and a focus call inside a frame takes the page's focus from wherever it is.
 * Unguarded, the caret left a dialog's text field mid-typing and the rest of
 * the keystrokes went to the workspace (it showed up as a truncated path in
 * workspaces-root.e2e.ts). The focus gate patched into the workbench refuses
 * that call while a dialog owns the keyboard (bundle-patches.ts, FOCUS_GATE).
 *
 * The typing goes on until the workbench reports that it has started, so it
 * spans that startup however long it takes: a text of fixed length either
 * finishes first, and the spec proves nothing, or is typed long past it.
 */
import { expect, test } from "@playwright/test";
import {
  createRepo,
  createWorkspace,
  expandSidebar,
  openProject,
  POLL_INTERVALS,
  useApp,
} from "./fixtures";

/** The mark VS Code sets once its workbench is restored, focus calls included. */
const STARTED_MARK = "code/didStartWorkbench";

const app = useApp();

let repo: { path: string; cleanup: () => Promise<void> };

test.beforeAll(async () => {
  repo = await createRepo();
});

test.afterAll(async () => {
  await repo?.cleanup();
});

test("typing into a dialog keeps the keyboard while a workspace starts behind it", async () => {
  await openProject(app(), repo.path);
  await createWorkspace(app(), "behind");

  // Straight away, while the new workspace's workbench is still starting.
  const ui = app().uiPage();
  const { frame } = await app().findTarget("workspace");
  await expandSidebar(ui);
  await ui.getByRole("button", { name: "Settings" }).click();
  await ui.getByRole("button", { name: "Change…" }).click();
  const field = ui.getByRole("textbox", { name: "Empty = the app data folder" });
  await field.click();

  let started = false;
  const starting = expect
    .poll(() => frame.evaluate((mark) => performance.getEntriesByName(mark).length, STARTED_MARK), {
      intervals: POLL_INTERVALS,
      timeout: 60_000,
    })
    .toBeGreaterThan(0)
    .finally(() => (started = true));

  let text = "";
  const type = async (chunk: string): Promise<void> => {
    await ui.keyboard.type(chunk, { delay: 50 });
    text += chunk;
  };
  while (!started) await type("/path");
  await starting;
  // Keystrokes after the startup's last focus call, which a lost caret misses.
  await type("/after");

  await expect(field).toHaveValue(text);

  await ui.getByRole("button", { name: "Cancel" }).last().click();
  await ui.getByRole("button", { name: "Cancel" }).last().click();
});
