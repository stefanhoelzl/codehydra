import { describe, it, expect } from "vitest";
import { parseBrowserAddress } from "./browser-address";

const parse = (input: string) => parseBrowserAddress(input, "/home/me");

describe("parseBrowserAddress", () => {
  it.each([
    ["https://example.com/a", "https://example.com/a"],
    ["file:///tmp/a.html", "file:///tmp/a.html"],
    ["about:blank", "about:blank"],
    ["mailto:me@example.com", "mailto:me@example.com"],
    ["localhost:3000", "http://localhost:3000/"],
    ["127.0.0.1:8080/app", "http://127.0.0.1:8080/app"],
    ["devbox:9000", "http://devbox:9000/"],
    ["example.com:8080", "http://example.com:8080/"],
  ])("%s is the url %s", (input, url) => {
    expect(parse(input)).toEqual({ kind: "url", url });
  });

  it.each([
    ["/tmp/site/index.html", "/tmp/site/index.html"],
    ["~", "/home/me"],
    ["~/site/", "/home/me/site/"],
    ["C:\\site\\index.html", "C:\\site\\index.html"],
    ["\\\\server\\share", "\\\\server\\share"],
  ])("%s is the path %s", (input, path) => {
    expect(parse(input)).toEqual({ kind: "path", path });
  });

  it.each([
    ["localhost", "http://localhost/"],
    ["[::1]:3000", "http://[::1]:3000/"],
    ["google.de", "https://google.de/"],
    ["example.com/index.html", "https://example.com/index.html"],
    ["notes.md", "https://notes.md/"],
    ["report.html", null],
    ["./notes.md", null],
    ["../notes.md", null],
    ["out/report.html", null],
    ["not a url", null],
  ])("%s is a relative path, or the host %s", (input, host) => {
    expect(parse(input)).toEqual({ kind: "relative", path: input, host });
  });

  it("refuses a url that does not parse", () => {
    expect(parse("http://")).toEqual({ kind: "invalid" });
  });
});
