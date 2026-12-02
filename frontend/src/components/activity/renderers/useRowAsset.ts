import type { Activity } from '../../../api/types'
import { useAsync, type AsyncState } from '../../../lib/useAsync'

/**
 * The id of the record a row stands for. `source_id` is an Advanced field, so a Simple
 * answer leaves it out; the row id then gives it, as `<source prefix>:<id>`
 * (`backend/scadbuddy/render/activity.py` `row_of` writes `render:<job id>`).
 */
export function sourceIdOf(row: Activity, prefix: string): string | null {
  if (row.source_id) return row.source_id
  return row.id.startsWith(`${prefix}:`) ? row.id.slice(prefix.length + 1) || null : null
}

/**
 * A renderer's read of the asset its row names: read again when the key changes, never
 * when there is none (`data` stays undefined).
 */
export function useRowAsset<T>(key: string | null, load: (key: string) => Promise<T>): AsyncState<T | null> {
  return useAsync(() => (key === null ? Promise.resolve(null) : load(key)), [key])
}
