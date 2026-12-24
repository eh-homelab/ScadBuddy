import { ArrowDownIcon, ArrowUpIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { nextColourSort, type ColourSort } from '../../lib/colourSort'

/**
 * #11628 — a table's Colour header that sorts by the colour itself (`lib/colourOrder.ts`):
 * in order, reversed, then the table's own order again. Its `<th>` takes `ariaSortOf(sort)`.
 */
export function ColourSortHeader({ sort, onSort }: { sort: ColourSort; onSort: (next: ColourSort) => void }) {
  return (
    <button type="button" title="Sort by colour" className={cn('inline-flex items-center gap-1 hover:text-foreground', sort && 'text-foreground')} onClick={() => onSort(nextColourSort(sort))}>
      Colour
      {sort && (sort === 'colour' ? <ArrowUpIcon className="size-3" /> : <ArrowDownIcon className="size-3" />)}
    </button>
  )
}
