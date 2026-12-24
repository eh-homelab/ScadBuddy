import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { TagReadResult } from '../../../api/filament'
import type { CodeScan } from '../../../api/scan'
import type { TagInfo, WireRecord } from '../../../lib/webNfc'
import type { HeldPhotos } from './PhotoButtons'

/** One read of this session: the tap and what the server answered. */
export interface ReadEntry {
  key: number
  at: Date
  uid: string
  records: WireRecord[]
  result: TagReadResult
  held: HeldPhotos
  /** The tag's chip and capacity, when the ScadBuddy app read them (#8362). */
  tag?: TagInfo
  /** The code scan of the photo taken with the tap, for its thumbnail (#8271). */
  photo?: string
}

/** How many reads, and how many code scans, the tab keeps for the next visit to the page. */
export const KEPT_MAX = 50

/**
 * #11551 — the Scan page's log, kept for as long as the tab is open: a row's links leave the
 * page, so the log must still be there when the person comes back. In memory only, as a read
 * holds the tag's bytes and photos not yet sent; a reload starts a new log.
 */
let reads: ReadEntry[] = []
let scans: CodeScan[] = []

export const keptReads = () => reads
export const keepReads = (now: ReadEntry[]) => {
  reads = now.slice(0, KEPT_MAX)
}
export const keptScans = () => scans
export const keepScans = (now: CodeScan[]) => {
  scans = now.slice(0, KEPT_MAX)
}
/** At a sign-out: the page is not loaded again, and the next person's log is their own. */
export const forgetScanLog = () => {
  reads = []
  scans = []
}

/**
 * Brings the card that a row's "Details" opened into view, and the focus to it: the card is above
 * the log, off a phone's screen. `show` runs once the card is drawn, at each press.
 */
export function useShowCard(): { card: RefObject<HTMLDivElement | null>; show: () => void } {
  const card = useRef<HTMLDivElement>(null)
  const [shows, setShows] = useState(0)
  useEffect(() => {
    if (shows === 0 || !card.current) return
    card.current.focus({ preventScroll: true })
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    // jsdom has no `scrollIntoView`.
    card.current.scrollIntoView?.({ block: 'start', behavior: still ? 'auto' : 'smooth' })
  }, [shows])
  return { card, show: useCallback(() => setShows((count) => count + 1), []) }
}
