import { useState } from 'react'
import { Link } from 'react-router'
import { RotateCwIcon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import { restartFleetSession, type TmuxCommand } from '../../api/fleetTmux'
import { Spinner } from '../ui/spinner'
import { CommandStatus, STOPS, failure, isOpen, isSettling } from './TmuxControls'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

/**
 * #11598 — "Restart": fleetd opens the session's conversation again in a new tmux session, and its
 * terminal then shows on the session's page. One press does it for a session that ended. It asks
 * first where something could be lost: a session that still runs is closed first, and one that a
 * program ran (`piped`, a Remote Control server) could be opened by that program again too.
 */
export function RestartControl({
  label,
  hostname,
  sessionId,
  machineId,
  live: seenLive,
  status,
  piped,
  last,
  onCommand,
  terminal,
}: {
  label: string
  hostname: string
  sessionId: string
  machineId: string
  live: boolean
  status?: string | null
  piped: boolean
  last: TmuxCommand | undefined
  onCommand: (command: TmuxCommand) => void
  /** Where its terminal shows once it runs; left out on that page itself. */
  terminal?: string
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  // fleetd found an ended one running again, and working: the next press asks as for a live one.
  const foundWorking = last?.state === 'failed' && last.reason === 'working'
  const live = seenLive || foundWorking
  const idle = status === 'idle' && !foundWorking
  const under = last !== undefined && (isOpen(last) || (isSettling(last) && !seenLive))

  const restart = (stopWork: boolean) => {
    setBusy(true)
    setError(undefined)
    restartFleetSession(sessionId, machineId, stopWork)
      .then((command) => {
        onCommand(command)
        setOpen(false)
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
        aria-label={`Restart session ${label} on ${hostname}`}
        title={live ? 'Closes it and opens the same conversation again in tmux.' : 'Opens the same conversation again in tmux, where you can see it and type.'}
        disabled={busy || under}
        aria-busy={busy || under}
        onClick={() => {
          setError(undefined)
          if (live || piped) setOpen(true)
          else restart(false)
        }}
        {...USER_ONLY}
      >
        {busy || under ? <Spinner /> : <RotateCwIcon aria-hidden="true" />}
        Restart
      </Button>
      <CommandStatus command={last} />
      {terminal && last?.state === 'done' && (
        <Link to={terminal} className="px-2 text-xs font-medium text-primary underline underline-offset-4">
          Open its terminal
        </Link>
      )}
      {error && !open && (
        <p role="alert" className="px-2 text-xs text-warn">
          {error}
        </p>
      )}
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>
              {live ? 'Close' : 'Restart'} <span className="font-mono">{label}</span> {live ? 'and restart it?' : `on ${hostname}?`}
            </DialogTitle>
            <DialogDescription>
              {live
                ? `${idle ? 'It is idle, so nothing is lost.' : (STOPS[status ?? ''] ?? 'It may be working, and that work stops.')} fleetd closes it on ${hostname} and opens the same conversation again in a new tmux session.`
                : 'A program such as Remote Control ran this session, and could open it again too when it starts in the same folder. Two copies would mix up one conversation, so restart it here only if you go on with it here.'}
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
            <Button type="button" disabled={busy} aria-busy={busy} onClick={() => restart(live)}>
              {busy && <Spinner />}
              {live ? 'Close and restart' : 'Restart'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}
