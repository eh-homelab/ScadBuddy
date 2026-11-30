import { CheckIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Spool } from '../../../api/filament'
import { RgbaSwatch } from '../RgbaSwatch'
import { NoColour } from './NoColour'
import { spoolFacts, spoolSentence } from './spoolFacts'
import { Checkbox } from '@/components/ui/checkbox'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'

/**
 * #8704 — the "Tiles" style of "Pick by hand": a swatch grid, as the print dialog draws its
 * trays (`FilamentPicker` `SpoolTile`). Each tile shows a large swatch with the grams arc, the
 * code, the colour, the product and the grams left. The whole tile is the control: an invisible
 * radio (or a checkbox in a tick list) covers it, so a click anywhere picks it, and the tile draws
 * the focus ring. A radio grid is one tab stop and the arrow keys move in it; a pick only
 * selects, as in the List. In a tick list each tile is its own tab stop, and a tile past `max`
 * is off unless ticked.
 */
export function SpoolTiles({
  spools,
  ids,
  picked,
  onPick,
  multiple,
}: {
  spools: readonly Spool[]
  ids: string
  picked?: string | null
  onPick?: (id: string) => void
  multiple?: { selected: readonly string[]; max: number; onChange: (next: string[]) => void }
}) {
  if (multiple) {
    return (
      <div role="group" aria-label="Spools" data-style="tiles" className={GRID}>
        {spools.map((spool) => {
          const on = multiple.selected.includes(spool.id)
          const next = on ? multiple.selected.filter((one) => one !== spool.id) : [...multiple.selected, spool.id]
          return (
            <Tile key={spool.id} spool={spool} ticked={on}>
              <Checkbox
                id={`${ids}-${spool.id}`}
                aria-label={spoolSentence(spool)}
                checked={on}
                disabled={!on && multiple.selected.length >= multiple.max}
                onCheckedChange={() => multiple.onChange(next)}
                className={COVER}
              />
            </Tile>
          )
        })}
      </div>
    )
  }
  return (
    <RadioGroup aria-label="Spools" data-style="tiles" value={picked ?? ''} onValueChange={(next) => onPick?.(next)} className={GRID}>
      {spools.map((spool) => (
        <Tile key={spool.id} spool={spool} ticked={false}>
          <RadioGroupItem value={spool.id} id={`${ids}-${spool.id}`} aria-label={spoolSentence(spool)} className={COVER} />
        </Tile>
      ))}
    </RadioGroup>
  )
}

/**
 * Tiles of at least 9.5rem, as many to a line as fit; one scroll area, as the List has. The arrow
 * keys follow the DOM order (Radix's radio group): Up and Left go to the previous tile, Down and Right to the next.
 */
const GRID = 'grid max-h-72 grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] content-start gap-1.5 overflow-y-auto rounded-lg border p-1.5 sm:max-h-[min(55dvh,36rem)]'

/** The control, invisible, over the whole tile (its own ring and dot hidden; the tile draws them). */
const COVER = 'absolute inset-0 z-0 aspect-auto size-full rounded-md border-0 bg-transparent opacity-0 shadow-none after:hidden'

function Tile({ spool, ticked, children }: { spool: Spool; ticked: boolean; children: ReactNode }) {
  const facts = spoolFacts(spool)
  return (
    <div
      data-tile="spool"
      className={cn(
        'relative flex min-w-0 cursor-pointer flex-col gap-2 rounded-md border bg-card p-2 text-xs transition-colors hover:bg-muted',
        'has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50',
        'has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-accent',
        'has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:disabled]:hover:bg-card',
      )}
    >
      {children}
      {/* The texts let a click through to the control under them. */}
      <span aria-hidden="true" className="pointer-events-none flex items-start justify-between gap-2">
        <span className="relative">
          {facts.rgba ? <RgbaSwatch rgba={facts.rgba} size="lg" gramsLeft={spool.grams_left} labelWeight={facts.label} /> : <NoColour className="size-11" />}
          {ticked && (
            <span className="absolute -right-1 -bottom-1 flex size-4.5 items-center justify-center rounded-full bg-primary text-primary-foreground ring-2 ring-card">
              <CheckIcon className="size-3" strokeWidth={3} />
            </span>
          )}
        </span>
        <span className="flex flex-col items-end gap-1">
          <span className="text-sm font-semibold tabular-nums">{facts.code}</span>
          {spool.archived_at && <span className="rounded-sm border px-1 text-[11px] text-muted-foreground">Archived</span>}
        </span>
      </span>
      <span aria-hidden="true" className="pointer-events-none flex min-w-0 flex-col gap-0.5 leading-tight">
        <span className="truncate font-medium">{facts.name}</span>
        {facts.shownProduct && <span className="truncate text-[11px] text-muted-foreground">{facts.shownProduct}</span>}
        <span className="truncate text-[11px] text-muted-foreground tabular-nums">{facts.grams}</span>
      </span>
    </div>
  )
}
