import type { Spool } from '../../../api/filament'
import { RgbaSwatch } from '../RgbaSwatch'
import { NoColour } from './NoColour'
import { spoolFacts, spoolSentence } from './spoolFacts'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'

/**
 * #8704 — the "Palette" style of "Pick by hand": one short line a spool under the search box,
 * as the quick find (Ctrl K, `FilamentQuickFind`) draws its rows: a small swatch, the code, the
 * colour, the material and the grams left. `HandWay` puts the focus in the search box when this
 * style opens. It is for a single pick only: a radio group, one tab stop, the arrow keys move in
 * it, and a pick only selects, as in the List. The control covers its row, invisible.
 */
export function SpoolPalette({ spools, ids, picked, onPick }: { spools: readonly Spool[]; ids: string; picked: string | null; onPick: (id: string) => void }) {
  return (
    <RadioGroup
      aria-label="Spools"
      data-style="palette"
      value={picked ?? ''}
      onValueChange={onPick}
      className="flex max-h-72 flex-col gap-px overflow-y-auto rounded-lg border p-1 sm:max-h-[min(55dvh,36rem)]"
    >
      {spools.map((spool) => {
        const facts = spoolFacts(spool)
        return (
          <div
            key={spool.id}
            data-row="palette"
            className="relative flex h-8 shrink-0 cursor-pointer items-center gap-2.5 rounded-sm px-2 text-xs transition-colors hover:bg-muted has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50 has-[[data-state=checked]]:bg-accent has-[[data-state=checked]]:text-accent-foreground"
          >
            <RadioGroupItem
              value={spool.id}
              id={`${ids}-${spool.id}`}
              aria-label={spoolSentence(spool)}
              className="absolute inset-0 z-0 aspect-auto size-full rounded-sm border-0 bg-transparent opacity-0 shadow-none after:hidden"
            />
            <span aria-hidden="true" className="pointer-events-none flex min-w-0 flex-1 items-center gap-2.5">
              {facts.rgba ? <RgbaSwatch rgba={facts.rgba} size="sm" gramsLeft={spool.grams_left} labelWeight={facts.label} /> : <NoColour className="size-4 border" />}
              <span className="w-12 shrink-0 font-medium tabular-nums">{facts.code}</span>
              <span className="min-w-0 flex-1 truncate">
                {facts.name}
                {spool.archived_at && <span className="ml-1.5 rounded-sm border px-1 text-[11px] text-muted-foreground">Archived</span>}
              </span>
              <span className="hidden w-20 shrink-0 truncate text-muted-foreground sm:block">{spool.names?.material ?? ''}</span>
              <span className="w-14 shrink-0 text-right text-muted-foreground tabular-nums">{spool.grams_left == null ? '–' : `${Math.round(spool.grams_left)} g`}</span>
            </span>
          </div>
        )
      })}
    </RadioGroup>
  )
}
