/**
 * Reading a Claude session's title from its transcript.
 *
 * Claude writes a session's titles into the transcript JSONL (checked on
 * 2.1.337): `{"type":"ai-title","aiTitle":…}`, the title it generates a few
 * seconds into the first turn, and `{"type":"custom-title","customTitle":…}`,
 * one the user gave with `/rename` (an empty one clears it). Both are written
 * again after every prompt, so the bytes a turn appended hold the session's
 * current titles. Claude shows the custom title over the generated one.
 */

/** The titles one stretch of a transcript sets, each the last it holds. */
export interface TranscriptTitleScan {
  /**
   * How many bytes of the chunk are whole lines: everything up to and
   * including its last newline. The rest is a line still being written.
   */
  readonly consumed: number;
  /** The last `custom-title`: "" when it clears it, undefined when there is none. */
  readonly customTitle: string | undefined;
  /** The last `ai-title`, undefined when there is none. */
  readonly aiTitle: string | undefined;
}

const NEWLINE = 0x0a;

/** Only lines holding this can be a title line; the rest is never parsed. */
const TITLE_LINE_MARKER = '-title"';

/**
 * Scan a chunk of a transcript, starting at a line's start, for its title
 * lines. Lines that are not valid JSON are skipped.
 */
export function scanTranscriptTitles(chunk: Buffer): TranscriptTitleScan {
  const end = chunk.lastIndexOf(NEWLINE);
  const consumed = end + 1;
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  for (const line of chunk.toString("utf-8", 0, consumed).split("\n")) {
    if (!line.includes(TITLE_LINE_MARKER)) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record.type === "custom-title" && typeof record.customTitle === "string") {
      customTitle = record.customTitle;
    } else if (record.type === "ai-title" && typeof record.aiTitle === "string") {
      aiTitle = record.aiTitle;
    }
  }
  return { consumed, customTitle, aiTitle };
}

/**
 * The title a session shows, the way Claude picks it: the custom title, else
 * the generated one. Trimmed; undefined when it has neither.
 */
export function sessionTitle(
  customTitle: string | undefined,
  aiTitle: string | undefined
): string | undefined {
  const title = customTitle?.trim() || aiTitle?.trim();
  return title ? title : undefined;
}
