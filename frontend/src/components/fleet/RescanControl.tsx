import { useState } from 'react'
import { KeyRoundIcon } from 'lucide-react'
import { requestFleetRescan, type FleetRescan } from '../../api/fleetRescan'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'

/**
 * #9297 — "Check logins" under a machine: asks its fleetd to look at its config dirs' Claude logins
 * again, with no restart, and says when that was asked and when fleetd ran it. fleetd reads a
 * request within its scan interval; the page sees the run at its next read.
 */
export function RescanControl({ hostname, machineId, rescan, onRescan }: { hostname: string; machineId: string; rescan: FleetRescan | undefined; onRescan: (rescan: FleetRescan) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const ask = () => {
    setBusy(true)
    setError(undefined)
    requestFleetRescan(machineId)
      .then(onRescan)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Check the logins on ${hostname}`}
        onClick={ask}
        disabled={busy || rescan?.pending}
        aria-busy={busy}
        className="text-muted-foreground hover:text-foreground"
      >
        {busy ? <Spinner /> : <KeyRoundIcon aria-hidden="true" />}
        Check logins
      </Button>
      <RescanStatus rescan={rescan} />
      {error && (
        <p role="alert" className="px-2 text-xs text-warn">
          {error}
        </p>
      )}
    </div>
  )
}

function RescanStatus({ rescan }: { rescan: FleetRescan | undefined }) {
  if (!rescan?.requested_at) return null
  if (rescan.pending) {
    return (
      <p role="status" className="px-2 text-xs text-muted-foreground">
        <span title={formatFullTime(Date.parse(rescan.requested_at))}>Asked {timeAgo(rescan.requested_at)}</span>, waiting for fleetd
      </p>
    )
  }
  if (!rescan.ran_at) return null
  return (
    <p role="status" className="px-2 text-xs text-muted-foreground">
      <span title={formatFullTime(Date.parse(rescan.ran_at))}>Logins checked {timeAgo(rescan.ran_at)}</span>
    </p>
  )
}
