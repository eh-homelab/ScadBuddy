import { Link } from 'react-router'
import { ArrowRightIcon } from 'lucide-react'
import { ApiError } from '../../../api/client'
import type { SessionHost, SessionRotation } from '../../../api/fleetSession'
import type { FleetTmux, TmuxCommand } from '../../../api/fleetTmux'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { cn } from '@/lib/utils'
import { CHECK_LABEL, credentialText } from '../fleetView'
import { RemoteControlChips, RemoteControlControl, SendControl, lastCommand } from '../TmuxControls'
import { githubRepo } from './sessionView'

/** The session page's tmux state (`useFleetTmux`): core's read, its last error, and a new command to show. */
export interface SessionTmux {
  tmux: FleetTmux | undefined
  refused: Error | undefined
  onCommand: (command: TmuxCommand) => void
}

/** The session's tmux pane on the host: the tmux read's, which an adopt changes first, else the row's; null when none. */
export const paneOf = (sessionId: string, host: SessionHost, { tmux }: SessionTmux): string | null =>
  tmux?.panes.find((pane) => pane.session_id === sessionId && pane.machine_id === host.machine_id)?.pane ?? host.tmux_pane

const code = 'font-mono text-[0.8125rem] break-all'

/**
 * #9414 part 4 — where the session runs, per machine: the directory, branch and head, the config
 * dir and its login, and the rotations of that config dir with this session's continue check and
 * Remote Control result. The page reads it with the touches (`GET …/touches` `hosts`); this only
 * draws it. Every value is the machine's and renders as text. A live host in a tmux pane offers
 * "Type" and "Start Remote Control" (`TmuxControls`, core's `tmux-send`) only when the person may
 * send there; otherwise it says why (`controlsBlocked`).
 */
export function SessionContext({ sessionId, hosts, tmux }: { sessionId: string; hosts: SessionHost[]; tmux: SessionTmux }) {
  if (hosts.length === 0) {
    return <p className="text-muted-foreground">No machine reported this session.</p>
  }
  return (
    <div className="flex flex-col gap-8">
      {hosts.map((host) => (
        <HostContext key={host.machine_id} sessionId={sessionId} host={host} tmux={tmux} />
      ))}
    </div>
  )
}

function When({ at }: { at: string }) {
  return (
    <time dateTime={at} title={formatFullTime(Date.parse(at))}>
      {timeAgo(at)}
    </time>
  )
}

/**
 * Why the host offers no send, or undefined when it may: core's checks for the send route, so no
 * control shows that core would refuse. Null hides the controls with no word: the read has not
 * answered, or it answered 404 (core does not serve the tmux routes). Any other failed read says
 * that the send settings could not be read.
 */
function controlsBlocked(sessionId: string, host: SessionHost, tmux: SessionTmux): string | null | undefined {
  if (tmux.refused instanceof ApiError && tmux.refused.status === 403)
    return 'Typing into a session needs you signed in yourself, or a caller that Settings › Administration › "Who else may do what a signed-in person does" names.'
  if (!tmux.tmux) {
    if (!tmux.refused || (tmux.refused instanceof ApiError && tmux.refused.status === 404)) return null
    return 'Could not read the send settings.'
  }
  if (!host.live) return 'The session has ended.'
  if (!paneOf(sessionId, host, tmux)) return 'fleetd did not see this session in a tmux pane.'
  if (!tmux.tmux.send) return 'Typing into sessions is off (Settings, Administration: fleet_tmux_send).'
  if (!tmux.tmux.commandable.includes(host.machine_id))
    return 'Only the person whose token registered this machine may type into it, unless fleet_tmux_any_person is on.'
  return undefined
}

function HostControls({ sessionId, host, tmux }: { sessionId: string; host: SessionHost; tmux: SessionTmux }) {
  const blocked = controlsBlocked(sessionId, host, tmux)
  if (blocked === null) return null
  if (blocked !== undefined) return <p className="text-sm text-muted-foreground">{blocked}</p>
  const label = sessionId.slice(0, 8)
  const last = lastCommand(tmux.tmux, 'send', sessionId, host.machine_id)
  return (
    <div role="group" aria-label={`Controls on ${host.hostname}`} className="flex flex-wrap items-start gap-2">
      <SendControl label={label} hostname={host.hostname} sessionId={sessionId} machineId={host.machine_id} last={last} onCommand={tmux.onCommand} />
      <RemoteControlControl label={label} hostname={host.hostname} sessionId={sessionId} machineId={host.machine_id} onCommand={tmux.onCommand} />
    </div>
  )
}

function HostContext({ sessionId, host, tmux }: { sessionId: string; host: SessionHost; tmux: SessionTmux }) {
  const repo = githubRepo(host.git_remote)
  const headingId = `context-${host.machine_id}`
  const pane = paneOf(sessionId, host, tmux)
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <h2 id={headingId} className="flex flex-wrap items-baseline gap-x-2 font-medium">
        <Link to="/fleet" className="underline-offset-4 hover:underline" title="Open the Fleet page">
          {host.hostname}
        </Link>
        <span className={cn('text-sm font-normal', host.live ? 'text-ok' : 'text-muted-foreground')}>{host.live ? 'Live' : 'Ended'}</span>
      </h2>
      <HostControls sessionId={sessionId} host={host} tmux={tmux} />
      <dl aria-label={`Context on ${host.hostname}`} className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Directory</dt>
        <dd className={host.cwd ? code : 'text-muted-foreground'}>{host.cwd ?? 'Not reported'}</dd>
        {host.worktree_root && host.worktree_root !== host.cwd && (
          <>
            <dt className="text-muted-foreground">Worktree</dt>
            <dd className={code}>{host.worktree_root}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Repository</dt>
        <dd className={host.git_remote ? code : 'text-muted-foreground'}>
          {repo ? (
            <a href={`https://github.com/${repo}`} target="_blank" rel="noreferrer" className="underline underline-offset-4">
              {repo}
            </a>
          ) : (
            (host.git_remote ?? 'Not reported')
          )}
        </dd>
        <dt className="text-muted-foreground">Branch</dt>
        <dd className={host.git_branch ? code : 'text-muted-foreground'}>
          {host.git_branch && repo ? (
            <a href={`https://github.com/${repo}/tree/${encodeURIComponent(host.git_branch)}`} target="_blank" rel="noreferrer" className="underline underline-offset-4">
              {host.git_branch}
            </a>
          ) : (
            (host.git_branch ?? 'Not reported')
          )}
        </dd>
        <dt className="text-muted-foreground">Head</dt>
        <dd className={host.git_head ? 'font-mono text-[0.8125rem]' : 'text-muted-foreground'} title={host.git_head ?? undefined}>
          {host.git_head && repo ? (
            <a href={`https://github.com/${repo}/commit/${host.git_head}`} target="_blank" rel="noreferrer" className="underline underline-offset-4">
              {host.git_head.slice(0, 9)}
            </a>
          ) : host.git_head ? (
            host.git_head.slice(0, 9)
          ) : (
            'Not reported'
          )}
        </dd>
        <dt className="text-muted-foreground">tmux pane</dt>
        <dd className={pane ? 'font-mono text-[0.8125rem]' : 'text-muted-foreground'}>{pane ?? 'None'}</dd>
        <dt className="text-muted-foreground">Config dir</dt>
        <dd className={code}>{host.config_dir}</dd>
        <dt className="text-muted-foreground">Login</dt>
        <dd className={host.credential ? undefined : 'text-muted-foreground'}>
          {host.credential ? credentialText(host.credential) : host.credential_id ? 'A login the fleet does not name' : 'None reported'}
        </dd>
        <dt className="text-muted-foreground">First seen</dt>
        <dd>
          <When at={host.first_seen} />
        </dd>
        <dt className="text-muted-foreground">Last seen</dt>
        <dd>
          <When at={host.last_seen} />
        </dd>
      </dl>

      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Rotations of this config dir</h3>
        {host.rotations.length === 0 ? (
          <p className="text-sm text-muted-foreground">No login rotation is recorded for this config dir on {host.hostname}.</p>
        ) : (
          <ol aria-label={`Rotations on ${host.hostname}`} className="flex flex-col border-l border-line">
            {host.rotations.map((rotation) => (
              <RotationItem key={rotation.id} sessionId={sessionId} rotation={rotation} />
            ))}
          </ol>
        )}
        {host.rotations_more && <p className="text-sm text-muted-foreground">The list shows the latest rotations only.</p>}
      </div>
    </section>
  )
}

function RotationItem({ sessionId, rotation }: { sessionId: string; rotation: SessionRotation }) {
  const check = rotation.check
  return (
    <li className="relative flex flex-col gap-1 py-2.5 pl-5 text-sm">
      <span aria-hidden="true" className="absolute top-[1.05rem] -left-[5px] size-2.5 rounded-full border-2 border-bg bg-line-strong" />
      <div className="flex flex-wrap items-baseline gap-x-3">
        <span className="font-medium">
          <When at={rotation.rotated_at} />
        </span>
        <span className="text-muted-foreground">{rotation.reason}</span>
      </div>
      <p className="flex flex-wrap items-center gap-x-2">
        <span>{rotation.from_credential ? credentialText(rotation.from_credential) : 'No login'}</span>
        <ArrowRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="sr-only">to</span>
        <span className="font-medium">{rotation.to_credential ? credentialText(rotation.to_credential) : 'No login'}</span>
      </p>
      <p className="flex flex-wrap gap-x-3 text-muted-foreground">
        <span>{rotation.verified_at ? <>Verified <When at={rotation.verified_at} /></> : 'Not verified'}</span>
        <span
          className={cn(
            check?.result === 'passed' && 'text-ok',
            (check?.result === 'failed' || check?.result === 'unreachable') && 'text-warn',
          )}
        >
          {check ? `This session: ${CHECK_LABEL[check.result] ?? check.result}` : 'This session was not told'}
        </span>
      </p>
      {rotation.remote_control ? (
        <RemoteControlChips results={[rotation.remote_control]} handles={new Map([[sessionId, 'This session']])} />
      ) : (
        <p className="text-muted-foreground">No Remote Control result for this session</p>
      )}
    </li>
  )
}
