import { describe, it, expect } from "vitest";
import { scanTranscriptTitles, sessionTitle } from "./transcript-title";

const line = (entry: Record<string, unknown>): string => `${JSON.stringify(entry)}\n`;

describe("scanTranscriptTitles", () => {
  it("returns the last title of each kind", () => {
    const chunk = Buffer.from(
      line({ type: "ai-title", aiTitle: "First" }) +
        line({ type: "user", message: { content: "hi" } }) +
        line({ type: "custom-title", customTitle: "Mine" }) +
        line({ type: "ai-title", aiTitle: "Second" })
    );

    expect(scanTranscriptTitles(chunk)).toEqual({
      consumed: chunk.length,
      customTitle: "Mine",
      aiTitle: "Second",
    });
  });

  it("stops at the last newline, leaving a partial line unread", () => {
    const whole = line({ type: "ai-title", aiTitle: "Done" });
    const chunk = Buffer.from(whole + '{"type":"ai-title","aiT');

    const scan = scanTranscriptTitles(chunk);

    expect(scan.consumed).toBe(Buffer.byteLength(whole));
    expect(scan.aiTitle).toBe("Done");
  });

  it("consumes nothing from a chunk without a newline", () => {
    expect(scanTranscriptTitles(Buffer.from('{"type":"ai-title"'))).toEqual({
      consumed: 0,
      customTitle: undefined,
      aiTitle: undefined,
    });
  });

  it("keeps a cleared custom title as empty", () => {
    const scan = scanTranscriptTitles(Buffer.from(line({ type: "custom-title", customTitle: "" })));

    expect(scan.customTitle).toBe("");
  });

  it("skips lines that are not JSON or carry no string title", () => {
    const chunk = Buffer.from(
      'not json but has -title" in it\n' +
        line({ type: "ai-title", aiTitle: 42 }) +
        line({ type: "x-title", aiTitle: "Wrong type" })
    );

    expect(scanTranscriptTitles(chunk)).toMatchObject({
      customTitle: undefined,
      aiTitle: undefined,
    });
  });

  it("counts consumed bytes, not characters", () => {
    const chunk = Buffer.from(line({ type: "ai-title", aiTitle: "Überblick" }));

    expect(scanTranscriptTitles(chunk)).toMatchObject({
      consumed: chunk.length,
      aiTitle: "Überblick",
    });
  });
});

describe("sessionTitle", () => {
  it("prefers the custom title", () => {
    expect(sessionTitle("Mine", "Generated")).toBe("Mine");
  });

  it("falls back to the generated title when the custom one is absent or cleared", () => {
    expect(sessionTitle(undefined, "Generated")).toBe("Generated");
    expect(sessionTitle("", "Generated")).toBe("Generated");
    expect(sessionTitle("   ", " Generated ")).toBe("Generated");
  });

  it("is undefined without either", () => {
    expect(sessionTitle(undefined, undefined)).toBeUndefined();
    expect(sessionTitle("", " ")).toBeUndefined();
  });
});
