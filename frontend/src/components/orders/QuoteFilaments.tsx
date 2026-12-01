import { useState } from 'react'
import type { Filament, SpoolOption } from '../../api/types'
import { AppLink } from '../AppLink'
import { Swatch } from '../print/Swatch'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { filamentLabel } from './FilamentsEditor'
import { filamentLinks } from '../../lib/filamentLinks'
import { recordRgba } from '../../lib/spoolFilament'

/*
 * #4250 — the print dialog's quote mode (plan Ruling 2): beside the spool each slot is
 * sliced with, the price-book filament it is priced with. The quote sends a filament per
 * slot keyed as the item keys its colours (`colours[].slot`, from 0), which is the dialog's
 * `slot_id` less one.
 */

const named = (filament: Filament) => `${filamentLabel(filament)} · ${filament.cost_per_kg}/kg`

/** The empty price book's note: its filaments are added in Filament → Types. */
function EmptyBook() {
  return (
    <p className="text-xs text-warn">
      The price book has no filaments yet: add them in{' '}
      <AppLink href={filamentLinks.types} className="underline">
        Filament → Types
      </AppLink>
      .
    </p>
  )
}

/**
 * One slot's price, in its panel of the Filaments step: "Price with this spool", on by
 * default, prices the slot with the price-book filament of the spool chosen for it. Off,
 * the slot is priced with a filament chosen in a modal. A spool the book has no filament
 * for asks for that choice.
 */
export function SlotPricing({
  slotId,
  spool,
  spoolFilament: ofSpool,
  bySpool,
  chosen,
  filaments,
  onBySpool,
  onChoose,
}: {
  slotId: number
  /** The spool chosen for the slot, if any. */
  spool: SpoolOption | undefined
  /** That spool's price-book filament (`spoolFilament`). */
  spoolFilament: Filament | null
  /** Whether the slot is priced with its spool's filament. */
  bySpool: boolean
  /** The filament chosen for the slot by hand, if any. */
  chosen: Filament | null
  filaments: Filament[]
  onBySpool: (next: boolean) => void
  onChoose: (filamentId: string) => void
}) {
  const [picking, setPicking] = useState(false)
  const checkbox = `slot-price-by-spool-${slotId}`
  const shown = bySpool ? ofSpool : chosen
  return (
    <div className="grid gap-1.5" role="group" aria-label={`Price for slot ${slotId}`} data-testid={`slot-price-${slotId}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Label htmlFor={checkbox} className="cursor-pointer text-xs font-normal">
          <Checkbox
            id={checkbox}
            checked={bySpool}
            onCheckedChange={(next) => {
              onBySpool(next === true)
              if (next !== true) setPicking(true)
            }}
          />
          Price with this spool
        </Label>
        {(!bySpool || (spool && !ofSpool)) && (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto px-0 text-xs"
            onClick={() => setPicking(true)}
            data-testid={`slot-price-choose-${slotId}`}
          >
            {shown ? 'Choose another filament' : 'Choose a filament'}
          </Button>
        )}
      </div>
      {shown ? (
        <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid={`slot-priced-with-${slotId}`}>
          <Swatch colour={recordRgba(shown)} size="sm" />
          <span className="min-w-0 truncate">Priced as {named(shown)}</span>
        </p>
      ) : bySpool && !spool ? (
        <p className="text-xs text-muted-foreground">Choose a spool to price this slot with it.</p>
      ) : (
        <p className="text-xs text-warn" data-testid={`slot-unpriced-${slotId}`}>
          {bySpool
            ? 'This spool has no filament in the price book. Choose the filament to price this slot with.'
            : 'No filament chosen to price this slot with.'}
        </p>
      )}
      <PriceBookPicker
        open={picking}
        slotId={slotId}
        filaments={filaments}
        value={shown?.id ?? null}
        onClose={() => setPicking(false)}
        onChoose={(id) => {
          setPicking(false)
          onChoose(id)
        }}
      />
    </div>
  )
}

/** The modal list of the price book's filaments, searchable, for one slot. */
function PriceBookPicker({
  open,
  slotId,
  filaments,
  value,
  onClose,
  onChoose,
}: {
  open: boolean
  slotId: number
  filaments: Filament[]
  value: string | null
  onClose: () => void
  onChoose: (filamentId: string) => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Price slot {slotId} with</DialogTitle>
          <DialogDescription>The price-book filament this slot&rsquo;s grams are priced at. The spool still slices.</DialogDescription>
        </DialogHeader>
        {filaments.length === 0 ? (
          <EmptyBook />
        ) : (
          <Command className="rounded-lg! border p-0">
            <CommandInput placeholder="Search the price book" />
            <CommandList label={`Filaments for slot ${slotId}`} className="max-h-72">
              <CommandEmpty>No filament matches.</CommandEmpty>
              <CommandGroup>
                {filaments.map((filament) => (
                  <CommandItem
                    key={filament.id}
                    value={`${filamentLabel(filament)} ${filament.id}`}
                    data-checked={filament.id === value}
                    onSelect={() => onChoose(filament.id)}
                    className="text-xs"
                  >
                    <Swatch colour={recordRgba(filament)} size="sm" />
                    <span className="min-w-0 flex-1 truncate">{filamentLabel(filament)}</span>
                    <span className="sb-num shrink-0 text-muted-foreground">{filament.cost_per_kg}/kg</span>
                    {filament.id === value && <span className="sr-only">(chosen)</span>}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * #4625 (order operations spec §6.3) — `value` is the price-book filament of each sliced
 * slot that is no colour slot of the item (a support or support interface filament, PETG
 * under PLA on the H2C), keyed as a slot's price is: priced as its own `Support, …` line
 * from the slice's grams, never written onto the item. Under the Filaments step, with the
 * empty price book's note.
 */
export function QuoteSupport({
  colourSlots,
  filaments,
  value,
  onChange,
}: {
  colourSlots: Set<number>
  filaments: Filament[]
  value: Record<string, string>
  onChange: (next: Record<string, string>) => void
}) {
  return (
    <fieldset className="grid gap-2" aria-label="Support filaments">
      <legend className="text-sm font-medium">Support filaments</legend>
      {filaments.length === 0 && <EmptyBook />}
      <SupportFilaments colourSlots={colourSlots} filaments={filaments} value={value} onChange={onChange} />
    </fieldset>
  )
}

function FilamentSelect({ id, label, filaments, value, onChange }: { id: string; label: string; filaments: Filament[]; value: string; onChange: (next: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} className="w-64" aria-label={label}>
        <SelectValue placeholder="Choose a filament" />
      </SelectTrigger>
      <SelectContent>
        {filaments.map((filament) => (
          <SelectItem key={filament.id} value={filament.id}>
            {named(filament)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** The support slots: each a slot number (as the dialog numbers slots, from 1) and its filament. */
function SupportFilaments({
  colourSlots,
  filaments,
  value,
  onChange,
}: {
  colourSlots: Set<number>
  filaments: Filament[]
  value: Record<string, string>
  onChange: (next: Record<string, string>) => void
}) {
  const [slot, setSlot] = useState('')
  const [error, setError] = useState<string | null>(null)
  const entries = Object.entries(value).sort((a, b) => Number(a[0]) - Number(b[0]))

  function add() {
    const number = Number(slot)
    if (!/^\d+$/.test(slot.trim()) || number < 1) return setError('Enter the slot number the support prints from, such as 5.')
    if (colourSlots.has(number)) return setError(`Slot ${number} is a colour slot: its price is set in its panel above.`)
    if (String(number - 1) in value) return setError(`Slot ${number} has a support filament already.`)
    setError(null)
    setSlot('')
    onChange({ ...value, [String(number - 1)]: '' })
  }

  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">
        A slot that prints only support or a support interface (PETG under PLA, say) is priced as its own support line, from the grams the slice reads for it.
      </p>
      {entries.map(([key, filament]) => {
        const shown = Number(key) + 1
        return (
          <div key={key} className="flex flex-wrap items-center gap-2">
            <Label htmlFor={`quote-support-${shown}`} className="w-20 shrink-0">
              Support {shown}
            </Label>
            <FilamentSelect
              id={`quote-support-${shown}`}
              label={`Support filament for slot ${shown}`}
              filaments={filaments}
              value={filament}
              onChange={(next) => onChange({ ...value, [key]: next })}
            />
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`Remove the support filament for slot ${shown}`}
              onClick={() => onChange(Object.fromEntries(entries.filter(([other]) => other !== key)))}
            >
              Remove
            </Button>
          </div>
        )
      })}
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="quote-support-slot">Support slot</Label>
          <Input
            id="quote-support-slot"
            className="w-20"
            inputMode="numeric"
            placeholder="5"
            aria-describedby="quote-support-slot-hint"
            value={slot}
            onChange={(event) => setSlot(event.target.value)}
          />
        </div>
        {/* A slot the slice does not use is refused only after slicing (`orders/quote.py`). */}
        <p id="quote-support-slot-hint" className="pb-2 text-xs text-muted-foreground">
          A slot the slice uses
        </p>
        <Button type="button" size="sm" variant="outline" onClick={add}>
          Add support filament
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
