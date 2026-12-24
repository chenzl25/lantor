import { useEffect, useRef, useState } from "react";

function cachedValue(storageKey: string) {
  try { return window.localStorage.getItem(storageKey); } catch { return null; }
}

/**
 * A display preference the owner shares across every device on this Lantor.
 *
 * The backend copy wins once it exists. `localStorage` caches the last value
 * shown, so the next start paints with it before the backend answers, and a
 * device keeps its own earlier choice until the owner first changes the
 * preference anywhere. A choice made here shows at once and falls back to the
 * backend's value if saving fails.
 *
 * `parse` returns null for a missing value or one this build does not know.
 * `save` resolves after `serverValue` holds the saved value.
 */
export function useSyncedPreference<T extends string>({ storageKey, serverValue, fallback, parse, save }: {
  storageKey: string;
  serverValue: string | null | undefined;
  fallback: T;
  parse: (value: string | null | undefined) => T | null;
  save: (value: T) => Promise<void>;
}): [T, (value: T) => void] {
  const [cached, setCached] = useState<T>(() => parse(cachedValue(storageKey)) ?? fallback);
  const [unsaved, setUnsaved] = useState<T | null>(null);
  const latestSaveRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const shared = parse(serverValue);
  const value = unsaved ?? shared ?? cached;

  useEffect(() => {
    // Keep the last shared value on screen if the backend copy goes away.
    if (shared) setCached(shared);
  }, [shared]);

  useEffect(() => {
    try { window.localStorage.setItem(storageKey, value); } catch { /* The session keeps the value. */ }
  }, [storageKey, value]);

  function change(next: T) {
    if (next === value) return;
    setUnsaved(next);
    const saveNumber = ++latestSaveRef.current;
    // One at a time, so the last choice is also the last one stored.
    saveQueueRef.current = saveQueueRef.current
      .then(() => save(next))
      .catch(() => { /* The caller reports it; the choice is dropped below. */ })
      .then(() => {
        if (latestSaveRef.current === saveNumber) setUnsaved(null);
      });
  }

  return [value, change];
}
