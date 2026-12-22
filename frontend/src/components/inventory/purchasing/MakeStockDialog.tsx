import { useEffect, useId, useState } from 'react'
import type { Spool } from '../../../api/filament'
import { getNewLineCandidates, setInvoiceLineKind, type Adoptable, type InvoiceLine } from '../../../api/purchasing'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ItemKind } from '../../../pages/inventory/api'
import { fillable, type LineItem } from './invoiceLines'
import { ItemPicker } from './ItemPicker'
import { message } from './priceFormat'
import { SpoolMatchPicker } from './SpoolMatchPicker'
import { StockAdoptPicker } from './StockAdoptPicker'

const NONE_TAKEN: ReadonlySet<string> = new Set()

/** Where the page's newest read of the spools is. */
export type SpoolsRead = 'loading' | 'ready' | 'failed'

/**
 * A confirmed expense line made stock or asset (#9291): its item, the stock it adopts (what was
 * received by hand before, from the candidates a confirm offers: for a filament item the spools
 * `SpoolMatchPicker` offers, #11185, once the spools are read) and the day it came, which the
 * server takes as today in UTC when it is left empty. The line keeps its cost, which becomes the
 * cost of what it receives or adopts.
 */
export function MakeStockDialog({
  open,
  onOpenChange,
  invoiceId,
  line,
  items,
  kinds,
  spools,
  spoolsRead = 'ready',
  onReadSpools,
  money,
  onDone,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoiceId: string
  line: Pick<InvoiceLine, 'id' | 'position' | 'description' | 'sku' | 'colour_code' | 'item_id' | 'allocated_cost' | 'received_units' | 'billed_units'>
  items: readonly LineItem[]
  kinds: readonly Pick<ItemKind, 'id' | 'name'>[]
  /** Every spool, archived ones too: a filament item adopts from those on no invoice line. */
  spools: Spool[]
  /** A filament item's spools are offered, and the line made stock, only once this is `ready`. */
  spoolsRead?: SpoolsRead
  /** Read the spools again, after a failed read. */
  onReadSpools?: () => void
  money: (amount: string) => string
  onDone?: () => void
}) {
  const id = useId()
  const [kind, setKind] = useState<'stock' | 'asset'>('stock')
  const [itemId, setItemId] = useState(line.item_id ?? '')
  const [adopt, setAdopt] = useState<string[]>([])
  const [rows, setRows] = useState<Adoptable[]>([])
  const [day, setDay] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const max = Number(line.received_units ?? line.billed_units)
  const named = line.item_id ? items.find((one) => one.id === line.item_id) : undefined
  const filament = items.find((one) => one.id === itemId)?.tracking === 'filament'
  const waitsForSpools = filament && spoolsRead !== 'ready'

  // The stock of the chosen item that no invoice line has, as a confirm's candidates list it. A
  // filament item adopts spools instead.
  useEffect(() => {
    if (!open || !itemId || filament) return
    let live = true
    getNewLineCandidates(invoiceId, [{ description: line.description, sku: line.sku, colour_code: line.colour_code, item_id: itemId }]).then(
      (found) => live && setRows((found[0]?.adopt ?? []).filter((row) => row.item_id === itemId)),
      () => live && setRows([]),
    )
    return () => {
      live = false
    }
  }, [open, invoiceId, itemId, filament, line.description, line.sku, line.colour_code])

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      await setInvoiceLineKind(invoiceId, line.id, { kind, item_id: itemId, adopt_ids: adopt, received_at: day || null })
      onOpenChange(false)
      onDone?.()
    } catch (failure) {
      setError(message(failure, 'The line was not changed. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Make line {line.position} stock</DialogTitle>
          <DialogDescription>
            Its cost, {money(line.allocated_cost)}, becomes the cost of the stock it receives, and leaves expense spend. Pick stock you already
            received by hand to adopt it instead of receiving new.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 text-[13px]">
          <div className="grid grid-cols-[8rem_1fr] items-center gap-x-3 gap-y-3">
            <Label htmlFor={`${id}-kind`}>Kind</Label>
            <Select value={kind} onValueChange={(next) => setKind(next as 'stock' | 'asset')}>
              <SelectTrigger id={`${id}-kind`} size="sm" aria-label="Kind" className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="stock">Stock</SelectItem>
                <SelectItem value="asset">Asset</SelectItem>
              </SelectContent>
            </Select>
            <span className="text-muted-foreground">Item</span>
            {line.item_id ? (
              <span>{named?.name ?? 'Its item'}</span>
            ) : (
              <ItemPicker
                label={`Item, line ${line.position}`}
                items={items}
                kinds={kinds}
                value={itemId}
                onPick={(next) => {
                  setItemId(next.id)
                  setAdopt([])
                }}
              />
            )}
            {itemId && (
              <>
                <span className="text-muted-foreground">Adopts</span>
                <div>
                  {filament && spoolsRead === 'loading' ? (
                    <p role="status" className="text-muted-foreground">
                      Loading spools…
                    </p>
                  ) : filament && spoolsRead === 'failed' ? (
                    <p role="alert" className="text-warn">
                      Could not load spools, so none can be adopted.{' '}
                      {onReadSpools && (
                        <button type="button" className="underline underline-offset-4" onClick={onReadSpools}>
                          Try again
                        </button>
                      )}
                    </p>
                  ) : filament ? (
                    <SpoolMatchPicker line={line.position} candidates={fillable(spools, itemId, NONE_TAKEN)} quantity={Math.max(1, Math.floor(max))} value={adopt} money={money} onChange={setAdopt} />
                  ) : (
                    <StockAdoptPicker line={line.position} rows={rows} max={max} value={adopt} onChange={setAdopt} />
                  )}
                </div>
              </>
            )}
            <Label htmlFor={`${id}-day`}>Received on</Label>
            <Input id={`${id}-day`} type="date" className="h-8 w-40 px-2 text-[13px]" value={day} aria-describedby={`${id}-day-hint`} onChange={(e) => setDay(e.target.value)} />
            <span id={`${id}-day-hint`} className="col-start-2 -mt-2 text-[12px] text-muted-foreground">
              Leave it empty for today.
            </span>
          </div>
          {error && (
            <p role="alert" className="text-warn">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={busy || !itemId || waitsForSpools} onClick={() => void submit()}>
            {kind === 'asset' ? 'Make it an asset' : 'Make it stock'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
