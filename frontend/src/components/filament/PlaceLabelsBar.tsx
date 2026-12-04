import { PrinterIcon } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { filamentLinks } from '../../lib/filamentLinks'
import { MAX_LABELS } from './labelSheet'
import { labelIds } from './locationsQuery'

const places = (count: number) => (count === 1 ? '1 place' : `${count} places`)

/**
 * #9828 — the picked places on the Locations tab, in the Spools tab's `BulkBar` style: how
 * many, "Print labels" to the Labels page with their ids, and "Clear selection". Past
 * `MAX_LABELS` the link takes the first that many (`labelIds`) and the bar says so.
 */
export function PlaceLabelsBar({ selected, order, onClear }: { selected: ReadonlySet<string>; order: readonly string[]; onClear: () => void }) {
  const { ids, left } = labelIds(selected, order)
  return (
    <div role="toolbar" aria-label="Selected places" className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-1.5 text-[13px]">
      <span className="mr-1 font-medium tabular-nums">{places(selected.size)} selected</span>
      <Button size="sm" variant="outline" asChild>
        <Link to={filamentLinks.locationLabels(ids)}>
          <PrinterIcon /> {left > 0 ? `Print the first ${MAX_LABELS} labels` : 'Print labels'}
        </Link>
      </Button>
      {left > 0 && (
        <span className="text-muted-foreground">
          At most {MAX_LABELS} labels print at a time. The other {places(left)} {left === 1 ? 'stays' : 'stay'} selected.
        </span>
      )}
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onClear}>
        Clear selection
      </Button>
    </div>
  )
}
