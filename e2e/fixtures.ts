/**
 * Launching the app under test, and the per-spec lifecycle helper.
 *
 * The driver comes from `scripts/appctrl.ts` — the same module the appctrl CLI
 * (`pnpm -s appctrl`) exposes to agents, so what you debug interactively is what CI runs.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { projectDirName } from "../src/boundaries/platform/paths";
import { Path } from "../src/utils/path/path";
import { createTempDir, createTestGitRepo } from "../src/utils/testing/test-utils";
import {
  DEV_ELECTRON,
  DRIVER_APP_ARGS,
  createDriver,
  expandSidebarOn,
  type AppDriver,
} from "../scripts/appctrl.ts";
import {
  CONFIG_FILE,
  DATA_ROOT,
  HOME_ROOT,
  REPO_ROOT,
  ROOT_DIR,
  mode,
  freePort,
  packagedExecutable,
  projectAgent,
  projectOpenCodeMajor,
  resetDataState,
  resetRoot,
  type Agent,
} from "./env.ts";

export interface LaunchAppOptions {
  /**
   * Passed as `--agent=`. CLI beats config.json (config.ts precedence), and an agent
   * set anywhere (config.json, env or this flag) skips the wizard. Omit it, on a root
   * whose config.json has no agent, to get the picker.
   */
  agent?: Agent;
  /**
   * Extra `--key=value` flags.
   *
   * A thunk is resolved at launch, not at `useApp()` — which is what a spec whose
   * flags depend on a temp path needs, since `useApp` is called at module scope
   * and the paths only exist once its own `beforeAll` has run.
   */
  extraArgs?: readonly string[] | (() => readonly string[]);
  /**
   * Extra environment for the app process, merged over `process.env`.
   *
   * This is how a spec reaches the *agent*: the app hands `{...process.env}` to
   * the IDE server (ide-server-module.ts), which hands it to every terminal,
   * which is where `ch claude` runs — and it hands the same to the OpenCode
   * server it spawns. So an `ANTHROPIC_BASE_URL` set here lands on the agent
   * without the app knowing anything about it.
   *
   * A thunk for the same reason `extraArgs` is one: `useApp` is called at module
   * scope, and a value that depends on a mock server's port only exists once
   * that server's own `beforeAll` has run.
   */
  env?: Record<string, string> | (() => Record<string, string>);
}

/** Build the app flags. Every one is `--key=value` or a bare `--flag`; never a loose token. */
async function appFlags(options: LaunchAppOptions): Promise<string[]> {
  const flags = [
    "--log.format=json",
    "--log.level=debug",
    "--log.output=file",
    // ide-server.port is a hardcoded 25448 in prod. Pin a free one so a running
    // dev instance doesn't collide, and so workers could go parallel later.
    `--ide-server.port=${await freePort()}`,
    "--telemetry.enabled=false",
    "--update=off",
  ];

  if (options.agent) flags.push(`--agent=${options.agent}`);

  // Extracting an AppImage as a non-root user strips setuid from chrome-sandbox,
  // and ubuntu-24.04 restricts unprivileged user namespaces. This is the one place
  // CI deviates from a real user's launch.
  if (mode() === "packaged" && process.platform === "linux") flags.push("--no-sandbox");

  // The display backend goes on the real command line: Electron picks it before any
  // app code runs, so `--electron.flags` (applied from the main process) cannot set it.
  if (process.env.CH_E2E_HEADLESS) {
    // Opt-in for local runs without any display at all.
    flags.push("--ozone-platform=headless", "--electron.flags=--disable-gpu");
  } else if (process.platform === "linux") {
    // Pin X11 so the app honors DISPLAY (xvfb's). Ozone otherwise auto-detects, and on a
    // Wayland desktop it takes the Wayland socket and throws a real window on the
    // developer's screen, ignoring xvfb entirely — where it never gets focus, so every
    // workspace stays "finished since your last visit".
    flags.push("--ozone-platform=x11");
  }

  const extra = typeof options.extraArgs === "function" ? options.extraArgs() : options.extraArgs;
  flags.push(...(extra ?? []));
  return flags;
}

/**
 * When the app under test was launched. `expectNoErrorLogs` reads only entries
 * from here on, so one spec's failure doesn't resurface in every later one (the
 * logs directory outlives a single app).
 */
let launchedAt = 0;

/**
 * The exact command the driver would use to start the app.
 *
 * For a caller that has to launch CodeHydra *itself* rather than through the
 * driver — see `single-instance.e2e.ts`, which needs a second process the
 * driver knows nothing about. Built from the same `appFlags()` and the same
 * `DRIVER_APP_ARGS` that `launchApp` goes through, so the two cannot drift:
 * a flag added for the driven app is added here for free.
 */
export async function launchCommand(options: LaunchAppOptions = {}): Promise<{
  exe: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}> {
  // Same rule launchApp applies below: a packaged build resolves its own app
  // path, a dev launch needs the repo as argv[1].
  const packaged = mode() === "packaged";
  return {
    exe: packaged ? packagedExecutable() : DEV_ELECTRON,
    argv: [...(packaged ? [] : [REPO_ROOT]), ...DRIVER_APP_ARGS, ...(await appFlags(options))],
    cwd: REPO_ROOT,
    env: { ...process.env, _CHDEV_ROOT_DIR: ROOT_DIR },
  };
}

/**
 * Pins an OpenCode project to the binary of its lane's major that
 * download-binaries seeded into the root (an env override, which beats
 * config.json): `opencode` runs 2.x, `opencode-legacy` 1.x. Both are pinned —
 * unpinned, the app prefers an `opencode` on PATH, which can be either major,
 * and a lane would pass on the wrong wire.
 */
export function openCodeVersionPin(): Record<string, string> {
  let project: string;
  try {
    project = test.info().project.name;
  } catch {
    // Launched outside a test context: nothing to pin.
    return {};
  }
  if (projectAgent(project) !== "opencode") return {};
  const major = String(projectOpenCodeMajor(project));
  const dir = join(ROOT_DIR, "opencode");
  const version = existsSync(dir)
    ? readdirSync(dir).find((name) => name.split(".")[0] === major)
    : undefined;
  if (version === undefined) {
    throw new Error(
      `The ${project} project runs OpenCode ${major}.x, but none is in ${dir} — run the download-binaries project first`
    );
  }
  return { CH_VERSION__OPENCODE: version };
}

/**
 * A database of its own for every OpenCode server a project's app starts: the
 * app hands its environment to `opencode serve`. Without it the lanes share
 * the runner's `opencode.db`, and once the 2.x lane has created that file the
 * 1.x lane cannot start a server at all ("Database is not empty and has no
 * session table"). Under ROOT_DIR, so a run never sees an earlier run's.
 */
export function openCodeDatabase(): Record<string, string> {
  let project: string;
  try {
    project = test.info().project.name;
  } catch {
    project = "default";
  }
  return { OPENCODE_DB: join(ROOT_DIR, `opencode-${project}.db`) };
}

export async function launchApp(driver: AppDriver, options: LaunchAppOptions = {}): Promise<void> {
  const args = await appFlags(options);
  // Before launch, not after: the app logs from its very first tick.
  launchedAt = Date.now();
  await driver.launch({
    ...(mode() === "packaged" && { executablePath: packagedExecutable(), appPath: null }),
    cwd: REPO_ROOT,
    args,
    // _CHDEV_ROOT_DIR moves dataRoot and bundlesRoot together, whatever the build flavor.
    env: {
      ...process.env,
      _CHDEV_ROOT_DIR: ROOT_DIR,
      ...(typeof options.env === "function" ? options.env() : (options.env ?? {})),
      ...openCodeVersionPin(),
      ...openCodeDatabase(),
    },
    timeout: 120_000,
    actionTimeout: 15_000,
  });

  // A native error box (e.g. the app's own "Startup Failed") blocks the main process
  // with no window to click, which in a headless run looks exactly like a hang. Record
  // them instead, so a spec can fail with the real message.
  await driver.silenceNativeDialogs();

  // The UI is a WebContentsView created after app.whenReady(), so it does not exist
  // the moment launch() resolves. Every caller wants it; wait here rather than in each.
  await driver.waitForUiPage(120_000);
}

/**
 * Reject as soon as the app logs a fatal `app:setup` failure.
 *
 * Without this a broken setup is indistinguishable from a slow one: the app parks on
 * its retry dialog and the spec waits out its whole timeout. Race this against whatever
 * you were waiting for, and the failure arrives in seconds carrying the app's own message.
 */
export function failFastOnSetupError(driver: AppDriver): {
  readonly promise: Promise<never>;
  stop: () => void;
} {
  void driver;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const promise = new Promise<never>((_resolve, reject) => {
    const poll = (): void => {
      if (stopped) return;
      const error = readSetupError();
      if (error !== null) {
        reject(new Error(`app:setup failed: ${error}`));
        return;
      }
      timer = setTimeout(poll, 2_000);
    };
    poll();
  });

  return {
    promise,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Copy every app log written so far into the run's output directory
 * (`<outputDir>/app-logs/`), which the CI failure artifact uploads.
 *
 * The app keeps only its 20 newest logs and prunes the rest at each start, and
 * the suite launches it far more often than that — so by the time an artifact is
 * uploaded, the launch that failed has usually been pruned. Called after each
 * spec's app stops, before the next launch can prune anything. Plugin run logs
 * live in `logs/plugins/`, prune themselves per entry, and are uploaded from the
 * data root directly.
 */
function preserveAppLogs(): void {
  const logsDir = join(DATA_ROOT, "logs");
  if (!existsSync(logsDir)) return;
  const target = join(test.info().project.outputDir, "app-logs");
  mkdirSync(target, { recursive: true });
  for (const file of readdirSync(logsDir).filter((f) => f.endsWith(".log"))) {
    copyFileSync(join(logsDir, file), join(target, file));
  }
}

/** The app's fatal setup error from its JSONL log, or null. */
function readSetupError(): string | null {
  const logsDir = join(DATA_ROOT, "logs");
  if (!existsSync(logsDir)) return null;

  const files = readdirSync(logsDir).filter((f) => f.endsWith(".log") && f !== "electron.log");
  for (const file of files) {
    const contents = readFileSync(join(logsDir, file), "utf-8");
    for (const line of contents.split("\n")) {
      if (!line.includes('"intent":"app:setup"') || !line.includes('"level":"error"')) continue;
      try {
        const entry = JSON.parse(line) as { context?: { error?: string } };
        return entry.context?.error ?? "unknown error";
      } catch {
        return line.slice(0, 300);
      }
    }
  }
  return null;
}

/**
 * The app's own message for a fatal `app:start` failure logged since `since`.
 *
 * The timestamp filter is load-bearing: the logs directory outlives a single
 * app, and resetDataState does not clear it, so an unfiltered scan reports a
 * *previous* run's failure and fails the current spec for something that
 * already happened.
 */
function readStartupError(since: number): string | null {
  const logsDir = join(DATA_ROOT, "logs");
  if (!existsSync(logsDir)) return null;

  const files = readdirSync(logsDir).filter((f) => f.endsWith(".log") && f !== "electron.log");
  for (const file of files) {
    const contents = readFileSync(join(logsDir, file), "utf-8");
    for (const line of contents.split("\n")) {
      if (!line.includes('"Startup failed"') || !line.includes('"level":"error"')) continue;
      try {
        const entry = JSON.parse(line) as { timestamp?: string; context?: { error?: string } };
        const at = entry.timestamp === undefined ? NaN : Date.parse(entry.timestamp);
        if (!Number.isNaN(at) && at < since) continue;
        return entry.context?.error ?? "unknown error";
      } catch {
        // Unparseable line: no timestamp to judge by, so leave it alone rather
        // than fail the spec on a log entry that may predate it.
        continue;
      }
    }
  }
  return null;
}

/**
 * Reject as soon as the app logs a fatal `app:start` failure.
 *
 * An app that dies during startup never shows its UI, so `launchApp` waits out
 * its whole 120s and the spec then fails on a test timeout — with the teardown
 * error on top of it, and no trace of the actual cause. Race this against
 * `launchApp` and the failure arrives in seconds carrying the app's own message.
 */
export function failFastOnStartupFailure(): {
  readonly promise: Promise<never>;
  stop: () => void;
} {
  // Anchored here, not at launch: this is called immediately before launchApp,
  // and anything logged earlier belongs to a previous run.
  const since = Date.now();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const promise = new Promise<never>((_resolve, reject) => {
    const poll = (): void => {
      if (stopped) return;
      const error = readStartupError(since);
      if (error !== null) {
        reject(new Error(`the app failed to start: ${error}`));
        return;
      }
      timer = setTimeout(poll, 500);
    };
    poll();
  });

  return {
    promise,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** Fail with the app's own error text if it tried to raise a native dialog. */
export async function expectNoNativeDialogs(driver: AppDriver): Promise<void> {
  const dialogs = await driver.nativeDialogs();
  expect(dialogs, `the app raised native dialog(s): ${JSON.stringify(dialogs)}`).toEqual([]);
}

/** One entry of the app's JSONL log. */
export interface LogEntry {
  readonly timestamp?: string;
  readonly level?: string;
  /** The logger name (`logger`) plus the line's ambient scope (trace, intent, ws…). */
  readonly scope?: { readonly logger?: string } & Record<string, unknown>;
  readonly message?: string;
  readonly context?: Record<string, unknown>;
}

/** Every log entry the main process wrote since `since` (ms epoch). */
function mainProcessLog(since: number): LogEntry[] {
  const logsDir = join(DATA_ROOT, "logs");
  if (!existsSync(logsDir)) return [];

  const entries: LogEntry[] = [];
  // electron.log is Electron's own stream, not ours.
  for (const file of readdirSync(logsDir).filter(
    (f) => f.endsWith(".log") && f !== "electron.log"
  )) {
    const path = join(logsDir, file);
    // An earlier app's log: nothing in it is newer than its last write.
    if (statSync(path).mtimeMs < since) continue;
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      if (line.trim() === "") continue;
      let entry: LogEntry;
      try {
        entry = JSON.parse(line) as LogEntry;
      } catch {
        continue; // not a JSONL line (the file is written with --log.format=json)
      }
      // Scope to this spec's launch: the logs dir outlives a single app, so
      // without this a failure would resurface in every later spec.
      const at = entry.timestamp === undefined ? NaN : Date.parse(entry.timestamp);
      if (Number.isNaN(at) || at >= since) entries.push(entry);
    }
  }
  return entries;
}

/** Render an entry the way a human would want to read it in a failure. */
function formatEntry(entry: LogEntry): string {
  const { logger, ...ambient } = entry.scope ?? {};
  const scope =
    (logger === undefined ? "" : `[${logger}] `) +
    (Object.keys(ambient).length === 0 ? "" : `${JSON.stringify(ambient)} `);
  const context =
    entry.context === undefined || Object.keys(entry.context).length === 0
      ? ""
      : ` ${JSON.stringify(entry.context)}`;
  return `${scope}${entry.message ?? "(no message)"}${context}`;
}

/**
 * Fail if the **main process** logged at error level.
 *
 * The renderer has its own console check (see the specs); this covers everything
 * behind the IPC boundary, which is where the interesting failures hide: a broken
 * bundle patch, a failed git op, a dead server. All of those log and carry on, so
 * without this the app looks fine and the spec passes.
 *
 * This is what makes a stale bundle patch a red build. Packaged builds
 * deliberately do not throw when a patch stops matching (that would take down
 * every workspace over one broken feature) — they log at error level and start.
 * The e2e run is packaged, so this assertion is the thing that notices.
 *
 * Strict on purpose: the suite currently produces zero error entries, so there is
 * no allow-list to erode. If a legitimate error appears, silence it at the source
 * or downgrade it — do not add an exception here.
 */
export function expectNoErrorLogs(): void {
  const errors = mainProcessLog(launchedAt).filter((e) => e.level === "error");

  expect(
    errors.map(formatEntry),
    "the app logged error(s) in the main process — it kept running, but something it " +
      "depends on is broken"
  ).toEqual([]);
}

/**
 * Every main-process log entry since this spec's launch.
 *
 * The app is a black box to a spec otherwise: assertions can see the UI and the
 * filesystem, but not the order the dispatcher ran hook handlers in — and for
 * teardown that ordering IS the behaviour under test, with the visible symptom
 * (a worktree that will not delete) only reproducing on Windows.
 */
export function appLogEntries(): readonly LogEntry[] {
  return mainProcessLog(launchedAt);
}

export interface AppHandle {
  (): AppDriver;
}

/**
 * One app launch per spec file, torn down after. `workers: 1` keeps this serial —
 * a packaged Electron app plus a VSCodium server plus an opencode server is not
 * something to run several of at once.
 *
 * `cold: true` hands back a driver but does not reset or launch: the
 * download-binaries spec does both itself, inside its test, because it has to
 * seed the empty root before the app starts on it. Teardown is shared either way —
 * that is the point of routing every spec through here.
 */
export function useApp(options: LaunchAppOptions & { cold?: boolean } = {}): AppHandle {
  let driver: AppDriver;

  // No parameters: Playwright requires the first hook argument to be a destructuring
  // pattern, and `{}` trips eslint's no-empty-pattern. test.info() reaches the same
  // TestInfo without taking one.
  test.beforeAll(async () => {
    driver = createDriver();
    // A worker is reused across spec files, so a previous file's launch would
    // otherwise still be the window we read logs from.
    launchedAt = 0;
    if (options.cold) return;
    // The warm projects are named after the agent they exercise.
    const agent = options.agent ?? projectAgent(test.info().project.name);
    // Warm start: keep config.json (agent choice), bundles, and installed VSIXes.
    await resetDataState({ keepConfig: true });
    await launchApp(driver, { ...options, agent });
  });

  test.afterAll(async () => {
    // Processes the app left running fail the spec, but only after the logs
    // are saved and checked: they are what explains the leftover.
    let stopFailure: unknown;
    try {
      await driver?.stop();
    } catch (error: unknown) {
      stopFailure = error;
    }
    preserveAppLogs();

    // After stop, so the shutdown path is covered too. Every spec gets this for
    // free: an error logged behind the IPC boundary fails it even when every
    // assertion in it passed.
    //
    // Keyed on "did anything launch", not on `cold`: a cold spec launches itself,
    // and gating on the flag would quietly exempt exactly the run that downloads
    // and patches the bundle.
    if (launchedAt !== 0) expectNoErrorLogs();
    if (stopFailure !== undefined) throw stopFailure;
  });

  return () => driver;
}

/**
 * Wait until the app has published its connection details.
 *
 * `launchApp` returns once the UI is visible, and the UI is shown at the
 * `show-ui` hook point — two points before `start`, where the API server
 * binds and the port and token are written. So anything that reads them
 * immediately after launch legitimately races startup.
 */
export async function waitForConnectionDetails(timeoutMs = 60_000): Promise<void> {
  // resetDataState removes it between specs and a clean shutdown deletes it,
  // so a file here is this launch's.
  const sessionPath = join(DATA_ROOT, "session.json");
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const session = JSON.parse(readFileSync(sessionPath, "utf-8")) as Record<string, unknown>;
      // Every field `ch` requires, not the port alone.
      const { port, token, pid } = session;
      if (
        typeof port === "number" &&
        port > 0 &&
        typeof token === "string" &&
        token.length > 0 &&
        typeof pid === "number"
      ) {
        return;
      }
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`CodeHydra did not publish connection details within ${timeoutMs}ms`);
}

/** Cold start: an empty root, nothing downloaded or configured yet. */
export async function resetToColdStart(): Promise<void> {
  await resetRoot();
}

/**
 * Probe schedule for every `expect.poll` in the suite; the last interval repeats.
 *
 * Playwright's default ([100, 250, 500, 1000], then every second) notices a
 * condition up to a second after it holds. Profiled, most multi-second waits
 * ended exactly on one of those ticks, so each paid ~0.5s for nothing. Every
 * callback here is a file check, a `ch` call or a CDP frame lookup — cheap
 * enough to run four times a second.
 *
 * Locators cannot be given a schedule: their actions, assertions and
 * `waitFor()` all back off to one probe per 500ms. A step every spec goes
 * through waits with `waitUntil` first.
 */
export const POLL_INTERVALS = [100, 250];

/** For a probe that only asks the page: a few milliseconds each. */
const PAGE_POLL_INTERVALS = [50, 100];

/** Wait for a cheap condition on the page, noticing it within 100ms. */
async function waitUntil(
  condition: () => Promise<boolean>,
  message: string,
  timeout = 15_000
): Promise<void> {
  await expect.poll(condition, { intervals: PAGE_POLL_INTERVALS, timeout, message }).toBe(true);
}

/** This worker's `createRepo` template, once built. */
let repoTemplate: string | undefined;

/**
 * A git repository of its own for a spec: `main` with one commit.
 *
 * A copy of one built once per worker, since building takes five git processes
 * and nearly every spec needs one. The template lives under the root, which
 * the global teardown removes.
 */
export async function createRepo(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  if (repoTemplate === undefined) {
    const built = await createTestGitRepo();
    const template = join(ROOT_DIR, `repo-template-${process.pid}`);
    await cp(built.path, template, { recursive: true });
    await built.cleanup();
    repoTemplate = template;
  }
  const copy = await createTempDir();
  await cp(repoTemplate, copy.path, { recursive: true });
  return copy;
}

// =============================================================================
// UI helpers
// =============================================================================

/**
 * Expand the sidebar and wait until its buttons are clickable. One
 * implementation with the appctrl `expand-sidebar` command: `expandSidebarOn`.
 */
export async function expandSidebar(ui: Page): Promise<void> {
  await expandSidebarOn(ui);
}

export async function collapseSidebar(ui: Page): Promise<void> {
  // Out through the right edge, as a pointer leaving for the workspace would.
  // A minute, not the default 15s: right after a workspace's IDE loads, a
  // Windows runner has left the UI renderer unanswering for longer than that
  // (see expandSidebarOn).
  await ui.locator("nav.sidebar").evaluate(
    (el) =>
      el.dispatchEvent(
        new MouseEvent("mouseleave", {
          clientX: el.getBoundingClientRect().right + 1,
          clientY: 100,
        })
      ),
    undefined,
    { timeout: 60_000 }
  );
}

/**
 * The workspace-name field: "Enter name..." until the project's type offers
 * name suggestions, "Enter name or select a suggestion..." once it does.
 */
export function nameField(ui: Page): Locator {
  return ui.getByRole("combobox", { name: /^Enter name/ });
}

/** The base-branch field. */
export function baseBranchField(ui: Page): Locator {
  return ui.getByRole("combobox", { name: "Select branch...", exact: true });
}

/** Mock the native folder picker, then open `repoPath` as a project. */
export async function openProject(driver: AppDriver, repoPath: string): Promise<void> {
  const ui = driver.uiPage();
  await driver.mockDialog([repoPath]);
  const open = ui.getByRole("button", { name: "Open project folder" });
  await waitUntil(() => open.isVisible(), "the creation panel never showed");
  await open.click();
  // The name field is disabled until a project is selected.
  const field = nameField(ui);
  await waitUntil(
    async () => (await field.isVisible()) && (await field.isEnabled()),
    "the name field stayed disabled after opening the project"
  );
}

/**
 * Create a workspace, and wait until it is the active one.
 *
 * Waiting for the sidebar row is not enough: activation lands afterwards, and when the
 * new workspace's iframe takes over the main area it unmounts the creation panel. A
 * caller that immediately opens the panel again races that teardown.
 */
export async function createWorkspace(driver: AppDriver, name: string): Promise<void> {
  const ui = driver.uiPage();
  const panel = ui.getByRole("region", { name: "New workspace" });
  if (!(await panel.isVisible())) {
    await expandSidebar(ui);
    await ui.getByRole("button", { name: "New workspace", exact: true }).click();
    await expect(panel).toBeVisible();
    await collapseSidebar(ui);
  }

  // The form stays disabled until the repo's branches have loaded into the base-branch
  // field. With opencode this takes noticeably longer than with claude.
  const branch = baseBranchField(ui);
  await waitUntil(
    async () => (await branch.isVisible()) && (await branch.inputValue()) !== "",
    "the repository's branches never loaded",
    60_000
  );

  // fill() focuses and dispatches `input` in one step. click()+type() races the
  // dropdown opening, and any keystroke that lands before focus settles is lost —
  // leaving the name empty and the Create button disabled.
  const field = nameField(ui);
  await field.fill(name);
  await expect(field).toHaveValue(name);

  // Close the suggestion listbox only if it is open; it overlays Create. Escape
  // calls stopPropagation() *only* when the listbox is open — press it otherwise and
  // the event bubbles up and dismisses the whole creation panel.
  if ((await field.getAttribute("aria-expanded")) === "true") {
    await ui.keyboard.press("Escape");
    await expect(field).toHaveAttribute("aria-expanded", "false");
  }

  // `<vscode-button disabled>` is a custom element: Playwright's actionability check
  // reports it "enabled" and clicks into the void. Assert the attribute itself.
  // Generous timeout: with opencode the form stays disabled until the agent's
  // launch options (permission modes) have loaded.
  const create = panel.getByRole("button", { name: "Create" });
  await waitUntil(
    async () => (await create.isVisible()) && (await create.getAttribute("disabled")) === null,
    "the Create button stayed disabled",
    60_000
  );
  await create.click();

  // Creating a worktree, booting the IDE server, and (for opencode) waiting on a
  // 30s agent health check all happen before the row settles.
  const row = workspaceRow(ui, name);
  await waitUntil(() => row.isVisible(), `no sidebar row for workspace ${name}`, 180_000);
  await waitForWorkspaceFrame(driver, name);
}

/**
 * Matches a project by name, case-insensitively: the app case-folds paths on Windows, so
 * a temp dir named `codehydra-test-GS7nxA` renders as `codehydra-test-gs7nxa`.
 */
export function projectNamePattern(name: string): RegExp {
  return new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

/** The sidebar row button for a workspace, e.g. `alpha in my-project - No agents running`. */
export function workspaceRow(ui: Page, name: string): Locator {
  return ui.getByRole("button", { name: new RegExp(`^${name} in `) });
}

/** Remove a workspace through the sidebar, confirming the dialog. */
export async function removeWorkspace(ui: Page, name: string): Promise<void> {
  await expandSidebar(ui);
  const row = ui.locator("nav.sidebar .ws").filter({ has: workspaceRow(ui, name) });
  // The hover actions only show while the pointer is on the row.
  await row.hover();
  await row.getByRole("button", { name: "Remove workspace" }).click();

  const dialog = ui.getByRole("dialog", { name: "Remove Workspace" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(`Remove workspace "${name}"?`)).toBeVisible();
  // `<vscode-button>` is a custom element with shadow DOM. On Windows a click can land on
  // the host without the inner button seeing it: Playwright reports success, the app never
  // dispatches workspace:delete, and the dialog just sits there. Retry until the dialog
  // actually closes — that is the only evidence the click was received, and re-clicking
  // Remove while the dialog is still open is idempotent.
  const removeButton = dialog.getByRole("button", { name: "Remove", exact: true });
  for (let attempt = 1; ; attempt++) {
    await removeButton.click();
    try {
      await expect(dialog).toBeHidden({ timeout: 5_000 });
      break;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  await workspaceRow(ui, name).waitFor({ state: "hidden", timeout: 60_000 });
  await collapseSidebar(ui);
}

/** How long each probe of `describeWorkspaceFrames` gets: what it looks at may be hung. */
const PROBE_TIMEOUT_MS = 5_000;

/** A probe's answer as JSON, or why there is none. Never throws, never hangs. */
async function probe(run: () => Promise<unknown>): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`no answer in ${PROBE_TIMEOUT_MS}ms`), PROBE_TIMEOUT_MS);
  });
  const answer = (async () => JSON.stringify(await run()))().catch(
    (error: unknown) => `failed: ${String(error)}`
  );
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a workspace's frame is not there, for the failure message: the iframes in
 * the page, the frames Playwright and Electron see, and whether the IDE server
 * answers a direct request for the workspace's URL.
 *
 * A mounted iframe without a URL means its navigation never committed. If the
 * server answers, the frame was held up in the browser (Playwright pauses every
 * new cross-site frame until it has attached to it); if not, the server hangs.
 */
async function describeWorkspaceFrames(driver: AppDriver, name: string): Promise<string> {
  const iframes = (): Promise<{ src: string; active: boolean }[]> =>
    driver
      .uiPage()
      .locator(".workspace-frames > iframe")
      .evaluateAll((elements) =>
        elements.map((element) => ({
          src: (element as HTMLIFrameElement).src,
          active: element.classList.contains("active"),
        }))
      );
  const [dom, playwright, electron, server] = await Promise.all([
    probe(iframes),
    probe(async () =>
      driver
        .uiPage()
        .frames()
        .map((frame) => frame.url())
    ),
    probe(() =>
      driver.electron().evaluate(({ webContents }) =>
        webContents.getAllWebContents().flatMap((contents) =>
          contents.mainFrame.frames.map((frame) =>
            // `url` throws on a frame whose process died.
            frame.isDestroyed() ? "(destroyed)" : frame.url
          )
        )
      )
    ),
    probe(async () => {
      const src = (await iframes()).find((f) => f.src.includes(`${name}.code-workspace`))?.src;
      if (src === undefined) return "not asked: the workspace has no iframe";
      const response = await fetch(src, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      await response.body?.cancel();
      return `HTTP ${response.status}`;
    }),
  ]);
  return [
    `Frames when waiting for "${name}" gave up:`,
    `  iframes in the page: ${dom}`,
    `  Playwright's frames: ${playwright}`,
    `  Electron's frames:   ${electron}`,
    `  IDE server:          ${server}`,
  ].join("\n");
}

/** Wait for a workspace iframe to attach and become the active target. */
export async function waitForWorkspaceFrame(
  driver: AppDriver,
  name: string,
  timeout = 120_000
): Promise<void> {
  try {
    await expect
      .poll(
        async () => (await driver.findTarget("workspace").catch(() => null))?.frame.url() ?? "",
        { intervals: PAGE_POLL_INTERVALS, timeout }
      )
      .toContain(`${name}.code-workspace`);
  } catch (error) {
    // Added to the error itself, so its stack still points at the caller.
    if (error instanceof Error) {
      error.message += `\n\n${await describeWorkspaceFrames(driver, name)}`;
    }
    throw error;
  }
}

/**
 * `<dataRoot>/projects/<name>-<hash>/workspaces` for the project opened from
 * `repoPath`, named the way the app names it. Other projects (the built-in
 * Scratch, a second repo) have folders there too.
 */
export function workspacesDir(repoPath: string): string {
  return join(DATA_ROOT, "projects", projectDirName(new Path(repoPath).toString()), "workspaces");
}

export { CONFIG_FILE, DATA_ROOT, HOME_ROOT, ROOT_DIR, mode };
