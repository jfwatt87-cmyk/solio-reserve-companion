// The guest's bird ticks: a set of species ids kept on this phone only.
// Stored as {"v":1,"ids":[...]}: ids only, never a time or a place (rhino rule; tools/checklist tests guard it).
// Nothing here throws: private browsing and blocked storage fall back to ticks that last for the session.

export const SEEN_KEY = "solio-checklist-seen-v1";

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

/** The browser's localStorage, or null if reaching it throws (private mode, blocked). */
export function seenStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Seen ids that still exist on the list. Missing, corrupt or foreign data gives an empty set. */
export function loadSeen(store: StorageLike | null, validIds: ReadonlySet<string>): Set<string> {
  try {
    const data = JSON.parse(store?.getItem(SEEN_KEY) ?? "null");
    if (data?.v !== 1 || !Array.isArray(data.ids)) return new Set();
    return new Set(data.ids.filter((id: unknown): id is string => typeof id === "string" && validIds.has(id)));
  } catch {
    return new Set();
  }
}

/** Save the ticks; false if the write failed (no storage, quota, private mode). */
export function saveSeen(store: StorageLike | null, seen: ReadonlySet<string>): boolean {
  try {
    if (!store) return false;
    if (seen.size) store.setItem(SEEN_KEY, JSON.stringify({ v: 1, ids: [...seen] }));
    else store.removeItem(SEEN_KEY);
    return true;
  } catch {
    return false;
  }
}
