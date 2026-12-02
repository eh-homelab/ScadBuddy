import type { Activity, ActivityFacets } from '../../api/types'

/** Every status the API knows (`backend/scadbuddy/activity/models.py` `STATUSES`); a status it adds fails typecheck here. */
const STATUSES: Record<Activity['status'], true> = {
  queued: true,
  running: true,
  waiting: true,
  succeeded: true,
  failed: true,
  cancelled: true,
}
export const ACTIVITY_STATUSES = Object.keys(STATUSES) as Activity['status'][]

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
 * #3856 — how a subject reads as the query box's completion label: the name the server found for it, else its raw
 * reference made legible (a library file, a folder, a project by id or by name, an
 * output's short id). `nameChars` is how much of a project's name the facets say a label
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
    // Up to 200 characters, typed by a person: the label shows the start.
    if (prefix === 'project-name') {
      const clipped = nameChars !== undefined && id.length > nameChars
      return `Project “${clipped ? `${id.slice(0, nameChars)}…` : id}”`
    }
    if (prefix === 'output') return `Output ${id.slice(0, 8)}`
  }
  if (subject.value === 'library-files') return 'Library files'
  return subject.value
}
