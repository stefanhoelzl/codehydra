import { describe, expect, it } from "vitest";
import { formatDuration, parseDuration } from "./duration";

describe("parseDuration", () => {
  it("reads a whole number with one unit", () => {
    expect(parseDuration("90s")).toBe(90);
    expect(parseDuration("30m")).toBe(30 * 60);
    expect(parseDuration("12h")).toBe(12 * 3600);
    expect(parseDuration("10d")).toBe(10 * 86400);
    expect(parseDuration("2w")).toBe(14 * 86400);
    expect(parseDuration(" 5m ")).toBe(300);
  });

  it("refuses anything else, and zero", () => {
    for (const text of ["", "10", "1.5h", "1h30m", "-1h", "0s", "10x", "never"]) {
      expect(parseDuration(text)).toBeUndefined();
    }
  });
});

describe("formatDuration", () => {
  it("uses the largest whole unit up to days", () => {
    expect(formatDuration(14 * 86400)).toBe("14d");
    expect(formatDuration(36 * 3600)).toBe("36h");
    expect(formatDuration(90 * 60)).toBe("90m");
    expect(formatDuration(45)).toBe("45s");
  });
});
