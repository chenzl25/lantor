import assert from "node:assert/strict";
import test from "node:test";
import {
  CodeAnnotationStore,
  defaultAnnotationTarget,
  formatAnnotationRef,
  formatCodeAnnotationsMessage,
  formatLineRange,
} from "../src/code-annotations";

test("CodeAnnotationStore scopes notifications by surface and block and clears cleanly", () => {
  const store = new CodeAnnotationStore();
  let surfaceNotifications = 0;
  let blockANotifications = 0;
  let blockBNotifications = 0;

  const unsubSurface = store.subscribeSurface("channel:c1", () => { surfaceNotifications += 1; });
  const unsubBlockA = store.subscribeBlock("msg:1:code:0", () => { blockANotifications += 1; });
  const unsubBlockB = store.subscribeBlock("msg:2:code:0", () => { blockBNotifications += 1; });

  const first = store.add({
    surfaceKey: "channel:c1",
    blockKey: "msg:1:code:0",
    location: "src/lib.rs",
    language: "rust",
    isDiff: false,
    startLine: 10,
    endLine: 12,
    startRow: 0,
    endRow: 2,
    snippet: "let x = 1;",
    comment: "  Use BEGIN IMMEDIATE here  ",
    authorHandle: "Theo",
  });

  assert.equal(first.comment, "Use BEGIN IMMEDIATE here");
  assert.equal(surfaceNotifications, 1);
  assert.equal(blockANotifications, 1);
  assert.equal(blockBNotifications, 0);
  assert.equal(store.getForSurface("channel:c1").length, 1);
  assert.equal(store.getForBlock("msg:1:code:0").length, 1);

  store.add({
    surfaceKey: "channel:c1",
    blockKey: "msg:2:code:0",
    location: "src/web.rs",
    language: "rust",
    isDiff: true,
    startLine: 44,
    endLine: 44,
    startRow: 3,
    endRow: 3,
    snippet: "+let ok = true;",
    comment: "Handle error path",
    authorHandle: "Neon",
  });
  assert.equal(blockBNotifications, 1);

  store.remove(first.id);
  assert.equal(store.getForSurface("channel:c1").length, 1);
  assert.equal(store.getForBlock("msg:1:code:0").length, 0);

  store.clearSurface("channel:c1");
  assert.equal(store.getForSurface("channel:c1").length, 0);
  assert.equal(store.getForBlock("msg:2:code:0").length, 0);

  unsubSurface();
  unsubBlockA();
  unsubBlockB();
});

test("formatCodeAnnotationsMessage builds concise agent-ready single and batched markdown", () => {
  assert.equal(formatLineRange(12, 12), "L12");
  assert.equal(formatLineRange(15, 11), "L11-L15");

  const store = new CodeAnnotationStore();
  const one = store.add({
    surfaceKey: "thread:c1:r1",
    blockKey: "b1",
    location: "core/src/strategy.rs",
    language: "rust",
    isDiff: true,
    startLine: 11,
    endLine: 12,
    startRow: 1,
    endRow: 2,
    snippet: "-    let delete = false;\n+    let delete = !filters.is_empty();",
    comment: "Guard empty filters explicitly",
    authorHandle: "Theo",
  });

  assert.equal(formatAnnotationRef(one), "core/src/strategy.rs#L11-L12");
  const singleFormatted = formatCodeAnnotationsMessage([one], "Theo");
  assert.ok(singleFormatted.startsWith("@Theo Please check `core/src/strategy.rs#L11-L12`"));
  assert.ok(singleFormatted.includes("```diff rust\n-    let delete = false;"));
  assert.ok(singleFormatted.includes("> Guard empty filters explicitly"));

  const two = store.add({
    surfaceKey: "thread:c1:r1",
    blockKey: "b2",
    location: "src/cache.ts",
    language: "typescript",
    isDiff: false,
    startLine: 42,
    endLine: 42,
    startRow: 0,
    endRow: 0,
    snippet: "const BATCH = 20;",
    comment: "Cap mobile batches at 12",
    authorHandle: "Neon",
  });

  const batchFormatted = formatCodeAnnotationsMessage([one, two], "@Neon");
  assert.ok(batchFormatted.startsWith("@Neon Please address these 2 code review notes:"));
  assert.ok(batchFormatted.includes("1. `core/src/strategy.rs#L11-L12`"));
  assert.ok(batchFormatted.includes("2. `src/cache.ts#L42`"));
  assert.ok(batchFormatted.includes("```typescript\nconst BATCH = 20;\n```"));
  assert.equal(defaultAnnotationTarget([one, two], ["Theo", "Neon"]), "Neon");
  assert.equal(defaultAnnotationTarget([one], ["arch"]), "arch");
});
