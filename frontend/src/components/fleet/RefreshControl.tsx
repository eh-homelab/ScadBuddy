import { useState } from 'react'
import { RefreshCwIcon } from 'lucide-react'
import { refreshSession, type ArchivePush } from '../../api/fleetArchive'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'

/**
 * "Refresh" for a session on one machine, live or ended: its fleetd compares the session's files
 * with ScadBuddy's and sends the missing ones ahead of other ended sessions. `PushNote` shows where
 * that stands. A refusal shows under the button.
 */
export function RefreshControl({
  sessionId,
  machineId,
  hostname,
  text = 'Refresh',
  onAsked,
}: {
  sessionId: string
  machineId: string
  hostname: string
  /** The button's words, where "Refresh" alone does not say which machine. */
  text?: string
  onAsked: (machineId: string, push: ArchivePush | null) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const ask = () => {
    setBusy(true)
    setError(undefined)
    refreshSession(sessionId, machineId)
      .then((asked) => onAsked(asked.machine_id, asked.push))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Refresh session ${sessionId.slice(0, 8)} from ${hostname}`}
        title={`Get the files still missing from ${hostname}`}
        onClick={ask}
        disabled={busy}
        aria-busy={busy}
        className="text-muted-foreground hover:text-foreground"
      >
        {busy ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
        {text}
      </Button>
      {error && (
        <p role="alert" className="px-2 text-xs text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
