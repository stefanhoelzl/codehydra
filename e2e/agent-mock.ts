/**
 * A mock LLM the agent under test talks to, so an e2e run can drive a real
 * agent turn without a login, an API key, or the network.
 *
 * Neither agent needs the app's help to be redirected: the app hands
 * `{...process.env}` to the IDE server (whose terminals run `ch claude`) and to
 * the OpenCode server it spawns, so pointing an agent at this server is a matter
 * of the environment `launchApp` is given. Claude takes `ANTHROPIC_BASE_URL`;
 * OpenCode takes a config file naming a provider, via `OPENCODE_CONFIG` — which
 * survives because the app's own `OPENCODE_CONFIG_CONTENT` (which wins over
 * everything) only sets `instructions` and `mcp`.
 *
 * The fixtures assert as much as they answer. Each one matches only when the
 * request carries CodeHydra's system prompt AND advertises CodeHydra's MCP tool,
 * and the server runs in strict mode — so a launch that stopped injecting either
 * one produces no match, the turn fails, and the spec fails with the mock's own
 * diagnostic. There is deliberately no catch-all: an unanticipated call is a
 * finding, and gets a fixture of its own once we know what it is.
 */
import { getTextContent, LLMock, type ChatCompletionRequest } from "@copilotkit/aimock";
import { test } from "@playwright/test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectAgent, projectOpenCodeMajor, type Agent } from "./env.ts";

/** The title the fixtures tell the agent to set. Asserted on in the spec. */
export const AGENT_SET_TITLE = "renamed by agent";

/**
 * The title the fixtures give the agent's session when it asks the model to
 * name it (`e2e/aimock/*.json`, the titling fixtures). Asserted on in the spec
 * as the workspace's `agent-title`.
 */
export const AGENT_SESSION_TITLE = "Rename workspace";

/**
 * The prompt the spec sends. The fixtures match a substring of it, so it has to
 * survive whatever the agent wraps around a user message.
 */
export const AGENT_PROMPT = `rename this workspace to '${AGENT_SET_TITLE}'`;

/**
 * Marks a message sent to a running agent (`ch ws agent message`). The fixtures
 * answer a turn carrying it with plain text, so it must survive whatever the
 * agent wraps around a message from outside.
 */
export const MESSAGE_PROBE = "MESSAGE-PROBE";

/**
 * CodeHydra's MCP tool for the title, as each agent namespaces it.
 *
 * Claude Code prefixes `mcp__<server>__`; OpenCode joins with a single
 * underscore. The fixture gates on the name, so a wrong one here reads as "the
 * MCP server never reached the agent" — which is exactly what it would mean.
 */
const SET_TITLE_TOOL: Record<Agent, string> = {
  claude: "mcp__codehydra__workspace_set_title",
  opencode: "codehydra_workspace_set_title",
};

/** A phrase from `resources/prompts/shared.md`, present for either agent. */
const SYSTEM_PROMPT_MARKER = "You are running inside CodeHydra.";

/** What every request carried, for the three things the fixtures gate on. */
export interface SeenRequest {
  readonly systemHasMarker: boolean;
  readonly system: string;
  readonly userMessage: string;
  readonly tools: readonly string[];
  readonly hasToolResult: boolean;
  /** What the last tool returned — for an MCP call, CodeHydra's own answer. */
  readonly toolResult: string;
}

export interface AgentMock {
  /** Base URL of the running mock. */
  readonly url: string;
  /** Environment for `launchApp`, pointing this run's agent at the mock. */
  readonly env: Record<string, string>;
  /** The server itself — `getRequests()` is the first stop when a spec fails. */
  readonly server: LLMock;
  /**
   * Every request the mock was asked to serve, summarised.
   *
   * NOT read from the journal: that truncates a body over 64KB, and an agent's
   * main turn — system prompt plus every tool schema — is well past that, so the
   * one request a failure is usually about is the one the journal cannot show.
   * This comes from a match predicate instead, which sees the whole request.
   */
  seenRequests(): readonly SeenRequest[];
}

export interface AgentMockHandle {
  (): AgentMock;
}

export interface AgentMockOptions {
  /**
   * Every workspace directory the spec will launch Claude in, to pre-accept
   * Claude's folder-trust dialog for.
   *
   * Claude asks "is this a project you trust?" before it will do anything, and
   * in an agent terminal nobody is there to answer — it just sits on the prompt
   * until the workspace is torn down. The acceptance is keyed by **exact**
   * directory (a parent entry does not cover its children) and lives in
   * `.claude.json`.
   *
   * Read once, before the app launches: the config is written while no Claude
   * runs from it. Written later, it races the running agents, which rewrite the
   * same file under a lock of their own — a write of theirs already in flight
   * lands on top and drops the trust just added.
   *
   * Ignored for OpenCode, which has no such dialog.
   */
  trustedWorkspaces?: () => readonly string[];
}

/**
 * Start a mock LLM for the agent this Playwright project exercises.
 *
 * Call this BEFORE `useApp()`: both register `beforeAll` hooks, Playwright runs
 * them in registration order, and `launchApp` needs the mock's port.
 */
export function useAgentMock(options: AgentMockOptions = {}): AgentMockHandle {
  let handle: AgentMock;
  let server: LLMock;
  let configDir: string;
  let seen: SeenRequest[] = [];
  let history: ConfigHistory | undefined;

  test.beforeAll(async () => {
    const project = test.info().project.name;
    const agent = projectAgent(project);
    // The long form: Windows runners' temp dir is an 8.3 short path
    // (C:\Users\RUNNER~1\...), and this becomes CLAUDE_CONFIG_DIR, which the
    // Claude extension watches from inside the IDE server. libuv before 1.53.0
    // aborts the whole server on the first event in a short-path watched
    // directory (libuv#5010). Only `.native` expands short names.
    configDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ch-e2e-agent-")));

    // port 0: the suite already picks a free port for the IDE server rather than
    // colliding with a developer's running instance, and a mock is no different.
    server = new LLMock({ port: 0, strict: true });
    server.loadFixtureFile(join(import.meta.dirname, "aimock", `${agent}.json`));

    // A recorder, not a fixture: its predicate always returns false, so matching
    // carries on to the real fixtures and behaviour is unchanged. Prepended so
    // it sees every request, including ones a later fixture will serve.
    seen = [];
    server.prependFixture({
      match: {
        predicate: (request) => {
          seen.push(summarize(request));
          return false;
        },
      },
      response: { content: "" },
    });
    const url = await server.start();

    const trusted = (options.trustedWorkspaces?.() ?? []).flatMap(pathSpellings);
    handle = {
      url,
      env: agentEnv(agent, projectOpenCodeMajor(project), url, configDir, trusted),
      server,
      seenRequests: () => seen,
    };
    if (agent === "claude") history = watchClaudeConfig(configDir);
  });

  // A failing turn is otherwise mute: the assertions can see the sidebar and the
  // app's log, but not the conversation. Print what the mock was actually asked
  // for, field by field, so a miss names the gate it failed.
  test.afterEach(async () => {
    if (test.info().status === test.info().expectedStatus) return;
    // Evidence, not a verdict: failing to collect it must not replace the
    // failure it is evidence for.
    await attachClaudeState(configDir, history).catch((error: unknown) => {
      console.log(`[agent-mock] could not attach Claude's state: ${String(error)}`);
    });
    // A Claude that read its config half-written backs it up as `.corrupted` and
    // writes its own copy back, dropping trust it had not seen: the next agent
    // then parks on the trust prompt, never starting a session.
    const backups = join(configDir, "backups");
    const corrupted = existsSync(backups)
      ? readdirSync(backups).filter((name) => name.includes(".corrupted."))
      : [];
    if (corrupted.length > 0) {
      console.log(`[agent-mock] Claude found its config corrupted: ${corrupted.join(", ")}`);
    }
    if (seen.length === 0) {
      console.log("[agent-mock] the agent never called the mock at all");
      return;
    }
    for (const [index, request] of seen.entries()) {
      console.log(
        `[agent-mock] request ${index}: systemMarker=${request.systemHasMarker} ` +
          `hasToolResult=${request.hasToolResult} tools=${request.tools.length}`
      );
      console.log(`[agent-mock]   user: ${JSON.stringify(request.userMessage.slice(0, 160))}`);
      console.log(
        `[agent-mock]   last tool result: ${JSON.stringify(request.toolResult.slice(0, 300))}`
      );
      console.log(`[agent-mock]   system: ${JSON.stringify(request.system.slice(0, 160))}`);
      console.log(
        `[agent-mock]   codehydra tools: ${JSON.stringify(
          request.tools.filter((name) => name.includes("codehydra"))
        )}`
      );
    }
    // How each request was answered: which fixture (by its position in the
    // fixture file), or the status a miss got. The recorder above sees the
    // requests; only the journal knows the outcome.
    const fixtures = server.getFixtures();
    for (const [index, entry] of server.getRequests().entries()) {
      const served = entry.response.fixture;
      const outcome =
        served === null
          ? `no fixture, ${entry.response.status}`
          : `fixture ${fixtures.indexOf(served) - 1}`;
      console.log(`[agent-mock] journal ${index}: ${entry.path} -> ${outcome}`);
    }
  });

  test.afterAll(async () => {
    history?.stop();
    await server?.stop().catch(() => {});
    if (!configDir) return;
    try {
      // Retried, like every other rm in the suite: on Windows the agent has only
      // just exited and still holds its config dir, so the first attempt sees
      // ENOTEMPTY. Tolerated if it still fails — this is an OS temp directory
      // that existed to configure a process which has now gone, and a leftover
      // must not fail a turn that passed.
      rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Left for the OS to reap.
    }
  });

  return () => handle;
}

/** Reduce a request to the fields the fixtures gate on. */
function summarize(request: ChatCompletionRequest): SeenRequest {
  const messages = request.messages ?? [];
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => getTextContent(message.content) ?? "")
    .join(" ");
  const lastUser = messages.filter((message) => message.role === "user").at(-1);
  const lastUserIndex = messages.findLastIndex((message) => message.role === "user");
  return {
    systemHasMarker: system.includes(SYSTEM_PROMPT_MARKER),
    system,
    userMessage: getTextContent(lastUser?.content ?? null) ?? "",
    tools: (request.tools ?? []).map((tool) => tool.function.name),
    // aimock's own `hasToolResult` scoping: a tool message after the last user
    // message.
    hasToolResult: messages.slice(lastUserIndex + 1).some((message) => message.role === "tool"),
    toolResult:
      getTextContent(
        messages.filter((message) => message.role === "tool").at(-1)?.content ?? null
      ) ?? "",
  };
}

/** Everything the agent needs to run offline against `url`. */
function agentEnv(
  agent: Agent,
  opencodeMajor: 1 | 2,
  url: string,
  configDir: string,
  trusted: readonly string[]
): Record<string, string> {
  if (agent === "opencode") {
    // OpenCode resolves config as: global -> OPENCODE_CONFIG -> project file ->
    // .opencode -> OPENCODE_CONFIG_CONTENT (the app's, which wins). The app sets
    // only `instructions` and `mcp`, so everything below survives the merge.
    const configPath = join(configDir, "opencode.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        opencodeMajor === 2
          ? {
              providers: {
                mock: {
                  package: "aisdk:@ai-sdk/openai-compatible",
                  settings: { baseURL: `${url}/v1` },
                  models: { test: { name: "Mock Model" } },
                },
              },
              model: "mock/test",
              // The grant the turn needs: OpenCode has no permission mode on
              // its AgentSpec, so it comes from config or the agent parks on a
              // prompt no one will answer. 2.x's base policy already allows
              // everything; this says it explicitly.
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            }
          : {
              provider: {
                mock: {
                  npm: "@ai-sdk/openai-compatible",
                  options: { baseURL: `${url}/v1` },
                  models: { test: { name: "Mock Model" } },
                },
              },
              model: "mock/test",
              // Keys are wildcard patterns over tool names, and an MCP tool is
              // named `<server>_<tool>`, so `*` is what `bypassPermissions` is
              // for Claude.
              permission: { "*": "allow" },
            }
      )
    );
    return { OPENCODE_CONFIG: configPath };
  }

  writeClaudeConfig(configDir, trusted);

  return {
    ANTHROPIC_BASE_URL: url,
    // A Bearer token rather than ANTHROPIC_API_KEY: an API key makes Claude ask
    // the user to approve it once, and nobody is there to answer.
    ANTHROPIC_AUTH_TOKEN: "codehydra-e2e",
    ANTHROPIC_MODEL: "claude-sonnet-4-5",
    // A config dir of our own, so the run neither reads nor writes the
    // developer's ~/.claude, and starts past onboarding.
    CLAUDE_CONFIG_DIR: configDir,
    // Keep the mock's journal to the turn under test, and keep a version check
    // or a crash report from reaching the network mid-run.
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    // Since 2.1.310 Claude defers MCP tools behind ToolSearch, so a request no
    // longer lists them and no fixture matches. List every tool up front.
    ENABLE_TOOL_SEARCH: "false",
  };
}

/** Every version of `.claude.json` seen while the suite ran, one line each. */
interface ConfigHistory {
  lines(): readonly string[];
  stop(): void;
}

/**
 * Poll `.claude.json` and log each change: which workspaces it trusts, and how
 * many times Claude has started from it. Every agent of the run rewrites this
 * file, and one that finds its workspace untrusted waits on a prompt nobody
 * answers — this says when the trust went missing.
 */
function watchClaudeConfig(configDir: string): ConfigHistory {
  const target = join(configDir, ".claude.json");
  const lines: string[] = [];
  const log = (message: string): void => {
    lines.push(`${new Date().toISOString()} ${message}`);
  };
  let last = "";
  const poll = (): void => {
    let text: string;
    try {
      text = readFileSync(target, "utf-8");
    } catch (error) {
      text = `<unreadable: ${(error as NodeJS.ErrnoException).code}>`;
    }
    if (text === last) return;
    last = text;
    try {
      const config = JSON.parse(text) as { projects?: object; numStartups?: number };
      log(
        `config: trusts ${projectNames(Object.keys(config.projects ?? {}))}, ` +
          `numStartups=${config.numStartups ?? "-"}, ${text.length} bytes`
      );
    } catch {
      log(`config: not JSON (${text.length} bytes): ${JSON.stringify(text.slice(0, 80))}`);
    }
  };
  const timer = setInterval(poll, 50);
  return {
    lines: () => {
      poll();
      return lines;
    },
    stop: () => clearInterval(timer),
  };
}

/** The distinct directory names among project keys, in any spelling. */
function projectNames(paths: readonly string[]): string {
  const names = new Set(paths.map((path) => path.split(/[\\/]/).at(-1) ?? path));
  return `[${[...names].join(", ")}]`;
}

/**
 * Attach what the config dir says about every Claude that ran from it: the
 * history of the config, the config itself, and a listing of the rest
 * (`backups/` holds `.corrupted` copies, `ide/` the lockfiles of any IDE
 * extension it found).
 */
async function attachClaudeState(configDir: string, history?: ConfigHistory): Promise<void> {
  if (!configDir || !existsSync(configDir)) return;
  const info = test.info();
  if (history) {
    const path = info.outputPath("claude-config-history.txt");
    writeFileSync(path, history.lines().join("\n"));
    await info.attach("claude-config-history.txt", { path, contentType: "text/plain" });
  }
  const config = join(configDir, ".claude.json");
  if (existsSync(config)) {
    await info.attach("claude-config.json", { path: config, contentType: "application/json" });
  }
  const listing = info.outputPath("claude-config-dir.txt");
  writeFileSync(
    listing,
    readdirSync(configDir, { recursive: true, encoding: "utf-8" }).sort().join("\n")
  );
  await info.attach("claude-config-dir.txt", { path: listing, contentType: "text/plain" });
}

/**
 * Every spelling of `path` the trust key might be written under.
 *
 * Trust is keyed by the directory as Claude sees it, matched exactly, and on
 * Windows the same directory has several spellings: CodeHydra normalizes paths
 * to forward slashes and case-folds them (`d:/a/_temp/...`), while `join()` here
 * produces the native `D:\a\_temp\...`. Seeding one spelling left the agent
 * parked on the dialog in CI with no one to answer it. Cheap to cover them all;
 * a key that matches nothing costs nothing.
 */
function pathSpellings(path: string): readonly string[] {
  // Only Windows has more than one spelling of a path. Elsewhere both transforms
  // are identity, and a backslash form would just be a key matching nothing.
  if (process.platform !== "win32") return [path];
  const separators = [path, path.replace(/\\/g, "/")];
  return [...new Set(separators.flatMap((form) => [form, form.toLowerCase()]))];
}

/**
 * Write the Claude config for this run: past first-run onboarding, past the
 * bypass-permissions warning, and trusting exactly `trusted`. Once, before any
 * Claude runs from it — see `AgentMockOptions.trustedWorkspaces`.
 *
 * The agent's one tool is allowed in the user settings, so it runs in the
 * default permission mode without stopping on a prompt. Not by bypassing
 * permissions: a session that bypasses them holds a message from outside — the
 * initial prompt CodeHydra sends — for its user's approval (macOS, Linux).
 */
function writeClaudeConfig(configDir: string, trusted: readonly string[]): void {
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      // `--permission-mode bypassPermissions` otherwise stops on a one-time
      // warning screen of its own.
      bypassPermissionsModeAccepted: true,
      projects: Object.fromEntries(
        trusted.map((path) => [
          path,
          { hasTrustDialogAccepted: true, allowedTools: [], history: [] },
        ])
      ),
    })
  );
  writeFileSync(
    join(configDir, "settings.json"),
    JSON.stringify({ permissions: { allow: [SET_TITLE_TOOL.claude] } })
  );
}

/** The tool name the fixtures for `agent` expect the agent to advertise. */
export function setTitleTool(agent: Agent): string {
  return SET_TITLE_TOOL[agent];
}

export { SYSTEM_PROMPT_MARKER };
