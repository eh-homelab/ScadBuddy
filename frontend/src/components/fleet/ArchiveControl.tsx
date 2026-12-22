import { useState } from 'react'
import { ArchiveIcon, ArchiveRestoreIcon } from 'lucide-react'
import { setSessionArchived, type ArchiveMark } from '../../api/fleetArchive'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'

/**
 * #11414 — "Archive" or "Unarchive" for an ended session on one machine: ScadBuddy's own mark,
 * which stops and deletes nothing. A refusal (the session runs again, say) shows under the button.
 */
export function ArchiveControl({
  sessionId,
  machineId,
  hostname,
  archived,
  onChanged,
}: {
  sessionId: string
  machineId: string
  hostname: string
  archived: boolean
  onChanged: (mark: ArchiveMark) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const verb = archived ? 'Unarchive' : 'Archive'

  const change = () => {
    setBusy(true)
    setError(undefined)
    setSessionArchived(sessionId, machineId, !archived)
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
        aria-label={`${verb} session ${sessionId.slice(0, 8)} on ${hostname}`}
        onClick={change}
        disabled={busy}
        aria-busy={busy}
        className="text-muted-foreground hover:text-foreground"
      >
        {busy ? <Spinner /> : archived ? <ArchiveRestoreIcon aria-hidden="true" /> : <ArchiveIcon aria-hidden="true" />}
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
