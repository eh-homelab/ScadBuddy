import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { ArrowLeftIcon } from 'lucide-react'
import { ApiError } from '../api/client'
import { fleetSessionTopic, readSessionFiles, readSessionTouches, type SessionFile, type SessionHost, type TouchesPage } from '../api/fleetSession'
import { pushState, type ArchiveMark, type ArchivePush } from '../api/fleetArchive'
import { isOld, uploadsState } from '../api/fleetUploads'
import { ArchiveControl } from '../components/fleet/ArchiveControl'
import { PushNote } from '../components/fleet/PushNote'
import { RefreshControl } from '../components/fleet/RefreshControl'
import { SessionChat } from '../components/fleet/chat/SessionChat'
import { SessionContext } from '../components/fleet/session/SessionContext'
import { SessionFiles } from '../components/fleet/session/SessionFiles'
import { SessionMessages } from '../components/fleet/session/SessionMessages'
import { SessionRefs } from '../components/fleet/session/SessionRefs'
import { SessionTerminal } from '../components/fleet/session/SessionTerminal'
import { SessionTouched } from '../components/fleet/session/SessionTouched'
import { UploadsNote } from '../components/fleet/UploadsMark'
import { useFleetTmux } from '../components/fleet/useFleetTmux'
import { PageProblem } from '../components/PageState'
import { Label } from '../components/ui/label'
import { Switch } from '../components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import { formatCost } from '../lib/decimal'
import { formatFullTime, timeAgo } from '../lib/format'
import { useSubscription } from '../lib/realtime'

/** How soon the touches are read again while core still counts stored chunks. */
export const TOUCHES_RECOUNT_MS = 1_500
/** How soon the touches are read again while an archived or refreshed session's files are being sent (#11410). */
export const PUSH_REREAD_MS = 5_000
/** How soon the touches are read again while the session has files to upload (#11588): fleetd says at most this often what is left. A machine that stopped saying it is not waited for. */
export const UPLOADS_REREAD_MS = 15_000

/** The page's tabs. */
const TABS = [
  { value: 'messages', label: 'Messages' },
  { value: 'touched', label: 'Touched' },
  { value: 'files', label: 'Files' },
  { value: 'chat', label: 'Chat' },
  { value: 'context', label: 'Context' },
  { value: 'terminal', label: 'Terminal' },
] as const

type Tab = (typeof TABS)[number]['value']

const isTab = (value: string | null): value is Tab => TABS.some((t) => t.value === value)

/**
 * #9414 — one fleet session at `/fleet/sessions/:id`: its messages (paged, and read on as new
 * transcript chunks come), what it touched with each edited file's changes, its files, the chats it is in
 * (`SessionChat`, #11664), and its
 * context (each machine's directory, login and that login's rotations, from the touches read, with
 * "Type" and "Start Remote Control" where the person may send), and its tmux pane (#9904, live
 * since #11247), read only while that tab is open. The shown tab is the address's `?tab=`
 * (`/fleet/sessions/<id>?tab=terminal`), Messages without one or with one it does not know. It
 * reads core's session routes (`api/fleetSession.ts`), which only the session's person may read,
 * and follows `fleet:session:<id>` on the realtime socket for new bytes.
 */
export function FleetSessionPage() {
  const { id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const asked = params.get('tab')
  const tab: Tab = isTab(asked) ? asked : 'messages'
  const setTab = useCallback(
    (next: Tab) =>
      setParams(
        (now) => {
          const kept = new URLSearchParams(now)
          if (next === 'messages') kept.delete('tab')
          else kept.set('tab', next)
          return kept
        },
        { replace: true },
      ),
    [setParams],
  )
  // #11815 — core hides credentials in messages and changes until the person asks for them, one session at a time.
  const [shownOf, setShownOf] = useState<string>()
  const unredacted = shownOf === id
  // Each change on the session's topic, and each resync, bumps this; every panel reads on from it.
  const [signal, setSignal] = useState(0)
  useSubscription(
    id ? fleetSessionTopic(id) : undefined,
    useCallback(() => setSignal((n) => n + 1), []),
  )
  const touches = useTouches(id, signal)
  const files = useFiles(id, signal)
  // #9413 — the send settings, the machines the person may command and the commands, from core.
  const tmux = useFleetTmux()
  const loadTmux = tmux.load
  useEffect(() => {
    void loadTmux()
  }, [loadTmux, signal])
  const missing = [touches.error, files.error].some((error) => error instanceof ApiError && error.status === 404)

  if (missing) {
    return (
      <PageProblem title="Session not found" message="No session you may read has that id. A session is shown only to the person whose machine ran it.">
        <Link to="/fleet" className="underline underline-offset-4">
          Back to the fleet
        </Link>
      </PageProblem>
    )
  }

  return (
    <div className="h-full overflow-y-auto" data-testid="fleet-session-page">
      <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-6 px-4 py-6">
        <header className="flex flex-col gap-3">
          <Link to="/fleet" className="flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
            Fleet
          </Link>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
              <h1 className="text-lg font-semibold tracking-tight">Session {id.slice(0, 8)}</h1>
              <span className="truncate font-mono text-xs text-muted-foreground">{id}</span>
            </div>
            <span className="flex items-center gap-2">
              <Label htmlFor="session-credentials">Show passwords and keys</Label>
              <Switch id="session-credentials" checked={unredacted} onCheckedChange={(on) => setShownOf(on ? id : undefined)} />
            </span>
          </div>
          {touches.page?.hosts.map((host) => <HostLine key={host.machine_id} sessionId={id} host={host} onArchived={touches.setArchived} onRefreshed={touches.setPush} />)}
          {touches.page && <SessionFacts page={touches.page} />}
          {touches.page && <SessionRefs refs={touches.page.refs} />}
        </header>

        <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)}>
          {/* The tabs (`TABS`) are wider than a phone: the row scrolls, not the page. */}
          <div className="-mx-4 -my-1 overflow-x-auto px-4 py-1 [scrollbar-width:none]">
            <TabsList aria-label="Session views">
              {TABS.map((t) => (
                <TabsTrigger key={t.value} value={t.value}>
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {/* Kept mounted while hidden, so the pages read with "Show older messages" and the open subagents stay. */}
          <TabsContent value="messages" forceMount hidden={tab !== 'messages'} className="pt-4">
            <SessionMessages key={id} sessionId={id} signal={signal} unredacted={unredacted} />
          </TabsContent>
          <TabsContent value="touched" className="pt-4">
            {touches.error ? (
              <p role="alert" className="text-warn">
                Could not read what the session touched: {touches.error.message}
              </p>
            ) : touches.page ? (
              <SessionTouched sessionId={id} touches={touches.page} unredacted={unredacted} />
            ) : (
              <p role="status" className="text-muted-foreground">
                Reading what the session touched
              </p>
            )}
          </TabsContent>
          <TabsContent value="files" className="pt-4">
            {files.error ? (
              <p role="alert" className="text-warn">
                Could not read the session’s files: {files.error.message}
              </p>
            ) : files.list ? (
              <SessionFiles sessionId={id} files={files.list} />
            ) : (
              <p role="status" className="text-muted-foreground">
                Reading the session’s files
              </p>
            )}
          </TabsContent>
          <TabsContent value="chat" className="pt-4">
            <SessionChat key={id} sessionId={id} />
          </TabsContent>
          <TabsContent value="context" className="flex flex-col gap-6 pt-4">
            {touches.error ? (
              <p role="alert" className="text-warn">
                Could not read where the session runs: {touches.error.message}
              </p>
            ) : touches.page ? (
              <SessionContext sessionId={id} hosts={touches.page.hosts} tmux={{ tmux: tmux.tmux, refused: tmux.refused, onCommand: tmux.addCommand }} />
            ) : (
              <p role="status" className="text-muted-foreground">
                Reading where the session runs
              </p>
            )}
          </TabsContent>
          {/* Not kept mounted: the pane is read only while this tab is open. */}
          <TabsContent value="terminal" className="pt-4">
            {touches.error ? (
              <p role="alert" className="text-warn">
                Could not read where the session runs: {touches.error.message}
              </p>
            ) : touches.page ? (
              <SessionTerminal sessionId={id} hosts={touches.page.hosts} tmux={{ tmux: tmux.tmux, refused: tmux.refused, onCommand: tmux.addCommand }} />
            ) : (
              <p role="status" className="text-muted-foreground">
                Reading where the session runs
              </p>
            )}
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}

/** When the session was last seen on a machine where it ended (`uploadsState`). */
const endedAt = (host: SessionHost) => (host.live ? undefined : host.last_seen)

/** Where the session ran: the machine, its directory, branch and head, with "Refresh", "Archive" or "Unarchive" (#11414), or "Archive when it ends" while it runs there (#11802), where its files are after either (#11410), and else how many are not uploaded yet (#11588). */
function HostLine({
  sessionId,
  host,
  onArchived,
  onRefreshed,
}: {
  sessionId: string
  host: SessionHost
  onArchived: (mark: ArchiveMark) => void
  onRefreshed: (machineId: string, push: ArchivePush | null) => void
}) {
  // The count is newer than what a push last answered, but while one runs its answer is awaited, and what is not known the push may say.
  const pushing = host.push && (pushState(host.push) === 'sending' || !host.uploads || uploadsState(host.uploads, endedAt(host)) === 'unknown')
  const waits = host.live && !host.archived_at && !!host.archive_asked_at
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
      <dl aria-label={`On ${host.hostname}`} className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Machine</dt>
          <dd>
            {host.hostname}
            <span className="text-muted-foreground" title={formatFullTime(Date.parse(host.last_seen))}>
              {host.live ? ', live' : `, seen ${timeAgo(host.last_seen)}`}
            </span>
            {host.archived_at && (
              <span className="text-muted-foreground" title={formatFullTime(Date.parse(host.archived_at))}>
                , archived {timeAgo(host.archived_at)}
              </span>
            )}
            {waits && (
              <span className="text-muted-foreground" title={`Asked ${formatFullTime(Date.parse(host.archive_asked_at!))}`}>
                , to be archived when it ends
              </span>
            )}
          </dd>
        </div>
        {host.cwd && (
          <div className="flex min-w-0 gap-1.5">
            <dt className="text-muted-foreground">Path</dt>
            <dd className="font-mono text-[0.8125rem] break-all">{host.cwd}</dd>
          </div>
        )}
        {host.git_branch && (
          <div className="flex min-w-0 gap-1.5">
            <dt className="text-muted-foreground">Branch</dt>
            <dd className="font-mono text-[0.8125rem] break-all">{host.git_branch}</dd>
          </div>
        )}
        {host.git_head && (
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Head</dt>
            <dd className="font-mono text-[0.8125rem]" title={host.git_head}>
              {host.git_head.slice(0, 9)}
            </dd>
          </div>
        )}
      </dl>
      <div className="flex items-start gap-1.5">
        <RefreshControl sessionId={sessionId} machineId={host.machine_id} hostname={host.hostname} onAsked={onRefreshed} />
        <ArchiveControl
          sessionId={sessionId}
          machineId={host.machine_id}
          hostname={host.hostname}
          archived={host.archived_at !== null}
          live={host.live}
          asked={waits}
          onChanged={onArchived}
        />
      </div>
      {pushing ? (
        <PushNote push={host.push} hostname={host.hostname} live={host.live} className="basis-full" />
      ) : (
        <UploadsNote uploads={host.uploads} hostname={host.hostname} endedAt={endedAt(host)} className="basis-full" />
      )}
    </div>
  )
}

/** #11881 — where the session is on claude.ai and what it cost, as its own transcript says. */
function SessionFacts({ page }: { page: TouchesPage }) {
  if (!page.claude_session && page.cost_usd == null) return null
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
      {page.claude_session && (
        <a href={`https://claude.ai/code/${encodeURIComponent(page.claude_session)}`} target="_blank" rel="noreferrer" className="underline underline-offset-4">
          Open on claude.ai
        </a>
      )}
      {page.cost_usd != null && (
        <span title="What Claude Code counted when the session last closed, at API prices. A Claude plan is not charged per session.">
          <span className="text-muted-foreground">Cost</span> {formatCost(String(Number(page.cost_usd.toFixed(6))), 'USD', 2)}
        </span>
      )}
    </div>
  )
}

/** The touches, read at start, on each signal, and again soon while core still counts stored chunks, a machine sends the session's files, or files wait. */
function useTouches(sessionId: string, signal: number) {
  const [page, setPage] = useState<TouchesPage>()
  const [error, setError] = useState<Error>()
  const [recount, setRecount] = useState(0)
  const latest = useRef(0)
  useEffect(() => {
    const read = ++latest.current
    readSessionTouches(sessionId).then(
      (answer) => {
        if (read !== latest.current) return
        setPage(answer)
        setError(undefined)
      },
      (caught: unknown) => {
        if (read === latest.current) setError(caught instanceof Error ? caught : new Error(String(caught)))
      },
    )
  }, [sessionId, signal, recount])
  const counting = (page?.pending_chunks ?? 0) > 0
  const sending = page?.hosts.some((host) => host.push && pushState(host.push) === 'sending') ?? false
  const waiting = page?.hosts.some((host) => host.uploads && uploadsState(host.uploads, endedAt(host)) === 'waiting' && !isOld(host.uploads)) ?? false
  const again = counting ? TOUCHES_RECOUNT_MS : sending ? PUSH_REREAD_MS : waiting ? UPLOADS_REREAD_MS : undefined
  // Each answer sets a new timer while core still counts or files wait or are being sent, a failed one too (#9451).
  useEffect(() => {
    if (again === undefined) return
    const timer = setTimeout(() => setRecount((n) => n + 1), again)
    return () => clearTimeout(timer)
  }, [again, page, error])
  // A change shows at once; a read begun before the change is dropped, since it may not have it.
  const change = useCallback((machineId: string, changed: Partial<SessionHost>) => {
    latest.current++
    setPage((shown) => shown && { ...shown, hosts: shown.hosts.map((host) => (host.machine_id === machineId ? { ...host, ...changed } : host)) })
    setRecount((n) => n + 1)
  }, [])
  const setArchived = useCallback((mark: ArchiveMark) => change(mark.machine_id, { archived_at: mark.archived_at, archive_asked_at: mark.archive_asked_at, push: mark.push }), [change])
  const setPush = useCallback((machineId: string, push: ArchivePush | null) => change(machineId, { push }), [change])
  return { page, error, setArchived, setPush }
}

/** The session's files, read at start and on each signal. */
function useFiles(sessionId: string, signal: number) {
  const [list, setList] = useState<SessionFile[]>()
  const [error, setError] = useState<Error>()
  useEffect(() => {
    const controller = new AbortController()
    readSessionFiles(sessionId, controller.signal).then(
      (answer) => {
        setList(answer)
        setError(undefined)
      },
      (caught: unknown) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught : new Error(String(caught)))
      },
    )
    return () => controller.abort()
  }, [sessionId, signal])
  return { list, error }
}
