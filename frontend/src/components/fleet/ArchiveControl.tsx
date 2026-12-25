import { useState } from 'react'
import { ArchiveIcon, ArchiveRestoreIcon } from 'lucide-react'
import { setSessionArchived, type ArchiveMark } from '../../api/fleetArchive'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'

/**
 * #11414 — "Archive" or "Unarchive" for an ended session on one machine: ScadBuddy's own mark,
 * which stops and deletes nothing. A refusal (the session runs again, say) shows under the button.
 * For a session that still runs (`live`, #11802) it is "Archive when it ends", or "Don't archive" once that was `asked`.
 */
export function ArchiveControl({
  sessionId,
  machineId,
  hostname,
  archived,
  live = false,
  asked = false,
  onChanged,
}: {
  sessionId: string
  machineId: string
  hostname: string
  archived: boolean
  live?: boolean
  asked?: boolean
  onChanged: (mark: ArchiveMark) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const waits = live && !archived
  const verb = archived ? 'Unarchive' : !waits ? 'Archive' : asked ? 'Don’t archive' : 'Archive when it ends'
  const back = archived || (waits && asked)

  const change = () => {
    setBusy(true)
    setError(undefined)
    setSessionArchived(sessionId, machineId, !back, waits && !back)
      .then(onChanged)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`${verb}${waits ? ':' : ''} session ${sessionId.slice(0, 8)} on ${hostname}`}
        onClick={change}
        disabled={busy}
        aria-busy={busy}
        className="text-muted-foreground hover:text-foreground"
      >
        {busy ? <Spinner /> : back ? <ArchiveRestoreIcon aria-hidden="true" /> : <ArchiveIcon aria-hidden="true" />}
        {verb}
      </Button>
      {error && (
        <p role="alert" className="px-2 text-xs text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
