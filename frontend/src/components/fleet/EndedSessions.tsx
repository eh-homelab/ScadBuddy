import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { ENDED_MAX, readEndedSessions, type ArchiveMark, type EndedPage, type EndedSession } from '../../api/fleetArchive'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'
import { ArchiveControl } from './ArchiveControl'
import { PushNote } from './PushNote'

/** How many ended sessions a read asks for, and how many more each "Show more" adds. */
export const ENDED_PAGE = 20

type View = 'open' | 'archived'

/**
 * #11414 — the Fleet page's ended sessions, from core (the fleet server's list leaves them out):
 * the ones not archived or the archived ones, each with "Archive" or "Unarchive"
 * (`ArchiveControl`), and on an archived one where its files are (`PushNote`, #11410). A line counts
 * the archived ones whose files are late, in either view. `machineId` keeps one machine's. It reads again each time the page read the
 * fleet (`readAt`) and after each change; a failed read keeps what is on screen. Core with no such
 * route shows no section.
 */
export function EndedSessions({ machineId, readAt }: { machineId: string | null; readAt: number | undefined }) {
  const [view, setView] = useState<View>('open')
  const [limit, setLimit] = useState(ENDED_PAGE)
  const { page, error, busy, reload } = useEnded(view === 'archived', machineId, limit, readAt)
  const [said, setSaid] = useState('')

  if (error instanceof ApiError && error.status === 404) return null
  const refused = error instanceof ApiError && (error.status === 401 || error.status === 403)

  const unsent = page?.unsent ?? 0

  const show = (next: View) => {
    setView(next)
    setLimit(ENDED_PAGE)
    setSaid('')
  }
  const changed = (mark: ArchiveMark) => {
    setSaid(`Session ${mark.session_id.slice(0, 8)} is ${mark.archived ? 'archived' : 'no longer archived'}.`)
    reload(mark)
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
          onValueChange={(next) => show(next as View)}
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
              <ul aria-label={view === 'archived' ? 'Archived sessions' : 'Ended sessions, not archived'} className="flex flex-col divide-y divide-line rounded-lg border border-line">
                {page.sessions.map((session) => (
                  <EndedRow key={`${session.session_id} ${session.machine_id}`} session={session} onChanged={changed} />
                ))}
              </ul>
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

function EndedRow({ session, onChanged }: { session: EndedSession; onChanged: (mark: ArchiveMark) => void }) {
  const at = session.archived_at ?? session.last_seen
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 px-4 py-3">
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        <h3 className="flex min-w-0 items-baseline gap-2">
          <Link to={`/fleet/sessions/${session.session_id}`} className="font-mono font-medium underline-offset-4 hover:underline">
            {session.session_id.slice(0, 8)}
          </Link>
          {session.name && <span className="truncate text-muted-foreground">{session.name}</span>}
        </h3>
        {session.summary && <p className="line-clamp-2 text-sm">{session.summary}</p>}
        <p className="text-xs break-all text-muted-foreground">
          {session.hostname}
          {session.cwd && <span className="font-mono">, {session.cwd}</span>}
          {session.git_branch && <span className="font-mono">, {session.git_branch}</span>}
        </p>
        <PushNote push={session.push} hostname={session.hostname} />
      </div>
      <div className="flex items-start gap-1.5">
        <span className="py-1 text-xs text-muted-foreground" title={formatFullTime(Date.parse(at))}>
          {session.archived_at ? 'Archived' : 'Seen'} {timeAgo(at)}
        </span>
        <ArchiveControl sessionId={session.session_id} machineId={session.machine_id} hostname={session.hostname} archived={session.archived_at !== null} onChanged={onChanged} />
      </div>
    </li>
  )
}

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

  // What another view or machine read is not this one's.
  const shown = read.key === key ? read : { key }
  return { page: 'page' in shown ? shown.page : undefined, error: 'error' in shown ? shown.error : undefined, busy, reload }
}
