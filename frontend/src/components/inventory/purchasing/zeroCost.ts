import { useEffect, useState } from 'react'
import { getType } from '../../../api/filament'
import type { InvoiceLine, ZeroCostValue } from '../../../api/purchasing'
import { cmpDecimals, divDecimal, mulDecimal, mulDecimals, parseDecimal, roundDecimal, toScaled } from '../../../lib/decimal'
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
  /** How many units (spools) one pack of the line's offer holds. */
  packSize: string
  /** The newest price of the line's offer, per pack, rounded to the currency's minor unit. */
  offerPrice: string | null
}

/** Why a $0 line's field cannot be sent yet, by field; no key for a field that is fine. */
export interface ZeroCostHint {
  offer?: string
  perKg?: string
}

/** A type's current cost per kg and label weight, as read. */
export interface TypeFacts {
  cost: string | null
  labelG: number
}

/**
 * #9301 — the saved lines whose `line_total` is 0 and that name or propose an item: the confirm
 * needs their values (Go's `store/zero_cost.go` `zeroCostValues`). A 409 adds a line it names
 * while the saved line still costs 0, and its `type_cost_positions` marks the spool types'
 * lines. The offer's newest price is rounded to the currency's `exponent`.
 */
export function zeroLines(lines: ZeroSource[], items: LineItem[], offers: Offer[], asked: ZeroCostAsked | null, exponent: number): ZeroLine[] {
  const out: ZeroLine[] = []
  for (const line of lines) {
    const zero = cmpDecimals(line.line_total, '0') === 0
    const named = zero && (asked?.positions.includes(line.position) ?? false)
    const free = zero && (line.item_id !== null || line.proposed_item !== null)
    if (!free && !named) continue
    out.push(zeroLine(line, items, offers, named && (asked?.typeCost.includes(line.position) ?? false), exponent))
  }
  return out
}

/**
 * The lines a 409 `zero_cost_line_needs_value` to an amend names, from the lines the amend sent
 * (the confirmed ones, then the new ones by position): Go asks only for the $0 lines the amend
 * adds or changes.
 */
export function askedLines(lines: ZeroSource[], items: LineItem[], offers: Offer[], asked: ZeroCostAsked, exponent: number): ZeroLine[] {
  return lines.filter((line) => asked.positions.includes(line.position)).map((line) => zeroLine(line, items, offers, asked.typeCost.includes(line.position), exponent))
}

/** What a $0 line's fields need from an invoice line. */
export type ZeroSource = Pick<InvoiceLine, 'position' | 'description' | 'line_total' | 'item_id' | 'proposed_item' | 'offer_id' | 'pack_size'>

function zeroLine(line: ZeroSource, items: LineItem[], offers: Offer[], typeCost: boolean, exponent: number): ZeroLine {
  const item = line.item_id ? items.find((one) => one.id === line.item_id) : undefined
  const spoolType: { label_weight_g?: unknown } | null = line.proposed_item?.spool_type ?? null
  const filament = item?.tracking === 'filament' || spoolType !== null || typeCost
  const offer = offers.find((one) => one.id === line.offer_id) ?? offers.find((one) => line.item_id !== null && one.item_id === line.item_id && one.latest_price)
  const label = typeof spoolType?.label_weight_g === 'number' ? spoolType.label_weight_g : 1000
  return {
    position: line.position,
    description: line.description,
    filament,
    typeId: filament && line.item_id ? line.item_id : null,
    labelG: spoolType ? label : null,
    packSize: offer?.pack_size ?? line.pack_size,
    offerPrice: offer?.latest_price ? roundDecimal(offer.latest_price.price, exponent) : null,
  }
}

/** The offer value field as shown: the person's text, else the offer's newest price. */
export const offerShown = (line: ZeroLine, text: ZeroCostText | undefined) => text?.offer ?? line.offerPrice ?? ''

/**
 * The type cost field as shown: the person's text, else the type's current cost, else the
 * offer value over the pack's label kilograms (pack size × label weight, as a price point's
 * `price_per_kg`) once an offer value is typed.
 */
export function perKgShown(line: ZeroLine, text: ZeroCostText | undefined, facts: TypeFacts | undefined): string {
  if (text?.perKg !== undefined) return text.perKg
  if (facts?.cost) return roundDecimal(facts.cost, 4)
  const offer = parseDecimal(offerShown(line, text))
  const label = facts?.labelG ?? line.labelG
  if (!offer || !label || cmpDecimals(offer, '0') <= 0 || cmpDecimals(line.packSize, '0') <= 0) return ''
  return roundDecimal(divDecimal(mulDecimal(offer, 1000), mulDecimals(line.packSize, String(label)), 4), 4)
}

/** A decimal above 0 with at most `places` decimals, or `null`. */
function positive(text: string, places: number): string | null {
  const value = parseDecimal(text)
  if (!value || cmpDecimals(value, '0') <= 0) return null
  return (value.split('.')[1] ?? '').length <= places ? value : null
}

/** What a decimal field needs, in words. */
const needs = (what: string, places: number) => (places === 0 ? `${what} above 0, in whole units.` : `${what} above 0, with at most ${places} decimal${places === 1 ? '' : 's'}.`)

/** Each line's fields that cannot be sent yet, and why, by position; empty when every value fits. */
export function zeroCostHints(lines: ZeroLine[], texts: Record<number, ZeroCostText>, facts: Record<string, TypeFacts>, exponent: number): Record<number, ZeroCostHint> {
  const out: Record<number, ZeroCostHint> = {}
  for (const line of lines) {
    const hint: ZeroCostHint = {}
    if (!positive(offerShown(line, texts[line.position]), exponent)) hint.offer = needs('A worth', exponent)
    if (line.filament && !positive(perKgShown(line, texts[line.position], line.typeId ? facts[line.typeId] : undefined), 4)) hint.perKg = needs('A price', 4)
    if (hint.offer || hint.perKg) out[line.position] = hint
  }
  return out
}

/** The body's `zero_cost` entries, or `null` while a field is missing or out of bounds (`zeroCostHints`). */
export function zeroCostBody(lines: ZeroLine[], texts: Record<number, ZeroCostText>, facts: Record<string, TypeFacts>, exponent: number): ZeroCostValue[] | null {
  if (Object.keys(zeroCostHints(lines, texts, facts, exponent)).length > 0) return null
  return lines.map((line) => {
    const value: ZeroCostValue = { position: line.position, offer_value_minor: Number(toScaled(parseDecimal(offerShown(line, texts[line.position]))!, exponent)) }
    if (line.filament) value.type_cost_per_kg = parseDecimal(perKgShown(line, texts[line.position], line.typeId ? facts[line.typeId] : undefined))!
    return value
  })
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
