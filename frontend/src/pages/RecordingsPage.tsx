import { Link, useSearchParams } from 'react-router'
import { usePrintersNow } from '../components/printers/usePrintersNow'
import { HISTORY_PATH } from '../components/prints/prints'
import { RecordingList } from '../components/recordings/RecordingList'
import { recordingsPath } from '../components/recordings/recordingText'
import { cn } from '@/lib/utils'

/**
 * #10975 — the camera's recorded prints, newest first: every printer's, or one printer's when
 * the address names it (`?printer=<id>`). Each opens its recording page. The printers with a
 * live camera are links that filter the list. The camera's Recordings link and the History
 * page come here, so the printer card no longer lists its recordings.
 */
export function RecordingsPage() {
  const [query] = useSearchParams()
  const printerId = query.get('printer') ?? undefined
  const { cards } = usePrintersNow()
  const recorded = (cards ?? []).filter((card) => card.printer.camera_live || card.printer.id === printerId)
  const chosen = recorded.find((card) => card.printer.id === printerId)
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 py-6">
        <div className="mb-4">
          <h1 className="text-lg font-semibold tracking-tight">Recordings</h1>
          <p className="mt-0.5 text-[13px] text-subtle">
            The camera video of each print. Open one to watch it, keep it or download it. Every print is also in{' '}
            <Link to={HISTORY_PATH} className="font-medium text-primary underline-offset-4 hover:underline">
              History
            </Link>
            .
          </p>
        </div>
        {recorded.length > 1 && (
          <nav aria-label="Printer" className="mb-4 flex flex-wrap gap-1.5">
            <FilterLink to={recordingsPath()} current={printerId === undefined}>
              All printers
            </FilterLink>
            {recorded.map(({ printer }) => (
              <FilterLink key={printer.id} to={recordingsPath(printer.id)} current={printer.id === printerId}>
                {printer.name}
              </FilterLink>
            ))}
          </nav>
        )}
        {printerId !== undefined && recorded.length <= 1 && chosen && (
          <p className="mb-3 text-[13px] text-muted-foreground">{chosen.printer.name}</p>
        )}
        <RecordingList key={printerId ?? ''} printerId={printerId} />
      </div>
    </div>
  )
}

function FilterLink({ to, current, children }: { to: string; current: boolean; children: string }) {
  return (
    <Link
      to={to}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'rounded-full px-3 py-1 text-[12.5px] ring-1 ring-foreground/10 hover:bg-muted',
        current && 'bg-foreground text-background ring-foreground hover:bg-foreground/90',
      )}
    >
      {children}
    </Link>
  )
}
