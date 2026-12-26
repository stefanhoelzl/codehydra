import { describe, it, expect } from "vitest";
import {
  BROWSER_TAB_PATTERN,
  browserFrameName,
  browserFramePatterns,
  browserTabName,
  fromFrameUrl,
  matchesAnyBrowserPattern,
  matchesBrowserPattern,
  toFrameUrl,
} from "./browser";

describe("browserTabName", () => {
  it("names a url's tab the same every time, as a valid handle", () => {
    const name = browserTabName("http://127.0.0.1:5173/");
    expect(name).toMatch(/^tab-[0-9a-f]{8}$/);
    expect(name).toMatch(BROWSER_TAB_PATTERN);
    expect(browserTabName("http://127.0.0.1:5173/")).toBe(name);
  });

  it("tells urls apart", () => {
    const urls = ["file:///r.html", "file:///r.html?a", "file:///s.html"];
    expect(new Set(urls.map(browserTabName)).size).toBe(urls.length);
  });

  it("ignores the fragment", () => {
    const urls = ["file:///r.html", "file:///r.html#", "file:///r.html#a", "file:///r.html#b"];
    expect(new Set(urls.map(browserTabName)).size).toBe(1);
  });
});

describe("browser frame names", () => {
  it("round-trips the patterns", () => {
    const name = browserFrameName(["*.github.com", "localhost:8080"]);
    expect(browserFramePatterns(name)).toEqual(["*.github.com", "localhost:8080"]);
  });

  it("marks a page with no patterns", () => {
    expect(browserFramePatterns(browserFrameName([]))).toEqual([]);
  });

  it("does not take other frames for browser pages", () => {
    expect(browserFramePatterns("")).toBeNull();
    expect(browserFramePatterns("codehydra-browserish")).toBeNull();
    expect(browserFramePatterns("codehydra-browser:not json")).toBeNull();
  });
});

describe("frame URLs", () => {
  it("rewrites a local file to the local-file host and back", () => {
    const frame = toFrameUrl("file:///home/me/site/index.html?x=1#top");
    expect(frame).toBe("https://file.codehydra.invalid/home/me/site/index.html?x=1#top");
    expect(fromFrameUrl(frame)).toBe("file:///home/me/site/index.html?x=1#top");
  });

  it("loads a blank page from the blank host, so it gets a process of its own", () => {
    expect(toFrameUrl("about:blank")).toBe("https://blank.codehydra.invalid/");
    expect(fromFrameUrl("https://blank.codehydra.invalid/")).toBe("about:blank");
  });

  it("keeps a Windows drive in the path", () => {
    const frame = toFrameUrl("file:///C:/site/index.html");
    expect(frame).toBe("https://file.codehydra.invalid/C:/site/index.html");
    expect(fromFrameUrl(frame)).toBe("file:///C:/site/index.html");
  });

  it("leaves web pages and UNC files alone", () => {
    expect(toFrameUrl("http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/");
    expect(toFrameUrl("file://server/share/a.html")).toBe("file://server/share/a.html");
    expect(fromFrameUrl("https://example.com/")).toBe("https://example.com/");
  });
});

describe("system-browser patterns", () => {
  it.each([
    ["github.com", "https://github.com/x", true],
    ["github.com", "https://gist.github.com/x", false],
    ["*.github.com", "https://gist.github.com/x", true],
    ["*.github.com", "https://github.com/x", false],
    ["GitHub.com", "https://github.com/", true],
    ["github.com/login/*", "https://github.com/login/oauth/authorize", true],
    ["github.com/login/*", "https://github.com/settings", false],
    ["github.com/login", "https://github.com/login", true],
    ["localhost:8080", "http://localhost:8080/app", true],
    ["localhost:8080", "http://localhost:3000/app", false],
    ["localhost", "http://localhost:3000/app", true],
    ["https://accounts.google.com", "https://accounts.google.com/o/oauth2", true],
    ["*", "file:///home/me/a.html", false],
    ["", "https://example.com/", false],
  ])("%s against %s → %s", (pattern, url, expected) => {
    expect(matchesBrowserPattern(url, pattern)).toBe(expected);
  });

  it("matches when any pattern does", () => {
    expect(matchesAnyBrowserPattern("https://a.example/", ["b.example", "a.example"])).toBe(true);
    expect(matchesAnyBrowserPattern("https://a.example/", [])).toBe(false);
  });
});

describe("tab handles", () => {
  it("allows letters, digits, - and _", () => {
    expect(BROWSER_TAB_PATTERN.test("dev-server_2")).toBe(true);
    expect(BROWSER_TAB_PATTERN.test("dev server")).toBe(false);
    expect(BROWSER_TAB_PATTERN.test("")).toBe(false);
  });
});
