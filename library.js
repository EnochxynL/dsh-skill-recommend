/**
 * Library: keep a suggestion for later.
 *
 * OpenBiliClaw lets a recommendation be saved so the feed is not the only place
 * it exists. The value here is the same but smaller: the card is disposable by
 * design — it disappears the moment a conversation starts — so anything worth
 * keeping would otherwise be lost.
 *
 * Stored entries are snapshots, not references. A saved item must still read
 * correctly after the pool is rebuilt or the skill changes.
 *
 * Pure data and pure functions; the caller owns storage.
 */

/** How many entries the library keeps. */
export const LIBRARY_CAP = 50

/**
 * An empty library.
 * @returns `{items: []}`.
 */
export function emptyLibrary() {
  return { items: [] }
}

/**
 * Save one candidate.
 *
 * Re-saving the same id refreshes its snapshot and moves it to the front rather
 * than creating a duplicate; a user who saves the same thing twice means "still
 * interested", not "two copies".
 *
 * @param library - library object; not mutated.
 * @param entry - `{id, title, provider, prompt, savedAt}`.
 * @returns a new library.
 */
export function saveToLibrary(library, entry) {
  if (entry === null || typeof entry !== 'object') return library
  const id = String(entry.id || '')
  const title = String(entry.title || '').trim()
  if (id.length === 0 || title.length === 0) return library
  const snapshot = {
    id,
    title,
    provider: String(entry.provider || ''),
    prompt: String(entry.prompt || ''),
    savedAt: Number(entry.savedAt) || Date.now(),
  }
  const items = [snapshot, ...library.items.filter((item) => item.id !== id)]
  return { items: items.slice(0, LIBRARY_CAP) }
}

/**
 * Remove one entry.
 * @param library - library object; not mutated.
 * @param id - entry id.
 * @returns a new library.
 */
export function removeFromLibrary(library, id) {
  return { items: library.items.filter((item) => item.id !== id) }
}

/**
 * Whether an id is already saved.
 * @param library - library object.
 * @param id - entry id.
 * @returns true when present.
 */
export function isSaved(library, id) {
  return library.items.some((item) => item.id === id)
}
