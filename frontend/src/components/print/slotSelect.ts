/**
 * #10220 — a select in a slot card of the print dialog. It is never wider than its
 * row, and a value too long for it is cut with an ellipsis; the trigger's `title` then
 * holds the whole value. Without it the trigger is as wide as its value, which the card
 * clips on a phone together with the select's arrow. A caller's own width classes go
 * after it in `cn`, so that they win (a `max-w-*` cap, a `min-w-*` floor).
 */
export const SLOT_SELECT =
  'min-w-0 *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate'

/** A row of a slot card that holds such a select: one column that can shrink below its content. */
export const SLOT_SELECT_ROW = 'grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1'
