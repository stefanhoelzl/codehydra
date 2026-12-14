/**
 * Focused tests for forwardRequest: the body of a forwarded request is read
 * before Electron's session.fetch sees it, so an unreadable body fails the
 * request instead of leaving an unhandled rejection and a hung request.
 */

import { describe, it, expect, vi } from "vitest";
import { forwardRequest, type ForwardFetch } from "./forward-request";

/** A body whose read fails, as a Blob backed by a changed file does in Electron. */
function unreadableBody(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull() {
      throw new Error("Could not get blob data");
    },
  });
}

function okFetch(): ForwardFetch & ReturnType<typeof vi.fn> {
  return vi.fn(async () => new Response("forwarded", { status: 200 }));
}

describe("forwardRequest", () => {
  it("fails the request without forwarding it when the body cannot be read", async () => {
    const fetch = okFetch();
    const onUnreadableBody = vi.fn();
    const request = new Request("https://example.com/upload", {
      method: "POST",
      body: unreadableBody(),
      duplex: "half",
    } as RequestInit);

    const response = await forwardRequest(request, fetch, onUnreadableBody);

    expect(response.type).toBe("error");
    expect(fetch).not.toHaveBeenCalled();
    expect(onUnreadableBody).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Could not get blob data" })
    );
  });

  it("forwards a readable body in full, keeping method, url and headers", async () => {
    const fetch = okFetch();
    const onUnreadableBody = vi.fn();
    const request = new Request("https://example.com/upload", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-probe": "1" },
      body: new Blob(["hello blob"]),
    });

    const response = await forwardRequest(request, fetch, onUnreadableBody);

    expect(await response.text()).toBe("forwarded");
    expect(onUnreadableBody).not.toHaveBeenCalled();
    const forwarded = fetch.mock.calls[0]?.[0] as Request;
    expect(forwarded.method).toBe("PUT");
    expect(forwarded.url).toBe("https://example.com/upload");
    expect(forwarded.headers.get("x-probe")).toBe("1");
    expect(await forwarded.text()).toBe("hello blob");
  });

  it("forwards a bodiless request as is", async () => {
    const fetch = okFetch();
    const request = new Request("https://example.com/page");

    await forwardRequest(request, fetch, vi.fn());

    expect(fetch).toHaveBeenCalledWith(request);
  });
});
