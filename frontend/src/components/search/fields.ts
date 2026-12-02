import type { QueryField, Suggestion } from './QueryBox'

/** A field's values from a list the page already holds; the box filters them by the prefix. */
export function fixed(list: Suggestion[]): QueryField['values'] {
  return () => Promise.resolve(list)
}

/** The values a page held for a key, the one in force first when the list lacks it (an old link). */
export function withCurrent(list: Suggestion[], current: string | undefined): Suggestion[] {
  return current && !list.some((s) => s.value === current) ? [{ value: current, label: current }, ...list] : list
}
