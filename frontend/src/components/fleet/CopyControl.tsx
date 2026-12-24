import { useState } from 'react'
import { Link } from 'react-router'
import { CopyIcon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import { copyFleetSession, type TmuxCommand } from '../../api/fleetTmux'
import { Spinner } from '../ui/spinner'
import { CommandStatus, failure, isOpen } from './TmuxControls'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

/**
 * #11599 — "Open a copy": the way into a session that another program runs with no terminal, such as a
 * Remote Control server's. fleetd opens a copy of the conversation so far in tmux, as a session of its
 * own with its own page, and the session goes on beside it. The dialog says so first.
 */
export function CopyControl({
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const under = last !== undefined && isOpen(last)

  const copy = () => {
    setBusy(true)
    setError(undefined)
    copyFleetSession(sessionId, machineId)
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
        aria-label={`Open a copy of session ${label} on ${hostname}`}
        disabled={busy || under}
        aria-busy={busy || under}
        onClick={() => {
          setError(undefined)
          setOpen(true)
        }}
        {...USER_ONLY}
      >
        {busy || under ? <Spinner /> : <CopyIcon aria-hidden="true" />}
        Open a copy
      </Button>
      <CommandStatus command={last} />
      {last?.state === 'done' && last.copy_session_id && (
        <Link to={`/fleet/sessions/${last.copy_session_id}?tab=terminal`} className="px-2 text-xs font-medium text-primary underline underline-offset-4">
          Open its terminal
        </Link>
      )}
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>
              Open a copy of <span className="font-mono">{label}</span>?
            </DialogTitle>
            <DialogDescription>
              A program such as Remote Control runs this session, so it has no terminal of its own. fleetd opens a copy of the conversation so far in tmux on {hostname},
              where you can see it and type. The copy is a new session, and this one goes on by itself. Both work in the same folder, so avoid having them change the same
              files.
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
            <Button type="button" disabled={busy} aria-busy={busy} onClick={copy}>
              {busy && <Spinner />}
              Open a copy
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  )
}
