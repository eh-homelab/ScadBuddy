import { ArchiveIcon, ArchiveRestoreIcon, ArrowLeftIcon, DownloadIcon, SquareIcon, Trash2Icon } from 'lucide-react'
import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { USER_ONLY } from '../agent/dom'
import { ApiError } from '../api/client'
import { deleteFleetShell, readFleetShell, readShellRecording, setShellArchived, shellRecordingUrl, stopFleetShell, type FleetShell } from '../api/fleetShells'
import type { TerminalHandle } from '../components/fleet/session/LiveTerminal'
import { parseCast, type Cast } from '../components/fleet/shell/cast'
import { SnippetLibrary } from '../components/fleet/shell/SnippetLibrary'
import { isRunning, shellStatus } from '../components/fleet/shell/shellView'
import { PageLoading, PageProblem } from '../components/PageState'
import { formatBytes, formatFullTime, timeAgo } from '../lib/format'
import { lazyRetry } from '../lib/lazyRetry'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/** xterm.js loads only with a terminal or a recording. */
const ShellTerminal = lazyRetry(async () => ({ default: (await import('../components/fleet/session/LiveTerminal')).ShellTerminal }))
const CastPlayer = lazyRetry(async () => ({ default: (await import('../components/fleet/shell/CastPlayer')).CastPlayer }))

/** How soon a shell that may still run is read again. */
export const SHELL_POLL_MS = 5_000
/** How soon it is read again after its terminal said that it ended: the end of the recording follows within a second or two. */
export const SHELL_ENDING_MS = 1_000
/** The most bytes of a recording the page plays; a longer one is only offered as a file. */
export const PLAY_BYTES_MAX = 32 << 20

/**
 * #11495 — one recorded shell at `/fleet/shells/:id`: its live terminal while it runs, whose first
 * opening starts it, and its recording once it ended, or so far when asked. The person who opened
 * it and the machine's person see it. "Snippets" types a saved command into the live terminal.
 * "Stop" ends the shell. One that does not run has "Archive" (#11802), which takes it out of the Fleet
 * page's list and keeps the recording, and "Delete", which removes both.
 */
export function FleetShellPage() {
  const { id = '' } = useParams()
  return <ShellPage key={id} id={id} />
}

function ShellPage({ id }: { id: string }) {
  const { shell, error, retry, ended, set } = useShell(id)
  const [soFar, setSoFar] = useState(false)
  const terminal = useRef<TerminalHandle>(null)
  const typeSnippet = (command: string, run: boolean): string | undefined => {
    switch (terminal.current?.type(command, run) ?? 'closed') {
      case 'typed':
        return undefined
      case 'lines':
        return 'It has several lines, and each one could run as it is typed. Turn on “Run right away” for it.'
      case 'closed':
        return 'The terminal is not connected.'
    }
  }

  if (error instanceof ApiError && error.status === 404)
    return (
      <PageProblem title="Shell not found" message="No shell you may read has that id. A shell is shown to the person who opened it and to the person whose machine it ran on.">
        <Link to="/fleet" className="underline underline-offset-4">
          Back to the fleet
        </Link>
      </PageProblem>
    )
  if (!shell)
    return error ? (
      <PageProblem title="Could not read the shell" message={error.message}>
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          Try again
        </Button>
      </PageProblem>
    ) : (
      <PageLoading label="Loading the shell" rows={3} />
    )

  const running = isRunning(shell)
  return (
    <div className="h-full overflow-y-auto" data-testid="fleet-shell-page">
      <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-6 px-4 py-6">
        <ShellHeader shell={shell} onShell={set} />
        {running && !soFar ? (
          <Suspense fallback={<LoadingTerminal />}>
            <ShellTerminal key={shell.id} shellId={shell.id} hostname={shell.hostname} onClosed={(reason) => reason === 'shell-ended' && ended()} handle={terminal} />
          </Suspense>
        ) : (
          <Recording key={`${shell.id}:${running ? 'so-far' : 'all'}`} shell={shell} />
        )}
        {running && (
          <div className="flex flex-wrap gap-1.5">
            {!soFar && <SnippetLibrary onPick={typeSnippet} />}
            {shell.bytes > 0 && (
              <Button type="button" variant="outline" size="xs" onClick={() => setSoFar((was) => !was)}>
                {soFar ? 'Back to the live terminal' : 'Play the recording so far'}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const LoadingTerminal = () => <Skeleton role="status" aria-label="Loading the terminal" className="h-[min(70vh,40rem)] w-full rounded-sb" />

function ShellHeader({ shell, onShell }: { shell: FleetShell; onShell: (shell: FleetShell) => void }) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string>()
  const { text, tone } = shellStatus(shell)
  const act = (what: Promise<void>) => {
    setBusy(true)
    setError(undefined)
    what.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => setBusy(false))
  }
  return (
    <header className="flex flex-col gap-3">
      <Link to="/fleet" className="flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon aria-hidden="true" className="size-4" />
        Fleet
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-lg font-semibold tracking-tight">Shell on {shell.hostname}</h1>
          <p role="status" className={cn('text-sm', tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-muted-foreground')}>
            {text}
            {shell.archived_at && (
              <span className="text-muted-foreground" title={formatFullTime(Date.parse(shell.archived_at))}>
                , archived {timeAgo(shell.archived_at)}
              </span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5" {...USER_ONLY}>
          {shell.bytes > 0 && (
            <Button asChild variant="outline" size="sm">
              <a href={shellRecordingUrl(shell.id)} download title="An asciinema .cast file">
                <DownloadIcon aria-hidden="true" />
                Download
              </a>
            </Button>
          )}
          {isRunning(shell) ? (
            <Button type="button" variant="outline" size="sm" disabled={busy || shell.stop_asked_at !== null} aria-busy={busy} onClick={() => act(stopFleetShell(shell.id).then(onShell))}>
              <SquareIcon aria-hidden="true" />
              Stop
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" disabled={busy} aria-busy={busy} onClick={() => act(setShellArchived(shell.id, !shell.archived_at).then(onShell))}>
                {shell.archived_at ? <ArchiveRestoreIcon aria-hidden="true" /> : <ArchiveIcon aria-hidden="true" />}
                {shell.archived_at ? 'Unarchive' : 'Archive'}
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setAsking(true)}>
                <Trash2Icon aria-hidden="true" />
                Delete
              </Button>
            </>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
      {shell.record_input && (
        <p className="rounded-sb border border-warn/50 px-3 py-2 text-sm text-warn">Everything typed here is recorded, passwords at a hidden prompt too.</p>
      )}
      <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
        <Fact name="Runs" mono={shell.command !== null} secret>
          {shell.command ?? 'Login shell'}
        </Fact>
        <Fact name="Folder" mono={shell.dir !== null}>
          {shell.dir ?? 'Home folder'}
        </Fact>
        <Fact name="Opened">
          <span title={formatFullTime(Date.parse(shell.opened_at))}>{timeAgo(shell.opened_at)}</span>
          {!shell.mine && ` by ${shell.opened_by}`}
        </Fact>
        <Fact name="Recording">
          {formatBytes(shell.bytes)}
          {shell.missing_bytes > 0 && <span className="text-warn">, {formatBytes(shell.missing_bytes)} of output missing</span>}
        </Fact>
      </dl>
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent {...USER_ONLY}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this shell and its recording?</AlertDialogTitle>
            <AlertDialogDescription>The recording is removed from ScadBuddy and cannot be brought back.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => act(deleteFleetShell(shell.id).then(async () => navigate('/fleet')))}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </header>
  )
}

/** `secret` hides the value from the assistant: a command can hold one. */
function Fact({ name, mono, secret, children }: { name: string; mono?: boolean; secret?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 gap-1.5">
      <dt className="shrink-0 text-muted-foreground">{name}</dt>
      <dd className={cn('min-w-0', mono && 'font-mono text-[0.8125rem] break-all whitespace-pre-wrap')} {...(secret && USER_ONLY)}>
        {children}
      </dd>
    </div>
  )
}

/** The recording as it is when this mounts, in the player. */
function Recording({ shell }: { shell: FleetShell }) {
  const [cast, setCast] = useState<Cast | null>()
  const [error, setError] = useState<string>()
  const large = shell.bytes > PLAY_BYTES_MAX
  const empty = shell.bytes === 0
  useEffect(() => {
    if (large || empty) return
    const controller = new AbortController()
    readShellRecording(shell.id, controller.signal).then(
      (text) => setCast(parseCast(text) ?? null),
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      },
    )
    return () => controller.abort()
  }, [shell.id, large, empty])
  if (empty) return <p className="text-muted-foreground">Nothing was recorded.</p>
  if (large)
    return (
      <p className="text-muted-foreground">
        This recording is {formatBytes(shell.bytes)}, too long to play here. Download it and play it with the asciinema program.
      </p>
    )
  if (error)
    return (
      <p role="alert" className="text-warn">
        Could not read the recording: {error}
      </p>
    )
  if (cast === undefined) return <LoadingTerminal />
  if (cast === null) return <p className="text-warn">The recording could not be read as an asciinema file. You can still download it.</p>
  return (
    <Suspense fallback={<LoadingTerminal />}>
      <CastPlayer cast={cast} hostname={shell.hostname} />
    </Suspense>
  )
}

/** The shell, read at start, on `retry`, and every `SHELL_POLL_MS` while it may still run; sooner after `ended`, once its terminal said so. */
function useShell(id: string) {
  const [shell, setShell] = useState<FleetShell>()
  const [error, setError] = useState<Error>()
  const [turn, setTurn] = useState(0)
  const ending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      let running = true
      if (!document.hidden)
        try {
          const now = await readFleetShell(id, controller.signal)
          setShell(now)
          setError(undefined)
          running = isRunning(now)
        } catch (cause) {
          if (controller.signal.aborted) return
          setError(cause instanceof Error ? cause : new Error(String(cause)))
          running = !(cause instanceof ApiError && cause.status === 404)
        }
      if (running && !controller.signal.aborted) timer = setTimeout(() => void read(), ending.current ? SHELL_ENDING_MS : SHELL_POLL_MS)
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [id, turn])
  const retry = useCallback(() => setTurn((n) => n + 1), [])
  const ended = useCallback(() => {
    ending.current = true
    retry()
  }, [retry])
  return { shell, error, retry, ended, set: setShell }
}
