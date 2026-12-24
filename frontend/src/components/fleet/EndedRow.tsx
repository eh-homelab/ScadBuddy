import { Link } from 'react-router'
import type { FleetTmux, TmuxCommand } from '../../api/fleetTmux'
import type { ArchiveMark, EndedSession } from '../../api/fleetArchive'
import { formatFullTime, timeAgo } from '../../lib/format'
import { cn } from '@/lib/utils'
import { ArchiveControl } from './ArchiveControl'
import { PushNote } from './PushNote'
import { RefreshControl } from './RefreshControl'
import { RestartControl } from './RestartControl'
import { lastCommand } from './TmuxControls'
import { ROW_ACTIONS } from './rowActions'
import { isPiped, mayReopen, placeOf } from './sessionList'
import { UploadsBadge } from './UploadsMark'
import { SelectRow, type Picks } from './SelectRow'
import { endedKey } from './bulk'
import type { AskedPush } from './useEndedSessions'

/**
 * An ended session in the Fleet page's list, laid out as `SessionRow` lays out a running one (#11662), from core
 * (the fleet server's list leaves the ended ones out). It has "Restart" (`RestartControl`, #11598) where the person
 * may command its machine, "Refresh" (`RefreshControl`), "Archive" or "Unarchive" (`ArchiveControl`, #11414), a badge
 * when files of it are only on its machine (`UploadsBadge`, #11588), and, once archived or refreshed, where its files
 * are (`PushNote`, #11410).
 */
export function EndedRow({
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
        <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full border border-line-strong" />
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
              {session.archived_at ? 'Archived' : 'Ended'} {timeAgo(at)}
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
      <div role="group" aria-label={`Actions on session ${label}`} className={cn(ROW_ACTIONS, 'pl-10 lg:shrink-0 lg:justify-end lg:pl-0 phone:-ml-2 phone:pl-0')}>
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
