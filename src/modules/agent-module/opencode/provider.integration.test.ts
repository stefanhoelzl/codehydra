// @vitest-environment node
/**
 * Integration tests for OpenCodeProvider.sendMessage and .sendPromptAsync.
 *
 * The provider builds its own OpenCodeClient; the client module is swapped for
 * one that runs the real client over the behavioral wire mock.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createWireClientMock,
  wireFactoryMock,
  type MockWireClient,
} from "./wire-client.state-mock";
import type * as ClientModule from "./client";
import type { Logger } from "../../../boundaries/platform/logging";
import { SILENT_LOGGER } from "../../../boundaries/platform/logging";
import { OpenCodeError } from "../../../shared/errors/service-errors";
import { OpenCodeProvider } from "./provider";
import { Path } from "../../../utils/path/path";
import { workspaceRefSchema } from "../../../intents/contract";

const wire = vi.hoisted(() => ({ current: null as MockWireClient | null }));

// The factory runs when ./provider first imports ./client — after the imports
// above, so the state mock is already there to use.
vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof ClientModule>();
  class TestOpenCodeClient extends actual.OpenCodeClient {
    constructor(port: number, logger: Logger) {
      super(
        port,
        logger,
        { major: 1, directory: "/workspace/feature-a" },
        wireFactoryMock(wire.current!)
      );
    }
  }
  return { ...actual, OpenCodeClient: TestOpenCodeClient };
});

describe("OpenCodeProvider.sendMessage", () => {
  const message = { text: "the build is green", from: "CodeHydra · workspace other" };
  let provider: OpenCodeProvider;

  beforeEach(async () => {
    wire.current = createWireClientMock();
    provider = new OpenCodeProvider(
      workspaceRefSchema.parse("ch::local::git::/workspace::feature-a"),
      new Path("/workspace/feature-a"),
      SILENT_LOGGER
    );
    await provider.connect(8080);
  });

  afterEach(() => {
    provider.dispose();
  });

  it("fails while the TUI is not attached", async () => {
    await expect(provider.sendMessage(message, { waitMs: 0 })).rejects.toThrow(
      /No OpenCode session is running/
    );
    expect(wire.current!.$.prompts).toHaveLength(0);
  });

  it("queues the message on the primary session, the sender tagged on the first line", async () => {
    provider.markActive();

    await provider.sendMessage(message, { waitMs: 0 });

    const sessionId = provider.getSession()!.sessionId;
    expect(wire.current!.$.prompts).toEqual([
      expect.objectContaining({
        sessionId,
        prompt: "[from CodeHydra · workspace other] the build is green",
        queued: true,
      }),
    ]);
  });

  it("waits for the TUI to attach", async () => {
    const sending = provider.sendMessage(message, { waitMs: 5000 });
    provider.markActive();
    await sending;

    expect(wire.current!.$.prompts).toHaveLength(1);
  });

  it("fails again once the agent terminal closes", async () => {
    provider.markActive();
    provider.detachTui();

    await expect(provider.sendMessage(message, { waitMs: 0 })).rejects.toThrow(
      /No OpenCode session is running/
    );
  });

  it("surfaces a prompt the server did not accept", async () => {
    provider.markActive();
    wire.current!.sendPromptAsync = vi.fn().mockResolvedValue({
      ok: false,
      error: new OpenCodeError("NotFoundError", "REQUEST_FAILED"),
    });

    await expect(provider.sendMessage(message, { waitMs: 0 })).rejects.toThrow("NotFoundError");
  });
});

describe("OpenCodeProvider.sendPromptAsync", () => {
  let provider: OpenCodeProvider;

  beforeEach(async () => {
    wire.current = createWireClientMock();
    provider = new OpenCodeProvider(
      workspaceRefSchema.parse("ch::local::git::/workspace::feature-a"),
      new Path("/workspace/feature-a"),
      SILENT_LOGGER
    );
    await provider.connect(8080);
  });

  afterEach(() => {
    provider.dispose();
  });

  it("queues the prompt with the agent and model options", async () => {
    const session = await provider.createSession();
    expect(session.ok).toBe(true);
    if (!session.ok) return;

    const result = await provider.sendPromptAsync(session.value.id, "build feature X", {
      agent: "coder",
      model: { providerID: "anthropic", modelID: "claude-4" },
    });

    expect(result.ok).toBe(true);
    expect(wire.current!.$.prompts).toEqual([
      expect.objectContaining({
        sessionId: session.value.id,
        prompt: "build feature X",
        queued: true,
        agent: "coder",
        model: { providerID: "anthropic", modelID: "claude-4" },
      }),
    ]);
  });

  it("makes a created session the primary one the TUI attaches to", async () => {
    // The regression: the initial prompt's fallback session stayed off the
    // primary, so the TUI attached elsewhere and its turn ran unwatched.
    const session = await provider.createSession();
    expect(session.ok).toBe(true);
    if (!session.ok) return;

    expect(provider.getSession()?.sessionId).toBe(session.value.id);
    expect(provider.getEnvironmentVariables()).toMatchObject({
      _CH_OPENCODE_SESSION_ID: session.value.id,
    });
  });

  it("reports not connected without a client", async () => {
    const disconnected = new OpenCodeProvider(
      workspaceRefSchema.parse("ch::local::git::/workspace::feature-b"),
      new Path("/workspace/feature-b"),
      SILENT_LOGGER
    );

    const result = await disconnected.sendPromptAsync("ses-1", "hello");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("Not connected");
    expect(wire.current!.$.prompts).toHaveLength(0);
  });
});

describe("OpenCodeProvider.onTitleChange", () => {
  function createProvider(): OpenCodeProvider {
    return new OpenCodeProvider(
      workspaceRefSchema.parse("ch::local::git::/workspace::feature-a"),
      new Path("/workspace/feature-a"),
      SILENT_LOGGER
    );
  }

  it("tells a subscriber the title of the session found at connect", async () => {
    wire.current = createWireClientMock({
      sessions: [{ id: "ses-1", directory: "/workspace/feature-a", title: "Fix the login" }],
    });
    const provider = createProvider();
    await provider.connect(8080);
    const titles: string[] = [];

    provider.onTitleChange((title) => titles.push(title));

    expect(titles).toEqual(["Fix the login"]);
    provider.dispose();
  });

  it("reports each new title of the primary session, once each", async () => {
    wire.current = createWireClientMock({
      sessions: [
        {
          id: "ses-1",
          directory: "/workspace/feature-a",
          title: "New session - 2026-12-05T21:21:04.719Z",
        },
      ],
    });
    const provider = createProvider();
    await provider.connect(8080);
    const titles: string[] = [];
    provider.onTitleChange((title) => titles.push(title));

    wire.current.$.emitEvent({ type: "session.retitled", sessionID: "ses-1", title: "Fix it" });
    wire.current.$.emitEvent({ type: "session.retitled", sessionID: "ses-1", title: "Fix it" });
    wire.current.$.emitEvent({ type: "session.retitled", sessionID: "ses-1", title: "Renamed" });

    expect(titles).toEqual(["Fix it", "Renamed"]);
    provider.dispose();
  });
});
