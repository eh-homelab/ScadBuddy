import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { ArrowRightIcon, LogInIcon, PlayIcon, RefreshCwIcon } from 'lucide-react'
import {
  FLEET_MAX_PAGE,
  FleetAbsentError,
  FleetSignInError,
  lanFleetUrl,
  readRotations,
  readSessions,
  type FleetHost,
  type FleetRotation,
  type FleetSession,
  type RotationsPage,
  type SessionSummary as SavedSummary,
  type SessionsPage,
} from '../api/fleet'
import {
  CHECK_LABEL,
  credentialText,
  isLive,
  machinesOf,
  mergeRotations,
  onMachine,
  sessionLabel,
  shortVersion,
  sortSessions,
  type MachineSummary,
} from '../components/fleet/fleetView'
import { ContinueDialog, type ContinueAsk } from '../components/fleet/ContinueDialog'
import { SessionSummary } from '../components/fleet/SessionSummary'
import { RescanControl } from '../components/fleet/RescanControl'
import { FleetChat } from '../components/fleet/FleetChat'
import { EndedSessions } from '../components/fleet/EndedSessions'
import { readFleetRescans, type FleetRescan } from '../api/fleetRescan'
import type { FleetTmux, RemoteControlResult, TmuxCommand } from '../api/fleetTmux'
import { NewSessionControl, RemoteControlChips, SendControl } from '../components/fleet/TmuxControls'
import { useFleetTmux } from '../components/fleet/useFleetTmux'
import { PageLoading } from '../components/PageState'
import { Spinner } from '../components/ui/spinner'
import { formatFullTime, timeAgo } from '../lib/format'
import { signIn, useAuthSession } from '../lib/signIn'
import { toast } from '../lib/toast'
import { USER_ONLY } from '../agent/dom'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** How many sessions a read asks for, and how many more each "Show more" adds. */
export const SESSIONS_PAGE = 50
/** How many rotations a page holds. */
export const ROTATIONS_PAGE = 20
/** How often the page reads the fleet again while the tab is shown. */
export const FLEET_POLL_MS = 30_000

/**
 * #7994 — the Fleet page: the fleet server's sessions, the machines they run on, and the
 * login rotations with their checks, read from the fleet's own HTTP API (`api/fleet.ts`),
 * never from core's tables. It reads again on "Refresh" and every `FLEET_POLL_MS` while the
 * tab is shown. It sends the continue (all live sessions, one machine's or one
 * session), which `ContinueDialog` confirms first. Each machine has "Check logins"
 * (`RescanControl`, #9297), core's request that the machine's fleetd look at its logins again. With
 * the tmux settings on (#9413), a machine has "New session" and a live session in a tmux pane has
 * "Type" (`TmuxControls`), and a rotation shows what fleetd did with `/remote-control`. A continue
 * shows only where a session is live, because the fleet tells no session that is not live. Each
 * session's summary shows on its row, and its person edits or clears it there (`SessionSummary`,
 * #8613). Under them, `EndedSessions` (#11414) lists the ended ones, from core, with "Archive" and
 * "Unarchive". The Chat (`FleetChat`, #9465) shows fleet chat's channels and their messages. Every
 * text from the fleet is rendered as text.
 */
export function FleetPage() {
  const fleet = useFleet()
  const [machineId, setMachineId] = useState<string | null>(null)
  const [ask, setAsk] = useState<ContinueAsk | null>(null)

  useEffect(() => {
    if (fleet.absent) setAsk(null)
  }, [fleet.absent])

  return (
    <div className="h-full overflow-y-auto" data-testid="fleet-page">
      <div className="mx-auto flex w-full max-w-page min-w-0 flex-col gap-8 px-4 py-6">
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-lg font-semibold tracking-tight">Fleet</h1>
            <p className="max-w-prose text-muted-foreground">The Claude Code sessions each machine reports, and the logins the machines moved between.</p>
          </div>
          {!fleet.absent && (
            <div className="flex items-center gap-3">
              {fleet.readAt !== undefined && (
                <span role="status" className="text-xs text-muted-foreground" title={formatFullTime(fleet.readAt)}>
                  Read {timeAgo(new Date(fleet.readAt).toISOString())}
                </span>
              )}
              <Button type="button" variant="outline" size="sm" onClick={fleet.refreshNow} disabled={fleet.refreshing} aria-busy={fleet.refreshing}>
                {fleet.refreshing ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
                Refresh
              </Button>
              {/* The loaded page only: live sessions are the most recently seen, so they come first.
                  None beside the sign-in view: the page kept from an earlier read is not shown, and the fleet would refuse the continue. */}
              {!fleet.signIn && fleet.sessions?.sessions.some(isLive) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label="Continue all live sessions"
                  onClick={() => setAsk({ target: { all: true }, name: 'Continue all live sessions', subject: 'All live sessions', kind: null })}
                >
                  <PlayIcon aria-hidden="true" />
                  Continue all
                </Button>
              )}
            </div>
          )}
        </header>

        {fleet.absent ? (
          <LanOnly />
        ) : fleet.signIn ? (
          <SignInToSee onSignedIn={fleet.refreshNow} />
        ) : fleet.sessions === undefined && fleet.sessionsError === undefined ? (
          <PageLoading label="Loading the fleet" rows={3} />
        ) : (
          <>
            {fleet.sessionsError && (
              <div role="alert" className="flex flex-col items-start gap-2">
                <p className="text-warn">Could not read the sessions: {fleet.sessionsError.message}</p>
                {!fleet.sessions && (
                  <Button type="button" variant="outline" size="sm" onClick={fleet.refreshNow}>
                    Try again
                  </Button>
                )}
              </div>
            )}
            {fleet.sessions && (
              <SessionsArea
                page={fleet.sessions}
                limit={fleet.limit}
                machineId={machineId}
                onMachine={setMachineId}
                onMore={fleet.moreSessions}
                loadingMore={fleet.sessionsBusy}
                onContinue={setAsk}
                onSummary={fleet.patchSummary}
                readAt={fleet.readAt}
                rescans={fleet.rescans}
                onRescan={fleet.setRescan}
                tmux={fleet.tmux}
                onCommand={fleet.addCommand}
              />
            )}
            <FleetChat sessions={fleet.sessions?.sessions ?? []} readAt={fleet.readAt} />
            <RotationsArea fleet={fleet} sessions={fleet.sessions?.sessions ?? []} />
          </>
        )}
        <ContinueDialog ask={fleet.absent ? null : ask} onClose={() => setAsk(null)} />
      </div>
    </div>
  )
}

function LanOnly() {
  const url = lanFleetUrl()
  return (
    <section aria-labelledby="fleet-lan-only" className="flex max-w-prose flex-col gap-2 rounded-lg border border-line p-5">
      <h2 id="fleet-lan-only" className="font-medium">
        The fleet is reachable on the LAN host only
      </h2>
      <p className="text-muted-foreground">This host does not route the fleet server. Open this page on the LAN host to see the sessions, machines and rotations.</p>
      {url && (
        <p>
          <a href={url} className="font-medium text-primary underline underline-offset-4">
            Open Fleet on {new URL(url).host}
          </a>
        </p>
      )}
    </section>
  )
}

/**
 * #9430 — core's forward refused the reads: the caller is not a person signed in themselves
 * (signed out, an assistant's browser, or an access token). Sign in is offered while this
 * browser is signed out; the LAN host serves the fleet without it.
 */
function SignInToSee({ onSignedIn }: { onSignedIn: () => void }) {
  const session = useAuthSession()
  const [busy, setBusy] = useState(false)
  const url = lanFleetUrl()
  return (
    <section aria-labelledby="fleet-sign-in" className="flex max-w-prose flex-col items-start gap-3 rounded-lg border border-line p-5">
      <h2 id="fleet-sign-in" className="font-medium">
        Sign in to see the fleet
      </h2>
      <p className="text-muted-foreground">
        On this host the fleet shows only to a person signed in to ScadBuddy themselves. An assistant&apos;s browser or an access token cannot open it.
      </p>
      {session?.login_enabled === true && !session.signed_in && (
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() => {
            // No await before it: in Bambuddy's frame the sign-in is a popup, which needs the click.
            setBusy(true)
            signIn()
              .then((signedIn) => {
                if (signedIn?.signed_in) onSignedIn()
              })
              .catch((error: Error) => toast({ title: error.message }))
              .finally(() => setBusy(false))
          }}
          {...USER_ONLY}
        >
          <LogInIcon aria-hidden="true" />
          Sign in
        </Button>
      )}
      {url && (
        <p>
          <a href={url} className="font-medium text-primary underline underline-offset-4">
            Open Fleet on {new URL(url).host}
          </a>
        </p>
      )}
    </section>
  )
}

function SessionsArea({
  page,
  limit,
  machineId,
  onMachine: pick,
  onMore,
  loadingMore,
  onContinue,
  onSummary,
  readAt,
  rescans,
  onRescan,
  tmux,
  onCommand,
}: {
  page: SessionsPage
  limit: number
  machineId: string | null
  onMachine: (id: string | null) => void
  onMore: () => void
  loadingMore: boolean
  onContinue: (ask: ContinueAsk) => void
  onSummary: (saved: SavedSummary) => void
  readAt: number | undefined
  rescans: ReadonlyMap<string, FleetRescan>
  onRescan: (rescan: FleetRescan) => void
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
}) {
  // From the loaded page only, so a machine's live count leaves out sessions past `limit`.
  const machines = machinesOf(page.sessions)
  // A machine that left the list (its sessions ended) no longer filters.
  const chosen = machines.some((machine) => machine.id === machineId) ? machineId : null
  const shown = sortSessions(onMachine(page.sessions, chosen))
  const live = page.sessions.filter(isLive).length
  const dirsOf = new Map(tmux?.spawn ? tmux.machines.map((machine) => [machine.machine_id, machine.dirs]) : [])

  return (
    <>
      <section aria-labelledby="fleet-machines" className="flex flex-col gap-3">
        <h2 id="fleet-machines" className="font-medium">
          Machines
        </h2>
        {machines.length === 0 ? (
          <p className="text-muted-foreground">No machine reports a running session.</p>
        ) : (
          <div role="group" aria-label="Show the sessions of" className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2">
            <MachineButton pressed={chosen === null} onClick={() => pick(null)}>
              <span className="font-medium">All machines</span>
              <span className="text-xs text-muted-foreground">
                {page.sessions.length} {page.sessions.length === 1 ? 'session' : 'sessions'}, {live} live
              </span>
            </MachineButton>
            {machines.map((machine) => (
              <div key={machine.id} className="flex min-w-0 flex-col items-start gap-1">
                <MachineButton pressed={chosen === machine.id} onClick={() => pick(chosen === machine.id ? null : machine.id)}>
                  <MachineFacts machine={machine} />
                </MachineButton>
                <div className="flex flex-wrap items-start gap-x-1">
                  {machine.live > 0 && (
                    <ContinueButton
                      name={`Continue the sessions on ${machine.hostname}`}
                      onClick={() =>
                        onContinue({ target: { machine_id: machine.id }, name: `Continue the sessions on ${machine.hostname}`, subject: `The sessions on ${machine.hostname}`, kind: 'machine' })
                      }
                    />
                  )}
                  <RescanControl hostname={machine.hostname} machineId={machine.id} rescan={rescans.get(machine.id)} onRescan={onRescan} />
                  {(dirsOf.get(machine.id)?.length ?? 0) > 0 && (
                    <NewSessionControl
                      hostname={machine.hostname}
                      machineId={machine.id}
                      dirs={dirsOf.get(machine.id) ?? []}
                      last={tmux?.commands.find((command) => command.kind === 'spawn' && command.machine_id === machine.id)}
                      onCommand={onCommand}
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="fleet-sessions" className="flex flex-col gap-3">
        <h2 id="fleet-sessions" className="font-medium">
          Sessions
        </h2>
        {shown.length === 0 ? (
          <p className="text-muted-foreground">No session is running. A session shows here once its machine's service reports it.</p>
        ) : (
          <ul aria-label="Sessions" className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {shown.map((session) => (
              <SessionRow
                key={session.session_id}
                session={session}
                onSummary={onSummary}
                tmux={tmux}
                onCommand={onCommand}
                onContinue={() =>
                  onContinue({ target: { session_id: session.session_id }, name: `Continue session ${sessionLabel(session)}`, subject: 'This session', kind: 'session' })
                }
              />
            ))}
          </ul>
        )}
        {page.more &&
          (limit < FLEET_MAX_PAGE ? (
            <div>
              <Button type="button" variant="outline" size="sm" onClick={onMore} disabled={loadingMore} aria-busy={loadingMore}>
                {loadingMore ? <Spinner /> : 'Show more sessions'}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">These are the {FLEET_MAX_PAGE} most recently seen sessions; the fleet holds more.</p>
          ))}
      </section>

      <EndedSessions machineId={chosen} readAt={readAt} />
    </>
  )
}

function MachineButton({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'flex w-full min-w-0 flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50',
        pressed ? 'border-line-strong bg-surface-2' : 'border-line hover:bg-surface-2/60',
      )}
    >
      {children}
    </button>
  )
}

/** A quiet "Continue" whose accessible name says who it tells. */
function ContinueButton({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="xs" aria-label={name} onClick={onClick} className="text-muted-foreground hover:text-foreground">
      <PlayIcon aria-hidden="true" />
      Continue
    </Button>
  )
}

function MachineFacts({ machine }: { machine: MachineSummary }) {
  return (
    <>
      <span className="flex w-full min-w-0 items-center justify-between gap-2">
        <span className="truncate font-medium">{machine.hostname}</span>
        {/* One mark per session host on the machine: filled is live, hollow is stale. */}
        <span aria-hidden="true" className="flex shrink-0 flex-wrap justify-end gap-0.5">
          {Array.from({ length: Math.min(machine.sessions, 12) }, (_, index) => (
            <span key={index} className={cn('size-1.5 rounded-full', index < machine.live ? 'bg-ok' : 'border border-faint')} />
          ))}
        </span>
      </span>
      <span className="w-full truncate text-xs text-muted-foreground">{machine.os}</span>
      <span className="text-xs text-muted-foreground">
        {machine.live} of {machine.sessions} live, fleetd {shortVersion(machine.service_version)}
      </span>
      <span className="text-xs text-muted-foreground" title={formatFullTime(Date.parse(machine.last_seen))}>
        Seen {timeAgo(machine.last_seen)}
      </span>
    </>
  )
}

function SessionRow({
  session,
  tmux,
  onCommand,
  onContinue,
  onSummary,
}: {
  session: FleetSession
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
  onContinue: () => void
  onSummary: (saved: SavedSummary) => void
}) {
  const live = isLive(session)
  // The hosts where fleetd reported the session in a tmux pane, while the setting lets a person type.
  const panes = tmux?.send ? session.hosts.filter((host) => tmux.panes.some((pane) => pane.session_id === session.session_id && pane.machine_id === host.machine.id)) : []
  const named = session.hosts.find((host) => host.name)?.name
  return (
    <li className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="flex min-w-0 items-baseline gap-2">
          {/* #9414 — the session's page: its messages, what it touched and its files. */}
          <Link to={`/fleet/sessions/${session.session_id}`} className="font-mono font-medium underline-offset-4 hover:underline">
            {sessionLabel(session)}
          </Link>
          {named && <span className="truncate text-muted-foreground">{named}</span>}
        </h3>
        <span className="flex items-center gap-1.5 text-xs">
          <span aria-hidden="true" className={cn('size-2 rounded-full', live ? 'bg-ok' : 'border border-faint')} />
          <span className={live ? 'text-ok' : 'text-muted-foreground'}>{live ? 'Live' : 'Not seen lately'}</span>
          <span className="text-muted-foreground" title={formatFullTime(Date.parse(session.last_seen))}>
            , seen {timeAgo(session.last_seen)}
          </span>
          {live && <ContinueButton name={`Continue session ${sessionLabel(session)}`} onClick={onContinue} />}
        </span>
      </div>
      <SessionSummary session={session} onSaved={onSummary} />
      {panes.length > 0 && (
        <div className="flex flex-wrap justify-end gap-2">
          {panes.map((host) => (
            <SendControl
              key={host.machine.id}
              label={sessionLabel(session)}
              hostname={host.machine.hostname}
              sessionId={session.session_id}
              machineId={host.machine.id}
              last={tmux?.commands.find((command) => command.kind === 'send' && command.session_id === session.session_id && command.machine_id === host.machine.id)}
              onCommand={onCommand}
            />
          ))}
        </div>
      )}
      <div className="flex flex-col gap-3">
        {session.hosts.map((host) => (
          <HostFacts key={host.machine.id} host={host} many={session.hosts.length > 1} />
        ))}
      </div>
    </li>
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

function RotationsArea({ fleet, sessions }: { fleet: Fleet; sessions: readonly FleetSession[] }) {
  const handles = new Map(sessions.map((session) => [session.session_id, sessionLabel(session)]))
  const page = fleet.rotations
  const remote = new Map(fleet.tmux?.remote_control.map((entry) => [entry.rotation_id, entry.sessions]) ?? [])
  return (
    <section aria-labelledby="fleet-rotations" className="flex flex-col gap-3">
      <h2 id="fleet-rotations" className="font-medium">
        Rotations
      </h2>
      {fleet.rotationsAbsent ? (
        <p role="status" className="text-muted-foreground">
          This fleet server does not list rotations yet.
        </p>
      ) : (
        <>
          {fleet.rotationsError && (
            <p role="alert" className="text-warn">
              Could not read the rotations: {fleet.rotationsError.message}
            </p>
          )}
          {page === undefined ? (
            !fleet.rotationsError && <PageLoading label="Loading the rotations" rows={1} />
          ) : page.rotations.length === 0 ? (
            <p className="text-muted-foreground">No machine has moved a config dir to another login yet.</p>
          ) : (
            <ol aria-label="Rotations, newest first" className="flex flex-col border-l border-line-strong">
              {page.rotations.map((rotation) => (
                <RotationRow key={rotation.id} rotation={rotation} handles={handles} remoteControl={remote.get(rotation.id) ?? []} />
              ))}
            </ol>
          )}
          {page?.more && (
            <div>
              <Button type="button" variant="outline" size="sm" onClick={fleet.olderRotations} disabled={fleet.rotationsBusy} aria-busy={fleet.rotationsBusy}>
                {fleet.rotationsBusy ? <Spinner /> : 'Show older rotations'}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

function RotationRow({
  rotation,
  handles,
  remoteControl,
}: {
  rotation: FleetRotation
  handles: ReadonlyMap<string, string>
  remoteControl: readonly RemoteControlResult[]
}) {
  return (
    <li className="relative flex flex-col gap-1.5 py-3 pl-5">
      <span aria-hidden="true" className="absolute top-[1.15rem] -left-[5px] size-2.5 rounded-full border-2 border-bg bg-line-strong" />
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <time dateTime={rotation.rotated_at} title={formatFullTime(Date.parse(rotation.rotated_at))} className="font-medium">
          {timeAgo(rotation.rotated_at)}
        </time>
        <span>{rotation.machine.hostname}</span>
        <span className="text-muted-foreground">{rotation.reason}</span>
      </div>
      <p className="flex flex-wrap items-center gap-x-2 text-sm">
        <span>{rotation.from_credential ? credentialText(rotation.from_credential) : 'No login'}</span>
        <ArrowRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="sr-only">to</span>
        <span className="font-medium">{rotation.to_credential ? credentialText(rotation.to_credential) : 'No login'}</span>
      </p>
      <dl className="grid grid-cols-[minmax(6.5rem,auto)_1fr] gap-x-4 gap-y-0.5 text-sm">
        <dt className="text-muted-foreground">Config dir</dt>
        <dd className={rotation.config_dir ? code : 'text-muted-foreground'}>{rotation.config_dir ?? 'Not reported'}</dd>
        <dt className="text-muted-foreground">Verified</dt>
        <dd className={rotation.verified_at ? undefined : 'text-muted-foreground'}>
          {rotation.verified_at ? <span title={formatFullTime(Date.parse(rotation.verified_at))}>{timeAgo(rotation.verified_at)}</span> : 'Not yet'}
        </dd>
      </dl>
      {rotation.sessions.length > 0 && (
        <ul aria-label="Session checks" className="flex flex-wrap gap-1.5">
          {rotation.sessions.map((check) => (
            <li
              key={check.session_id}
              className={cn(
                'rounded-md border px-2 py-0.5 text-xs',
                check.result === 'passed' ? 'border-ok/50 text-ok' : check.result === 'failed' || check.result === 'unreachable' ? 'border-warn/50 text-warn' : 'border-line text-muted-foreground',
              )}
            >
              <span className="font-mono">{handles.get(check.session_id) ?? check.session_id.slice(0, 8)}</span> {CHECK_LABEL[check.result] ?? check.result}
            </li>
          ))}
        </ul>
      )}
      <RemoteControlChips results={remoteControl} handles={handles} />
    </li>
  )
}

type Fleet = ReturnType<typeof useFleet>

/** The page with one session's summary as saved. */
function withSummary(page: SessionsPage, saved: SavedSummary): SessionsPage {
  return {
    ...page,
    sessions: page.sessions.map((session) =>
      session.session_id === saved.session_id ? { ...session, summary: saved.summary, summary_updated_at: saved.summary_updated_at } : session,
    ),
  }
}

/** What one read did: gave the page its data, failed, or was replaced by a newer read. */
type ReadOutcome = 'read' | 'failed' | 'superseded'

/**
 * The page's reads. A failed read keeps what is on screen. Sessions page by `limit` (the
 * route has no cursor); rotations by `after`, and a refresh lays the first page over the
 * pages already read.
 */
function useFleet() {
  const [limit, setLimit] = useState(SESSIONS_PAGE)
  const [sessions, setSessions] = useState<SessionsPage>()
  const [sessionsError, setSessionsError] = useState<Error>()
  const [absent, setAbsent] = useState(false)
  // #9430: the sessions read was refused because of who asks (FleetSignInError).
  const [signInNeeded, setSignInNeeded] = useState(false)
  const [rotations, setRotations] = useState<RotationsPage>()
  const [rotationsError, setRotationsError] = useState<Error>()
  const [rotationsAbsent, setRotationsAbsent] = useState(false)
  const [readAt, setReadAt] = useState<number>()
  const [refreshing, setRefreshing] = useState(false)
  const [sessionsBusy, setSessionsBusy] = useState(false)
  const [rotationsBusy, setRotationsBusy] = useState(false)
  // #9297 — each machine's rescan, by machine id, from core (not the fleet server).
  const [rescans, setRescans] = useState<ReadonlyMap<string, FleetRescan>>(new Map())
  const rescansRef = useRef(rescans)
  useEffect(() => {
    rescansRef.current = rescans
  }, [rescans])
  const limitRef = useRef(SESSIONS_PAGE)
  // The last limit a sessions read answered for: a failed read puts `limitRef` back to it.
  const readLimitRef = useRef(SESSIONS_PAGE)
  const sessionsSeq = useRef(0)
  const rotationsSeq = useRef(0)
  // Summaries saved on this page, each with its number in `savesSeq`: a sessions read that began
  // before a save keeps its rows and limit, and takes the saved summary over its own.
  const savesSeq = useRef(0)
  const saves = useRef<{ seq: number; saved: SavedSummary }[]>([])

  const loadSessions = useCallback(async (want: number): Promise<ReadOutcome> => {
    const mine = ++sessionsSeq.current
    const savedBefore = savesSeq.current
    try {
      const read = await readSessions(want)
      if (mine !== sessionsSeq.current) return 'superseded'
      // A read that began before this one is superseded and never lands, so no read that lands
      // later needs a save this one already saw.
      saves.current = saves.current.filter((save) => save.seq > savedBefore)
      const page = saves.current.reduce((shown, save) => withSummary(shown, save.saved), read)
      limitRef.current = want
      readLimitRef.current = want
      setLimit(want)
      setSessions(page)
      setSessionsError(undefined)
      setAbsent(false)
      setSignInNeeded(false)
      return 'read'
    } catch (cause) {
      if (mine !== sessionsSeq.current) return 'superseded'
      // A failed read puts the limit back, so the poll and the next click agree with `limit`.
      limitRef.current = readLimitRef.current
      // Only a sign-in refusal shows the sign-in view: any other failure ends it, so its own
      // error shows (#9913).
      setSignInNeeded(cause instanceof FleetSignInError)
      if (cause instanceof FleetAbsentError) setAbsent(true)
      else if (!(cause instanceof FleetSignInError)) setSessionsError(cause instanceof Error ? cause : new Error(String(cause)))
      return 'failed'
    }
  }, [])

  const loadRotations = useCallback(async (): Promise<ReadOutcome> => {
    const mine = ++rotationsSeq.current
    try {
      const first = await readRotations({ limit: ROTATIONS_PAGE })
      if (mine !== rotationsSeq.current) return 'superseded'
      setRotations((shown) =>
        shown && shown.rotations.length > first.rotations.length ? { rotations: mergeRotations(shown.rotations, first.rotations), more: shown.more } : first,
      )
      setRotationsError(undefined)
      setRotationsAbsent(false)
      return 'read'
    } catch (cause) {
      if (mine !== rotationsSeq.current) return 'superseded'
      if (cause instanceof FleetAbsentError) setRotationsAbsent(true)
      else setRotationsError(cause instanceof Error ? cause : new Error(String(cause)))
      return 'failed'
    }
  }, [])

  // The page reads the rescans only while one asked on this page waits for fleetd; a read never
  // starts by itself otherwise. A failed read keeps the rescans on screen: they are a note beside
  // each machine, not the page.
  const loadRescans = useCallback(async () => {
    if (![...rescansRef.current.values()].some((rescan) => rescan.pending)) return
    try {
      const { rescans: list } = await readFleetRescans()
      setRescans((shown) => new Map([...shown, ...list.map((rescan) => [rescan.machine_id, rescan] as const)]))
    } catch {
      // Kept as they were.
    }
  }, [])

  // A failed read keeps the tmux state on screen, as the rescans; a 404 (core does not serve it) shows no control.
  const { tmux, load: loadTmux, addCommand } = useFleetTmux()

  const setRescan = useCallback((rescan: FleetRescan) => setRescans((shown) => new Map(shown).set(rescan.machine_id, rescan)), [])

  const refresh = useCallback(async () => {
    const [outcomes] = await Promise.all([Promise.all([loadSessions(limitRef.current), loadRotations()]), loadRescans(), loadTmux()])
    // The read time names a read that gave the page its data, never one that failed.
    if (outcomes.includes('read')) setReadAt(Date.now())
  }, [loadSessions, loadRotations, loadRescans, loadTmux])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, FLEET_POLL_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const refreshNow = useCallback(() => {
    setRefreshing(true)
    void refresh().finally(() => setRefreshing(false))
  }, [refresh])

  const moreSessions = useCallback(() => {
    setSessionsBusy(true)
    const before = limitRef.current
    const want = Math.min(before + SESSIONS_PAGE, FLEET_MAX_PAGE)
    limitRef.current = want
    void loadSessions(want).finally(() => setSessionsBusy(false))
  }, [loadSessions])

  const olderRotations = useCallback(() => {
    const last = rotations?.rotations.at(-1)
    if (!last) return
    setRotationsBusy(true)
    readRotations({ limit: ROTATIONS_PAGE, after: last.id })
      .then((older) => {
        setRotations((shown) => ({ rotations: mergeRotations(shown?.rotations ?? [], older.rotations), more: older.more }))
        setRotationsError(undefined)
      })
      .catch((cause: unknown) => setRotationsError(cause instanceof Error ? cause : new Error(String(cause))))
      .finally(() => setRotationsBusy(false))
  }, [rotations])

  // A saved summary shows at once; a read that began after the save brings the same.
  const patchSummary = useCallback((saved: SavedSummary) => {
    saves.current.push({ seq: ++savesSeq.current, saved })
    setSessions((page) => page && withSummary(page, saved))
  }, [])

  return {
    limit,
    sessions,
    sessionsError,
    absent,
    signIn: signInNeeded,
    rotations,
    rotationsError,
    rotationsAbsent,
    readAt,
    refreshing,
    sessionsBusy,
    rotationsBusy,
    rescans,
    setRescan,
    tmux,
    addCommand,
    refreshNow,
    moreSessions,
    olderRotations,
    patchSummary,
  }
}
