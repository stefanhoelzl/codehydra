/**
 * Focused tests for the test harness's latest-OpenCode-per-major lookup.
 */

import { describe, it, expect } from "vitest";
import { OPENCODE_NPM_DIST_TAGS_URLS, resolveLatestOpenCode } from "./ensure-binaries";
import { createMockHttpClient } from "../../boundaries/platform/http-client.state-mock";

describe("resolveLatestOpenCode", () => {
  it("reads the latest dist-tag npm publishes for the 2.x CLI", async () => {
    const http = createMockHttpClient({
      responses: {
        [OPENCODE_NPM_DIST_TAGS_URLS[2]]: {
          body: JSON.stringify({ latest: "2.1.4", beta: "2.2.0-rc1" }),
        },
      },
    });

    await expect(resolveLatestOpenCode(2, http)).resolves.toBe("2.1.4");
  });

  it("reads the latest dist-tag npm publishes for the 1.x CLI", async () => {
    const http = createMockHttpClient({
      responses: {
        [OPENCODE_NPM_DIST_TAGS_URLS[1]]: {
          body: JSON.stringify({ latest: "1.19.6", "latest-0": "0.15.0" }),
        },
      },
    });

    await expect(resolveLatestOpenCode(1, http)).resolves.toBe("1.19.6");
  });

  it("fails when the latest tag is of another major", async () => {
    const http = createMockHttpClient({
      responses: {
        [OPENCODE_NPM_DIST_TAGS_URLS[1]]: { body: JSON.stringify({ latest: "2.0.0" }) },
      },
    });

    await expect(resolveLatestOpenCode(1, http)).rejects.toThrow(
      /Could not read the latest OpenCode 1/
    );
  });

  it("fails when npm answers without a latest tag", async () => {
    const http = createMockHttpClient({
      responses: { [OPENCODE_NPM_DIST_TAGS_URLS[2]]: { body: "{}" } },
    });

    await expect(resolveLatestOpenCode(2, http)).rejects.toThrow(
      /Could not read the latest OpenCode 2/
    );
  });

  it("fails when npm cannot be reached", async () => {
    const http = createMockHttpClient({
      responses: { [OPENCODE_NPM_DIST_TAGS_URLS[2]]: { status: 500 } },
    });

    await expect(resolveLatestOpenCode(2, http)).rejects.toThrow(/HTTP 500/);
  });
});
