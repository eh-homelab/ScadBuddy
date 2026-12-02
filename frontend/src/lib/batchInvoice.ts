import type { InvoiceLineIn } from '../api/purchasing'
import { divDecimal, fromScaled, mulDecimal, toScaled } from './decimal'

/**
 * #9484 — the invoice lines a scan batch adds: one stock line per spool type, which adopts
 * that type's spools and names the type's item. Money is decimal strings at 4 places.
 */
export type NewLine = {
  typeId: string
  itemId: string
  description: string
  quantity: number
  adoptIds: string[]
  /** What the person typed, or what a split gave; '' until one of them sets it. */
  unitPrice: string
  /** A split's exact share of the amount, sent as the line's subtotal so the shares sum to it; null when typed. */
  lineSubtotal: string | null
  lineTax: string | null
}

const PLACES = 4

/** One line per spool type, in the order the types first appear; quantity is the type's spools. */
export function linesFor(spools: { id: string; typeId: string; typeName: string }[], itemOfType: Map<string, string>): NewLine[] {
  const lines = new Map<string, NewLine>()
  for (const spool of spools) {
    const line = lines.get(spool.typeId)
    if (line) {
      line.quantity += 1
      line.adoptIds.push(spool.id)
    } else {
      lines.set(spool.typeId, {
        typeId: spool.typeId,
        itemId: itemOfType.get(spool.typeId) ?? spool.typeId,
        description: spool.typeName,
        quantity: 1,
        adoptIds: [spool.id],
        unitPrice: '',
        lineSubtotal: null,
        lineTax: null,
      })
    }
  }
  return [...lines.values()]
}

/** `total` shared over `weights`: each share rounded half up to 4 places, the last share the remainder. */
function shares(total: string, weights: number[]): string[] {
  const all = weights.reduce((a, b) => a + b, 0)
  const exact = toScaled(divDecimal(total, '1', PLACES), PLACES)
  let given = 0n
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return fromScaled(exact - given, PLACES)
    const share = toScaled(divDecimal(mulDecimal(total, weight), String(all), PLACES), PLACES)
    given += share
    return fromScaled(share, PLACES)
  })
}

/**
 * Share one invoice line's `amount` (and its `tax`, when the lines carry a tax each) over
 * `lines` by spool count. Each line's subtotal is its share; its unit price is the share
 * over its quantity, for the person to read and change.
 */
export function splitLine(amount: string, tax: string | null, lines: NewLine[]): NewLine[] {
  const weights = lines.map((line) => line.quantity)
  const amounts = shares(amount, weights)
  const taxes = tax === null ? null : shares(tax, weights)
  return lines.map((line, index) => ({
    ...line,
    lineSubtotal: amounts[index]!,
    unitPrice: divDecimal(amounts[index]!, String(line.quantity), PLACES),
    lineTax: taxes ? taxes[index]! : null,
  }))
}

/** The line as `PUT /inventory/invoices/{id}/lines` takes it: stock that adopts its spools. */
export function lineBody(line: NewLine): InvoiceLineIn {
  return {
    description: line.description,
    quantity: line.quantity,
    unit_price: line.unitPrice,
    line_subtotal: line.lineSubtotal,
    line_tax: line.lineTax,
    kind: 'stock',
    item_id: line.itemId,
    adopt_ids: line.adoptIds,
  }
}
