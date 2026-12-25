import { useEffect, useId, useState } from 'react'
import { Link } from 'react-router'
import { ChevronDownIcon, PlayIcon, SquareTerminalIcon } from 'lucide-react'
import type { ArchivePush } from '../../api/fleetArchive'
import type { FleetHost, FleetSession, SessionSummary as SavedSummary } from '../../api/fleet'
import { readSessionTouches, type SessionRef } from '../../api/fleetSession'
import type { SessionUploads } from '../../api/fleetUploads'
import type { FleetTmux, TmuxCommand } from '../../api/fleetTmux'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { PushNote } from './PushNote'
import { RefreshControl } from './RefreshControl'
import { SelectRow, type Picks } from './SelectRow'
import { SessionSummary } from './SessionSummary'
import { SessionRefs } from './session/SessionRefs'
import { CopyControl } from './CopyControl'
import { AdoptControl, SendControl, lastCommand } from './TmuxControls'
import { credentialText, isLive, sessionLabel } from './fleetView'
import { ROW_ACTIONS } from './rowActions'
import { STATE_LABEL, adoptHosts, copyHosts, isLimited, placeOf, sessionName, sessionState, terminalAccess, typeHosts, type SessionState } from './sessionList'
import { UploadsBadge } from './UploadsMark'
import { useAskedPushes } from './useAskedPushes'

const DOT: Record<SessionState, string> = {
  waiting: 'bg-needs',
  busy: 'bg-ok',
  shell: 'border-2 border-ok',
  live: 'bg-ok',
  idle: 'bg-faint',
  stale: 'border border-faint',
}

const TONE: Record<SessionState, string> = {
  waiting: 'font-medium text-needs',
  busy: 'text-ok',
  shell: 'text-ok',
  live: 'text-ok',
  idle: 'text-muted-foreground',
  stale: 'text-muted-foreground',
}

/** What the state means, for the pointer. */
const STATE_TITLE: Partial<Record<SessionState, string>> = {
  waiting: 'A permission or a question is open in the session',
  shell: 'No turn runs, and a command it started still does',
  idle: 'Its prompt is free',
}

/**
 * One session of the Fleet page's list: its name, what it is doing and where, a badge when files of it
 * are not in ScadBuddy yet (`UploadsBadge`), and every action on it,
 * in one place on each row, with a checkbox for the bulk ones (`BulkBar`). "Refresh" gets the files its machine has not sent yet (`RefreshControl`),
 * and the row then says where that stands. "Open terminal" opens the session's page at its terminal, for
 * a session outside tmux once fleetd brought it in (`AdoptControl`); one that a program runs says so and
 * offers "Open a copy" (`CopyControl`), and any other says why it has none (#11599). "Details" folds out what each machine reported.
 */
export function SessionRow({
  session,
  tmux,
  onCommand,
  onContinue,
  onSummary,
  picks,
  pushes: bulkPushes,
  uploads,
}: {
  session: FleetSession
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
  onContinue: () => void
  onSummary: (saved: SavedSummary) => void
  picks: Picks
  /** What a bulk refresh asked for of this session, by machine id. */
  pushes?: Readonly<Record<string, ArchivePush | null>>
  /** How many of its files are only on each machine, by machine id (#11588). */
  uploads?: Readonly<Record<string, SessionUploads>>
}) {
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  const { pushes, asked } = useAskedPushes(session.session_id, bulkPushes)
  const live = isLive(session)
  const state = sessionState(session)
  const label = sessionLabel(session)
  const name = sessionName(session)
  const many = session.hosts.length > 1
  const panes = typeHosts(session, tmux)
  const page = `/fleet/sessions/${session.session_id}`
  const terminal = terminalAccess(session, tmux)
  const adoptable = terminal?.open ? [] : adoptHosts(session, tmux)
  const copyable = terminal?.open ? [] : copyHosts(session, tmux)

  return (
    <li className={cn('relative flex flex-col gap-3 px-4 py-3', picks.picked.has(session.session_id) && 'bg-muted/50')}>
      <div className="flex flex-col gap-2 lg:flex-row lg:items-start lg:gap-6">
        <div className="flex min-w-0 flex-1 gap-3">
          <SelectRow label={`Select session ${label}`} rowKey={session.session_id} picks={picks} />
          <span aria-hidden="true" className={cn('mt-1.5 size-2 shrink-0 rounded-full', DOT[state])} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-baseline gap-2 phone:pr-9">
              <h3 className="line-clamp-2 min-w-0 font-medium break-words">
                {/* #9414 — the session's page: its messages, what it touched and its files. */}
                <Link to={page} className={cn('underline-offset-4 hover:underline', !name && 'font-mono')}>
                  {name ?? label}
                </Link>
              </h3>
              {name && <span className="shrink-0 font-mono text-xs text-muted-foreground">{label}</span>}
            </div>
            <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span className={TONE[state]} title={STATE_TITLE[state]}>
                {STATE_LABEL[state]}
              </span>
              {!live && <span title={formatFullTime(Date.parse(session.last_seen))}>Seen {timeAgo(session.last_seen)}</span>}
              {session.hosts.map((host) => (
                <HostPlace key={host.machine.id} host={host} />
              ))}
              {session.hosts.map((host) => (
                <UploadsBadge key={host.machine.id} uploads={uploads?.[host.machine.id]} hostname={host.machine.hostname} many={many} />
              ))}
            </p>
            {session.summary && (
              <div className="pt-1">
                <SessionSummary session={session} onSaved={onSummary} />
              </div>
            )}
            {/* In the open, not only for a pointer: why there is no terminal to press. */}
            {terminal && !terminal.open && adoptable.length === 0 && <p className="text-xs text-muted-foreground">{terminal.why}</p>}
            {session.hosts.map((host) => (
              <PushNote key={host.machine.id} push={pushes[host.machine.id]} hostname={host.machine.hostname} live={!host.stale} />
            ))}
          </div>
        </div>
        <div role="group" aria-label={`Actions on session ${label}`} className={cn(ROW_ACTIONS, 'pl-10 lg:shrink-0 lg:justify-end lg:pl-0 phone:-mx-2 phone:pl-0')}>
          {terminal?.open && (
            <Button asChild variant="outline" size="xs">
              <Link to={`${page}?tab=terminal`} aria-label={`Open terminal of session ${label}`}>
                <SquareTerminalIcon aria-hidden="true" />
                Open terminal
              </Link>
            </Button>
          )}
          {adoptable.map((host) => (
            <AdoptControl
              key={host.machine.id}
              label={label}
              hostname={host.machine.hostname}
              sessionId={session.session_id}
              machineId={host.machine.id}
              kind={host.kind}
              status={host.status}
              last={lastCommand(tmux, 'adopt', session.session_id, host.machine.id)}
              onCommand={onCommand}
              terminal={`${page}?tab=terminal`}
            />
          ))}
          {copyable.map((host) => (
            <CopyControl
              key={host.machine.id}
              label={label}
              hostname={host.machine.hostname}
              sessionId={session.session_id}
              machineId={host.machine.id}
              last={lastCommand(tmux, 'copy', session.session_id, host.machine.id)}
              onCommand={onCommand}
            />
          ))}
          {terminal && !terminal.open && adoptable.length === 0 && copyable.length === 0 && (
            <Link
              to={`${page}?tab=terminal`}
              title={terminal.why}
              className="flex min-h-6 items-center px-2 text-xs text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground phone:min-h-9"
            >
              {terminal.short}
              <span className="sr-only">: why session {label} shows no terminal</span>
            </Link>
          )}
          {panes.map((host) => (
            <SendControl
              key={host.machine.id}
              label={label}
              hostname={host.machine.hostname}
              sessionId={session.session_id}
              machineId={host.machine.id}
              last={lastCommand(tmux, 'send', session.session_id, host.machine.id)}
              onCommand={onCommand}
            />
          ))}
          {live && <ContinueButton name={`Continue session ${label}`} onClick={onContinue} />}
          {session.hosts.map((host) => (
            <RefreshControl
              key={host.machine.id}
              sessionId={session.session_id}
              machineId={host.machine.id}
              hostname={host.machine.hostname}
              text={many ? `Refresh from ${host.machine.hostname}` : undefined}
              onAsked={asked}
            />
          ))}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            aria-label={`Details of session ${label}`}
            onClick={() => setOpen(!open)}
            // On a phone it is the chevron at the row's top corner, which leaves one line to the other actions.
            className="text-muted-foreground hover:text-foreground phone:absolute phone:top-1.5 phone:right-2 phone:w-9"
          >
            <ChevronDownIcon aria-hidden="true" className={cn('size-3 transition-transform motion-reduce:transition-none phone:size-4', open && 'rotate-180')} />
            <span className="phone:sr-only">Details</span>
          </Button>
        </div>
      </div>
      {open && (
        <div id={detailsId} className="flex flex-col gap-3 pl-12">
          {!session.summary && <SessionSummary session={session} onSaved={onSummary} />}
          {session.hosts.map((host) => (
            <HostFacts key={host.machine.id} host={host} many={many} />
          ))}
          <RowRefs sessionId={session.session_id} />
        </div>
      )}
    </li>
  )
}

/** A quiet "Continue" whose accessible name says who it tells. */
export function ContinueButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="xs" aria-label={name} onClick={onClick} className="text-muted-foreground hover:text-foreground">
      <PlayIcon aria-hidden="true" />
      Continue
    </Button>
  )
}

/** Where a session runs on one machine: the repository, the branch and the machine, and a login limit still in force. */
function HostPlace({ host }: { host: FleetHost }) {
  const place = placeOf(host)
  const limited = isLimited(host)
  return (
    <>
      <span className="flex min-w-0 flex-wrap gap-x-1.5" title={host.cwd ?? undefined}>
        {place && <span className="text-foreground">{place}</span>}
        {host.git_branch && <span className="font-mono break-all">{host.git_branch}</span>}
        <span>on {host.machine.hostname}</span>
      </span>
      {limited && <span className="text-warn">Login limited, {resetText(host.last_reset_at!)}</span>}
    </>
  )
}

/** "resets in 2 hours" ahead, "reset 5 minutes ago" once past. */
function resetText(iso: string): string {
  const when = timeAgo(iso)
  return when.endsWith(' ago') ? `reset ${when}` : `resets ${when}`
}

const code = 'font-mono text-[0.8125rem] break-all'

function HostFacts({ host, many }: { host: FleetHost; many: boolean }) {
  return (
    <dl
      aria-label={`On ${host.machine.hostname}`}
      className={cn('grid grid-cols-[minmax(6.5rem,auto)_1fr] gap-x-4 gap-y-1 text-sm', many && 'border-l-2 border-line pl-3')}
    >
      <dt className="text-muted-foreground">Machine</dt>
      <dd className="min-w-0">
        {host.machine.hostname} <span className="text-muted-foreground">({host.machine.os})</span>
        {host.stale && <span className="text-muted-foreground">, not seen for {timeAgo(host.last_seen).replace(/ ago$/, '')}</span>}
      </dd>
      <dt className="text-muted-foreground">Path</dt>
      <dd className={host.cwd ? code : 'text-muted-foreground'}>{host.cwd ?? 'Not reported'}</dd>
      <dt className="text-muted-foreground">Branch</dt>
      <dd className={host.git_branch ? code : 'text-muted-foreground'}>{host.git_branch ?? 'Not reported'}</dd>
      <dt className="text-muted-foreground">Claude Code</dt>
      <dd className={host.cc_version ? undefined : 'text-muted-foreground'}>{host.cc_version ?? 'Not reported'}</dd>
      <dt className="text-muted-foreground">Config dir</dt>
      <dd className={code}>{host.config_dir}</dd>
      <dt className="text-muted-foreground">Login</dt>
      <dd className={host.credential ? undefined : 'text-muted-foreground'}>{credentialText(host.credential)}</dd>
      {host.last_rate_limit_at && (
        <>
          <dt className="text-muted-foreground">Rate limit</dt>
          <dd>
            <span title={formatFullTime(Date.parse(host.last_rate_limit_at))}>Limited {timeAgo(host.last_rate_limit_at)}</span>
            {host.last_reset_at && (
              <span title={formatFullTime(Date.parse(host.last_reset_at))}>
                , {resetText(host.last_reset_at)}
              </span>
            )}
          </dd>
        </>
      )}
    </dl>
  )
}

/** The issues and pull requests the session named, read once the details open. Nothing shows when it named none or the read is refused. */
function RowRefs({ sessionId }: { sessionId: string }) {
  const [refs, setRefs] = useState<SessionRef[]>([])
  useEffect(() => {
    const controller = new AbortController()
    readSessionTouches(sessionId, controller.signal).then(
      (page) => {
        if (!controller.signal.aborted) setRefs(page.refs)
      },
      () => {
        // The session's own page says why.
      },
    )
    return () => controller.abort()
  }, [sessionId])
  return <SessionRefs refs={refs} />
}
