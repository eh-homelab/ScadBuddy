import { useCallback, useEffect, useId, useState } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { listRecordings, type PrintRecording } from '../../api/printRecordings'
import { useSubscription } from '../../lib/realtime'
import { endText, recordingPath, recordingTitle, runText, startText } from '../recordings/recordingText'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** A page of the list. */
export const RECORDINGS_PAGE = 10

/**
 * #7329 — a recorded printer's prints, newest first, each with its video on its own page. The
 * list reads again when a recording ends or its video is made (`print.recording.ended`,
 * `print.video.produced`, both on `printer:<id>`).
 */
export function PrinterRecordings({ printerId }: { printerId: string }) {
  const headingId = useId()
  const [items, setItems] = useState<PrintRecording[] | null>(null)
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [generation, setGeneration] = useState(0)

  useSubscription(`printer:${printerId}`, (signal) => {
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
    <section aria-labelledby={headingId} className="mt-4 border-t pt-3" data-testid="printer-recordings">
      <h3 id={headingId} className="mb-1.5 text-xs font-medium">
        Print recordings
      </h3>
      {error ? (
        <p className="text-xs text-muted-foreground">{error}</p>
      ) : items === null ? (
        <p className="text-xs text-muted-foreground">Reading the recordings</p>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No print has been recorded on this printer yet.</p>
      ) : (
        <ul className="-mx-1.5">
          {items.map((rec) => (
            <li key={rec.id}>
              <Link
                to={recordingPath(rec.id)}
                className="group flex items-center gap-3 rounded-md px-1.5 py-1.5 text-[12.5px] hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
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
                  <span className="sb-num flex flex-wrap gap-x-2.5 text-[11.5px] text-muted-foreground">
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
        <Button variant="ghost" size="sm" className="mt-1" disabled={more} onClick={showMore}>
          Show more
        </Button>
      )}
    </section>
  )
}
