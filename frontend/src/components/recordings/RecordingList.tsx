import { useCallback, useEffect, useState } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { listRecordings, type PrintRecording } from '../../api/printRecordings'
import { useSubscription } from '../../lib/realtime'
import { endText, recordingPath, recordingTitle, runText, startText } from './recordingText'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** A page of the list. */
export const RECORDINGS_PAGE = 10

/**
 * #7329 — the printers' recorded prints, newest first, each with its video on its own page:
 * one printer's when `printerId` is given, else every printer's, each row naming its printer
 * (#10975). The list reads again when a recording starts or ends, or its video or timelapse is
 * made (`print.recording.started`, `print.recording.ended`, `print.video.produced`,
 * `print.timelapse.produced`, on `printer:<id>`, or on `print-recordings` for every printer).
 */
export function RecordingList({ printerId }: { printerId?: string }) {
  const [items, setItems] = useState<PrintRecording[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [generation, setGeneration] = useState(0)

  useSubscription(printerId ? `printer:${printerId}` : 'print-recordings', (signal) => {
    if (signal === 'resync' || signal.kind.startsWith('print.recording') || signal.kind === 'print.video.produced') {
      setGeneration((count) => count + 1)
    }
  })

  useEffect(() => {
    let live = true
    listRecordings({ printerId, limit: RECORDINGS_PAGE })
      .then((page) => {
        if (!live) return
        setItems(page.items)
        setNext(page.next_cursor)
        setError(null)
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof ApiError ? cause.detail : 'The recordings could not be read.')
      })
    return () => {
      live = false
    }
  }, [printerId, generation])

  const showMore = useCallback(() => {
    if (!next) return
    setMore(true)
    listRecordings({ printerId, limit: RECORDINGS_PAGE, cursor: next })
      .then((page) => {
        setItems((shown) => [...(shown ?? []), ...page.items.filter((rec) => !shown?.some((had) => had.id === rec.id))])
        setNext(page.next_cursor)
      })
      .catch((cause: unknown) => setError(cause instanceof ApiError ? cause.detail : 'The recordings could not be read.'))
      .finally(() => setMore(false))
  }, [printerId, next])

  return (
    <div data-testid="recording-list">
      {error ? (
        <p className="text-[13px] text-muted-foreground">{error}</p>
      ) : items === null ? (
        <p className="text-[13px] text-muted-foreground">Reading the recordings</p>
      ) : items.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          {printerId ? 'No print has been recorded on this printer yet.' : 'No print has been recorded yet.'}
        </p>
      ) : (
        <ul className="-mx-2 divide-y divide-foreground/5">
          {items.map((rec) => (
            <li key={rec.id}>
              <Link
                to={recordingPath(rec.id)}
                className="group flex items-center gap-3 rounded-md px-2 py-2.5 text-[13px] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 shrink-0 rounded-full',
                    rec.ended_at === null ? 'bg-ok motion-safe:animate-pulse' : rec.end_state === 'FAILED' ? 'bg-warn' : 'bg-muted-foreground/50',
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{recordingTitle(rec)}</span>
                  <span className="sb-num flex flex-wrap gap-x-2.5 text-[12px] text-muted-foreground">
                    {!printerId && <span className="font-sans text-foreground/80">{rec.printer_name}</span>}
                    <span>{startText(rec)}</span>
                    <span>{runText(rec)}</span>
                    <span>{endText(rec)}</span>
                  </span>
                </span>
                <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {next && !error && (
        <Button variant="ghost" size="sm" className="mt-2" disabled={more} onClick={showMore}>
          Show more
        </Button>
      )}
    </div>
  )
}
