import { Link } from 'react-router'
import { ArrowRightIcon } from 'lucide-react'
import type { SessionHost, SessionRotation } from '../../../api/fleetSession'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { cn } from '@/lib/utils'
import { CHECK_LABEL, credentialText } from '../fleetView'
import { githubRepo } from './sessionView'

const code = 'font-mono text-[0.8125rem] break-all'

/**
 * #9414 part 4 — where the session runs, per machine: the directory, branch and head, the config
 * dir and its login, and the rotations of that config dir with this session's continue check.
 * The page reads it with the touches (`GET …/touches` `hosts`); this only draws it. Every value
 * is the machine's and renders as text.
 */
export function SessionContext({ hosts }: { hosts: SessionHost[] }) {
  if (hosts.length === 0) {
    return <p className="text-muted-foreground">No machine reported this session.</p>
  }
  return (
    <div className="flex flex-col gap-8">
      {hosts.map((host) => (
        <HostContext key={host.machine_id} host={host} />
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

function HostContext({ host }: { host: SessionHost }) {
  const repo = githubRepo(host.git_remote)
  const headingId = `context-${host.machine_id}`
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <h2 id={headingId} className="flex flex-wrap items-baseline gap-x-2 font-medium">
        <Link to="/fleet" className="underline-offset-4 hover:underline" title="Open the Fleet page">
          {host.hostname}
        </Link>
        <span className={cn('text-sm font-normal', host.live ? 'text-ok' : 'text-muted-foreground')}>{host.live ? 'Live' : 'Ended'}</span>
      </h2>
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
              <RotationItem key={rotation.id} rotation={rotation} />
            ))}
          </ol>
        )}
        {host.rotations_more && <p className="text-sm text-muted-foreground">The list shows the latest rotations only.</p>}
        <p className="text-sm text-muted-foreground">Remote Control (/rc) results after a rotation: not yet recorded.</p>
      </div>
    </section>
  )
}

function RotationItem({ rotation }: { rotation: SessionRotation }) {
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
    </li>
  )
}
