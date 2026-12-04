/**
 * #9828 — the places picked on the Locations tab, kept for this browser tab in sessionStorage
 * (ids only), so the Labels page's Back and the browser's Back find them still picked. Storage
 * that throws (private mode, blocked site data) keeps nothing; the tab still works for the visit.
 */
const KEY = 'scadbuddy.locations.selected'

export function readPlaceSelection(): Set<string> {
  try {
    const kept: unknown = JSON.parse(window.sessionStorage.getItem(KEY) ?? '[]')
    return new Set(Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function keepPlaceSelection(ids: ReadonlySet<string>): void {
  try {
    if (ids.size === 0) window.sessionStorage.removeItem(KEY)
    else window.sessionStorage.setItem(KEY, JSON.stringify([...ids]))
  } catch {
    // Nothing is kept; the selection holds until the tab is left.
  }
}
