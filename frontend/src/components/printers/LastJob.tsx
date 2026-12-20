import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../../api/client'
import { timeAgo } from '../../lib/format'
import { useAsync } from '../../lib/useAsync'
import { PrintStatus } from '../prints/PrintStatus'
import { printLabel, printPath } from '../prints/prints'
import { isUnfinished } from '../prints/status'

/** #10876 — how long the card waits before it reads an unfinished last job again. */
export const RECHECK_MS = 5_000
/** #10876 — how many times it reads an unfinished last job again before it stops. */
export const RECHECKS = 12

/**
 * #9611 — a printer's newest print on its card while it works no job: its name, how it
 * ended and when. It reads core's print list (`GET /prints?printer=`, ScadBuddy's own
 * records only); where core does not serve that list the read is refused and the card
 * shows nothing here. It reads again when the card's activity changes, and while the print
 * it shows is not finished (core may not have recorded the end yet), every `RECHECK_MS`, at
 * most `RECHECKS` times. A read that fails counts as one of them, and the next one follows.
 */
export function LastJob({ printerId, activity }: { printerId: string; activity: string }) {
  const read = useAsync(
    () => api.listPrints({ printer: printerId }, { limit: 1 }, { recordsOnly: true }),
    [printerId, activity],
  )
  const last = read.data?.items[0]
  const unfinished = last !== undefined && isUnfinished(last.status)
  const rechecks = useRef(0)
  useEffect(() => {
    rechecks.current = 0
  }, [printerId, activity])
  // A failed read keeps `data` as it was; `failures` moves instead, so the next read is scheduled (#10927).
  const [failures, setFailures] = useState(0)
  const { data, refresh } = read
  useEffect(() => {
    if (!unfinished || rechecks.current >= RECHECKS) return
    const timer = setTimeout(() => {
      rechecks.current += 1
      refresh(undefined, () => setFailures((count) => count + 1))
    }, RECHECK_MS)
    return () => clearTimeout(timer)
  }, [unfinished, data, refresh, failures])
  if (!last) return null
  const label = printLabel(last)
  const when = last.completed_at ?? last.started_at
  return (
    <div data-testid={`printer-last-job-${printerId}`} className="mt-2 text-xs text-muted-foreground">
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span>Last job</span>
        {last.archive_id !== null ? (
          <Link
            to={printPath(last.archive_id)}
            className="min-w-0 truncate font-medium text-foreground underline-offset-4 hover:underline"
            title={label}
          >
            {label}
          </Link>
        ) : (
          <span className="min-w-0 truncate font-medium text-foreground" title={label}>
            {label}
          </span>
        )}
        {last.status !== 'completed' && <PrintStatus status={last.status} />}
      </p>
      {when && (
        <p className="mt-0.5">
          {last.completed_at ? 'Ended' : 'Started'} <time dateTime={when}>{timeAgo(when)}</time>
        </p>
      )}
    </div>
  )
}
