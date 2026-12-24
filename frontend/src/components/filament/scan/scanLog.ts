import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { TagReadResult } from '../../../api/filament'
import type { CodeScan } from '../../../api/scan'
import { keptLog } from '../../../lib/keptLog'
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

/** #11551 — the Scan page's log: its tag reads ("This session's reads") and its photos ("Codes scanned"). */
export const readLog = keptLog<ReadEntry>()
export const codeScanLog = keptLog<CodeScan>()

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
