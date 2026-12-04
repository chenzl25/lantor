import assert from "node:assert/strict";
import test from "node:test";
import { splitStableMarkdownBlocks } from "../src/markdown-blocks";

test("keeps short markdown unsplit below threshold", () => {
  const md = "Para 1\n\nPara 2";
  assert.deepEqual(splitStableMarkdownBlocks(md), { stableBlocks: [], tail: md });
});

test("splits closed top-level paragraphs and keeps the growing tail stable across deltas", () => {
  const prefix = [
    "# Overview",
    "",
    "First completed paragraph with enough text to pass the threshold.",
    "",
    "Second completed paragraph with details.",
    "",
    "",
  ].join("\n");

  const step1 = splitStableMarkdownBlocks(`${prefix}Third paragraph start`, 10);
  const step2 = splitStableMarkdownBlocks(`${prefix}Third paragraph start and more tokens`, 10);

  assert.deepEqual(step1.stableBlocks, [
    "# Overview",
    "First completed paragraph with enough text to pass the threshold.",
    "Second completed paragraph with details.",
  ]);
  assert.deepEqual(step2.stableBlocks, step1.stableBlocks);
  assert.equal(step1.tail, "Third paragraph start");
  assert.equal(step2.tail, "Third paragraph start and more tokens");
});

test("never splits inside fenced code blocks containing blank lines or nested shorter fences", () => {
  const md = [
    "Intro paragraph.",
    "",
    "````markdown",
    "```rust",
    "fn main() {",
    "",
    "    println!(\"hi\");",
    "}",
    "```",
    "````",
    "",
    "Closing paragraph.",
  ].join("\n");

  const chunks = splitStableMarkdownBlocks(md, 10);
  assert.deepEqual(chunks.stableBlocks, [
    "Intro paragraph.",
    [
      "````markdown",
      "```rust",
      "fn main() {",
      "",
      "    println!(\"hi\");",
      "}",
      "```",
      "````",
    ].join("\n"),
  ]);
  assert.equal(chunks.tail, "Closing paragraph.");
});

test("keeps unclosed fenced code block in the tail", () => {
  const md = [
    "Intro.",
    "",
    "```ts",
    "const a = 1;",
    "",
    "const b = 2;",
  ].join("\n");

  const chunks = splitStableMarkdownBlocks(md, 10);
  assert.deepEqual(chunks.stableBlocks, ["Intro."]);
  assert.equal(chunks.tail, "```ts\nconst a = 1;\n\nconst b = 2;");
});

test("never splits inside display math blocks", () => {
  const md = [
    "Before math.",
    "",
    "$$",
    "a + b = c",
    "",
    "d + e = f",
    "$$",
    "",
    "After math.",
  ].join("\n");

  const chunks = splitStableMarkdownBlocks(md, 10);
  assert.deepEqual(chunks.stableBlocks, [
    "Before math.",
    "$$\na + b = c\n\nd + e = f\n$$",
  ]);
  assert.equal(chunks.tail, "After math.");
});

test("keeps loose lists and indented list continuations in one block", () => {
  const md = [
    "Summary:",
    "",
    "1. First item",
    "",
    "   Continued paragraph for item one.",
    "",
    "2. Second item",
    "",
    "Done.",
  ].join("\n");

  const chunks = splitStableMarkdownBlocks(md, 10);
  assert.deepEqual(chunks.stableBlocks, [
    "Summary:",
    "1. First item\n\n   Continued paragraph for item one.\n\n2. Second item",
  ]);
  assert.equal(chunks.tail, "Done.");
});

test("falls back to unified rendering when reference link definitions or footnotes exist", () => {
  const withRef = "See [docs][ref].\n\nMore prose.\n\n[ref]: https://example.com";
  assert.deepEqual(splitStableMarkdownBlocks(withRef, 10), {
    stableBlocks: [],
    tail: withRef,
  });

  const withFootnote = "Claim[^1].\n\nMore prose.\n\n[^1]: Source.";
  assert.deepEqual(splitStableMarkdownBlocks(withFootnote, 10), {
    stableBlocks: [],
    tail: withFootnote,
  });
});

test("does not freeze trailing block when stream ends on blank lines", () => {
  const md = "First block.\n\nSecond block.\n\n";
  const chunks = splitStableMarkdownBlocks(md, 10);
  assert.deepEqual(chunks.stableBlocks, ["First block."]);
  assert.equal(chunks.tail, "Second block.\n\n");
});
