import type { ActivityFacets } from '../../api/types'

/** How a principal is shown: the browser is "You", schedules are "System". */
export function principalLabel(principal: string | null, _facets?: ActivityFacets): string {
  if (principal === null) return 'Unknown'
  if (principal === 'browser') return 'You'
  if (principal === 'system') return 'System'
  try {
    return decodeURIComponent(principal)
  } catch {
    return principal
  }
}

/**
 * #3856 — how a subject chip reads: the name the server found for it, else its raw
 * reference made legible (a library file, a folder, a project by id or by name, an
 * output's short id). `nameChars` is how much of a project's name the facets say a chip
 * shows (`subject_name_chars`, as much as a title, #4003); the whole name until they load.
 */
export function subjectLabel(subject: { value: string; label?: string | null }, nameChars?: number): string {
  if (subject.label) return subject.label
  const [prefix, id] = subject.value.split(/:(.*)/s)
  if (id) {
    // A Bambuddy file is `library:<id>`; an OpenSCAD library's checkouts are
    // `scad-library:<name>` (#4001), and were `library:<name>` before.
    if (prefix === 'library') return /^\d+$/.test(id) ? `Library file ${id}` : `Library ${id}`
    if (prefix === 'scad-library') return `Library ${id}`
    if (prefix === 'library-folder') return `Library folder ${id}`
    if (prefix === 'project') return `Project ${id}`
    // Up to 200 characters, typed by a person: the chip shows the start, its title all.
    if (prefix === 'project-name') {
      const clipped = nameChars !== undefined && id.length > nameChars
      return `Project “${clipped ? `${id.slice(0, nameChars)}…` : id}”`
    }
    if (prefix === 'output') return `Output ${id.slice(0, 8)}`
  }
  if (subject.value === 'library-files') return 'Library files'
  return subject.value
}

/** The quick time choices of the filter select; `value` follows `now-` in the URL's `from`. */
export const SINCE_OPTIONS = [
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
] as const

/**
 * #3747 — how many chips a filter group shows until its "Show more": every kind there
 * is, and every subject seen in the window, buried the list under its own filters.
 */
export { CHIPS_SHOWN } from '../records/filterChips'
