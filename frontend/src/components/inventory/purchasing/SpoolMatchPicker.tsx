import { useMemo, useState } from 'react'
import type { Spool } from '../../../api/filament'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { spoolCode } from '../../../lib/homeReturns'
import { HandWay } from '../../filament/IdentifySpool'

/**
 * #6266 — "Adopts spools": a filament line may adopt spools already on the shelf (on no
 * invoice) instead of making new ones. `candidates` are the spools it may fill; no more
 * than `quantity` can be ticked. A spool with a cost says the line's cost replaces it (#6700).
 * A used-up (archived) spool is marked so (#6707): it takes the line's cost and stays archived.
 * #8756: the list is the shared "Pick by hand" list (`HandWay`) in a dialog, in its multi-select mode.
 * When a ticked spool is used up, the list opens with "Show archived" on, so each tick that counts
 * toward the quantity is visible.
 */
export function SpoolMatchPicker({
  line,
  candidates,
  quantity,
  value,
  money,
  onChange,
}: {
  /** The line's number, for the button's name. */
  line: number
  candidates: Spool[]
  quantity: number
  value: string[]
  /** A money amount in the invoice's currency. */
  money: (amount: string) => string
  onChange: (next: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const none = candidates.length === 0 && value.length === 0
  const ids = useMemo(() => new Set(candidates.map((one) => one.id)), [candidates])
  const narrow = useMemo(() => (spool: Spool) => ids.has(spool.id), [ids])
  // A ticked id that is no longer a candidate is dropped.
  const selected = useMemo(() => value.filter((id) => ids.has(id)), [value, ids])
  const tickedArchived = candidates.some((spool) => selected.includes(spool.id) && spool.archived_at)
  const notes = candidates.filter((spool) => selected.includes(spool.id) && (spool.archived_at || spool.cost_per_kg !== null))
  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={none} aria-label={`Adopts existing stock, line ${line}`} onClick={() => setOpen(true)}>
        {none ? 'No spool to adopt' : `Adopts spools${selected.length ? ` (${selected.length})` : ''}`}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Adopts existing spools, line {line}</DialogTitle>
            <DialogDescription>
              Tick the spools this line adopts, up to {quantity}. Each takes the line&apos;s cost and type. A used-up spool takes the cost only and stays archived. The line makes the rest new.
            </DialogDescription>
          </DialogHeader>
          <HandWay narrow={narrow} allowArchived archivedAtStart={tickedArchived} multiple={{ selected, max: quantity, onChange: (next) => onChange(next.filter((id) => ids.has(id))) }} />
          {notes.length > 0 && (
            <ul className="flex flex-col gap-0.5 text-[12px] text-muted-foreground">
              {notes.map((spool) => (
                <li key={spool.id}>
                  {spool.archived_at ? `${spoolCode(spool)} is used up. It takes the cost and stays archived.` : `${spoolCode(spool)}:`}
                  {spool.cost_per_kg !== null ? `${spool.archived_at ? ' The' : ' the'} line replaces ${money(spool.cost_per_kg)}/kg.` : ''}
                </li>
              ))}
            </ul>
          )}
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
