import { keptLog } from './keptLog'

/** A part of a row of the Swap page's log: a spool or a place, which links to its page, or plain words. */
export type SwapPart = string | { kind: 'spool' | 'location'; id: string; label: string }

/** One move done. */
export interface SwapRow {
  key: number
  parts: SwapPart[]
}

/** #11551 — the Swap page's "Done this visit". */
export const swapLog = keptLog<SwapRow>()
