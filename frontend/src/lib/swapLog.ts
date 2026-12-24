/** A part of a row of the Swap page's log: a spool or a place, which links to its page, or plain words. */
export type SwapPart = string | { kind: 'spool' | 'location'; id: string; label: string }

/** One move done, newest first in the list. */
export interface SwapRow {
  key: number
  parts: SwapPart[]
}

/**
 * #11551 — the Swap page's "Done this visit", kept in memory for as long as the tab is open: a row's
 * links leave the page, so the list must still be there when the person comes back.
 */
let rows: SwapRow[] = []

export const keptSwaps = () => rows
export const keepSwaps = (now: SwapRow[]) => {
  rows = now.slice(0, 50)
}
/** At a sign-out: the page is not loaded again, and the next person's list is their own. */
export const forgetSwaps = () => {
  rows = []
}
