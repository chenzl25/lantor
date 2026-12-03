export type TimedLruEntry = {
  lastTouchedAt: number;
};

/**
 * Evicts expired and excess oldest entries from an insertion-ordered Map
 * (oldest at head, newest at tail) in amortized O(1) per entry without copying
 * or sorting the whole collection on every scroll event.
 */
export function pruneTimedLruInPlace<T extends TimedLruEntry>(
  entries: Map<string, T>,
  now: number,
  ttlMs: number,
  maxEntries: number,
): boolean {
  let removed = false;
  for (const [key, entry] of entries) {
    if (entries.size > maxEntries || now - entry.lastTouchedAt > ttlMs) {
      entries.delete(key);
      removed = true;
    } else {
      break;
    }
  }
  return removed;
}

/**
 * Updates `key` as the most recently touched entry in-place and evicts stale
 * or excess entries from the head of the Map.
 */
export function touchTimedLruInPlace<T extends TimedLruEntry>(
  entries: Map<string, T>,
  key: string,
  value: T,
  now: number,
  ttlMs: number,
  maxEntries: number,
): void {
  entries.delete(key);
  entries.set(key, value);
  pruneTimedLruInPlace(entries, now, ttlMs, maxEntries);
}
