import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ArrowRightIcon, LogInIcon, MonitorIcon, PlayIcon, RefreshCwIcon } from 'lucide-react'
import {
  FLEET_MAX_PAGE,
  FleetAbsentError,
  FleetSignInError,
  lanFleetUrl,
  readRotations,
  readSessions,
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
  type MachineSummary,
  reportedLately,
} from '../components/fleet/fleetView'
import { BulkBar } from '../components/fleet/BulkBar'
import { endedElsewhere, endedKey, endedKeys, endedRow, runningRow } from '../components/fleet/bulk'
import { ContinueDialog, type ContinueAsk } from '../components/fleet/ContinueDialog'
import { SessionFilters } from '../components/fleet/SessionFilters'
import { ContinueButton, SessionRow } from '../components/fleet/SessionRow'
import { SelectAll, type Picks } from '../components/fleet/SelectRow'
import { ROW_ACTIONS } from '../components/fleet/rowActions'
import { FILTER_LABEL, LIST_FILTERS, listOrder, matching, matchingEnded, pickedState, sessionState, stateCounts, type ListFilter } from '../components/fleet/sessionList'
import { MachineLoginControl, MachineLoginStatus } from '../components/fleet/MachineLoginControl'
import { RemoteFoldersControl, RemoteFoldersStatus } from '../components/fleet/RemoteFoldersControl'
import { RescanControl } from '../components/fleet/RescanControl'
import { FleetChat } from '../components/fleet/chat/FleetChat'
import { EndedRow } from '../components/fleet/EndedRow'
import { ApiError } from '../api/client'
import { ENDED_MAX, type ArchiveMark, type ArchivePush } from '../api/fleetArchive'
import { readFleetRescans, type FleetRescan } from '../api/fleetRescan'
import { readFleetUploads, type SessionUploads } from '../api/fleetUploads'
import type { MachineLogin, MachineLogins } from '../api/fleetMachineLogins'
import type { RemoteFolder } from '../api/fleetRemoteFolders'
import type { FleetTmux, RemoteControlResult, TmuxCommand } from '../api/fleetTmux'
import { ShellControl } from '../components/fleet/shell/ShellControl'
import { ShellList } from '../components/fleet/shell/ShellList'
import { NewSessionControl, RemoteControlChips } from '../components/fleet/TmuxControls'
import { useEndedSessions, type AskedPush } from '../components/fleet/useEndedSessions'
import { useFleetTmux } from '../components/fleet/useFleetTmux'
import { useMachineLogins } from '../components/fleet/useMachineLogins'
import { useRemoteFolders } from '../components/fleet/useRemoteFolders'
import { PageLoading } from '../components/PageState'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import { Spinner } from '../components/ui/spinner'
import { formatFullTime, timeAgo } from '../lib/format'
import { useDebounced } from '../lib/useDebounced'
import { signIn, useAuthSession } from '../lib/signIn'
import { toast } from '../lib/toast'
import { USER_ONLY } from '../agent/dom'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** How many sessions a read asks for, and how many more each "Show more" adds. */
export const SESSIONS_PAGE = 100
/** How many rotations a page holds. */
export const ROTATIONS_PAGE = 20
/** How often the page reads the fleet again while the tab is shown. */
export const FLEET_POLL_MS = 30_000
/** The page's views, in the address (`view`), Sessions without one (#11663). */
const VIEWS = [
  { value: 'sessions', label: 'Sessions' },
  { value: 'chat', label: 'Chat' },
  { value: 'rotations', label: 'Rotations' },
] as const
type View = (typeof VIEWS)[number]['value']

/** How long the search rests before the ended sessions are searched in core. */
const SEARCH_MS = 250

/**
 * #7994 — the Fleet page: the fleet server's sessions, the machines they run on, and the
 * login rotations with their checks, read from the fleet's own HTTP API (`api/fleet.ts`),
 * never from core's tables. It reads again on "Reload list" and every `FLEET_POLL_MS` while the
 * tab is shown. Each machine has "Check logins" (`RescanControl`, #9297), core's request that the
 * machine's fleetd look at its logins again, "Login" (`MachineLoginControl`, #11537, #11538), which
 * chooses the login it uses and locks it to that one or to a set (#11548), with the tmux settings on (#9413) "New session" and
 * "Remote Control" (`RemoteFoldersControl`, #11805), the folders where fleetd keeps a Remote Control server, and
 * with shells on (#11495) "Shell", also on a machine with no session. `ShellList` lists the shells.
 *
 * The sessions (`SessionRow`) show what each is doing and where, what waits on the person first
 * (`listOrder`), and each row has the actions that apply to its session: "Terminal", "Type",
 * "Continue", "Refresh" and "Details". A badge says how many of its files are not in ScadBuddy yet
 * (`UploadsBadge`, #11588), on the ended rows too. The search, the filter and the machine picked are in the
 * address (`q`, `state`, `machine`). The page sends the continue (all live sessions, one machine's or one session), which
 * `ContinueDialog` confirms first; it shows only where a session is live, because the fleet tells no
 * session that is not live. A session's person edits or clears its summary on its row
 * (`SessionSummary`, #8613). The ended ones (`EndedRow`, #11414) are in the same list, from core, and the
 * filters and the search reach them too (#11597, #11662). Each row has a checkbox, and `BulkBar`
 * (#11536) refreshes, continues, types into or archives the ticked ones. The page's views are in `VIEWS`: the machines and sessions, the
 * Chat (`FleetChat`, #9465, #11663), which gets the height of the window, and the rotations. A rotation shows what fleetd did with `/remote-control`. Every text from the
 * fleet is rendered as text.
 */
export function FleetPage() {
  const fleet = useFleet()
  const [ask, setAsk] = useState<ContinueAsk | null>(null)
  const [params, setParams] = useSearchParams()
  const view: View = VIEWS.find((each) => each.value === params.get('view'))?.value ?? 'sessions'
  const setView = (next: View) =>
    setParams(
      (now) => {
        const kept = new URLSearchParams(now)
        if (next === 'sessions') kept.delete('view')
        else kept.set('view', next)
        return kept
      },
      { replace: true },
    )
  const chatting = view === 'chat' && !fleet.absent && !fleet.signIn

  useEffect(() => {
    if (fleet.absent) setAsk(null)
  }, [fleet.absent])

  return (
    <div className="h-full overflow-y-auto" data-testid="fleet-page">
      <div className={cn('mx-auto flex w-full max-w-page min-w-0 flex-col px-4 py-6', chatting ? 'h-full gap-4 pb-4' : 'gap-8')}>
        <header className={cn('flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between', chatting && 'phone:hidden')}>
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-lg font-semibold tracking-tight">Fleet</h1>
            <p className={cn('max-w-prose text-muted-foreground', chatting && 'hidden')}>The Claude Code sessions each machine reports, and the logins the machines moved between.</p>
          </div>
          {!fleet.absent && !chatting && (
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild variant="outline" size="sm">
                <Link to="/fleet/desktops">
                  <MonitorIcon aria-hidden="true" />
                  Remote desktops
                </Link>
              </Button>
              {fleet.readAt !== undefined && (
                <span role="status" className="text-xs text-muted-foreground" title={formatFullTime(fleet.readAt)}>
                  Read {timeAgo(new Date(fleet.readAt).toISOString())}
                </span>
              )}
              <Button type="button" variant="outline" size="sm" onClick={fleet.refreshNow} disabled={fleet.refreshing} aria-busy={fleet.refreshing}>
                {fleet.refreshing ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
                Reload list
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
          <Tabs value={view} onValueChange={(next) => setView(next as View)} className={cn(chatting ? 'min-h-0 flex-1 gap-4' : 'gap-6')}>
            <TabsList aria-label="Fleet views">
              {VIEWS.map((each) => (
                <TabsTrigger key={each.value} value={each.value}>
                  {each.label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="sessions" className="flex flex-col gap-8">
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
                    onMore={fleet.moreSessions}
                    loadingMore={fleet.sessionsBusy}
                    onContinue={setAsk}
                    onSummary={fleet.patchSummary}
                    readAt={fleet.readAt}
                    rescans={fleet.rescans}
                    onRescan={fleet.setRescan}
                    tmux={fleet.tmux}
                    onCommand={fleet.addCommand}
                    logins={fleet.logins}
                    onLogin={fleet.setMachineLogin}
                    folders={fleet.folders}
                    onFolder={fleet.folderSaved}
                    onFolderRemoved={fleet.folderRemoved}
                    uploads={fleet.uploads}
                  />
                )}
            </TabsContent>
            <TabsContent value="chat" className="flex min-h-0 flex-1 flex-col gap-3">
              <FleetChat />
            </TabsContent>
            <TabsContent value="rotations">
              <RotationsArea fleet={fleet} sessions={fleet.sessions?.sessions ?? []} />
            </TabsContent>
          </Tabs>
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
  onMore,
  loadingMore,
  onContinue,
  onSummary,
  readAt,
  rescans,
  onRescan,
  tmux,
  onCommand,
  logins,
  onLogin,
  folders,
  onFolder,
  onFolderRemoved,
  uploads,
}: {
  page: SessionsPage
  limit: number
  onMore: () => void
  loadingMore: boolean
  onContinue: (ask: ContinueAsk) => void
  onSummary: (saved: SavedSummary) => void
  readAt: number | undefined
  rescans: ReadonlyMap<string, FleetRescan>
  onRescan: (rescan: FleetRescan) => void
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
  logins: MachineLogins | undefined
  onLogin: (machine: MachineLogin) => void
  /** Undefined until core answered, and for a core that does not serve them. */
  folders: readonly RemoteFolder[] | undefined
  onFolder: (folder: RemoteFolder) => void
  onFolderRemoved: (id: string) => void
  uploads: UploadsBySession
}) {
  // In the address, so the filters stay when the person comes back from a session's page.
  const [params, setParams] = useSearchParams()
  const filter = (key: 'q' | 'state' | 'machine', value: string | null) =>
    setParams(
      (now) => {
        const next = new URLSearchParams(now)
        if (value) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace: true },
    )
  const text = params.get('q') ?? ''
  // From the loaded page only, so a machine's live count leaves out sessions past `limit`.
  const machines = machinesOf(page.sessions)
  // A machine that left the list (its sessions ended) no longer filters.
  const chosen = machines.find((machine) => machine.id === params.get('machine'))?.id ?? null
  const found = matching(onMachine(page.sessions, chosen), text)
  // A picked state no found session is in still filters and shows, so the list matches the address.
  const inAddress = LIST_FILTERS.find((each) => each === params.get('state')) ?? null
  // The ended sessions are core's, so the words are searched there too (#11597). A search with nothing picked
  // looks through the archived ones as well; without one they show only when asked for.
  const words = text.trim()
  const searched = useDebounced(words, SEARCH_MS)
  const search = words && searched
  const scope = inAddress === 'archived' ? 'archived' : inAddress === 'ended' || !search ? 'open' : 'both'
  const ended = useEndedSessions(scope, chosen, readAt, search)
  const endedStatus = ended.error instanceof ApiError ? ended.error.status : undefined
  // An older core has no such route: the list then holds the running sessions alone, whatever the address names.
  const endedServed = endedStatus !== 404
  const asked = endedServed || (inAddress !== 'ended' && inAddress !== 'archived') ? inAddress : null
  const state = pickedState(asked)
  const onlyEnded = asked === 'ended' || asked === 'archived'
  const shown = onlyEnded ? [] : listOrder(state ? found.filter((session) => sessionState(session) === state) : found)
  const dirsOf = new Map(tmux?.spawn ? tmux.machines.map((machine) => [machine.machine_id, machine.dirs]) : [])
  const shellOn = (machineId: string) => tmux?.shell === true && tmux.commandable.includes(machineId)
  const loginOf = new Map(logins?.machines.map((machine) => [machine.machine_id, machine]) ?? [])
  const foldersOn = (machineId: string) => folders?.filter((folder) => folder.machine_id === machineId) ?? []
  // The machines that the sessions do not name, and a shell opens on, that have a Remote Control folder, or that a person locked or chose a login for.
  const idle =
    tmux?.machines.filter((machine) => {
      const login = loginOf.get(machine.machine_id)
      return machine.hostname && (shellOn(machine.machine_id) || login?.locked || login?.choice?.pending || foldersOn(machine.machine_id).length > 0) && !machines.some((known) => known.id === machine.machine_id)
    }) ?? []
  const spawnOn = (machineId: string) => tmux?.commands.find((command) => command.kind === 'spawn' && command.machine_id === machineId)
  // Core names the session a start opens, and the fleet lists it once the machine reported it.
  const startedSession = (command: TmuxCommand | undefined) =>
    command?.state === 'done' ? page.sessions.find((session) => session.session_id === command.copy_session_id)?.session_id : undefined
  // A start waits only minutes for its fleetd, so only the machines that reported lately are offered.
  const [firstStart, ...otherStarts] = tmux?.spawn
    ? tmux.machines
        .filter((machine) => machine.hostname && machine.dirs.length > 0 && reportedLately(machine.last_seen, readAt))
        .map((machine) => ({ id: machine.machine_id, hostname: machine.hostname!, dirs: machine.dirs }))
    : []
  // A start shows under its machine's row. One on a machine with no row shows beside the heading.
  const hasRow = (machineId: string) => machines.some((known) => known.id === machineId)
  const rowless = tmux?.commands.find((command) => command.kind === 'spawn' && !hasRow(command.machine_id))
  const loginStatus = (machineId: string) => {
    const login = loginOf.get(machineId)
    return login && logins && <MachineLoginStatus machine={login} logins={logins} />
  }
  const loginControl = (machineId: string) => {
    const login = loginOf.get(machineId)
    return login && logins && <MachineLoginControl machine={login} logins={logins} onChanged={onLogin} />
  }
  const foldersControl = (machineId: string, hostname: string) => {
    const listed = foldersOn(machineId)
    const dirs = dirsOf.get(machineId) ?? []
    return (
      folders &&
      tmux &&
      (listed.length > 0 || dirs.length > 0) && (
        <RemoteFoldersControl
          machine={{ id: machineId, hostname, dirs }}
          folders={listed}
          spawn={tmux.spawn}
          allowed={tmux.commandable.includes(machineId)}
          onSaved={onFolder}
          onRemoved={onFolderRemoved}
        />
      )
    )
  }

  const endedRead = searched === words ? ended.page : undefined
  // While core has not answered for these words, the rows of the last answer that hold them stay.
  const endedShown = asked === null || onlyEnded ? (endedRead?.sessions ?? matchingEnded(ended.last?.sessions ?? [], words, scope, chosen)) : []
  const endedRefused = endedStatus === 401 || endedStatus === 403
  const counts = endedRead?.counts
  const filters = [
    ...(endedServed ? [{ filter: 'running' as const, count: found.length }] : []),
    ...stateCounts(found, state).map((each) => ({ filter: each.state, count: each.count })),
    ...(endedServed && !endedRefused ? [{ filter: 'ended' as const, count: counts?.open }, { filter: 'archived' as const, count: counts?.archived }] : []),
  ]
  // Not known again until core answered for the words typed.
  const total = !endedServed || endedRefused || (ended.error && !counts) ? found.length : counts && found.length + counts.open + (words ? counts.archived : 0)
  const [said, setSaid] = useState('')
  const show = (next: ListFilter | null) => {
    filter('state', next)
    setSaid('')
  }
  // What an archive said is about the list it was in, so another machine's list opens without it (#11416).
  const showMachine = (next: string | null) => {
    filter('machine', next)
    setSaid('')
  }
  const marked = (mark: ArchiveMark) => {
    setSaid(`Session ${mark.session_id.slice(0, 8)} is ${mark.archived ? 'archived' : 'no longer archived'}.`)
    ended.reload([mark])
  }
  const unsent = ended.last?.unsent ?? 0
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const pick = (keys: readonly string[], on: boolean) =>
    setPicked((was) => {
      const next = new Set(was)
      for (const key of keys) {
        if (on) next.add(key)
        else next.delete(key)
      }
      return next
    })
  const picks: Picks = { picked, pick }
  // A row that left its list (it ended, was archived or runs again) is no longer ticked. An ended row of a
  // machine that is not picked may still be there, so it stays. Set while rendering, as React's "adjusting state" pattern does.
  const elsewhere = endedElsewhere(picked, chosen)
  const listed = new Set([...page.sessions.map((session) => session.session_id), ...(ended.page?.sessions.map(endedKey) ?? endedKeys(picked)), ...elsewhere])
  const gone = [...picked].filter((key) => !listed.has(key))
  if (gone.length > 0) pick(gone, false)
  // A bulk action reaches only the ticked rows in view, never one that a filter hides.
  const ticked = [...shown.map(runningRow), ...endedShown.map(endedRow)].filter((row) => picked.has(row.key))
  const hidden = [...picked].filter((key) => listed.has(key)).length - ticked.length
  // What the bulk refreshes asked for, by session and machine. Each session's record changes only with its own.
  const [pushes, setPushes] = useState<Readonly<Record<string, Readonly<Record<string, ArchivePush | null>>>>>({})
  const refreshing = ({ sessionId, machineId, push }: AskedPush) => setPushes((was) => ({ ...was, [sessionId]: { ...was[sessionId], [machineId]: push } }))

  return (
    <>
      <section aria-labelledby="fleet-machines" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
          <h2 id="fleet-machines" className="font-medium">
            Machines
          </h2>
          {firstStart && (otherStarts.length > 0 || !hasRow(firstStart.id)) && (
            <NewSessionControl machines={[firstStart, ...otherStarts]} last={rowless} session={startedSession(rowless)} onCommand={onCommand} />
          )}
        </div>
        {machines.length === 0 && idle.length === 0 ? (
          <p className="text-muted-foreground">No machine reports a running session.</p>
        ) : (
          <ul aria-label="Machines" className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {machines.map((machine) => (
              <li key={machine.id} className="flex flex-col gap-x-6 gap-y-1 px-4 py-2 lg:flex-row lg:items-center">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <MachineFacts machine={machine} />
                  {loginStatus(machine.id)}
                  <RemoteFoldersStatus folders={foldersOn(machine.id)} />
                </div>
                <div className={cn(ROW_ACTIONS, '-ml-2 lg:ml-auto lg:shrink-0')}>
                  {machine.live > 0 && (
                    <ContinueButton
                      name={`Continue the sessions on ${machine.hostname}`}
                      onClick={() =>
                        onContinue({ target: { machine_id: machine.id }, name: `Continue the sessions on ${machine.hostname}`, subject: `The sessions on ${machine.hostname}`, kind: 'machine' })
                      }
                    />
                  )}
                  {loginControl(machine.id)}
                  {foldersControl(machine.id, machine.hostname)}
                  <RescanControl hostname={machine.hostname} machineId={machine.id} rescan={rescans.get(machine.id)} onRescan={onRescan} />
                  {(dirsOf.get(machine.id)?.length ?? 0) > 0 && (
                    <NewSessionControl
                      machines={[{ id: machine.id, hostname: machine.hostname, dirs: dirsOf.get(machine.id) ?? [] }]}
                      last={spawnOn(machine.id)}
                      session={startedSession(spawnOn(machine.id))}
                      onCommand={onCommand}
                    />
                  )}
                  {shellOn(machine.id) && (
                    <ShellControl hostname={machine.hostname} machineId={machine.id} dirs={tmux?.machines.find((known) => known.machine_id === machine.id)?.dirs ?? []} />
                  )}
                </div>
              </li>
            ))}
            {idle.map((machine) => (
              <li key={machine.machine_id} className="flex flex-col gap-x-6 gap-y-1 px-4 py-2 lg:flex-row lg:items-center">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    <h3 className="text-sm font-medium text-foreground">{machine.hostname}</h3>
                    <span>No session here</span>
                    {machine.last_seen && <span title={formatFullTime(Date.parse(machine.last_seen))}>Seen {timeAgo(machine.last_seen)}</span>}
                  </div>
                  {loginStatus(machine.machine_id)}
                  <RemoteFoldersStatus folders={foldersOn(machine.machine_id)} />
                </div>
                <div className={cn(ROW_ACTIONS, '-ml-2 lg:ml-auto lg:shrink-0')}>
                  {loginControl(machine.machine_id)}
                  {foldersControl(machine.machine_id, machine.hostname!)}
                  {shellOn(machine.machine_id) && <ShellControl hostname={machine.hostname!} machineId={machine.machine_id} dirs={machine.dirs} />}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ShellList readAt={readAt} />

      <section aria-labelledby="fleet-sessions" className="flex flex-col gap-3">
        <h2 id="fleet-sessions" className="font-medium">
          Sessions
        </h2>
        <SessionFilters
          text={text}
          onText={(next) => filter('q', next)}
          filters={filters}
          total={total}
          filter={asked}
          onFilter={show}
          machines={machines}
          machineId={chosen}
          onMachine={showMachine}
        />
        {tmux && !tmux.send && (
          <p className="text-xs text-muted-foreground">No session shows its terminal here: typing into sessions is off (Settings, Administration: fleet_tmux_send).</p>
        )}
        <p role="status" className="text-xs text-muted-foreground empty:hidden">
          {said}
        </p>
        {!words && unsent > 0 && (
          <p className="flex flex-wrap items-center gap-x-2 text-sm text-warn">
            {unsent === 1 ? '1 archived session has files that may be only on its machine.' : `${unsent} archived sessions have files that may be only on their machines.`}
            {asked !== 'archived' && (
              <Button type="button" variant="outline" size="xs" onClick={() => show('archived')}>
                Show archived
              </Button>
            )}
          </p>
        )}
        {asked === 'ended' && !endedRefused && (
          <p className="text-xs text-muted-foreground">A session is archived by itself a day after it ends. One you unarchive stays here until it runs again.</p>
        )}
        {ended.error && endedServed && !endedRefused && (
          <p role="alert" className="text-warn">
            Could not read the ended sessions: {ended.error.message}
          </p>
        )}
        {endedRefused && (asked === null || onlyEnded) && <p className="text-muted-foreground">Sign in to ScadBuddy yourself to see the ended sessions of your machines too.</p>}
        {shown.length + endedShown.length > 0 && (
          <div className="flex flex-col divide-y divide-line rounded-lg border border-line">
            <SelectAll label="Select all sessions shown" keys={[...shown.map((session) => session.session_id), ...endedShown.map(endedKey)]} picks={picks} />
            <ul aria-label="Sessions" className="flex flex-col divide-y divide-line">
              {shown.map((session) => (
                <SessionRow
                  key={session.session_id}
                  session={session}
                  onSummary={onSummary}
                  tmux={tmux}
                  onCommand={onCommand}
                  picks={picks}
                  pushes={pushes[session.session_id]}
                  uploads={uploads[session.session_id]}
                  onContinue={() => onContinue({ target: { session_id: session.session_id }, name: `Continue session ${sessionLabel(session)}`, subject: 'This session', kind: 'session' })}
                />
              ))}
              {endedShown.map((session) => (
                <EndedRow
                  key={endedKey(session)}
                  session={session}
                  picks={picks}
                  onChanged={marked}
                  onAsked={(push) => ended.refreshed([push])}
                  tmux={tmux}
                  onCommand={onCommand}
                />
              ))}
            </ul>
          </div>
        )}
        {(asked === null || onlyEnded) && !endedRead && !ended.error ? (
          <p className="text-muted-foreground">{words ? 'Searching the ended sessions' : 'Reading the ended sessions'}</p>
        ) : (
          shown.length + endedShown.length === 0 &&
          !(ended.error && onlyEnded) && (
            <p className="text-muted-foreground">
              {words
                ? `No ${asked ? `session under “${FILTER_LABEL[asked]}”` : 'session'} matches “${words}”.`
                : asked === null || asked === 'running'
                  ? "No session is running. A session shows here once its machine's service reports it."
                  : `No session here is under “${FILTER_LABEL[asked]}” now.`}
              {words && asked !== null && (counts || found.length > 0) && found.length + (counts ? counts.open + counts.archived : 0) > 0 && (
                <>
                  {' '}
                  <button type="button" onClick={() => show(null)} className="font-medium text-primary underline underline-offset-4">
                    Search all sessions
                  </button>
                </>
              )}
            </p>
          )
        )}
        {endedShown.length > 0 &&
          ended.page?.more &&
          (ended.limit < ENDED_MAX ? (
            <div>
              <Button type="button" variant="outline" size="sm" onClick={ended.showMore} disabled={ended.busy} aria-busy={ended.busy}>
                {ended.busy ? <Spinner /> : 'Show more ended sessions'}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">These are the {ENDED_MAX} latest ended sessions. Search for an older one.</p>
          ))}
        {page.more &&
          !onlyEnded &&
          (limit < FLEET_MAX_PAGE ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="outline" size="sm" onClick={onMore} disabled={loadingMore} aria-busy={loadingMore}>
                {loadingMore ? <Spinner /> : 'Show more sessions'}
              </Button>
              <span className="text-xs text-muted-foreground">These are the {page.sessions.length} running sessions seen most recently, and the search and counts of the running ones cover only them.</span>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">These are the {FLEET_MAX_PAGE} most recently seen sessions; the fleet holds more.</p>
          ))}
      </section>

      <BulkBar
        rows={ticked}
        hidden={hidden}
        tmux={tmux}
        onCommand={onCommand}
        onRefreshing={refreshing}
        onRefreshed={ended.refreshed}
        onArchived={ended.reload}
        onRan={(keys) => pick(keys, false)}
        onClear={() => setPicked(new Set())}
      />
    </>
  )
}

function MachineFacts({ machine }: { machine: MachineSummary }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
      <h3 className="text-sm font-medium text-foreground">{machine.hostname}</h3>
      <span>
        {machine.live} of {machine.sessions} live
      </span>
      <span title={formatFullTime(Date.parse(machine.last_seen))}>Seen {timeAgo(machine.last_seen)}</span>
      <span>fleetd {shortVersion(machine.service_version)}</span>
      <span>{machine.os}</span>
    </div>
  )
}

const code = 'font-mono text-[0.8125rem] break-all'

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

/** What is only on the machines of the running sessions (#11588), by session and machine. */
type UploadsBySession = Readonly<Record<string, Readonly<Record<string, SessionUploads>>>>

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
  // From core, as the ended rows bring their own. A failed read keeps the badges on screen; a 404 (an older core) shows none.
  const [uploads, setUploads] = useState<UploadsBySession>({})
  const loadUploads = useCallback(async () => {
    try {
      const { uploads: list } = await readFleetUploads()
      const next: Record<string, Record<string, SessionUploads>> = {}
      for (const row of list) next[row.session_id] = { ...next[row.session_id], [row.machine_id]: row.uploads }
      setUploads(next)
    } catch {
      // Kept as they were.
    }
  }, [])
  const { logins, load: loadLogins, setMachine: setMachineLogin } = useMachineLogins()
  const { folders, load: loadFolders, saved: folderSaved, removed: folderRemoved } = useRemoteFolders()

  const setRescan = useCallback((rescan: FleetRescan) => setRescans((shown) => new Map(shown).set(rescan.machine_id, rescan)), [])

  const refresh = useCallback(async () => {
    const [outcomes] = await Promise.all([Promise.all([loadSessions(limitRef.current), loadRotations()]), loadRescans(), loadTmux(), loadLogins(), loadFolders(), loadUploads()])
    // The read time names a read that gave the page its data, never one that failed.
    if (outcomes.includes('read')) setReadAt(Date.now())
  }, [loadSessions, loadRotations, loadRescans, loadTmux, loadLogins, loadFolders, loadUploads])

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
    logins,
    setMachineLogin,
    folders,
    folderSaved,
    folderRemoved,
    uploads,
    refreshNow,
    moreSessions,
    olderRotations,
    patchSummary,
  }
}
