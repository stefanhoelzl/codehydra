// @vitest-environment node
/**
 * Boundary tests for the composed CodeHydra system prompts
 * (dist/bin/codehydra-prompt-{claude,opencode}.md).
 *
 * The files are composed by `pnpm build:wrappers` from resources/prompts
 * (shared + a per-agent appendix) and passed to the agents by absolute path,
 * so the assertions target the built artifacts rather than the sources — that
 * is what actually ships, and it catches a composition that silently dropped a
 * part. Same dependency as the wrapper boundary tests, which read the compiled
 * scripts from the same directory.
 *
 * Asserting the load-bearing facts rather than the prose: rewording is free,
 * dropping a rule is not.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { resolve, join } from "node:path";
import { readFile, access } from "node:fs/promises";
import { constants } from "node:fs";

const DIST_BIN = resolve(__dirname, "../../../dist/bin");
const CLAUDE_PROMPT = join(DIST_BIN, "codehydra-prompt-claude.md");
const OPENCODE_PROMPT = join(DIST_BIN, "codehydra-prompt-opencode.md");

/** Budget agreed per agent file: additions have to displace something. */
const MAX_WORDS = 400;

const countWords = (text: string): number => text.trim().split(/\s+/).length;

describe("composed agent system prompts", () => {
  let claude: string;
  let opencode: string;

  beforeAll(async () => {
    for (const file of [CLAUDE_PROMPT, OPENCODE_PROMPT]) {
      await expect(
        access(file, constants.R_OK),
        `${file} missing — run \`pnpm build:wrappers\` to compose the prompts`
      ).resolves.toBeUndefined();
    }
    claude = await readFile(CLAUDE_PROMPT, "utf-8");
    opencode = await readFile(OPENCODE_PROMPT, "utf-8");
  });

  describe.each([
    ["claude", () => claude],
    ["opencode", () => opencode],
  ])("%s", (_agent, get) => {
    it("defines what busy and idle mean", () => {
      expect(get()).toContain("busy");
      expect(get()).toContain("idle");
      expect(get()).toContain("without further user input");
    });

    it("keeps workspace creation the user's call", () => {
      expect(get()).toContain("the user's call");
    });

    it("points at the user guide", () => {
      expect(get()).toContain("ch guide");
      expect(get()).toContain(".codehydra/plugins");
    });

    it("has a stale git lock deleted only once no git process is running", () => {
      // Each worktree has its own index, so a lock that survives a retry is
      // usually stale; the old "contention: retry" wording kept agents looping
      // on one. A live one (e.g. `git commit` waiting on its message editor)
      // must survive: deleting it loses that process's index write.
      expect(get()).toContain("index.lock");
      expect(get()).toContain("no git process running is stale: delete it");
      expect(get()).toContain("give the user its path");
    });

    it("sends pages to the workspace's browser in front, logins to the OS browser", () => {
      expect(get()).toContain("ch ws browser <url|path> --foreground");
      expect(get()).toContain("`--tab <name>` reuses a tab");
      expect(get()).toContain("`--system` is for logins");
      expect(get()).toContain("$CODEHYDRA_BROWSER_CDP_URL");
    });

    it("tells how to opt a background sub-agent out of keeping the workspace busy", () => {
      // isBackgroundAgentLabel matches this marker at the start of the
      // description (Claude's background_tasks, OpenCode's child session title).
      expect(get()).toContain("start its description with `[bg]`");
    });

    it("tells how to wait on a [bg] sub-agent, only when no user response is awaited", () => {
      // `status set busy` holds the workspace busy across the turn's end beside
      // `[bg]` work; a turn ending on a question for the user must go idle.
      expect(get()).toContain("run `ch ws status set busy`, then end your turn");
      expect(get()).toContain("only if you await no response from the user");
    });

    it("tells how to report progress while background work runs", () => {
      // `status set busy --notify`: the turn's end reads idle so the user is
      // told, then busy once they have seen it.
      expect(get()).toContain("progress update while background work runs, add `--notify`");
    });

    it("stays within the word budget", () => {
      expect(countWords(get())).toBeLessThanOrEqual(MAX_WORDS);
    });
  });

  it("tells Claude how to opt a background shell out of keeping the workspace busy", () => {
    // Either spelling is detected by isBackgroundWrapped; the prompt names the
    // canonical one, since it has just introduced `ch`.
    expect(claude).toMatch(/ch[- ]bg/);
  });

  it("tells Claude where a workflow takes the [bg] marker", () => {
    // isOptedOutWorkflow reads background_tasks[].description, which Claude
    // fills from the workflow script's meta.description.
    expect(claude).toContain("`[bg]` opens its `meta.description`");
    expect(opencode).not.toContain("meta.description");
  });

  it("does not tell OpenCode about the background wrapper", () => {
    // Only detectable in Claude's background_tasks.
    expect(opencode).not.toMatch(/ch[- ]bg/);
  });

  it("gives OpenCode the whole shared prompt, and Claude that plus its appendix", () => {
    expect(claude.startsWith(opencode.trimEnd())).toBe(true);
    expect(countWords(claude)).toBeGreaterThan(countWords(opencode));
  });
});
