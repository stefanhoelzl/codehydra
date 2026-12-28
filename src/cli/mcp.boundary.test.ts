// @vitest-environment node
/**
 * Boundary tests for `ch mcp`'s connection, in the compiled `ch` bundle
 * (dist/bin/ch.cjs), which `pnpm build:wrappers` builds before tests run.
 *
 * What the app offers a connection — MCP's tools or the CLI's commands, with
 * whose defaults — follows the client kind its handshake declares, and who the
 * caller is follows the workspace it presents. `ch mcp` once declared itself
 * the CLI, and the CLI's shaping then dropped every tool's `workspace` argument
 * so the call acted on the calling agent's own workspace instead. The server's
 * side of the contract is covered with hand-built handshakes
 * (api-server-cli.boundary.test.ts); this pins the side the shim sends.
 *
 * The compiled bundle rather than `connect()` in-process: it is what agents
 * launch.
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server as HttpServer } from "node:http";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { DESCRIBE_CHANNEL } from "../api/adapters/describe";
import { assertCompiledScript } from "../modules/agent-module/wrapper-boundary-test-utils";

const COMPILED_SCRIPT_PATH = resolve(__dirname, "../../dist/bin/ch.cjs");
const TOKEN = "test-token";
const WORKSPACE = "ch::local::git::/repo::feature";

let http: HttpServer | undefined;
let io: Server | undefined;
let child: ChildProcess | undefined;

afterEach(async () => {
  child?.kill();
  child = undefined;
  await io?.close();
  io = undefined;
  http = undefined;
});

/** A server that records the handshake of each client it admits. */
async function recordingServer(): Promise<{ port: number; auths: unknown[] }> {
  const auths: unknown[] = [];
  http = createServer();
  io = new Server(http, { transports: ["websocket"] });
  io.on("connection", (socket) => auths.push(socket.handshake.auth));
  await new Promise<void>((done) => http!.listen(0, "127.0.0.1", done));
  return { port: (http.address() as AddressInfo).port, auths };
}

/**
 * Start `ch mcp` against the server, with only the environment an agent config
 * gives it. It keeps running on an open stdin, as it does under an agent.
 */
function startMcp(port: number, env: Record<string, string>, cwd: string): void {
  child = spawn(process.execPath, [COMPILED_SCRIPT_PATH, "mcp"], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      _CH_API_PORT: String(port),
      _CH_API_TOKEN: TOKEN,
      ...env,
    },
    stdio: ["pipe", "ignore", "ignore"],
  });
}

async function firstHandshake(auths: unknown[]): Promise<unknown> {
  await expect.poll(() => auths.length, { timeout: 10_000 }).toBeGreaterThan(0);
  return auths[0];
}

describe("ch mcp", () => {
  beforeAll(async () => {
    await assertCompiledScript(COMPILED_SCRIPT_PATH);
  });

  it("connects as the MCP shim, from its agent's own workspace", async () => {
    const server = await recordingServer();

    startMcp(server.port, { _CH_WORKSPACE: WORKSPACE }, process.cwd());

    expect(await firstHandshake(server.auths)).toEqual({
      client: "mcp",
      token: TOKEN,
      cwd: process.cwd(),
      workspace: WORKSPACE,
    });
  });

  it("delivers a tool list larger than a pipe holds before it exits", async () => {
    const server = await recordingServer();
    const tools = Array.from({ length: 40 }, (_, index) => ({
      name: `tool${index}`,
      tool: `tool${index}`,
      kind: "command",
      description: "x".repeat(10_000),
      inputSchema: { type: "object" },
    }));
    io!.on("connection", (socket) => {
      socket.on(DESCRIBE_CHANNEL, (_request: unknown, reply: (result: unknown) => void) =>
        reply({ success: true, data: tools })
      );
    });

    const mcp = spawn(process.execPath, [COMPILED_SCRIPT_PATH, "mcp"], {
      env: {
        PATH: process.env.PATH ?? "",
        _CH_API_PORT: String(server.port),
        _CH_API_TOKEN: TOKEN,
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    child = mcp;
    let output = "";
    mcp.stdout.setEncoding("utf-8").on("data", (chunk: string) => (output += chunk));
    const closed = new Promise<number | null>((done) => mcp.once("close", done));

    // As an agent that asks and hangs up at once: everything on stdin, then its end.
    const initialize = {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    };
    mcp.stdin.end(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: initialize },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]
        .map((message) => `${JSON.stringify(message)}\n`)
        .join("")
    );

    expect(await closed).toBe(0);
    const replies = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result: { tools?: unknown[] } });
    expect(replies.find((reply) => reply.id === 2)?.result.tools).toHaveLength(tools.length);
  });

  it("names no workspace when its agent runs outside one", async () => {
    const server = await recordingServer();

    startMcp(server.port, {}, process.cwd());

    expect(await firstHandshake(server.auths)).toEqual({
      client: "mcp",
      token: TOKEN,
      cwd: process.cwd(),
    });
  });
});
