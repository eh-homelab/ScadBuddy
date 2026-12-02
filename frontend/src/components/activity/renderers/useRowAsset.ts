import type { Activity } from '../../../api/types'
import { useAsync, type AsyncState } from '../../../lib/useAsync'

/** The id of the record a row stands for, its `source_id`; null when the row names none. */
export function sourceIdOf(row: Activity, _prefix: string): string | null {
  return row.source_id ?? null
}

/**
 * A renderer's read of the asset its row names: read again when the key changes, never
 * when there is none (`data` stays undefined).
 */
export function useRowAsset<T>(key: string | null, load: (key: string) => Promise<T>): AsyncState<T | null> {
  return useAsync(() => (key === null ? Promise.resolve(null) : load(key)), [key])
}
