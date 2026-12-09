import { useEffect, useRef } from 'react'
import { useLatest } from '../../lib/useLatest'
import type { LiveJob } from './liveJobs'

/**
 * #3745 — how long after a job's change a list's first page (the history's, or an open
 * stack's copies') is read once more:
 * time for Bambuddy to record the outcome of a job the printer has already ended.
 */
export const REFRESH_AGAIN_MS = 5_000

/**
 * #3745 — reads a list's first page again (the history's, or an open stack's copies',
 * #10120) when a working job ends or ScadBuddy links its archive: the print's row then
 * needs the archive's own state (its outcome, or the print ScadBuddy made of it) to stay
 * in the list in place. It reads at once,
 * and once more {@link REFRESH_AGAIN_MS} later. Two reads per change of a job, never
 * per poll of the printers.
 */
export function useRefreshOnJobChange(live: readonly LiveJob[] | undefined, refresh: () => void) {
  const seen = useRef<Set<string> | null>(null)
  const latest = useLatest(refresh)
  const again = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(again.current), [])
  const jobs = live
    ? live
        .flatMap((job) => (job.kind === 'working' ? [`${job.key}${job.card.printer.linked ? ' linked' : ''}`] : []))
        .sort()
        .join('\n')
    : null
  useEffect(() => {
    if (jobs === null) return
    const now = new Set(jobs ? jobs.split('\n') : [])
    const before = seen.current
    seen.current = now
    if (before === null || ![...before].some((job) => !now.has(job))) return
    latest.current()
    // Bambuddy may not have recorded the archive's outcome yet when the printer has
    // already ended the job: one more read, a little later, takes it.
    clearTimeout(again.current)
    again.current = setTimeout(() => latest.current(), REFRESH_AGAIN_MS)
  }, [jobs, latest])
}
