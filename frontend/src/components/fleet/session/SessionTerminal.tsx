import { Suspense, useEffect, useMemo, useState } from 'react'
import { ApiError } from '../../../api/client'
import type { SessionHost } from '../../../api/fleetSession'
import { captureFleetPane, refusedForGood, type PaneView } from '../../../api/fleetTmux'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { lazyRetry } from '../../../lib/lazyRetry'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { CopyControl } from '../CopyControl'
import { RestartControl } from '../RestartControl'
import { AdoptControl, REASON_TEXT, lastCommand } from '../TmuxControls'
import { paneOf, type SessionTmux } from './SessionContext'
import { cssOf, parseAnsi } from './ansi'
import { PIPED_WHY, isPiped, mayReopen } from '../sessionList'

/** The live terminal and xterm.js load only where the tab shows one. */
const LiveTerminal = lazyRetry(async () => ({ default: (await import('./LiveTerminal')).LiveTerminal }))

/** How soon the view reads the pane again after each answer. */
export const PANE_POLL_MS = 2_000
/** How long the view waits for fleetd before it says the machine may be offline. */
export const PANE_OFFLINE_MS = 30_000

/**
 * Each machine's view of the session's tmux pane. With `fleet_tmux_terminal` on it is a live
 * terminal (#11247, `LiveTerminal`). Otherwise it is read-only (#9904): core's `tmux-capture`, read
 * again every `PANE_POLL_MS` while the tab is open, gated as a send, with typing left to the Context
 * tab's "Type" control. A live session outside tmux offers "Open terminal" (`AdoptControl`), which brings it
 * in, and one that a program runs "Open a copy" (`CopyControl`, #11599). One that ended offers "Restart" (#11598, `RestartControl`), and so does one in a pane, in case it
 * hangs. Where the person may use none of these, it shows why instead.
 */
export function SessionTerminal({ sessionId, hosts, tmux }: { sessionId: string; hosts: SessionHost[]; tmux: SessionTmux }) {
  if (hosts.length === 0) return <p className="text-muted-foreground">No machine reported this session.</p>
  return (
    <div className="flex flex-col gap-6">
      {hosts.map((host) => (
        <HostTerminal key={host.machine_id} sessionId={sessionId} host={host} tmux={tmux} />
      ))}
    </div>
  )
}

/** Why the host shows no view, undefined when it may, or null while the tmux read has not answered. */
function terminalBlocked(sessionId: string, host: SessionHost, tmux: SessionTmux): string | null | undefined {
  if (tmux.refused instanceof ApiError && tmux.refused.status === 403)
    return 'Viewing a terminal needs you signed in yourself, or a caller that Settings › Administration › "Who else may do what a signed-in person does" names.'
  if (!isLiveNow(sessionId, host, tmux)) return 'Not in tmux: the session has ended.'
  if (!paneOf(sessionId, host, tmux) && isPiped(host)) return PIPED_WHY
  if (!paneOf(sessionId, host, tmux)) return 'Not in tmux: fleetd did not see this session in a tmux pane.'
  if (!tmux.tmux) return tmux.refused ? 'Could not read the send settings.' : null
  if (!tmux.tmux.terminal && !tmux.tmux.send)
    return 'Viewing a terminal is off: it needs the live terminal (fleet_tmux_terminal) or typing into sessions (fleet_tmux_send) on, in Settings, Administration.'
  if (!tmux.tmux.commandable.includes(host.machine_id))
    return 'Only the person whose token registered this machine may view its terminal, unless fleet_tmux_any_person is on.'
  return undefined
}

/** Whether the session runs there: the page's read says so, or the newer tmux read has its pane, as after a restart. */
const isLiveNow = (sessionId: string, host: SessionHost, { tmux }: SessionTmux) =>
  host.live || !!tmux?.panes.some((pane) => pane.session_id === sessionId && pane.machine_id === host.machine_id)

function HostTerminal({ sessionId, host, tmux }: { sessionId: string; host: SessionHost; tmux: SessionTmux }) {
  const blocked = terminalBlocked(sessionId, host, tmux)
  const live = isLiveNow(sessionId, host, tmux)
  const may = mayReopen(tmux.tmux, host.machine_id)
  const pane = paneOf(sessionId, host, tmux)
  const adoptable = may && live && !isPiped(host) && !pane
  const copyable = may && live && isPiped(host) && !pane
  const restarted = lastCommand(tmux.tmux, 'restart', sessionId, host.machine_id)
  const restart = may && (!live || (pane && !isPiped(host) && host.kind !== 'bg')) && (
    <RestartControl
      label={sessionId.slice(0, 8)}
      hostname={host.hostname}
      sessionId={sessionId}
      machineId={host.machine_id}
      live={live}
      status={host.status}
      piped={isPiped(host)}
      last={restarted}
      onCommand={tmux.onCommand}
    />
  )
  return (
    <section aria-label={`Terminal on ${host.hostname}`} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="font-medium">{host.hostname}</h2>
        {live && restart}
      </div>
      {blocked === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          Reading the send settings
        </p>
      ) : blocked !== undefined ? (
        <>
          <p className="text-sm text-muted-foreground">
            {adoptable
              ? 'It runs in a terminal that this page cannot show yet.'
              : restart && !live
                ? 'This session has ended. Restart it to open the same conversation again and see it and type into it here.'
                : blocked}
          </p>
          {!live && restart && <div>{restart}</div>}
          {copyable && (
            <div>
              <CopyControl
                label={sessionId.slice(0, 8)}
                hostname={host.hostname}
                sessionId={sessionId}
                machineId={host.machine_id}
                last={lastCommand(tmux.tmux, 'copy', sessionId, host.machine_id)}
                onCommand={tmux.onCommand}
              />
            </div>
          )}
          {adoptable && (
            <div>
              <AdoptControl
                label={sessionId.slice(0, 8)}
                hostname={host.hostname}
                sessionId={sessionId}
                machineId={host.machine_id}
                kind={host.kind}
                status={host.status}
                last={lastCommand(tmux.tmux, 'adopt', sessionId, host.machine_id)}
                onCommand={tmux.onCommand}
              />
            </div>
          )}
        </>
      ) : tmux.tmux?.terminal ? (
        <Suspense fallback={<Skeleton role="status" aria-label="Loading the terminal" className="h-[min(70vh,40rem)] w-full rounded-sb" />}>
          {/* A restart gives the session a new pane, so the terminal opens anew. */}
          <LiveTerminal key={`${sessionId}:${host.machine_id}:${restarted?.state === 'done' ? restarted.id : ''}`} sessionId={sessionId} host={host} />
        </Suspense>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">The live terminal is off (Settings, Administration: fleet_tmux_terminal), so this view is read-only.</p>
          <PaneCapture sessionId={sessionId} host={host} />
        </>
      )}
    </section>
  )
}

interface Capture {
  view?: PaneView
  pane?: string
  error?: Error
  /** Since when no capture has answered, and how long that was at the last answer, in ms. */
  waitingFrom?: number
  waited?: number
}

/**
 * Reads the pane at mount and again `PANE_POLL_MS` after each answer, while the page is shown, as
 * one view with its own id: two views of one pane each get every frame (#10356). A refusal for
 * good stops the reads until the view mounts again.
 */
function usePaneCapture(sessionId: string, machineId: string): Capture {
  const [capture, setCapture] = useState<Capture>({})
  const [viewId] = useState(() => crypto.randomUUID())
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      if (!document.hidden) {
        try {
          const view = await captureFleetPane(sessionId, machineId, viewId, controller.signal)
          const now = Date.now()
          setCapture((was) => {
            const waitingFrom = view.state === 'waiting' ? (was.waitingFrom ?? now) : undefined
            return {
              view,
              pane: view.state === 'done' ? (view.pane ?? '') : was.pane,
              waitingFrom,
              waited: waitingFrom === undefined ? undefined : now - waitingFrom,
            }
          })
        } catch (cause) {
          if (controller.signal.aborted) return
          setCapture((was) => ({ ...was, error: cause instanceof Error ? cause : new Error(String(cause)) }))
          if (refusedForGood(cause)) return
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void read(), PANE_POLL_MS)
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [sessionId, machineId, viewId])
  return capture
}

function PaneCapture({ sessionId, host }: { sessionId: string; host: SessionHost }) {
  const capture = usePaneCapture(sessionId, host.machine_id)
  const runs = useMemo(() => parseAnsi(capture.pane ?? ''), [capture.pane])
  return (
    <>
      <CaptureStatus capture={capture} />
      {capture.pane !== undefined && (
        <pre
          aria-label={`The tmux pane of session ${sessionId.slice(0, 8)} on ${host.hostname}`}
          className="overflow-x-auto rounded-sb p-3 font-mono text-xs leading-tight"
          style={{ '--terminal-bg': '#1e1e1e', '--terminal-fg': '#e5e5e5', backgroundColor: 'var(--terminal-bg)', color: 'var(--terminal-fg)' } as React.CSSProperties}
        >
          {runs.map((run, index) => (
            <span key={index} style={cssOf(run.style)}>
              {run.text}
            </span>
          ))}
        </pre>
      )}
    </>
  )
}

/** The newest answer as one line: a refusal, fleetd's failure, a long wait, or when the pane was read. */
function CaptureStatus({ capture }: { capture: Capture }) {
  const { view, error, waited } = capture
  const problem = error
    ? `Could not read the terminal: ${error.message}`
    : view?.state === 'failed'
      ? `Could not read the terminal: ${view.reason ? (REASON_TEXT[view.reason] ?? view.reason) : 'no reason given'}`
      : waited !== undefined && waited >= PANE_OFFLINE_MS
        ? `The machine has not answered for ${Math.round(waited / 1000)} seconds: fleetd may be offline.`
        : undefined
  return (
    <p role="status" className={cn('text-xs', problem ? 'text-warn' : 'text-muted-foreground')}>
      {problem ??
        (view?.captured_at && view.state === 'done' ? (
          <>
            Read <time dateTime={view.captured_at} title={formatFullTime(Date.parse(view.captured_at))}>{timeAgo(view.captured_at)}</time>, read again every{' '}
            {PANE_POLL_MS / 1000} seconds
          </>
        ) : capture.pane !== undefined ? (
          'Read again every ' + PANE_POLL_MS / 1000 + ' seconds'
        ) : (
          'Waiting for fleetd to read the pane'
        ))}
    </p>
  )
}
