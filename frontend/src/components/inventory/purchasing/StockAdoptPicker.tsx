import { useState } from 'react'
import type { Adoptable } from '../../../api/purchasing'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EntityLink } from '../../filament/EntityLink'

const idOf = (row: Adoptable) => row.lot_id ?? row.unit_id ?? ''
const short = (id: string) => id.slice(-6)

/**
 * #9006 K3 — the adopt picker for an item that is not filament: the lots and units of the
 * line's item that no invoice line received (the candidates' `adopt`), up to the units
 * billed. Each one ticked takes the line's unit cost at confirm and is not received again.
 * A filament line adopts spools in `SpoolMatchPicker`.
 */
export function StockAdoptPicker({ line, rows, max, value, onChange }: { line: number; rows: Adoptable[]; max: number; value: string[]; onChange: (next: string[]) => void }) {
  const [open, setOpen] = useState(false)
  const none = rows.length === 0 && value.length === 0
  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={none} aria-label={`Adopts existing stock, line ${line}`} onClick={() => setOpen(true)}>
        {none ? 'No stock to adopt' : `Adopts stock${value.length ? ` (${value.length})` : ''}`}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Adopts existing stock, line {line}</DialogTitle>
            <DialogDescription>Tick the lots or units this line bought, up to {max}. Each takes the line&apos;s unit cost; the line receives the rest new.</DialogDescription>
          </DialogHeader>
          <div role="group" aria-label="Stock" className="flex max-h-72 flex-col gap-1 overflow-y-auto text-[13px]">
            {rows.map((row) => {
              const id = idOf(row)
              const ticked = value.includes(id)
              const full = !ticked && value.length >= max
              const name = `${row.lot_id ? 'Lot' : 'Unit'} …${short(id)}`
              return (
                <label key={id} className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted/50">
                  <Checkbox checked={ticked} disabled={full} aria-label={name} onCheckedChange={(on) => onChange(on ? [...value, id] : value.filter((one) => one !== id))} />
                  <EntityLink to={row.lot_id ? inventoryPaths.lot(row.lot_id) : inventoryPaths.unit(id)}>{name}</EntityLink>
                  <span className="text-muted-foreground">{row.costed ? 'its cost is replaced' : 'cost unknown'}</span>
                  {row.archived && <span className="text-muted-foreground">out of stock</span>}
                </label>
              )
            })}
            {/* A ticked id the candidates no longer list (a lines save renumbered them): drawn so it can be unticked. */}
            {value
              .filter((id) => !rows.some((row) => idOf(row) === id))
              .map((id) => (
                <label key={id} className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted/50">
                  <Checkbox checked aria-label={`Stock …${short(id)}`} onCheckedChange={() => onChange(value.filter((one) => one !== id))} />
                  <span>Stock …{short(id)}</span>
                  <span className="text-muted-foreground">no longer listed</span>
                </label>
              ))}
          </div>
          <DialogFooter>
            <Button type="button" onClick={() => setOpen(false)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
