/**
 * #8633 — a spool an unbound Bambu tag may belong to, as core ranks it (`candidates` in the
 * read's answer, `tools/go/core/internal/tagreads/candidates.go`). Python's schema does not
 * name it, so the type is here, as `BambuTag` is.
 */
export interface TagCandidate {
  spool_id: string
  number: number
  code?: string
  material?: string | null
  colour_name?: string | null
  rgba?: string | null
  label_weight_g?: number | null
  grams_left?: number | null
  place_id?: string | null
  place_name?: string | null
  colour_distance?: number | null
  /** The signals the spool matched, strongest first. */
  reasons?: string[]
}

/** The candidates of a read's answer: only the well-formed ones, so a bad entry shows nothing. */
export function candidatesOf(result: unknown): TagCandidate[] {
  const list = (result as { candidates?: unknown } | null)?.candidates
  if (!Array.isArray(list)) return []
  return list.filter(
    (one): one is TagCandidate => typeof one === 'object' && one !== null && typeof one.spool_id === 'string' && typeof one.number === 'number',
  )
}
