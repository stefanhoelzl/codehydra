/**
 * Secrets from a password manager, end to end against the packaged app.
 *
 * The integration tests evaluate CodeHydra's print-environment script
 * in-process; this spec runs the real chain: a stand-in password manager (a
 * Node script that adds a variable and runs the command it is handed) runs the
 * packaged executable as Node, and the variable it added reaches:
 *
 * - a repository's automation, run by the poll;
 * - an editor terminal of a new workspace.
 *
 * Then the manager breaks: a new workspace still opens, the error card shows,
 * and its row carries the key symbol that loads the secrets again.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleGit } from "simple-git";
import { createTestGitRepo } from "../src/utils/testing/test-utils";
import { ch } from "./ch.ts";
import {
  POLL_INTERVALS,
  appLogEntries,
  createWorkspace,
  expandSidebar,
  openProject,
  useApp,
  waitForConnectionDetails,
  waitForWorkspaceFrame,
  workspaceRow,
  workspacesDir,
} from "./fixtures";

/** Generous: a poll has to land, then a worktree, IDE server and agent come up. */
const CREATE_TIMEOUT = 180_000;

const SECRET_NAME = "CH_SECRETS_E2E";
const SECRET_VALUE = "from-vault";

/**
 * The stand-in manager: `node fake-pm.cjs [--fail] -- <command…>`. It adds the
 * secret to the environment and runs the command, or fails like a locked vault.
 */
const FAKE_MANAGER = `
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "--fail") {
  process.stderr.write("vault is locked\\n");
  process.exit(1);
}
const [command, ...rest] = args.slice(args.indexOf("--") + 1);
const run = spawnSync(command, rest, {
  stdio: "inherit",
  env: { ...process.env, ${SECRET_NAME}: "${SECRET_VALUE}" },
});
process.exit(run.status === null ? 1 : run.status);
`;

/** A path every shell and `node -e` reads alike: forward slashes. */
function slashed(path: string): string {
  return path.replace(/\\/g, "/");
}

let repo: { path: string; cleanup: () => Promise<void> };
let fixtureDir: string;
let managerPath: string;
/** Where the repository's automation writes the secret it got. */
let automationSeen: string;
/** Where the workspace terminal writes the secret it got. */
let terminalSeen: string;

function managerCommand(options: { fail?: boolean } = {}): string {
  return `node "${slashed(managerPath)}" ${options.fail === true ? "--fail " : ""}--`;
}

function readSeen(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

function rowOf(ui: Page, name: string): Locator {
  return ui.locator("nav.sidebar .ws").filter({ has: workspaceRow(ui, name) });
}

test.beforeAll(async () => {
  repo = await createTestGitRepo();
  fixtureDir = mkdtempSync(join(tmpdir(), "ch-e2e-secrets-"));
  managerPath = join(fixtureDir, "fake-pm.cjs");
  automationSeen = join(fixtureDir, "automation-seen.txt");
  terminalSeen = join(fixtureDir, "terminal-seen.txt");
  writeFileSync(managerPath, FAKE_MANAGER);

  // Secrets need a repository to resolve for: its origin. Nothing is fetched.
  const git = simpleGit(repo.path);
  await git.addRemote("origin", "https://example.com/acme/app.git");
  // A repository automation, run from the default branch, writing what it got.
  const plugins = join(repo.path, ".codehydra", "plugins");
  mkdirSync(plugins, { recursive: true });
  const script = `printf '%s' "\${${SECRET_NAME}:-unset}" > '${slashed(automationSeen)}'\necho '[]'`;
  writeFileSync(join(plugins, "vault.yaml"), `automations:\n  report: ${JSON.stringify(script)}\n`);
  await git.add(".codehydra");
  await git.commit("Add a repository automation");
});

test.afterAll(async () => {
  await repo?.cleanup();
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

const app = useApp({
  extraArgs: () => ["--poll.interval=1", `--secrets.command=${managerCommand()}`],
});

test.describe.configure({ mode: "serial" });

test("a repository's automation gets the manager's secrets", async () => {
  test.setTimeout(CREATE_TIMEOUT);
  const ui = app().uiPage();
  await openProject(app(), repo.path);

  // The repository's plugin is asked about the first time it would run.
  const dialog = ui.getByRole("dialog", { name: "Run this repository's plugins?" });
  await expect(dialog).toBeVisible({ timeout: 120_000 });
  await dialog.getByRole("button", { name: "Remember", exact: true }).click();

  await expect
    .poll(() => readSeen(automationSeen), { intervals: POLL_INTERVALS, timeout: 60_000 })
    .toBe(SECRET_VALUE);
});

test("an editor terminal of a workspace gets the manager's secrets", async () => {
  test.setTimeout(CREATE_TIMEOUT);
  await createWorkspace(app(), "alpha");
  await waitForConnectionDetails();
  await waitForWorkspaceFrame(app(), "alpha");
  const worktree = join(workspacesDir(repo.path), "alpha");
  // Editor commands go through the workspace's sidekick extension. Right after
  // it connects, it opens the agent terminal and focuses it: a terminal made
  // before that loses the focus to it, and `sendSequence` types into the
  // active terminal — the agent's. And `terminal.new` waits for the agent's
  // shell to start, which on a slow macOS runner outlasts the 10s command
  // timeout. So wait until that shell has started (it reports its pid):
  // nothing takes the focus after that, and a new terminal opens at once.
  await expect
    .poll(
      () =>
        appLogEntries().some(
          (e) =>
            e.message === "Agent lifecycle reported" &&
            e.scope?.["ws"] === "alpha" &&
            e.context?.["event"] === "pid"
        ),
      { intervals: POLL_INTERVALS, timeout: 120_000 }
    )
    .toBe(true);

  const write = `require('fs').writeFileSync('${slashed(terminalSeen)}', process.env.${SECRET_NAME} || 'unset')`;
  expect(ch(["ws", "vscode-command", "workbench.action.terminal.new"], worktree).status).toBe(0);
  const sent = ch(
    [
      "ws",
      "vscode-command",
      "workbench.action.terminal.sendSequence",
      "--args",
      JSON.stringify([{ text: `node -e "${write}"\r` }]),
    ],
    worktree
  );
  expect(sent.status).toBe(0);

  await expect
    .poll(() => readSeen(terminalSeen), { intervals: POLL_INTERVALS, timeout: 60_000 })
    .toBe(SECRET_VALUE);
});

test("a failing manager still opens the workspace, with a card and the key symbol", async () => {
  test.setTimeout(CREATE_TIMEOUT);
  ch(["config", "set", "secrets.command", managerCommand({ fail: true })]);

  await createWorkspace(app(), "beta");

  const ui = app().uiPage();
  await expandSidebar(ui);
  // Whatever asked first — the poll's automation or this open — raises the one card.
  const card = ui.getByRole("status", { name: /^Secrets for .* could not be loaded/ });
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toContainText("vault is locked");
  await expect(
    rowOf(ui, "beta").getByRole("button", { name: "Secrets not loaded - load them again" })
  ).toBeVisible();
});
