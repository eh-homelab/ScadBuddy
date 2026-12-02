/** The AMS tray a candidate's place is. */
export interface TagCandidateTray {
  printer_id: string
  printer_name: string
  /** The tray as a person reads it: "AMS-A slot 2". */
  slot: string
}

/**
 * #8633, #8472 — a spool an unbound tag may belong to, as core ranks it (`candidates` in the
 * read's answer, `tools/go/core/internal/tagreads/candidates.go`). Python's schema names the
 * list only as untyped objects, so the type is here, as `BambuTag` is.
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
  /** When the tag's binding to this spool ended: set for the spool it was last bound to. */
  unbound_at?: string | null
  /** The AMS tray that holds the spool, null when no tray does. */
  in_tray?: TagCandidateTray | null
}

/** The candidates of a read's answer: only the well-formed ones, so a bad entry shows nothing. */
export function candidatesOf(result: unknown): TagCandidate[] {
  const list = (result as { candidates?: unknown } | null)?.candidates
  if (!Array.isArray(list)) return []
  return list.filter(
    (one): one is TagCandidate => typeof one === 'object' && one !== null && typeof one.spool_id === 'string' && typeof one.number === 'number',
  )
}
