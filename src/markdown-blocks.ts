/**
 * Splits a streaming Markdown message into frozen top-level blocks that can be
 * memoized across streaming deltas, plus a trailing live tail that re-parses as
 * new tokens arrive.
 *
 * Conservative by design: any syntax that can span blank lines or depend on
 * definitions later in the document (fenced code, display math, loose lists,
 * reference link definitions, footnotes, Setext underlines) is kept intact or
 * falls back to single-block rendering.
 */

export type StreamingMarkdownChunks = {
  stableBlocks: string[];
  tail: string;
};

/** Only split once a streaming message is long enough to benefit from chunking. */
export const MIN_CHUNKED_MARKDOWN_LENGTH = 400;

const FOOTNOTE_PATTERN = /^[ ]{0,3}\[\^[^\]]+\]/m;
const REFERENCE_DEF_PATTERN = /^[ ]{0,3}\[[^\]\r\n]+\]:[ \t]*\S/m;
const OPENING_FENCE_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const STANDALONE_MATH_FENCE_PATTERN = /^[ ]{0,3}\$\$[ \t]*$/;
const ORDERED_LIST_PATTERN = /^[ ]{0,3}\d{1,9}[.)](?:[ \t]|$)/;
const UNORDERED_LIST_PATTERN = /^[ ]{0,3}[-+*](?:[ \t]+|$)/;
const BLOCKQUOTE_PATTERN = /^[ ]{0,3}>/;
const SETEXT_UNDERLINE_PATTERN = /^[ ]{0,3}(?:=+|-+)[ \t]*$/;
const INDENTED_CONTINUATION_PATTERN = /^(?:[ ]{2,}|\t)/;

function isListLine(line: string): boolean {
  return ORDERED_LIST_PATTERN.test(line) || UNORDERED_LIST_PATTERN.test(line);
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmedStart = line.replace(/^[ ]{0,3}/, "");
  if (!trimmedStart.startsWith(fenceChar.repeat(fenceLen))) return false;
  let idx = 0;
  while (idx < trimmedStart.length && trimmedStart[idx] === fenceChar) idx += 1;
  return trimmedStart.slice(idx).trim().length === 0;
}

export function splitStableMarkdownBlocks(
  markdown: string,
  minLength: number = MIN_CHUNKED_MARKDOWN_LENGTH,
): StreamingMarkdownChunks {
  if (markdown.length < minLength) {
    return { stableBlocks: [], tail: markdown };
  }
  if (FOOTNOTE_PATTERN.test(markdown) || REFERENCE_DEF_PATTERN.test(markdown)) {
    return { stableBlocks: [], tail: markdown };
  }

  const lines = markdown.split("\n");
  // Find every top-level blank-line range outside fenced code and $$ math.
  let inFence: { char: string; len: number } | null = null;
  let inMathBlock = false;
  const splitIndices: number[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (inFence) {
      if (isClosingFence(line, inFence.char, inFence.len)) {
        inFence = null;
      }
      continue;
    }

    if (inMathBlock) {
      if (STANDALONE_MATH_FENCE_PATTERN.test(line)) {
        inMathBlock = false;
      }
      continue;
    }

    const fenceMatch = line.match(OPENING_FENCE_PATTERN);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2] ?? "";
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (marker[0] !== "`" || !info.includes("`")) {
        inFence = { char: marker[0], len: marker.length };
        continue;
      }
    }

    if (STANDALONE_MATH_FENCE_PATTERN.test(line)) {
      inMathBlock = true;
      continue;
    }

    if (line.trim() !== "") continue;

    // Locate the previous non-blank line and the next non-blank line around
    // this blank-line run. Only the first blank line in a run starts a check.
    if (i > 0 && lines[i - 1].trim() === "") continue;

    let prevIdx = i - 1;
    while (prevIdx >= 0 && lines[prevIdx].trim() === "") prevIdx -= 1;
    if (prevIdx < 0) continue;

    let nextIdx = i + 1;
    while (nextIdx < lines.length && lines[nextIdx].trim() === "") nextIdx += 1;
    if (nextIdx >= lines.length) {
      // Trailing blank lines at the end of the stream: keep the preceding block
      // in the tail until a following non-blank line proves it is closed.
      continue;
    }

    const prevLine = lines[prevIdx];
    const nextLine = lines[nextIdx];

    // Never split across loose lists, list continuations, indented code,
    // adjacent blockquotes, or Setext heading underlines.
    if (SETEXT_UNDERLINE_PATTERN.test(nextLine)) continue;
    if (INDENTED_CONTINUATION_PATTERN.test(nextLine)) continue;
    if (isListLine(prevLine) && isListLine(nextLine)) continue;
    if (BLOCKQUOTE_PATTERN.test(prevLine) && BLOCKQUOTE_PATTERN.test(nextLine)) continue;

    // Also inspect the start of the preceding block in case it began as a list
    // whose last line was an indented continuation followed by another list item.
    const blockStart = splitIndices.length > 0 ? splitIndices[splitIndices.length - 1] : 0;
    let firstNonBlank = blockStart;
    while (firstNonBlank < prevIdx && lines[firstNonBlank].trim() === "") firstNonBlank += 1;
    if (isListLine(lines[firstNonBlank]) && isListLine(nextLine)) continue;

    splitIndices.push(nextIdx);
  }

  if (splitIndices.length === 0) {
    return { stableBlocks: [], tail: markdown };
  }

  const stableBlocks: string[] = [];
  let cursor = 0;
  for (const nextStart of splitIndices) {
    const block = lines.slice(cursor, nextStart).join("\n").trimEnd();
    if (block.length > 0) {
      stableBlocks.push(block);
    }
    cursor = nextStart;
  }
  const tail = lines.slice(cursor).join("\n");
  return { stableBlocks, tail };
}
