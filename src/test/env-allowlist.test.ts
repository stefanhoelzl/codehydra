// @vitest-environment node
import { describe, it, expect } from "vitest";
import { stripTestEnv } from "./env-allowlist";

describe("stripTestEnv", () => {
  it("keeps the pkg cache CI restores, and drops what the launching shell leaks", () => {
    const env = { PKG_CACHE_PATH: "/cache", Path: "/bin", CH_LOG: "debug", CLAUDE_CODE_X: "1" };
    stripTestEnv(env);
    expect(env).toEqual({ PKG_CACHE_PATH: "/cache", Path: "/bin" });
  });
});
