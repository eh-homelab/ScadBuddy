import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { readFleetShells, type FleetShell } from '../../../api/fleetShells'
import { formatBytes, formatFullTime, timeAgo } from '../../../lib/format'
import { USER_ONLY } from '../../../agent/dom'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { shellStatus } from './shellView'

/** How many shells a read asks for. */
export const SHELLS_PAGE = 10

/**
 * #11495 — the recorded shells the person may read, the newest first, each a link to its page. It
 * reads again with the page (`readAt`), and shows nothing where there is none, or where core
 * refuses the read or has no such route.
 */
export function ShellList({ readAt }: { readAt: number | undefined }) {
  const [shells, setShells] = useState<FleetShell[]>([])
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const read = useRef(0)
  // How many are shown, so that a read again keeps the older ones that "Show older" added.
  const shown = useRef(SHELLS_PAGE)

  useEffect(() => {
    const mine = ++read.current
    readFleetShells(Math.min(shown.current, 200)).then(
      (page) => {
        if (mine !== read.current) return
        setShells(page.shells)
        setMore(page.more)
      },
      () => {},
    )
  }, [readAt])

  if (shells.length === 0) return null
  const older = () => {
    const mine = ++read.current
    setBusy(true)
    setError(undefined)
    readFleetShells(SHELLS_PAGE, shells.at(-1)!.id)
      .then((page) => {
        if (mine !== read.current) return
        setShells((was) => [...was, ...page.shells])
        setMore(page.more)
        shown.current += SHELLS_PAGE
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }
  return (
    <section aria-labelledby="fleet-shells" className="flex flex-col gap-3">
      <h2 id="fleet-shells" className="font-medium">
        Shells
      </h2>
      <ul aria-label="Shells" className="flex flex-col divide-y divide-line rounded-lg border border-line">
        {shells.map((shell) => {
          const { text, tone } = shellStatus(shell)
          return (
            <li key={shell.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-4 py-2 text-sm">
              <Link to={`/fleet/shells/${shell.id}`} className="font-medium underline-offset-4 hover:underline">
                {shell.command ? 'Command' : 'Shell'} on {shell.hostname}
              </Link>
              {/* Not in the link, whose name the assistant reads: a command can hold a secret. */}
              {shell.command && (
                <code className="max-w-full min-w-0 truncate font-mono text-[0.8125rem]" {...USER_ONLY}>
                  {shell.command.split('\n', 1)[0]}
                </code>
              )}
              <span className={cn('text-xs', tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-muted-foreground')}>{text}</span>
              <span className="text-xs text-muted-foreground lg:ml-auto">
                {shell.record_input && 'Typing recorded, '}
                {formatBytes(shell.bytes)}, opened <span title={formatFullTime(Date.parse(shell.opened_at))}>{timeAgo(shell.opened_at)}</span>
                {!shell.mine && ` by ${shell.opened_by}`}
              </span>
            </li>
          )
        })}
      </ul>
      {error && (
        <p role="alert" className="text-sm text-warn">
          Could not read older shells: {error}
        </p>
      )}
      {more && (
        <div>
          <Button type="button" variant="outline" size="sm" onClick={older} disabled={busy} aria-busy={busy}>
            {busy ? <Spinner /> : 'Show older shells'}
          </Button>
        </div>
      )}
    </section>
  )
}
