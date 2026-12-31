import assert from "node:assert/strict";
import test from "node:test";

import { formatRecordingTime, insertTranscript, microphoneErrorMessage, recordingType } from "../src/voice-input";

/** In a draft, `|` is the caret or `[…]` the selection. In the result, `|` is the caret. */
function dictate(draft: string, transcript: string) {
  const start = draft.search(/[|[]/);
  const plain = draft.replace(/[|[\]]/g, "");
  const end = draft.includes("[") ? draft.indexOf("]") - 1 : start;
  const { value, cursor } = insertTranscript(plain, transcript, start, end);
  return `${value.slice(0, cursor)}|${value.slice(cursor)}`;
}

test("a transcript is spaced from the words around it", () => {
  assert.equal(dictate("|", " Ship it. "), "Ship it.|");
  assert.equal(dictate("Please|", "ship it"), "Please ship it|");
  assert.equal(dictate("Please |", "ship it"), "Please ship it|");
  assert.equal(dictate("Please| today", "ship it"), "Please ship it| today");
  assert.equal(dictate("Please |today", "ship it"), "Please ship it| today");
  assert.equal(dictate("Please [wait] today", "ship it"), "Please ship it| today");
  assert.equal(dictate("Done (|)", "ship it"), "Done (ship it|)");
  assert.equal(dictate("Done.\n|", "ship it"), "Done.\nship it|");
});

test("Chinese text gets no spaces", () => {
  assert.equal(dictate("先看一下|", "然后合并"), "先看一下然后合并|");
  assert.equal(dictate("先看一下，|", "Lantor 的改动"), "先看一下，Lantor 的改动|");
  assert.equal(dictate("看 CI|再合并", "和 benchmark"), "看 CI和 benchmark|再合并");
});

test("an empty transcript changes nothing", () => {
  assert.deepEqual(insertTranscript("Keep [this]", "  ", 5, 11), { value: "Keep [this]", cursor: 11 });
  assert.deepEqual(insertTranscript("Draft", "more"), { value: "Draft more", cursor: 10 }, "the end is the default place");
});

test("recordings use the first type the browser supports", () => {
  assert.equal(recordingType(() => true), "audio/webm;codecs=opus");
  assert.equal(recordingType((type) => type === "audio/mp4"), "audio/mp4");
  assert.equal(recordingType(() => false), null);
});

test("microphone errors and times are readable", () => {
  assert.match(microphoneErrorMessage(new DOMException("x", "NotAllowedError")), /allow microphone access/);
  assert.equal(microphoneErrorMessage(new DOMException("x", "NotFoundError")), "no microphone found");
  assert.equal(microphoneErrorMessage(new DOMException("in use", "NotReadableError")), "in use");
  assert.deepEqual([0, 9_999, 61_000, 300_000].map(formatRecordingTime), ["0:00", "0:09", "1:01", "5:00"]);
});
