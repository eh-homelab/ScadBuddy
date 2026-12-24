import { useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import type { FleetTmux, TmuxCommand } from '../../api/fleetTmux'
import { ENDED_MAX, type ArchiveMark, type EndedSession } from '../../api/fleetArchive'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { cn } from '@/lib/utils'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'
import { ArchiveControl } from './ArchiveControl'
import { PushNote } from './PushNote'
import { RefreshControl } from './RefreshControl'
import { RestartControl } from './RestartControl'
import { lastCommand } from './TmuxControls'
import { ROW_ACTIONS } from './rowActions'
import { isPiped, mayReopen, placeOf } from './sessionList'
import { UploadsBadge } from './UploadsMark'
import { SelectAll, SelectRow, type Picks } from './SelectRow'
import { endedKey, endedKeys } from './bulk'
import { type AskedPush, type Ended, type EndedView } from './useEndedSessions'

const LABELS = {
  open: {
    all: 'Select all ended sessions shown',
    list: 'Ended sessions, not archived',
    none: 'No ended session is left to archive.',
    more: 'archive some to see older ones.',
  },
  archived: { all: 'Select all archived sessions shown', list: 'Archived sessions', none: 'No session is archived.', more: 'more are archived.' },
  found: { all: 'Select all ended sessions shown', list: 'Ended sessions that match', none: '', more: 'more match, so add a word to the search.' },
}

/**
 * #11414 — the Fleet page's ended sessions, from core (the fleet server's list leaves them out):
 * the ones not archived or the archived ones, each with "Restart" (`RestartControl`, #11598) where the person may
 * command its machine, "Refresh" (`RefreshControl`) and "Archive" or
 * "Unarchive" (`ArchiveControl`), a badge when files of it are only on its machine (`UploadsBadge`, #11588), and on an
 * archived one where its files are (`PushNote`, #11410). A line counts
 * the archived ones whose files are late, in either view. The page holds the read (`useEndedSessions`),
 * because its bulk actions reach the rows ticked here too. While the page's search holds text, the
 * section lists the ended sessions that match it, archived or not (#11597). Core with no such route shows no section.
 */
export function EndedSessions({
  ended,
  picks,
  tmux,
  onCommand,
}: {
  ended: Ended
  picks: Picks
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
}) {
  const { view, text, page, error, busy, limit, showMore, reload, refreshed } = ended
  const [said, setSaid] = useState('')

  if (error instanceof ApiError && error.status === 404) return null
  const refused = error instanceof ApiError && (error.status === 401 || error.status === 403)

  const unsent = page?.unsent ?? 0

  const show = (next: EndedView) => {
    // The other tab is another list, so the rows ticked in this one do not stay ticked out of sight.
    picks.pick(endedKeys(picks.picked), false)
    ended.show(next)
    setSaid('')
  }
  const changed = (mark: ArchiveMark) => {
    setSaid(`Session ${mark.session_id.slice(0, 8)} is ${mark.archived ? 'archived' : 'no longer archived'}.`)
    reload([mark])
  }

  const labels = text ? LABELS.found : LABELS[view]
  const list = (
    <>
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {said}
      </p>
      {!text && unsent > 0 && (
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
        !error && <p className="text-muted-foreground">{text ? 'Searching the ended sessions' : 'Reading the ended sessions'}</p>
      ) : page.sessions.length === 0 ? (
        <p className="text-muted-foreground">{text ? `No ended session matches “${text}”.` : labels.none}</p>
      ) : (
        <div className="flex flex-col divide-y divide-line rounded-lg border border-line">
          <SelectAll label={labels.all} keys={page.sessions.map(endedKey)} picks={picks} />
          <ul aria-label={labels.list} className="flex flex-col divide-y divide-line">
            {page.sessions.map((session) => (
              <EndedRow key={endedKey(session)} session={session} picks={picks} onChanged={changed} onAsked={(asked) => refreshed([asked])} tmux={tmux} onCommand={onCommand} />
            ))}
          </ul>
        </div>
      )}
      {page?.more &&
        (limit < ENDED_MAX ? (
          <div>
            <Button type="button" variant="outline" size="sm" onClick={showMore} disabled={busy} aria-busy={busy}>
              {busy ? <Spinner /> : 'Show more ended sessions'}
            </Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            These are the {ENDED_MAX} latest; {labels.more}
          </p>
        ))}
    </>
  )

  return (
    <section aria-labelledby="fleet-ended" className="flex flex-col gap-3">
      <h2 id="fleet-ended" className="scroll-mt-4 font-medium">
        Ended sessions
      </h2>
      {refused ? (
        <p className="text-muted-foreground">Sign in to ScadBuddy yourself to see the ended sessions of your machines.</p>
      ) : text ? (
        list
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
            {list}
          </TabsContent>
        </Tabs>
      )}
    </section>
  )
}

/** An ended session, laid out as `SessionRow` lays out a running one, with what can still be done with it. */
function EndedRow({
  session,
  picks,
  onChanged,
  onAsked,
  tmux,
  onCommand,
}: {
  session: EndedSession
  picks: Picks
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
  onChanged: (mark: ArchiveMark) => void
  onAsked: (asked: AskedPush) => void
}) {
  const at = session.archived_at ?? session.last_seen
  const label = session.session_id.slice(0, 8)
  const place = placeOf(session)
  return (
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
            <UploadsBadge uploads={session.uploads} hostname={session.hostname} endedAt={session.last_seen} />
          </p>
          {session.summary && <p className="line-clamp-2 pt-1 text-sm">{session.summary}</p>}
          <PushNote push={session.push} hostname={session.hostname} />
        </div>
      </div>
      <div role="group" aria-label={`Actions on session ${label}`} className={cn(ROW_ACTIONS, 'pl-5 lg:shrink-0 lg:justify-end lg:pl-0 phone:-ml-2 phone:pl-0')}>
        {mayReopen(tmux, session.machine_id) && (
          <RestartControl
            label={label}
            hostname={session.hostname}
            sessionId={session.session_id}
            machineId={session.machine_id}
            live={false}
            piped={isPiped(session)}
            last={lastCommand(tmux, 'restart', session.session_id, session.machine_id)}
            onCommand={onCommand}
            terminal={`/fleet/sessions/${session.session_id}?tab=terminal`}
          />
        )}
        <RefreshControl sessionId={session.session_id} machineId={session.machine_id} hostname={session.hostname} onAsked={(machineId, push) => onAsked({ sessionId: session.session_id, machineId, push })} />
        <ArchiveControl sessionId={session.session_id} machineId={session.machine_id} hostname={session.hostname} archived={session.archived_at !== null} onChanged={onChanged} />
      </div>
    </li>
  )
}
