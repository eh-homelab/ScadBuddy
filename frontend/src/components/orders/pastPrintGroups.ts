import type { ArchiveOutcome } from '../../api/types'
import { readQueryText } from '../../lib/queryTokens'

/** The keys the past prints' query box reads. */
export const PAST_KEYS = new Set(['status', 'printer', 'project'])

/** The status value that shows every status, failed and cancelled included. */
export const ANY_STATUS = 'any'

/** The statuses the `status:` key offers. */
export const STATUSES = [
  { value: ANY_STATUS, label: 'Any status' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'archived', label: 'Archived' },
]

/** The statuses a list with no `status:` token leaves out. */
export const HIDDEN_BY_DEFAULT = new Set(['failed', 'cancelled'])

/** The past prints' box text, read: the statuses asked for, the printer and project by id
 * or by name (`printers`, `projects`), and the free text, which matches the name. A value
 * that names no printer or project filters nothing. */
export function readPastQuery(
  text: string,
  printers: ReadonlyArray<{ id: number; name: string }>,
  projects: ReadonlyArray<{ id: number; name: string }>,
): { statuses: string[]; printer?: number; project?: number; free: string } {
  const { values, free } = readQueryText(text, PAST_KEYS)
  const pick = (key: string, list: ReadonlyArray<{ id: number; name: string }>) => {
    const value = values.get(key)?.at(-1)?.trim()
    if (!value) return undefined
    if (/^\d+$/.test(value)) return list.find((p) => p.id === Number(value))?.id
    return list.find((p) => p.name.toLocaleLowerCase() === value.toLocaleLowerCase())?.id
  }
  return {
    statuses: (values.get('status') ?? [])
      .map((s) => s.toLocaleLowerCase())
      .filter((s) => STATUSES.some((o) => o.value === s)),
    printer: pick('printer', printers),
    project: pick('project', projects),
    free,
  }
}

/** Whether `status` passes the `status:` tokens: none hides failed and cancelled prints,
 * `any` passes every status. */
export function statusShown(status: string | null | undefined, asked: readonly string[]): boolean {
  if (asked.includes(ANY_STATUS)) return true
  if (asked.length === 0) return !HIDDEN_BY_DEFAULT.has(status ?? '')
  return asked.includes(status ?? '')
}

const EXTENSION = /\.(?:gcode\.3mf|3mf|gcode)$/i
/** Bambu Studio's plate suffix (`_Plate 1`), a written one (`, plate 2`), and the `-p1` of
 * ScadBuddy's names: a LAN print's upload (`scadbuddy-<run>-p1`, then `-c2` for a copy and
 * `-2` for a start sent again) and a mesh model's plate file (`<stem>-p1`). A name of a
 * person's own that ends in `-p20` reads as plate 20 too; `_p20` does not. */
const PLATE = /(?:[\s_,-]*plate[\s_-]*(\d+)|-p(\d+)(?:-c\d+)?(?:-\d+)?)$/i
/** The counter Bambuddy adds to a file sent again under a name it holds: `Keychain(2)`. */
const COPY = /\s*\(\d+\)$/

/**
 * A Bambu-style print name as a person reads it: no extension, plate suffix or copy
 * counter, and a slug's dashes and underscores as spaces. `plate` is the plate the name
 * gives, or null.
 */
export function jobName(printName: string): { name: string; plate: number | null } {
  let name = printName.trim().replace(EXTENSION, '')
  let plate: number | null = null
  const suffix = PLATE.exec(name)
  if (suffix && suffix.index > 0) {
    plate = Number(suffix[1] ?? suffix[2])
    name = name.slice(0, suffix.index)
  }
  while (COPY.test(name)) name = name.replace(COPY, '')
  if (!/\s/.test(name) && /[-_]/.test(name)) {
    name = name.replace(/[-_]+/g, ' ').trim()
    name = name.charAt(0).toLocaleUpperCase() + name.slice(1)
  }
  return { name: name.trim() || printName.trim(), plate }
}

/** The name a row shows first. */
export function displayName(archive: ArchiveOutcome): string {
  return archive.print_name ? jobName(archive.print_name).name : `Archive ${archive.id}`
}

/** The plate a row printed: Bambuddy's `plate_id`, else the name's, else null. */
export function plateOf(archive: ArchiveOutcome): number | null {
  return archive.plate_id ?? (archive.print_name ? jobName(archive.print_name).plate : null)
}

/**
 * Which job an archive is an attempt of. The listing carries no output id, library file
 * id, file hash or file name, so the key is the print name as `jobName` reads it, with the
 * plate (plate 1 when none is known): two files of one name and plate fold into one job. The printer is not part of it: an archived copy has no
 * printer, and a reprint on another printer is the same job.
 */
export function attemptKey(archive: ArchiveOutcome): string {
  if (!archive.print_name?.trim()) return `archive:${archive.id}`
  return `${jobName(archive.print_name).name.toLocaleLowerCase()}|${plateOf(archive) ?? 1}`
}

const when = (a: ArchiveOutcome) => Date.parse(a.created_at ?? a.completed_at ?? '') || 0

/** A job's attempts: the one a row shows, and the others, newest first. */
export type AttemptGroup = { key: string; head: ArchiveOutcome; older: ArchiveOutcome[] }

/**
 * The rows as jobs, in the order of their head: the newest attempt that ran on a printer,
 * else the newest: an archived copy with no printer heads a group only when no attempt ran.
 */
export function groupAttempts(rows: readonly ArchiveOutcome[]): AttemptGroup[] {
  const byKey = new Map<string, ArchiveOutcome[]>()
  for (const row of rows) {
    const key = attemptKey(row)
    byKey.set(key, [...(byKey.get(key) ?? []), row])
  }
  const order = new Map(rows.map((row, i) => [row.id, i]))
  const groups = [...byKey].map(([key, attempts]): AttemptGroup => {
    const sorted = [...attempts].sort((a, b) => when(b) - when(a))
    const head = sorted.find((a) => a.printer_id != null) ?? (sorted[0] as ArchiveOutcome)
    return { key, head, older: sorted.filter((a) => a !== head) }
  })
  return groups.sort((a, b) => (order.get(a.head.id) ?? 0) - (order.get(b.head.id) ?? 0))
}
