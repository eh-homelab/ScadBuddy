import type { PresetDetail, PresetKeyChange } from '../../api/filamentPresets'

/** The document key of a filament preset's process values (#9992): a map of Bambu Studio process keys. */
export const PROCESS_OVERRIDES = 'process_overrides'

/** An edit, a fork's own keys and the fork changes name one process value as `process_overrides.<key>`. */
export const PROCESS_PREFIX = `${PROCESS_OVERRIDES}.`

type Doc = Record<string, unknown>

const isMap = (value: unknown): value is Doc => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Whether the page shows the document's process values as their own rows: on a filament preset
 * whose `process_overrides` is a map or not set. A value of another shape stays an ordinary key.
 */
export const splitsProcessValues = (preset: Pick<PresetDetail, 'kind'>, document: Doc) =>
  preset.kind !== 'process' && (document[PROCESS_OVERRIDES] === undefined || isMap(document[PROCESS_OVERRIDES]))

/** The document's process values by key, sorted; none when `process_overrides` is not a map. */
export function processValuesOf(document: Doc): [string, unknown][] {
  const map = document[PROCESS_OVERRIDES]
  return isMap(map) ? Object.entries(map).sort(([a], [b]) => a.localeCompare(b)) : []
}

/**
 * A version diff names `process_overrides` as one key. This lists each process value that
 * changed by its dotted key in its place, as the fork changes do. A side that is not a map is left
 * as one change.
 */
export function expandProcessChanges(changes: PresetKeyChange[]): PresetKeyChange[] {
  return changes.flatMap((change) => {
    const { key, before, after } = change
    if (key !== PROCESS_OVERRIDES || !(before === null || isMap(before)) || !(after === null || isMap(after))) return [change]
    const was = before ?? {}
    const now = after ?? {}
    return [...new Set([...Object.keys(was), ...Object.keys(now)])]
      .sort()
      .filter((sub) => JSON.stringify(was[sub]) !== JSON.stringify(now[sub]))
      .map((sub) => ({ key: PROCESS_PREFIX + sub, before: was[sub] ?? null, after: now[sub] ?? null }))
  })
}
