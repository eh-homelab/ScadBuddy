import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ArchiveIcon, ArchiveRestoreIcon } from 'lucide-react'
import { readFleetShells, setShellArchived, type FleetShell, type ShellsPage } from '../../../api/fleetShells'
import { formatBytes, formatFullTime, timeAgo } from '../../../lib/format'
import { USER_ONLY } from '../../../agent/dom'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { isRunning, shellStatus } from './shellView'

/** How many shells a read asks for. */
export const SHELLS_PAGE = 10

/**
 * #11495 — the recorded shells the person may read, the newest first, each a link to its page. "Archive"
 * (#11802) takes one that does not run out of the list, and "Show archived" lists those instead. It
 * reads again with the page (`readAt`), and shows nothing where there is none, or where core
 * refuses the read or has no such route.
 */
export function ShellList({ readAt }: { readAt: number | undefined }) {
  const [archived, setArchived] = useState(false)
  const [page, setPage] = useState<ShellsPage & { archived: boolean }>()
  const [changes, setChanges] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const read = useRef(0)
  // How many are shown, so that a read again keeps the older ones that "Show older" added.
  const shown = useRef(SHELLS_PAGE)

  useEffect(() => {
    const mine = ++read.current
    readFleetShells(archived, Math.min(shown.current, 200)).then(
      (now) => {
        if (mine !== read.current) return
        setPage({ ...now, archived })
        setError(undefined)
      },
      (cause: unknown) => {
        // A person who has seen no archived shells pressed for them; the list itself just waits for the next read.
        if (mine === read.current && archived) setError(messageOf(cause))
      },
    )
  }, [readAt, archived, changes])

  const kept = page?.counts?.archived ?? 0
  if (!page || (page.shells.length === 0 && kept === 0 && !archived)) return null
  const shells = page.archived === archived ? page.shells : undefined
  const show = (next: boolean) => {
    shown.current = SHELLS_PAGE
    setError(undefined)
    setArchived(next)
  }
  const older = () => {
    const mine = ++read.current
    setBusy(true)
    setError(undefined)
    readFleetShells(archived, SHELLS_PAGE, page.shells.at(-1)!.id)
      .then((next) => {
        if (mine !== read.current) return
        setPage({ ...next, archived, shells: [...page.shells, ...next.shells] })
        shown.current += SHELLS_PAGE
      })
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setBusy(false))
  }
  return (
    <section aria-labelledby="fleet-shells" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 id="fleet-shells" className="font-medium">
          Shells
        </h2>
        {(kept > 0 || archived) && (
          <Button type="button" variant={archived ? 'secondary' : 'ghost'} size="xs" aria-pressed={archived} onClick={() => show(!archived)} className={archived ? undefined : 'text-muted-foreground'}>
            Show archived ({kept})
          </Button>
        )}
      </div>
      {shells?.length === 0 && <p className="text-sm text-muted-foreground">{archived ? 'No shell is archived.' : 'Every shell is archived.'}</p>}
      {shells && shells.length > 0 && (
        <ul aria-label="Shells" className="flex flex-col divide-y divide-line rounded-lg border border-line">
          {shells.map((shell) => (
            <ShellRow key={shell.id} shell={shell} onArchived={() => setChanges((n) => n + 1)} />
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-sm text-warn">
          Could not read {archived ? 'the archived' : 'older'} shells: {error}
        </p>
      )}
      {shells && page.more && (
        <div>
          <Button type="button" variant="outline" size="sm" onClick={older} disabled={busy} aria-busy={busy}>
            {busy ? <Spinner /> : 'Show older shells'}
          </Button>
        </div>
      )}
    </section>
  )
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

function ShellRow({ shell, onArchived }: { shell: FleetShell; onArchived: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const { text, tone } = shellStatus(shell)
  const kind = shell.command ? 'Command' : 'Shell'
  const verb = shell.archived_at ? 'Unarchive' : 'Archive'
  const archive = () => {
    setBusy(true)
    setError(undefined)
    setShellArchived(shell.id, !shell.archived_at)
      .then(onArchived)
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setBusy(false))
  }
  return (
    <li className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-4 py-2 text-sm">
      <Link to={`/fleet/shells/${shell.id}`} className="font-medium underline-offset-4 hover:underline">
        {kind} on {shell.hostname}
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
      {!isRunning(shell) && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`${verb} the ${kind.toLowerCase()} on ${shell.hostname} opened ${timeAgo(shell.opened_at)}`}
          disabled={busy}
          aria-busy={busy}
          onClick={archive}
          className="text-muted-foreground hover:text-foreground phone:h-9"
          {...USER_ONLY}
        >
          {busy ? <Spinner /> : shell.archived_at ? <ArchiveRestoreIcon aria-hidden="true" /> : <ArchiveIcon aria-hidden="true" />}
          {verb}
        </Button>
      )}
      {error && (
        <p role="alert" className="basis-full text-xs text-warn">
          {error}
        </p>
      )}
    </li>
  )
}
