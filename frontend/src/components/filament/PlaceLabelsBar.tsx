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
 * `MAX_LABELS` the link takes the first that many (`labelIds`) and the bar says so. Following
 * the link calls `onPrint` with the linked ids, which leave the selection; the rest stay picked.
 */
export function PlaceLabelsBar({
  selected,
  order,
  back,
  onPrint,
  onClear,
}: {
  selected: ReadonlySet<string>
  order: readonly string[]
  /** The history state the labels page's Back reads. */
  back: { back: string }
  onPrint: (ids: readonly string[]) => void
  onClear: () => void
}) {
  const { ids, left } = labelIds(selected, order)
  return (
    <div role="toolbar" aria-label="Selected places" className="flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-1.5 text-[13px]">
      <span className="mr-1 font-medium tabular-nums">{places(selected.size)} selected</span>
      <Button size="sm" variant="outline" asChild>
        <Link to={filamentLinks.locationLabels(ids)} state={back} onClick={(event) => {
            // A modifier or non-primary click opens the page elsewhere; the list stays open here.
            if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) onPrint(ids)
          }}>
          <PrinterIcon /> {left > 0 ? `Print the first ${MAX_LABELS} labels` : 'Print labels'}
        </Link>
      </Button>
      {left > 0 && (
        <span className="text-muted-foreground">
          At most {MAX_LABELS} labels print at a time. The link takes these {MAX_LABELS} out of the selection; the other {places(left)} {left === 1 ? 'stays' : 'stay'} selected.
        </span>
      )}
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onClear}>
        Clear selection
      </Button>
    </div>
  )
}
