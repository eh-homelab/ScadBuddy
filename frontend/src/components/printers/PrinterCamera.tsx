import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError } from '../../api/client'
import type { CameraFeed, PrinterCamera as PrinterCameraFeeds, PrinterNow } from '../../api/types'
import { formatFullTime } from '../../lib/format'
import { useSubscription } from '../../lib/realtime'
import { RefreshCwIcon, VideoIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { rewindUrl } from '../../api/printRecordings'
import { LivePlayer } from '../prints/LivePlayer'
import { RecordedPlayer } from '../prints/RecordedPlayer'
import { CameraRewind } from './CameraRewind'
import type { NowCard } from '../prints/nowCards'

/**
 * Whether a card's camera can be shown: a printer that is up, read fresh, with ScadBuddy's live
 * view, or with a Bambuddy link when it is not on the native path, which asks Bambuddy nothing (#3818).
 */
export function canShowCamera(card: NowCard): boolean {
  const { printer, stale } = card
  const source = printer.camera_live || (printer.printer_id !== null && printer.path !== 'native')
  return source && printer.activity !== 'offline' && !printer.error && !stale
}

/**
 * The printer's camera: the live view ({@link LivePlayer}) when it has `camera_live`, else
 * Bambuddy's MJPEG through ScadBuddy. Keyed per printer, so another printer's camera
 * starts live rather than in the last one's snapshot mode.
 * `aside` is optional and shows beside the image. A live printer also gets a column with
 * its feed states and Reconnect, below `aside`, whether or not `aside` is given. For the
 * stream alone, use {@link CameraStream}.
 */
export function PrinterCamera({ printer, aside }: { printer: PrinterNow; aside?: ReactNode }) {
  if (printer.camera_live) return <CameraLive key={printer.id} printer={printer} aside={aside} />
  if (printer.printer_id === null) return null
  const image = <CameraImage key={printer.id} printer={printer} bambuddyId={printer.printer_id} />
  if (aside === undefined) return image
  return <CameraLayout stream={image} aside={aside} />
}

/**
 * The image or player alone, with no feeds panel and nothing beside it. The live view
 * does not restart here: Reconnect lives with {@link CameraFeeds}.
 */
export function CameraStream({ printer }: { printer: PrinterNow }) {
  if (printer.camera_live) return <LivePlayer key={printer.id} printerId={printer.id} />
  if (printer.printer_id === null) return null
  return <CameraImage key={printer.id} printer={printer} bambuddyId={printer.printer_id} />
}

function CameraLayout({ stream, aside }: { stream: ReactNode; aside: ReactNode }) {
  return (
    <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_16rem]" data-testid="printer-camera">
      <div className="min-w-0">{stream}</div>
      <div className="flex min-w-0 flex-col text-[12.5px]" data-testid="printer-camera-status">
        {aside}
      </div>
    </div>
  )
}

/** Bambuddy's MJPEG through ScadBuddy, open only while this is mounted: unmounting drops
 * the image, which ends the request and so Bambuddy's stream. A stream that is refused or
 * fails falls back to a snapshot with Refresh. One that stalls mid-stream is ended cleanly
 * by the backend, which browsers do not report as an error, so it keeps its last frame;
 * unmount and mount to try again. */
function CameraImage({ printer, bambuddyId }: { printer: PrinterNow; bambuddyId: number }) {
  const [live, setLive] = useState(true)
  const [at, setAt] = useState(() => Date.now())
  const leaving = useRef(false)
  /**
   * Ends a live `<img>`'s request as it leaves (#3207): Chromium can keep a
   * `multipart/x-mixed-replace` image's request open for a while after the element is
   * removed, which would keep Bambuddy's stream subscribed after the camera left the page.
   * Emptying `src` aborts it, and can fire `error`, which is then not a fallback.
   */
  const dropStreamOnUnmount = useCallback((img: HTMLImageElement | null) => {
    leaving.current = false
    return () => {
      leaving.current = true
      if (img) img.src = ''
    }
  }, [])
  return (
    <div className="min-w-0">
      {live ? (
        <img
          ref={dropStreamOnUnmount}
          src={api.printerCameraStreamUrl(bambuddyId)}
          alt={`Live camera of ${printer.name}`}
          className="w-full rounded-lg border bg-muted"
          onError={() => {
            if (leaving.current) return
            // A fresh snapshot each fallback: an old `?at=` may be a cached old frame.
            setAt(Date.now())
            setLive(false)
          }}
        />
      ) : (
        <>
          <img
            src={api.printerCameraUrl(bambuddyId, at)}
            alt={`Camera snapshot of ${printer.name}`}
            className="w-full rounded-lg border bg-muted"
          />
          <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status">
            The live stream stopped; this is a snapshot.
            <Button variant="outline" size="sm" onClick={() => setAt(Date.now())}>
              <RefreshCwIcon aria-hidden="true" />
              Refresh
            </Button>
            <Button variant="outline" size="sm" onClick={() => setLive(true)}>
              <VideoIcon aria-hidden="true" />
              Try live again
            </Button>
          </p>
        </>
      )}
    </div>
  )
}

/**
 * #7330 — the live view, with the camera's feed states below what the caller shows beside it.
 * #7329 — under it, the rewind: a pick plays the recorded footage from there in place of the
 * live view, until "Back to live".
 */
function CameraLive({ printer, aside }: { printer: PrinterNow; aside?: ReactNode }) {
  // A reconnect restarts the relay's pull, so the player starts over too, once the pull is back.
  const [attempt, setAttempt] = useState(0)
  const [rewound, setRewound] = useState<{ at: Date; src: string; open: boolean } | null>(null)
  const restart = useCallback(() => setAttempt((count) => count + 1), [])
  const recorded = rewound
  return (
    <CameraLayout
      stream={
        <>
          {recorded ? (
            <RecordedPlayer
              key={recorded.src}
              src={recorded.src}
              live={recorded.open}
              label={`Recorded camera of ${printer.name}`}
            />
          ) : (
            <LivePlayer key={attempt} printerId={printer.id} />
          )}
          <CameraRewind
            printerId={printer.id}
            at={rewound?.at ?? null}
            onRewind={(from) => setRewound({ at: from, ...rewindUrl(printer.id, from) })}
            onLive={() => setRewound(null)}
          />
        </>
      }
      aside={
        <>
          {aside}
          <CameraFeeds printerId={printer.id} onReconnect={restart} />
        </>
      }
    />
  )
}

function relayFeed(camera: PrinterCameraFeeds): CameraFeed | undefined {
  return camera.feeds.find((feed) => feed.part === 'relay')
}

const FEED_PART: Record<CameraFeed['part'], string> = { relay: 'Live feed', recorder: 'Recording' }
const FEED_STATE: Record<CameraFeed['state'], { label: string; dot: string }> = {
  pulling: { label: 'Receiving', dot: 'bg-ok' },
  retrying: { label: 'Retrying', dot: 'bg-warn' },
  stalled: { label: 'Stalled', dot: 'bg-warn' },
  stopped: { label: 'Stopped', dot: 'bg-muted-foreground' },
}

/**
 * How long the player waits for the relay to report `pulling` again after a reconnect
 * before it starts over anyway.
 */
const RECONNECT_WAIT_MS = 20_000

/**
 * #7330 — each part's feed state (`GET /printers/{id}/camera`), read again on the
 * printer's camera events, and Reconnect, which asks the relay to restart its pull.
 * `onReconnect` runs when the relay next reports `pulling` after the reconnect (a report
 * newer than the one read when it was sent), or after `RECONNECT_WAIT_MS`. A player that
 * started at once would attach to the old pull while the relay tears it down.
 */
function CameraFeeds({ printerId, onReconnect }: { printerId: string; onReconnect: () => void }) {
  const [camera, setCamera] = useState<PrinterCameraFeeds | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [reconnect, setReconnect] = useState<{ sent: true } | { refused: string } | null>(null)
  const read = useRef<() => void>(() => undefined)
  const last = useRef<PrinterCameraFeeds | null>(null)
  const waiting = useRef<{ since: string | null; timer: ReturnType<typeof setTimeout> } | null>(null)
  const restart = useRef(onReconnect)
  useEffect(() => {
    restart.current = onReconnect
  }, [onReconnect])
  // `camera.feed` and `camera.reconnect` publish on `printer:<id>`; its reports do too,
  // about once a second while it prints, and are no news here.
  useSubscription(`printer:${printerId}`, (signal) => {
    if (signal === 'resync' || signal.kind.startsWith('camera.')) read.current()
  })
  useEffect(() => {
    let live = true
    let sent = 0
    const done = () => {
      if (waiting.current) clearTimeout(waiting.current.timer)
      waiting.current = null
    }
    read.current = () => {
      const mine = ++sent
      const current = () => live && mine === sent
      api
        .printerCamera(printerId)
        .then((answer) => {
          if (!current()) return
          last.current = answer
          setCamera(answer)
          setReadError(null)
          const relay = relayFeed(answer)
          if (waiting.current && relay?.state === 'pulling' && relay.updated_at !== waiting.current.since) {
            done()
            restart.current()
          }
        })
        .catch((cause: unknown) => {
          if (current()) setReadError(cause instanceof ApiError ? cause.detail : 'The camera state could not be read.')
        })
    }
    read.current()
    return () => {
      live = false
      read.current = () => undefined
      last.current = null
      done()
    }
  }, [printerId])

  const send = () => {
    setSending(true)
    setReconnect(null)
    api
      .reconnectPrinterCamera(printerId)
      .then(() => {
        setReconnect({ sent: true })
        if (waiting.current) clearTimeout(waiting.current.timer)
        const since = last.current ? (relayFeed(last.current)?.updated_at ?? null) : null
        const timer = setTimeout(() => {
          waiting.current = null
          restart.current()
        }, RECONNECT_WAIT_MS)
        waiting.current = { since, timer }
      })
      .catch((cause: unknown) =>
        setReconnect({
          // A problem with no detail still says what it is: its title.
          refused:
            (cause instanceof ApiError && (cause.detail || cause.problem.title)) || 'The reconnect could not be sent.',
        }),
      )
      .finally(() => setSending(false))
  }

  return (
    <section aria-labelledby={`camera-feeds-${printerId}`} className="mt-3 flex flex-col border-t pt-3">
      <h3 id={`camera-feeds-${printerId}`} className="mb-1.5 text-xs font-medium">
        Camera
      </h3>
      {readError ? (
        <p className="text-xs text-muted-foreground">{readError}</p>
      ) : camera === null ? (
        <p className="text-xs text-muted-foreground">Reading the camera</p>
      ) : camera.feeds.length === 0 ? (
        <p className="text-xs text-muted-foreground">No feed has reported yet.</p>
      ) : (
        <ul aria-label="Camera feeds" className="space-y-1.5">
          {camera.feeds.map((feed) => (
            <li
              key={feed.part}
              className="flex items-start gap-2"
              data-testid={`camera-feed-${feed.part}`}
              title={`Since ${formatFullTime(Date.parse(feed.updated_at))}`}
            >
              <span aria-hidden="true" className={cn('mt-[5px] size-2 shrink-0 rounded-full', FEED_STATE[feed.state].dot)} />
              <span className="min-w-0">
                {FEED_PART[feed.part]}{' '}
                <span className="text-muted-foreground">{FEED_STATE[feed.state].label}</span>
                {feed.detail && (
                  <span className="block text-[11.5px] break-words text-muted-foreground">{feed.detail}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Button variant="outline" size="sm" className="mt-2 self-start" disabled={sending} onClick={send}>
        <RefreshCwIcon aria-hidden="true" />
        Reconnect
      </Button>
      {reconnect && 'sent' in reconnect && (
        <p className="mt-1 text-xs text-muted-foreground" role="status">
          Reconnecting the camera.
        </p>
      )}
      {reconnect && 'refused' in reconnect && (
        <p className="mt-1 text-xs text-warn" role="alert">
          {reconnect.refused}
        </p>
      )}
    </section>
  )
}
