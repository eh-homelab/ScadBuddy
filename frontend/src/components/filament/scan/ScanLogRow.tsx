import { ArchiveIcon, BoxesIcon, ExternalLinkIcon, MapPinIcon, PackageIcon, SearchIcon, ShapesIcon, SpoolIcon, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { getSpool, type Resolved, type Spool } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { codeLabel, codeTarget } from '../../../lib/resolvedCode'
import { scanSearchPath } from '../../../lib/scanSearch'
import { useAsync } from '../../../lib/useAsync'
import { RgbaSwatch } from '../RgbaSwatch'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** A thing in the log: a thumb's height, with an edge, so it looks like what it is on a phone, which has no hover. */
const CHIP =
  'inline-flex min-h-11 max-w-full items-center gap-2 rounded-lg border border-input bg-background px-3 py-1.5 text-left hover:bg-muted active:bg-muted focus-visible:outline-2 focus-visible:outline-ring'

function Chip({ to, icon, children }: { to: string; icon: ReactNode; children: ReactNode }) {
  return (
    <Link to={to} className={CHIP}>
      {icon}
      {children}
    </Link>
  )
}

const mark = (Icon: LucideIcon) => <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />

/** A spool or a place by its id, as a link to its page: the logs' links with nothing to read first. */
export function EntityChip({ kind, id, children }: { kind: 'spool' | 'location'; id: string; children: string }) {
  return (
    <Chip to={kind === 'spool' ? filamentLinks.spool(id) : filamentLinks.location(id)} icon={mark(kind === 'spool' ? SpoolIcon : MapPinIcon)}>
      <span className="min-w-0 break-words tabular-nums">{children}</span>
    </Chip>
  )
}

const ICON: Record<Exclude<Resolved['kind'], 'spool'>, LucideIcon> = {
  location: MapPinIcon,
  item_kind: BoxesIcon,
  spool_type: ShapesIcon,
  item: PackageIcon,
  unit: PackageIcon,
}

/**
 * A spool in the log: links to its page, its type's page and the page of the place it is in.
 * `spool` is the row when the read answered it; a code names only the id, so the row is read here.
 */
export function SpoolChips({ id, label, spool }: { id: string; label: string; spool?: Spool | null }) {
  const read = useAsync(() => (spool ? Promise.resolve(spool) : getSpool(id)), [id, !spool])
  const row = spool ?? read.data
  const rgba = row?.effective?.rgba ?? row?.rgba
  const filament = [row?.names?.brand, row?.names?.material, row?.names?.subtype].filter(Boolean).join(' ')
  const place = row?.names?.location
  return (
    <>
      <Chip to={filamentLinks.spool(id)} icon={rgba ? <RgbaSwatch rgba={rgba} /> : mark(SpoolIcon)}>
        <span className="font-medium tabular-nums">{label}</span>
      </Chip>
      {row?.type_id && filament && (
        <Chip to={filamentLinks.type(row.type_id)} icon={mark(ShapesIcon)}>
          <span className="min-w-0 break-words">
            <span className="sr-only">Type</span> {filament}
          </span>
        </Chip>
      )}
      {row?.location_id && place && (
        <Chip to={filamentLinks.location(row.location_id)} icon={mark(MapPinIcon)}>
          <span className="min-w-0 break-words">
            <span className="sr-only">In</span> {place}
          </span>
        </Chip>
      )}
      {row?.archived_at && <Archived />}
    </>
  )
}

const Archived = () => (
  <span className="inline-flex min-h-11 items-center gap-1.5 text-muted-foreground">
    <ArchiveIcon aria-hidden="true" className="size-4" /> Archived
  </span>
)

/** The links of a thing a code names: its own page, and a spool's type and place too. */
export function ThingChips({ resolved }: { resolved: Resolved }) {
  if (resolved.kind === 'spool') return <SpoolChips id={resolved.id} label={codeLabel(resolved)} />
  return (
    <>
      <Chip to={codeTarget(resolved)} icon={mark(ICON[resolved.kind])}>
        <span className="font-medium tabular-nums">{codeLabel(resolved)}</span>
        {resolved.name && <span className="min-w-0 break-words">{resolved.name}</span>}
      </Chip>
      {resolved.archived && <Archived />}
    </>
  )
}

/** An https address a code holds: it opens in a tab of its own, only on a tap. */
export function AddressChip({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={CHIP}>
      {mark(ExternalLinkIcon)}
      <span className="min-w-0 break-all">
        <span className="sr-only">Open</span> {children}
      </span>
    </a>
  )
}

/** A code's text that names nothing here, as a search of the spools (#8372). */
export function SearchChip({ text }: { text: string }) {
  return (
    <Chip to={scanSearchPath(text)} icon={mark(SearchIcon)}>
      <span className="min-w-0 break-all">Search spools for {text}</span>
    </Chip>
  )
}

/**
 * #11551 — one row of the Scan page's log: the photo or mark, the time and `note`, then
 * `children`, the links to each thing the read names. "Details" opens the read's card on the page.
 * A read that names nothing (`children` empty) has its `outcome` as that button instead.
 */
export function ScanLogRow({
  picture,
  time,
  note,
  outcome,
  current,
  onDetails,
  children,
}: {
  picture: ReactNode
  time: string
  note?: string
  /** What the read found, in words. */
  outcome: string
  /** The read's card is the open one. */
  current: boolean
  onDetails: () => void
  children?: ReactNode
}) {
  return (
    <li className={cn('flex flex-col gap-2 px-3 py-2 first:rounded-t-lg last:rounded-b-lg', current && 'bg-muted/60')}>
      <div className="flex min-h-11 items-center gap-3">
        {picture}
        <span className="tabular-nums text-muted-foreground">{time}</span>
        <span className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground">{note}</span>
        {children && (
          <Button type="button" variant="ghost" className="h-11" aria-label={`Details of ${outcome}, ${time}`} aria-current={current ? 'true' : undefined} onClick={onDetails}>
            Details
          </Button>
        )}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {children ?? (
          <button type="button" className={cn(CHIP, 'cursor-pointer font-medium')} aria-current={current ? 'true' : undefined} onClick={onDetails}>
            {outcome}
          </button>
        )}
      </div>
    </li>
  )
}
