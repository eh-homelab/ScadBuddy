import { useEffect, useId, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { KeyboardIcon, RadioTowerIcon, SquareTerminalIcon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import { adoptFleetSession, sendFleetText, spawnFleetSession, type FleetTmux, type RemoteControlResult, type TmuxCommand } from '../../api/fleetTmux'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Spinner } from '../ui/spinner'
import { DirTree } from './DirTree'
import { dirTree, isWorktree } from './dirTree'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

/** The most characters a send types: core's `sendTextMax`, in code points (`sendTextLength`). */
export const SEND_TEXT_MAX = 8000

/** A send's length as core counts it: code points (Go runes), not UTF-16 units, so an emoji is one. */
export function sendTextLength(text: string): number {
  return [...text].length
}

/** Why a command did not run, by the reason code fleetd reported (`tools/go/fleetd/internal/tmuxcmd`) or core's claim wrote (`tools/go/core/internal/fleet/tmux.go` `claim`). */
export const REASON_TEXT: Record<string, string> = {
  'not-in-tmux': 'the session is not in a tmux pane',
  'pane-gone': 'the tmux pane is gone',
  'no-tmux': 'tmux is not installed on the machine',
  'name-taken': 'a tmux session of that name already runs',
  'tmux-failed': 'tmux refused the command',
  'session-not-live': 'the session is no longer running',
  'outside-home': 'the directory is outside the home directory or is gone',
  'no-claude': 'Claude Code is not installed on the machine',
  'tmux-off': 'tmux commands are off on the machine or in Settings',
  'tmux-not-allowed': 'the person who asked may no longer give this machine tmux commands',
  'no-text': 'the send reached fleetd with no text or no session',
  'no-dir': 'the session reached fleetd with no directory or no name',
  'unknown-kind': 'the service on this machine is too old for this. Try again once it has updated itself',
  'no-session': 'the capture reached fleetd with no session',
  // An adopt's, a restart's and a copy's (`tools/go/fleetd/internal/tmuxcmd/adopt.go`, `restart.go`).
  'no-conversation': 'its conversation is not saved on that machine',
  'already-running': 'it already runs on that machine',
  'background-session': 'it runs in the background. Open its terminal instead',
  'already-in-tmux': 'it already runs in tmux',
  'no-terminal': 'another program runs it with no terminal. Open a copy to go on with it here',
  'launch-flags': 'it was started with options fleetd cannot give it again, so it was left as it is',
  'dir-gone': 'its folder is gone',
  'end-refused': 'the machine did not let fleetd close it, so it was left as it is',
  // The live terminal's close reasons (#11247, `api/fleetTerminal.ts`).
  'unknown-session': 'the session has no record on this machine',
  'machine-offline': 'the machine is offline: its fleetd is not connected',
  idle: 'nothing was typed for too long',
  'too-many-terminals': 'too many terminals are open on this machine or for you',
  'relay-off': 'the server does not relay live terminals',
  closed: 'the terminal was closed',
  'signed-out': 'you were signed out',
  'bad-frame': 'the page sent a message the server did not take',
  'unknown-machine': 'the machine is no longer registered',
  'message-too-big': 'a message was larger than the server takes',
  restarting: 'the server restarted; reconnect',
  // A recorded shell's (#11495).
  'unknown-shell': 'no shell you may open has that id',
  'shell-ended': 'the shell has ended',
  'fleetd-too-old': 'the service on this machine is too old to open shells. It updates itself within 15 minutes',
}

/** A command's state as a short sentence, and the tone it shows in. */
export function commandText(command: TmuxCommand): { text: string; tone: 'quiet' | 'ok' | 'warn' } {
  if (command.kind === 'adopt' || command.kind === 'restart' || command.kind === 'copy') return reopenText(command)
  const what = command.kind === 'spawn' ? `Session ${command.tmux_session ?? ''}`.trim() : `${command.text_length ?? 0} characters`
  switch (command.state) {
    case 'pending':
      return { text: `${what}: waiting for fleetd`, tone: 'quiet' }
    case 'claimed':
      return { text: `${what}: fleetd is on it`, tone: 'quiet' }
    case 'done':
      return { text: command.kind === 'spawn' ? `${what} started` : `Typed ${what}`, tone: 'ok' }
    case 'expired':
      return { text: `${what}: fleetd did not take it in 5 minutes`, tone: 'warn' }
    case 'lost':
      return { text: `${what}: fleetd took it and sent no result`, tone: 'warn' }
    default: {
      const reason = command.reason ? (REASON_TEXT[command.reason] ?? command.reason) : 'no reason given'
      return { text: `${what}: not done, ${reason}`, tone: 'warn' }
    }
  }
}

/** `commandText` of an adopt (the button "Open terminal"), a restart or a copy. A failure after the session closed says how to reach it on the machine. */
function reopenText(command: TmuxCommand): ReturnType<typeof commandText> {
  const name = command.tmux_session ?? ''
  const [verb, not, doing, again] = {
    restart: ['Restart', 'Not restarted', 'restarting it', 'Restart'],
    copy: ['Copy', 'No copy opened', 'copying it', 'Open a copy'],
  }[command.kind as string] ?? ['Opening it in tmux', 'Not opened', 'opening it here', 'Open terminal']
  switch (command.state) {
    case 'pending':
      return { text: `${verb}: waiting for fleetd`, tone: 'quiet' }
    case 'claimed':
      return { text: `${verb}: fleetd is on it`, tone: 'quiet' }
    case 'done':
      if (command.kind === 'copy') return { text: `A copy runs in tmux as ${name}`, tone: 'ok' }
      return { text: `In tmux as ${name}. Its terminal shows here in a moment`, tone: 'ok' }
    case 'expired':
      return { text: `${not}: fleetd did not take it in 5 minutes. The machine may be off`, tone: 'warn' }
    case 'lost':
      return { text: `Fleetd took it and sent no result. On the machine, look for it with: tmux attach -t ${name}`, tone: 'warn' }
    default:
      if (command.reason === 'not-seen-in-tmux')
        return { text: `Claude Code did not stay open in tmux. On the machine, see why with: tmux attach -t ${name}`, tone: 'warn' }
      if (command.reason === 'not-ended')
        return {
          text: `${not}: it had not closed after 15 seconds. If it closes later, run on the machine: claude --resume ${command.session_id ?? ''}`,
          tone: 'warn',
        }
      if (command.reason === 'ended-not-opened')
        return { text: `Closed, but tmux did not open it again. On the machine, run: claude --resume ${command.session_id ?? ''}`, tone: 'warn' }
      if (command.reason === 'working') return { text: `${not}: it was working, and ${doing} stops that work. Press ${again} again to confirm`, tone: 'warn' }
      return { text: `${not}: ${command.reason ? (REASON_TEXT[command.reason] ?? command.reason) : 'no reason given'}`, tone: 'warn' }
  }
}

/** Whether fleetd may still answer the command. */
export const isOpen = (command: TmuxCommand) => command.state === 'pending' || command.state === 'claimed'

/** How long an adopted session's pane may take to show: fleetd reports it with its next scan. */
export const SETTLE_MS = 60_000

/** Whether the command is an adopt or a restart that just ended well, so the session's pane is about to show. */
export const isSettling = (command: TmuxCommand, now = Date.now()) =>
  (command.kind === 'adopt' || command.kind === 'restart') && command.state === 'done' && command.done_at !== null && now - Date.parse(command.done_at) < SETTLE_MS

/** A session's newest command of one kind on one machine. */
export const lastCommand = (tmux: FleetTmux | undefined, kind: TmuxCommand['kind'], sessionId: string, machineId: string) =>
  tmux?.commands.find((command) => command.kind === kind && command.session_id === sessionId && command.machine_id === machineId)

/** `session` is the id of the session the command started, once the fleet lists it: the status then links to it. */
export function CommandStatus({ command, session }: { command: TmuxCommand | undefined; session?: string | undefined }) {
  if (!command) return null
  const { text, tone } = commandText(command)
  return (
    <p role="status" className={cn('px-2 text-xs', tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-muted-foreground')}>
      <span title={formatFullTime(Date.parse(command.requested_at))}>{text}</span>
      {tone === 'quiet' && <span className="text-muted-foreground">, asked {timeAgo(command.requested_at)}</span>}
      {session && (
        <Link to={`/fleet/sessions/${encodeURIComponent(session)}`} className="ml-2 font-medium text-primary underline underline-offset-4">
          Open session
        </Link>
      )}
    </p>
  )
}

export const failure = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** A machine a session can start on, with its known folders, newest first. */
export interface StartMachine {
  id: string
  hostname: string
  dirs: readonly string[]
}

const firstDir = (dirs: readonly string[]) => dirs.find((path) => !isWorktree(path)) ?? dirs[0] ?? ''

/**
 * "New session" under a machine, and beside the Machines heading, where the dialog also asks which
 * machine. `last` is the newest start to report under the button, and `session` its session once the
 * fleet lists it.
 */
export function NewSessionControl({
  machines,
  last,
  session,
  onCommand,
}: {
  machines: readonly [StartMachine, ...StartMachine[]]
  last: TmuxCommand | undefined
  session?: string | undefined
  onCommand: (command: TmuxCommand) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={machines.length === 1 ? `New session on ${machines[0].hostname}` : undefined}
        onClick={() => setOpen(true)}
        className="text-muted-foreground hover:text-foreground"
        {...USER_ONLY}
      >
        <SquareTerminalIcon aria-hidden="true" />
        New session
      </Button>
      <CommandStatus command={last} session={session} />
      {open && <NewSessionDialog machines={machines} onClose={() => setOpen(false)} onCommand={onCommand} />}
    </div>
  )
}

/**
 * Asks a machine's fleetd to start Claude Code in a detached tmux session in one of the machine's
 * known directories, with an optional first prompt (#10866). There is no free path: core takes only
 * a directory a session of the machine reported, and fleetd only one under its home. The folders
 * show as a tree (`DirTree`), worktrees (`isWorktree`) only once "Show worktrees" is on.
 */
function NewSessionDialog({
  machines,
  onClose,
  onCommand,
}: {
  machines: readonly [StartMachine, ...StartMachine[]]
  onClose: () => void
  onCommand: (command: TmuxCommand) => void
}) {
  // The choice stays when the machine drops out of a later read; core then refuses the start and says why.
  const [picked, setPicked] = useState(machines[0])
  const machine = machines.find((known) => known.id === picked.id) ?? picked
  const { hostname, dirs } = machine
  const [dir, setDir] = useState(() => firstDir(dirs))
  const [prompt, setPrompt] = useState('')
  const [worktrees, setWorktrees] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const id = useId()
  const hidden = dirs.filter(isWorktree).length
  const shown = useMemo(() => (worktrees ? dirs : dirs.filter((path) => !isWorktree(path))), [dirs, worktrees])
  const tree = useMemo(() => dirTree(shown), [shown])
  const problem = sendTextProblem(prompt)

  const pickMachine = (id: string) => {
    const next = machines.find((known) => known.id === id)
    if (!next) return
    setPicked(next)
    setWorktrees(false)
    setDir(firstDir(next.dirs))
    setError(undefined)
  }

  useEffect(() => {
    if (!shown.includes(dir)) setDir(shown[0] ?? '')
  }, [shown, dir])

  const start = () => {
    setBusy(true)
    setError(undefined)
    spawnFleetSession(machine.id, dir, prompt.trim() === '' ? undefined : prompt)
      .then((command) => {
        onCommand(command)
        onClose()
      })
      .catch((cause: unknown) => {
        setError(failure(cause))
        setBusy(false)
      })
  }

  return (
    <Dialog open onOpenChange={(next) => !busy && !next && onClose()}>
      <DialogContent className="sm:max-w-xl" {...USER_ONLY}>
        <DialogHeader>
          <DialogTitle>{machines.length > 1 ? 'New session' : `New session on ${hostname}`}</DialogTitle>
          <DialogDescription>
            fleetd starts Claude Code in a new tmux session in the folder you pick, with your prompt as its first message. It stays open, and you can type
            into it from this page or attach to it on the machine.
          </DialogDescription>
        </DialogHeader>
        <form
          id={`${id}-form`}
          onSubmit={(event) => {
            event.preventDefault()
            start()
          }}
        >
          {machines.length > 1 && (
            <div className="mb-4 flex flex-col gap-2">
              <Label htmlFor={`${id}-machine`}>Machine</Label>
              <Select value={machine.id} onValueChange={pickMachine}>
                <SelectTrigger id={`${id}-machine`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent {...USER_ONLY}>
                  {machines.map((known) => (
                    <SelectItem key={known.id} value={known.id}>
                      {known.hostname}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <span id={`${id}-folder`} className="text-sm font-medium">
                Folder
              </span>
              {hidden > 0 && (
                <Label htmlFor={`${id}-worktrees`} className="gap-2 text-xs font-normal text-muted-foreground">
                  Show worktrees ({hidden})
                  <Switch id={`${id}-worktrees`} size="sm" checked={worktrees} onCheckedChange={setWorktrees} />
                </Label>
              )}
            </div>
            {tree.length > 0 ? (
              <DirTree nodes={tree} value={dir} onChange={setDir} label="Folder" />
            ) : (
              <p className="rounded-md border border-dashed border-line px-3 py-4 text-sm text-muted-foreground">
                This machine has reported no folder yet.
              </p>
            )}
            {dir && (
              <p className="font-mono text-xs break-all text-muted-foreground" aria-live="polite">
                {dir}
              </p>
            )}
          </div>
          <div className="mt-4 flex flex-col gap-2">
            <Label htmlFor={`${id}-prompt`}>Prompt</Label>
            <Textarea
              id={`${id}-prompt`}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              rows={4}
              placeholder="Optional. Leave it empty to start Claude Code with no prompt."
              className="font-mono text-[0.8125rem]"
              aria-invalid={problem !== undefined}
              aria-describedby={`${id}-prompt-hint`}
            />
            <p id={`${id}-prompt-hint`} className={cn('text-xs', problem ? 'text-warn' : 'text-muted-foreground')}>
              {problem ?? `${sendTextLength(prompt)} of ${SEND_TEXT_MAX} characters.`}
            </p>
          </div>
        </form>
        {error && (
          <p role="alert" className="text-sm text-warn">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={busy || !dir || problem !== undefined} aria-busy={busy}>
            {busy && <Spinner />}
            Start session
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Why a text cannot be sent, as core's `SendTextProblem` says, or undefined. */
export function sendTextProblem(text: string): string | undefined {
  if (text.trim() === '') return undefined
  if (sendTextLength(text) > SEND_TEXT_MAX) return `The text is longer than ${SEND_TEXT_MAX} characters.`
  for (const char of text) {
    if (char === '\n' || char === '\t') continue
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return 'The text holds a control character. Only new lines and tabs are allowed.'
  }
  return undefined
}

/**
 * "Type" on a live session in a tmux pane: fleetd types the text into the pane and presses Enter,
 * as a person at the keyboard would. Core keeps only the text's length and hash.
 */
export function SendControl({
  label,
  hostname,
  sessionId,
  machineId,
  last,
  onCommand,
}: {
  label: string
  hostname: string
  sessionId: string
  machineId: string
  last: TmuxCommand | undefined
  onCommand: (command: TmuxCommand) => void
}) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const id = useId()
  const problem = sendTextProblem(text)

  const send = () => {
    setBusy(true)
    setError(undefined)
    sendFleetText(sessionId, machineId, text)
      .then((command) => {
        onCommand(command)
        setText('')
        setOpen(false)
      })
      .catch((cause: unknown) => setError(failure(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <span className="inline-flex flex-col items-end">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Type into session ${label} on ${hostname}`}
        onClick={() => {
          setError(undefined)
          setOpen(true)
        }}
        className="text-muted-foreground hover:text-foreground"
        {...USER_ONLY}
      >
        <KeyboardIcon aria-hidden="true" />
        Type
      </Button>
      <CommandStatus command={last} />
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="sm:max-w-xl" {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>
              Type into <span className="font-mono">{label}</span> on {hostname}
            </DialogTitle>
            <DialogDescription>fleetd types this into the session's tmux pane and presses Enter. The session reads it as if you typed it.</DialogDescription>
          </DialogHeader>
          <form
            id={`${id}-form`}
            onSubmit={(event) => {
              event.preventDefault()
              send()
            }}
            className="flex flex-col gap-2"
          >
            <Label htmlFor={`${id}-text`}>Text</Label>
            <Textarea
              id={`${id}-text`}
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={6}
              className="font-mono text-[0.8125rem]"
              aria-invalid={problem !== undefined}
              aria-describedby={`${id}-hint`}
            />
            <p id={`${id}-hint`} className={cn('text-xs', problem ? 'text-warn' : 'text-muted-foreground')}>
              {problem ?? `${sendTextLength(text)} of ${SEND_TEXT_MAX} characters. A slash command such as /remote-control works too.`}
            </p>
          </form>
          {error && (
            <p role="alert" className="text-sm text-warn">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={busy || text.trim() === '' || problem !== undefined} aria-busy={busy}>
              {busy && <Spinner />}
              Send
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}

/** What an adopt or a restart stops, by the status Claude Code last wrote for the session. */
export const STOPS: Record<string, string> = {
  busy: 'Claude is working in it, and that turn stops.',
  shell: 'A command it started is still running, and that command stops.',
  waiting: 'It is waiting for your answer, and that question closes.',
}

/**
 * "Open terminal" on a live session that is not in a tmux pane (#11599; core's and fleetd's word for it
 * is an adopt): fleetd brings it into tmux, and its terminal and "Type" then show here. A background
 * session is only attached and keeps running, so one press does it. Any other is closed where it runs
 * and opened again, so the dialog says that first, with what stops. With `terminal` the page goes there
 * once core took the command. `kind` and `status` are left out where the page does not know them.
 */
export function AdoptControl({
  label,
  hostname,
  sessionId,
  machineId,
  kind,
  status,
  last,
  onCommand,
  terminal,
}: {
  label: string
  hostname: string
  sessionId: string
  machineId: string
  kind?: string | null
  status?: string | null
  last: TmuxCommand | undefined
  onCommand: (command: TmuxCommand) => void
  /** Where its terminal shows; left out on that page itself. */
  terminal?: string
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const navigate = useNavigate()
  const foundWorking = last?.state === 'failed' && last.reason === 'working'
  const idle = status === 'idle' && !foundWorking
  // Fleetd has it, or it is done and the next read shows its pane.
  const under = last !== undefined && (isOpen(last) || isSettling(last))

  const adopt = (stopWork: boolean) => {
    setBusy(true)
    setError(undefined)
    adoptFleetSession(sessionId, machineId, stopWork)
      .then((command) => {
        onCommand(command)
        setOpen(false)
        if (terminal) void navigate(terminal)
      })
      .catch((cause: unknown) => setError(failure(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <span className="inline-flex flex-col items-start lg:items-end">
      <Button
        type="button"
        variant="outline"
        size="xs"
        aria-label={`Open terminal of session ${label} on ${hostname}`}
        disabled={busy || under}
        aria-busy={busy || under}
        onClick={() => {
          setError(undefined)
          if (kind === 'bg') adopt(false)
          else setOpen(true)
        }}
        {...USER_ONLY}
      >
        {busy || under ? <Spinner /> : <SquareTerminalIcon aria-hidden="true" />}
        Open terminal
      </Button>
      <CommandStatus command={last} />
      {error && !open && (
        <p role="alert" className="px-2 text-xs text-warn">
          {error}
        </p>
      )}
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>
              Open <span className="font-mono">{label}</span> here?
            </DialogTitle>
            <DialogDescription>
              It runs in a terminal on {hostname} that this page cannot show. fleetd closes it there and opens the same conversation again in tmux, where you can see it
              and type. {idle ? 'It is idle, so nothing is lost.' : (STOPS[status ?? ''] ?? 'It may be working, and that work stops.')}
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-warn">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={busy} aria-busy={busy} onClick={() => adopt(!idle)}>
              {busy && <Spinner />}
              {idle ? 'Open terminal' : 'Stop it and open terminal'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}

/** The text "Start Remote Control" types: Claude Code's `/remote-control` (alias `/rc`), as fleetd types it after a rotation. */
const REMOTE_CONTROL_TEXT = '/remote-control'

/**
 * "Start Remote Control" on a live session in a tmux pane: the same send as "Type", with the text
 * `/remote-control`, so it takes the send's setting, person rule and audit.
 */
export function RemoteControlControl({
  label,
  hostname,
  sessionId,
  machineId,
  onCommand,
}: {
  label: string
  hostname: string
  sessionId: string
  machineId: string
  onCommand: (command: TmuxCommand) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const start = () => {
    setBusy(true)
    setError(undefined)
    sendFleetText(sessionId, machineId, REMOTE_CONTROL_TEXT)
      .then(onCommand)
      .catch((cause: unknown) => setError(failure(cause)))
      .finally(() => setBusy(false))
  }
  return (
    <span className="inline-flex flex-col items-start">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Start Remote Control in session ${label} on ${hostname}`}
        disabled={busy}
        aria-busy={busy}
        onClick={start}
        className="text-muted-foreground hover:text-foreground"
        {...USER_ONLY}
      >
        {busy ? <Spinner /> : <RadioTowerIcon aria-hidden="true" />}
        Start Remote Control
      </Button>
      {error && (
        <p role="alert" className="px-2 text-xs text-warn">
          {error}
        </p>
      )}
    </span>
  )
}

/** The words on a rotation's Remote Control chip. */
export const REMOTE_CONTROL_LABEL: Record<string, string> = {
  sent: 'Remote Control typed',
  'not-in-tmux': 'Not in tmux',
  failed: 'Remote Control failed',
}

/** fleetd's `/remote-control` results after one rotation, one chip per session. */
export function RemoteControlChips({ results, handles }: { results: readonly RemoteControlResult[]; handles: ReadonlyMap<string, string> }) {
  if (results.length === 0) return null
  return (
    <ul aria-label="Remote Control" className="flex flex-wrap gap-1.5">
      {results.map((result) => (
        <li
          key={result.session_id}
          className={cn(
            'rounded-md border border-dashed px-2 py-0.5 text-xs',
            result.result === 'sent' ? 'border-ok/50 text-ok' : result.result === 'failed' ? 'border-warn/50 text-warn' : 'border-line text-muted-foreground',
          )}
        >
          <span className="font-mono">{handles.get(result.session_id) ?? result.session_id.slice(0, 8)}</span> {REMOTE_CONTROL_LABEL[result.result] ?? result.result}
        </li>
      ))}
    </ul>
  )
}
