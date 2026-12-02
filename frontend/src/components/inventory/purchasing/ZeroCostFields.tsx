import { offerShown, perKgShown, type OfferPerKg, type TypeFacts, type ZeroCostHint, type ZeroCostText, type ZeroLine } from './zeroCost'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'

/**
 * #9301 — the values the confirm needs for each line that costs 0 (a gift, a free sample),
 * from `zeroCost.ts`. The line and its stock stay 0; what the pack is worth becomes the
 * offer's price, and a spool type's price per kg is what costing falls back to for its
 * free spools.
 */
export function ZeroCostFields({
  lines,
  texts,
  facts,
  offerPerKg,
  hints,
  currency,
  disabled,
  onChange,
}: {
  lines: ZeroLine[]
  texts: Record<number, ZeroCostText>
  facts: Record<string, TypeFacts>
  /** Go's price per kg of each offer value (`useOfferPerKg`), the type cost's prefill. */
  offerPerKg: OfferPerKg
  /** Why a field cannot be sent yet (`zeroCostHints`), shown under it. */
  hints: Record<number, ZeroCostHint>
  currency: string
  disabled: boolean
  onChange: (texts: Record<number, ZeroCostText>) => void
}) {
  const set = (position: number, patch: ZeroCostText) => onChange({ ...texts, [position]: { ...texts[position], ...patch } })
  return (
    <section aria-labelledby="zero-cost-heading" className="flex flex-col gap-3 rounded-lg border border-dashed px-3 py-3">
      <div className="flex flex-col gap-1">
        <h3 id="zero-cost-heading" className="text-[13px] font-semibold">
          {lines.length === 1 ? 'One line costs nothing' : `${lines.length} lines cost nothing`}
        </h3>
        <p className="text-[12px] text-muted-foreground">They stay at 0 on the invoice and on their stock. Say what each is worth, so prices and spool costs do not read a gift as free.</p>
      </div>
      {lines.map((line) => {
        const text = texts[line.position]
        const hint = hints[line.position]
        const base = `zero-${line.position}`
        return (
          <fieldset key={line.position} className="grid gap-2 sm:grid-cols-2">
            <legend className="mb-1.5 truncate text-[13px]">
              Line {line.position}: {line.description}
            </legend>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${base}-offer`} className="text-[12px] font-normal">
                Worth per pack
              </Label>
              <InputGroup>
                <InputGroupInput
                  id={`${base}-offer`}
                  inputMode="decimal"
                  disabled={disabled}
                  aria-invalid={hint?.offer ? true : undefined}
                  aria-describedby={hint?.offer ? `${base}-offer-hint` : undefined}
                  value={offerShown(line, text)}
                  onChange={(event) => set(line.position, { offer: event.target.value })}
                />
                <InputGroupAddon align="inline-end">{currency}</InputGroupAddon>
              </InputGroup>
              {hint?.offer && <FieldHint id={`${base}-offer-hint`}>{hint.offer}</FieldHint>}
            </div>
            {line.filament && (
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${base}-per-kg`} className="text-[12px] font-normal">
                  Type price per kg
                </Label>
                <InputGroup>
                  <InputGroupInput
                    id={`${base}-per-kg`}
                    inputMode="decimal"
                    disabled={disabled}
                    aria-invalid={hint?.perKg && !hint.perKgPending ? true : undefined}
                    aria-describedby={hint?.perKg ? `${base}-per-kg-hint` : undefined}
                    value={perKgShown(line, text, line.typeId ? facts[line.typeId] : undefined, offerPerKg)}
                    onChange={(event) => set(line.position, { perKg: event.target.value })}
                  />
                  <InputGroupAddon align="inline-end">{currency}/kg</InputGroupAddon>
                </InputGroup>
                {hint?.perKg && (
                  <FieldHint id={`${base}-per-kg-hint`} live>
                    {hint.perKg}
                  </FieldHint>
                )}
              </div>
            )}
          </fieldset>
        )
      })}
    </section>
  )
}

/** The reason under a field whose value cannot be sent yet; a `live` one is read out when it changes. */
function FieldHint({ id, live, children }: { id: string; live?: boolean; children: string }) {
  return (
    <p id={id} aria-live={live ? 'polite' : undefined} className="text-[12px] text-muted-foreground">
      {children}
    </p>
  )
}
