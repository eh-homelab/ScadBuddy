import type { Resolved, TagReadResult } from '../api/filament'
import type { ScanListRow } from './flowInputs'

/**
 * #9484 — the rows of a `scan_list` task field: one row for each spool, place or code read. A
 * Bambu spool has two tags with one tray UUID, so its row is keyed by the tray UUID and holds a
 * tag read id for each tag. The answer keeps no tag data: the server has it by the read ids.
 */

/** The most rows a scan list holds (`backend/scadbuddy/tasks/widgets.py` `MAX_ROWS`). */
export const MAX_ROWS = 50
/** The longest row summary (`backend/scadbuddy/tasks/answer_check.py` `MAX_SUMMARY`). */
export const MAX_SUMMARY = 120
export const OTHER_SPOOL = 'This tag is from another spool.'
export const TOO_MANY = `A session holds at most ${MAX_ROWS} items. Stop here, and collect the rest in a new session.`

/** One read as the field takes it: a tag's answer from `POST /tags/reads`, or a code's from `GET /codes/{code}`. */
export type ListRead = { uid: string | null; result: TagReadResult } | { code: string; resolved: Resolved }

/** The row's key: the tray UUID of a Bambu spool, else the tag's UID, else the code. */
export function rowKeyOf(result: TagReadResult | null, uid: string | null, code: string | null): string {
  const tray = result?.tag?.tray_uuid ?? trayOf(result)
  if (tray) return tray
  if (uid) return `uid:${uid}`
  return `code:${code ?? ''}`
}

function trayOf(result: TagReadResult | null): string | null {
  const tray = result?.bambu?.tray_uid
  return typeof tray === 'string' && tray ? tray : null
}

/** A row keyed by a tray UUID is a Bambu spool's, which has two tags. */
export const isBambuKey = (key: string) => !key.startsWith('uid:') && !key.startsWith('code:')

const cut = (text: string) => (text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY - 1)}…` : text)

/** What a new tag holds of its spool: material, colour and label weight. */
function tagSpool(result: TagReadResult): string {
  const bambu = (result.bambu ?? null) as { detailed_filament_type?: string; filament_type?: string; color?: string; spool_weight_g?: number } | null
  const decoded = result.decoded ?? null
  const material = bambu?.detailed_filament_type || bambu?.filament_type || [decoded?.material, decoded?.subtype].filter(Boolean).join(' ') || null
  const colour = bambu?.color || decoded?.rgba || null
  const weight = bambu?.spool_weight_g || decoded?.label_weight_g || result.draft?.label_weight_g || null
  const parts = [material, colour, weight ? `${weight} g` : null].filter(Boolean)
  return parts.length > 0 ? `New: ${parts.join(', ')}` : 'New tag'
}

/** The row one read makes: its key, the code it is known by, its summary and the type a new tag names. */
export function rowOf(read: ListRead): ScanListRow {
  if ('code' in read) {
    const { resolved } = read
    return { key: `code:${resolved.code}`, reads: [`code:${resolved.code}`], code: resolved.code, summary: cut(`${resolved.code} ${resolved.name ?? ''}`.trim()), type: null }
  }
  const { result, uid } = read
  const readId = result.tag_read_id ?? `uid:${uid ?? ''}`
  const key = rowKeyOf(result, uid, null)
  if (result.spool) {
    const code = `S-${result.spool.number}`
    return { key, reads: [readId], code, summary: cut(`${code} Spool #${result.spool.number}`), type: null }
  }
  if (result.resolved) return { key, reads: [readId], code: result.resolved.code, summary: cut(`${result.resolved.code} ${result.resolved.name ?? ''}`.trim()), type: null }
  if (result.next === 'none') return { key, reads: [readId], code: null, summary: 'A tag with no serial number', type: null }
  return { key, reads: [readId], code: null, summary: cut(tagSpool(result)), type: result.draft?.type_id ?? null }
}

/**
 * One read's row in the list: a new row, or a Bambu spool's second tag in the row of its tray.
 * With `armed` (a row's key), a read of another spool is refused. A new row past `MAX_ROWS` is
 * refused. `seen` says whether the list holds this read's tag already (a second tap of one tag).
 */
export function addRow(rows: ScanListRow[], row: ScanListRow, { armed = null, seen = false }: { armed?: string | null; seen?: boolean } = {}): { rows: ScanListRow[]; refused: string | null; added: string | null } {
  if (armed && row.key !== armed) return { rows, refused: OTHER_SPOOL, added: null }
  const found = rows.find((one) => one.key === row.key)
  if (!found) {
    if (rows.length >= MAX_ROWS) return { rows, refused: TOO_MANY, added: null }
    return { rows: [...rows, row], refused: null, added: row.reads[0]! }
  }
  const read = row.reads[0]!
  if (seen || !isBambuKey(row.key) || found.reads.length >= 2 || found.reads.includes(read)) return { rows, refused: null, added: null }
  // The second tag's answer names the spool as well as the first one's did; the newer code wins.
  const merged: ScanListRow = { ...found, reads: [...found.reads, read], code: found.code ?? row.code, type: found.type ?? row.type }
  return { rows: rows.map((one) => (one === found ? merged : one)), refused: null, added: read }
}

/** Take back one read: out of its row, and the row with it when it has no read left. */
export function removeRead(rows: ScanListRow[], key: string, read: string): ScanListRow[] {
  return rows.flatMap((row) => {
    if (row.key !== key) return [row]
    const reads = row.reads.filter((one) => one !== read)
    return reads.length > 0 ? [{ ...row, reads }] : []
  })
}

/** "1 item", "12 items". */
export const itemsText = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`
