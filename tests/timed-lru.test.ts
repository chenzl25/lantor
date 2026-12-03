import assert from "node:assert/strict";
import test from "node:test";
import { pruneTimedLruInPlace, touchTimedLruInPlace } from "../src/timed-lru";

test("timed LRU maintains recency order and evicts oldest and expired entries in place", () => {
  const cache = new Map<string, { value: number; lastTouchedAt: number }>();
  touchTimedLruInPlace(cache, "a", { value: 1, lastTouchedAt: 100 }, 100, 1000, 3);
  touchTimedLruInPlace(cache, "b", { value: 2, lastTouchedAt: 200 }, 200, 1000, 3);
  touchTimedLruInPlace(cache, "c", { value: 3, lastTouchedAt: 300 }, 300, 1000, 3);
  assert.deepEqual([...cache.keys()], ["a", "b", "c"]);

  // Re-touching "a" moves it to the newest tail so "b" is evicted next.
  touchTimedLruInPlace(cache, "a", { value: 10, lastTouchedAt: 400 }, 400, 1000, 3);
  assert.deepEqual([...cache.keys()], ["b", "c", "a"]);

  touchTimedLruInPlace(cache, "d", { value: 4, lastTouchedAt: 500 }, 500, 1000, 3);
  assert.deepEqual([...cache.keys()], ["c", "a", "d"]);
  assert.equal(cache.get("a")?.value, 10);

  // Entries older than TTL are evicted from the head while fresher entries remain.
  const removed = pruneTimedLruInPlace(cache, 1450, 1000, 3);
  assert.equal(removed, true);
  assert.deepEqual([...cache.keys()], ["d"]);
  assert.equal(pruneTimedLruInPlace(cache, 1450, 1000, 3), false);
});
