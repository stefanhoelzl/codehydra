import { describe, it, expect } from "vitest";
import { addressToUrl, type AddressEnv } from "./address";

const env: AddressEnv = { home: "/home/me", toFileUrl: (path) => `file://${path}` };

describe("addressToUrl", () => {
  it.each([
    ["https://example.com/a", "https://example.com/a"],
    ["  http://127.0.0.1:5173  ", "http://127.0.0.1:5173/"],
    ["file:///tmp/a.html", "file:///tmp/a.html"],
    ["about:blank", "about:blank"],
    ["localhost:3000", "http://localhost:3000/"],
    ["127.0.0.1:8080/app", "http://127.0.0.1:8080/app"],
    ["devbox:9000", "http://devbox:9000/"],
    ["example.com", "https://example.com/"],
    ["docs.example.com/guide?x=1", "https://docs.example.com/guide?x=1"],
    ["/tmp/site/index.html", "file:///tmp/site/index.html"],
    ["~", "file:///home/me"],
    ["~/site/", "file:///home/me/site/"],
  ])("%j → %s", (input, url) => {
    expect(addressToUrl(input, env)).toBe(url);
  });

  it("reads a Windows drive as a path, not a scheme", () => {
    expect(
      addressToUrl("C:\\site\\index.html", {
        home: "C:\\Users\\me",
        toFileUrl: (p) => `file:///${p}`,
      })
    ).toBe("file:///C:\\site\\index.html");
  });

  it.each([[""], ["   "], ["not a url"], ["report"]])("%j loads nothing", (input) => {
    expect(addressToUrl(input, env)).toBeNull();
  });
});
