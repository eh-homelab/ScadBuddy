import { useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
<<<<<<< HEAD
import { ENDED_MAX, type ArchiveMark, type EndedSession } from '../../api/fleetArchive'
=======
import { ENDED_MAX, pushState, readEndedSessions, type ArchiveMark, type ArchivePush, type EndedPage, type EndedSession } from '../../api/fleetArchive'
>>>>>>> feat/dry-box-asks-old-spool
import { formatFullTime, timeAgo } from '../../lib/format'
import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { cn } from '@/lib/utils'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'
import { ArchiveControl } from './ArchiveControl'
import { PushNote } from './PushNote'
import { RefreshControl } from './RefreshControl'
import { ROW_ACTIONS } from './rowActions'
import { placeOf } from './sessionList'
<<<<<<< HEAD
import { SelectAll, SelectRow, type Picks } from './SelectRow'
import { endedKey } from './bulk'
import { ENDED_PAGE, type AskedPush, type Ended, type EndedView } from './useEndedSessions'
=======
import { PUSH_POLL_MS } from './useAskedPushes'

/** How many ended sessions a read asks for, and how many more each "Show more" adds. */
export const ENDED_PAGE = 20

type View = 'open' | 'archived'
>>>>>>> feat/dry-box-asks-old-spool

/**
 * #11414 — the Fleet page's ended sessions, from core (the fleet server's list leaves them out):
 * the ones not archived or the archived ones, each with "Refresh" (`RefreshControl`) and "Archive" or
 * "Unarchive" (`ArchiveControl`), and on an archived one where its files are (`PushNote`, #11410). A line counts
<<<<<<< HEAD
 * the archived ones whose files are late, in either view. The page holds the read (`useEndedSessions`),
 * because its bulk actions reach the rows ticked here too. Core with no such route shows no section.
 */
export function EndedSessions({ ended, picks }: { ended: Ended; picks: Picks }) {
  const { view, page, error, busy, limit, setLimit, reload, refreshed } = ended
=======
 * the archived ones whose files are late, in either view. `machineId` keeps one machine's. It reads again each time the page read the
 * fleet (`readAt`) and after each change; a failed read keeps what is on screen. Core with no such
 * route shows no section.
 */
export function EndedSessions({ machineId, readAt }: { machineId: string | null; readAt: number | undefined }) {
  const [view, setView] = useState<View>('open')
  const [limit, setLimit] = useState(ENDED_PAGE)
  const { page, error, busy, reload, refreshed } = useEnded(view === 'archived', machineId, limit, readAt)
>>>>>>> feat/dry-box-asks-old-spool
  const [said, setSaid] = useState('')

  if (error instanceof ApiError && error.status === 404) return null
  const refused = error instanceof ApiError && (error.status === 401 || error.status === 403)

  const unsent = page?.unsent ?? 0

  const show = (next: EndedView) => {
    ended.show(next)
    setSaid('')
  }
  const changed = (mark: ArchiveMark) => {
    setSaid(`Session ${mark.session_id.slice(0, 8)} is ${mark.archived ? 'archived' : 'no longer archived'}.`)
    reload([mark])
  }

  return (
    <section aria-labelledby="fleet-ended" className="flex flex-col gap-3">
      <h2 id="fleet-ended" className="font-medium">
        Ended sessions
      </h2>
      {refused ? (
        <p className="text-muted-foreground">Sign in to ScadBuddy yourself to see the ended sessions of your machines.</p>
      ) : (
        <Tabs
          value={view}
          onValueChange={(next) => show(next as EndedView)}
        >
          <TabsList aria-label="Ended sessions to show">
            <TabsTrigger value="open">Not archived</TabsTrigger>
            <TabsTrigger value="archived">Archived</TabsTrigger>
          </TabsList>
          <TabsContent value={view} className="flex flex-col gap-3 pt-3">
            <p role="status" className="text-xs text-muted-foreground empty:hidden">
              {said}
            </p>
            {unsent > 0 && (
              <p className="flex flex-wrap items-center gap-x-2 text-sm text-warn">
                {unsent === 1 ? '1 archived session has files that may be only on its machine.' : `${unsent} archived sessions have files that may be only on their machines.`}
                {view === 'open' && (
                  <Button type="button" variant="outline" size="xs" onClick={() => show('archived')}>
                    Show archived
                  </Button>
                )}
              </p>
            )}
            {error && (
              <p role="alert" className="text-warn">
                Could not read the ended sessions: {error.message}
              </p>
            )}
            {page === undefined ? (
              !error && <p className="text-muted-foreground">Reading the ended sessions</p>
            ) : page.sessions.length === 0 ? (
              <p className="text-muted-foreground">{view === 'archived' ? 'No session is archived.' : 'No ended session is left to archive.'}</p>
            ) : (
<<<<<<< HEAD
              <div className="flex flex-col divide-y divide-line rounded-lg border border-line">
                <SelectAll label={view === 'archived' ? 'Select all archived sessions shown' : 'Select all ended sessions shown'} keys={page.sessions.map(endedKey)} picks={picks} />
                <ul aria-label={view === 'archived' ? 'Archived sessions' : 'Ended sessions, not archived'} className="flex flex-col divide-y divide-line">
                  {page.sessions.map((session) => (
                    <EndedRow key={endedKey(session)} session={session} picks={picks} onChanged={changed} onAsked={(asked) => refreshed([asked])} />
                  ))}
                </ul>
              </div>
=======
              <ul aria-label={view === 'archived' ? 'Archived sessions' : 'Ended sessions, not archived'} className="flex flex-col divide-y divide-line rounded-lg border border-line">
                {page.sessions.map((session) => (
                  <EndedRow key={`${session.session_id} ${session.machine_id}`} session={session} onChanged={changed} onAsked={refreshed} />
                ))}
              </ul>
>>>>>>> feat/dry-box-asks-old-spool
            )}
            {page?.more &&
              (limit < ENDED_MAX ? (
                <div>
                  <Button type="button" variant="outline" size="sm" onClick={() => setLimit((shown) => Math.min(shown + ENDED_PAGE, ENDED_MAX))} disabled={busy} aria-busy={busy}>
                    {busy ? <Spinner /> : 'Show more ended sessions'}
                  </Button>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  These are the {ENDED_MAX} latest; {view === 'archived' ? 'more are archived.' : 'archive some to see older ones.'}
                </p>
              ))}
          </TabsContent>
        </Tabs>
      )}
    </section>
  )
}

/** An ended session, laid out as `SessionRow` lays out a running one, with what can still be done with it. */
function EndedRow({
  session,
<<<<<<< HEAD
  picks,
=======
>>>>>>> feat/dry-box-asks-old-spool
  onChanged,
  onAsked,
}: {
  session: EndedSession
<<<<<<< HEAD
  picks: Picks
  onChanged: (mark: ArchiveMark) => void
  onAsked: (asked: AskedPush) => void
=======
  onChanged: (mark: ArchiveMark) => void
  onAsked: (sessionId: string, machineId: string, push: ArchivePush | null) => void
>>>>>>> feat/dry-box-asks-old-spool
}) {
  const at = session.archived_at ?? session.last_seen
  const label = session.session_id.slice(0, 8)
  const place = placeOf(session)
  return (
<<<<<<< HEAD
    <li className={cn('flex flex-col gap-2 px-4 py-3 lg:flex-row lg:items-start lg:gap-6', picks.picked.has(endedKey(session)) && 'bg-muted/50')}>
      <div className="flex min-w-0 flex-1 gap-3">
        <SelectRow label={`Select session ${label} on ${session.hostname}`} rowKey={endedKey(session)} picks={picks} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-baseline gap-2">
            <h3 className="line-clamp-2 min-w-0 font-medium break-words">
              <Link to={`/fleet/sessions/${session.session_id}`} className={cn('underline-offset-4 hover:underline', !session.name && 'font-mono')}>
                {session.name ?? label}
              </Link>
            </h3>
            {session.name && <span className="shrink-0 font-mono text-xs text-muted-foreground">{label}</span>}
          </div>
          <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
            <span title={formatFullTime(Date.parse(at))}>
              {session.archived_at ? 'Archived' : 'Seen'} {timeAgo(at)}
            </span>
            <span className="flex min-w-0 flex-wrap gap-x-1.5" title={session.cwd ?? undefined}>
              {place && <span className="text-foreground">{place}</span>}
              {session.git_branch && <span className="font-mono break-all">{session.git_branch}</span>}
              <span>on {session.hostname}</span>
            </span>
          </p>
          {session.summary && <p className="line-clamp-2 pt-1 text-sm">{session.summary}</p>}
          <PushNote push={session.push} hostname={session.hostname} />
        </div>
      </div>
      <div role="group" aria-label={`Actions on session ${label}`} className={cn(ROW_ACTIONS, 'pl-5 lg:shrink-0 lg:justify-end lg:pl-0 phone:-ml-2 phone:pl-0')}>
        <RefreshControl sessionId={session.session_id} machineId={session.machine_id} hostname={session.hostname} onAsked={(machineId, push) => onAsked({ sessionId: session.session_id, machineId, push })} />
=======
    <li className="flex flex-col gap-2 px-4 py-3 lg:flex-row lg:items-start lg:gap-6">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="line-clamp-2 min-w-0 font-medium break-words">
            <Link to={`/fleet/sessions/${session.session_id}`} className={cn('underline-offset-4 hover:underline', !session.name && 'font-mono')}>
              {session.name ?? label}
            </Link>
          </h3>
          {session.name && <span className="shrink-0 font-mono text-xs text-muted-foreground">{label}</span>}
        </div>
        <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span title={formatFullTime(Date.parse(at))}>
            {session.archived_at ? 'Archived' : 'Seen'} {timeAgo(at)}
          </span>
          <span className="flex min-w-0 flex-wrap gap-x-1.5" title={session.cwd ?? undefined}>
            {place && <span className="text-foreground">{place}</span>}
            {session.git_branch && <span className="font-mono break-all">{session.git_branch}</span>}
            <span>on {session.hostname}</span>
          </span>
        </p>
        {session.summary && <p className="line-clamp-2 pt-1 text-sm">{session.summary}</p>}
        <PushNote push={session.push} hostname={session.hostname} />
      </div>
      <div role="group" aria-label={`Actions on session ${label}`} className={cn(ROW_ACTIONS, '-ml-2 lg:ml-0 lg:shrink-0 lg:justify-end')}>
        <RefreshControl sessionId={session.session_id} machineId={session.machine_id} hostname={session.hostname} onAsked={(machineId, push) => onAsked(session.session_id, machineId, push)} />
>>>>>>> feat/dry-box-asks-old-spool
        <ArchiveControl sessionId={session.session_id} machineId={session.machine_id} hostname={session.hostname} archived={session.archived_at !== null} onChanged={onChanged} />
      </div>
    </li>
  )
}
<<<<<<< HEAD
=======

/** The list as last read for `archived` and `machineId`. Only the newest read lands. */
function useEnded(archived: boolean, machineId: string | null, limit: number, readAt: number | undefined) {
  const key = `${archived} ${machineId ?? ''}`
  const [read, setRead] = useState<{ key: string; page?: EndedPage; error?: Error }>({ key })
  const [busy, setBusy] = useState(false)
  const [changes, setChanges] = useState(0)
  const seq = useRef(0)

  useEffect(() => {
    const mine = ++seq.current
    setBusy(true)
    readEndedSessions({ archived, limit, machineId })
      .then(
        (page) => {
          if (mine === seq.current) setRead({ key, page })
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause : new Error(String(cause))
          if (mine === seq.current) setRead((shown) => ({ key, page: shown.key === key ? shown.page : undefined, error }))
        },
      )
      .finally(() => {
        if (mine === seq.current) setBusy(false)
      })
  }, [archived, machineId, limit, key, readAt, changes])

  /** Takes the changed row off the list at once, and reads again for the row that moves up. */
  const reload = useCallback((mark: ArchiveMark) => {
    setRead((shown) => ({
      ...shown,
      page: shown.page && { ...shown.page, sessions: shown.page.sessions.filter((row) => row.session_id !== mark.session_id || row.machine_id !== mark.machine_id) },
    }))
    setChanges((n) => n + 1)
  }, [])

  /** Shows on its row what a refresh asked for, and drops a read begun before it, which may not have it. */
  const refreshed = useCallback((sessionId: string, machineId: string, push: ArchivePush | null) => {
    setRead((shown) => ({
      ...shown,
      page: shown.page && { ...shown.page, sessions: shown.page.sessions.map((row) => (row.session_id === sessionId && row.machine_id === machineId ? { ...row, push } : row)) },
    }))
    setChanges((n) => n + 1)
  }, [])

  // While a machine sends a row's files, the list is read again soon after each answer.
  const sending = read.key === key && (read.page?.sessions.some((row) => row.push && pushState(row.push) === 'sending') ?? false)
  useEffect(() => {
    if (!sending) return
    const timer = setTimeout(() => setChanges((n) => n + 1), PUSH_POLL_MS)
    return () => clearTimeout(timer)
  }, [sending, read])

  // What another view or machine read is not this one's.
  const shown = read.key === key ? read : { key }
  return { page: 'page' in shown ? shown.page : undefined, error: 'error' in shown ? shown.error : undefined, busy, reload, refreshed }
}
>>>>>>> feat/dry-box-asks-old-spool
