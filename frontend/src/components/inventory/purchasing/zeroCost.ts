import { useEffect, useState } from 'react'
import { getType } from '../../../api/filament'
import type { InvoiceLine, ZeroCostValue } from '../../../api/purchasing'
import { cmpDecimals, divDecimal, mulDecimal, parseDecimal, roundDecimal, toScaled } from '../../../lib/decimal'
import type { Offer } from '../../../pages/inventory/api'
import type { LineItem } from './invoiceLines'

/** The person's text for one $0 line; a field left `undefined` shows its prefill. */
export interface ZeroCostText {
  offer?: string
  perKg?: string
}

/** A 409 `zero_cost_line_needs_value`: the lines it names (`zeroCostRefusal`). */
export interface ZeroCostAsked {
  positions: number[]
  typeCost: number[]
}

/** One line that costs 0, and what prefills its fields. */
export interface ZeroLine {
  position: number
  description: string
  /** The line is a spool type's: it needs the type's cost per kg too. */
  filament: boolean
  /** The spool type the line names, whose cost and label weight are read. */
  typeId: string | null
  /** The label weight of a proposed type, in grams. */
  labelG: number | null
  /** The newest price of the line's offer, per pack. */
  offerPrice: string | null
}

/** A type's current cost per kg and label weight, as read. */
export interface TypeFacts {
  cost: string | null
  labelG: number
}

/**
 * #9301 — the saved lines whose `line_total` is 0 and that name or propose an item: the confirm
 * needs their values (Go's `store/zero_cost.go` `zeroCostValues`). A 409 that names more lines
 * than the page found adds them, and its `type_cost_positions` marks the spool types' lines.
 */
export function zeroLines(lines: InvoiceLine[], items: LineItem[], offers: Offer[], asked: ZeroCostAsked | null): ZeroLine[] {
  const out: ZeroLine[] = []
  for (const line of lines) {
    const named = asked?.positions.includes(line.position) ?? false
    const free = cmpDecimals(line.line_total, '0') === 0 && (line.item_id !== null || line.proposed_item !== null)
    if (!free && !named) continue
    const item = line.item_id ? items.find((one) => one.id === line.item_id) : undefined
    const spoolType: { label_weight_g?: unknown } | null = line.proposed_item?.spool_type ?? null
    const filament = item?.tracking === 'filament' || spoolType !== null || (asked?.typeCost.includes(line.position) ?? false)
    const offer = offers.find((one) => one.id === line.offer_id) ?? offers.find((one) => line.item_id !== null && one.item_id === line.item_id && one.latest_price)
    const label = typeof spoolType?.label_weight_g === 'number' ? spoolType.label_weight_g : 1000
    out.push({
      position: line.position,
      description: line.description,
      filament,
      typeId: filament && line.item_id ? line.item_id : null,
      labelG: spoolType ? label : null,
      offerPrice: offer?.latest_price?.price ?? null,
    })
  }
  return out
}

/** The offer value field as shown: the person's text, else the offer's newest price. */
export const offerShown = (line: ZeroLine, text: ZeroCostText | undefined) => text?.offer ?? line.offerPrice ?? ''

/**
 * The type cost field as shown: the person's text, else the type's current cost, else the
 * offer value over the label kilograms once an offer value is typed.
 */
export function perKgShown(line: ZeroLine, text: ZeroCostText | undefined, facts: TypeFacts | undefined): string {
  if (text?.perKg !== undefined) return text.perKg
  if (facts?.cost) return roundDecimal(facts.cost, 4)
  const offer = parseDecimal(offerShown(line, text))
  const label = facts?.labelG ?? line.labelG
  if (!offer || !label || cmpDecimals(offer, '0') <= 0) return ''
  return roundDecimal(divDecimal(mulDecimal(offer, 1000), String(label), 4), 4)
}

/** A decimal above 0 with at most `places` decimals, or `null`. */
function positive(text: string, places: number): string | null {
  const value = parseDecimal(text)
  if (!value || cmpDecimals(value, '0') <= 0) return null
  return (value.split('.')[1] ?? '').length <= places ? value : null
}

/** The body's `zero_cost` entries, or `null` while a field is missing or out of bounds. */
export function zeroCostBody(lines: ZeroLine[], texts: Record<number, ZeroCostText>, facts: Record<string, TypeFacts>, exponent: number): ZeroCostValue[] | null {
  const out: ZeroCostValue[] = []
  for (const line of lines) {
    const offer = positive(offerShown(line, texts[line.position]), exponent)
    if (!offer) return null
    const value: ZeroCostValue = { position: line.position, offer_value_minor: Number(toScaled(offer, exponent)) }
    if (line.filament) {
      const perKg = positive(perKgShown(line, texts[line.position], line.typeId ? facts[line.typeId] : undefined), 4)
      if (!perKg) return null
      value.type_cost_per_kg = perKg
    }
    out.push(value)
  }
  return out
}

/** Reads the current cost and label weight of each named spool type the lines show. */
export function useTypeFacts(lines: ZeroLine[]): Record<string, TypeFacts> {
  const [facts, setFacts] = useState<Record<string, TypeFacts>>({})
  const ids = [...new Set(lines.map((line) => line.typeId).filter((id): id is string => id !== null))].sort().join(',')
  useEffect(() => {
    if (!ids) return
    let live = true
    for (const id of ids.split(',')) {
      getType(id).then(
        (type) => live && setFacts((was) => ({ ...was, [id]: { cost: type.cost_per_kg, labelG: type.label_weight_g } })),
        () => undefined,
      )
    }
    return () => {
      live = false
    }
  }, [ids])
  return facts
}
