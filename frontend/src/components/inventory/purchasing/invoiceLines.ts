import type { Spool } from '../../../api/filament'
import type { InvoiceLine, InvoiceLineIn, LineKind, ProposedItem } from '../../../api/purchasing'
import { cmpDecimals, mulDecimals, parseDecimal, subDecimals } from '../../../lib/decimal'
import type { Item } from '../../../pages/inventory/api'

/** A PDF or a photo, by the type the browser reports; the server's sniff is the truth. */
export const acceptableInvoiceFile = (file: File) => file.type === 'application/pdf' || file.type.startsWith('image/')

/** What a line shows of its item: an item of any kind, a spool type's included (its id is its item's). */
export type LineItem = Pick<Item, 'id' | 'name' | 'kind_id' | 'tracking' | 'uom' | 'archived_at' | 'manufacturer'>

/**
 * #9006 K3 — one line of a draft in the one line model (ruling 6), as the person is typing it:
 * every field is the text of its input. No field is for filament only.
 */
export interface LineDraft {
  /** Stable while the line is on screen; the server makes new line ids at every save. */
  key: string
  description: string
  sku: string
  colourCode: string
  /** Packs billed. */
  quantity: string
  unitPrice: string
  /** Empty on every line means the receipt's tax is spread over them. */
  lineTax: string
  kind: LineKind
  /** `''` for none. */
  itemId: string
  /** `''` for none: the confirm finds the supplier's offer by SKU, or makes one. */
  offerId: string
  /** Units in a pack; `''` takes the offer's, else 1. */
  packSize: string
  /** Units that came; `''` for as billed (ruling 4). 0 only beside units owed. */
  receivedUnits: string
  /** Units billed that are still to come, a back-order (#8778); `''` for none. A line that owes units gives its units received. */
  owedUnits: string
  /** An item the line proposes, made at confirm (ruling 9); kept as it came. */
  proposedItem: ProposedItem | null
  /** The lots, units or spools the line takes instead of new stock. */
  adoptIds: string[]
}

export type LineField = 'description' | 'quantity' | 'unitPrice' | 'lineTax' | 'packSize' | 'receivedUnits' | 'owedUnits'
export type LineErrors = Record<string, Partial<Record<LineField, string>>>

let counter = 0
const nextKey = () => `line-${++counter}`

export function draftOfLine(line: InvoiceLine): LineDraft {
  return {
    key: nextKey(),
    description: line.description,
    sku: line.sku ?? '',
    colourCode: line.colour_code ?? '',
    quantity: String(line.quantity),
    unitPrice: line.unit_price,
    lineTax: line.tax_basis === 'line' ? line.line_tax : '',
    kind: line.kind,
    itemId: line.item_id ?? '',
    offerId: line.offer_id ?? '',
    packSize: line.pack_size,
    receivedUnits: line.received_units ?? '',
    owedUnits: cmpDecimals(line.owed_units, '0') > 0 ? line.owed_units : '',
    proposedItem: (line.proposed_item as ProposedItem | null) ?? null,
    adoptIds: line.adopt_ids,
  }
}

export const blankLine = (): LineDraft => ({
  key: nextKey(),
  description: '',
  sku: '',
  colourCode: '',
  quantity: '1',
  unitPrice: '',
  lineTax: '',
  kind: 'stock',
  itemId: '',
  offerId: '',
  packSize: '',
  receivedUnits: '',
  owedUnits: '',
  proposedItem: null,
  adoptIds: [],
})

/**
 * A line knows what it is when it names an item or proposes one; an expense line may name none
 * (it writes its consumer rows from its links), and a personal line names none (#9290).
 */
export const hasItem = (row: LineDraft) => row.itemId !== '' || row.proposedItem != null || row.kind === 'expense' || row.kind === 'personal'

const quantityOf = (row: LineDraft): number | null => (/^\d+$/.test(row.quantity.trim()) && Number(row.quantity) >= 1 && Number(row.quantity) <= 1_000 ? Number(row.quantity) : null)

/** A count above 0 (a pack size, units received), or `null`. */
function countOf(value: string): string | null {
  const parsed = parseDecimal(value)
  return parsed !== null && cmpDecimals(parsed, '0') > 0 ? parsed : null
}

/** The units billed: packs times the pack size (the line's, else the offer's, else 1); `null` while either is not a number. */
export function billedOf(row: LineDraft, offerPack?: string): string | null {
  const quantity = quantityOf(row)
  const pack = row.packSize.trim() === '' ? (offerPack ?? '1') : countOf(row.packSize)
  return quantity === null || pack === null ? null : mulDecimals(String(quantity), pack)
}

/** Whether a line of this kind receives nothing: an expense line, or a personal one (#9290). */
export const receivesNothing = (kind: LineKind) => kind === 'expense' || kind === 'personal'

/** The units a line owes (#8778): its "Units owed" when above 0, else `null` (none, an expense or personal line, or not a number). */
export function owedOf(row: LineDraft): string | null {
  return receivesNothing(row.kind) || row.owedUnits.trim() === '' ? null : countOf(row.owedUnits)
}

/** The typed units received: a count above 0, or 0 beside units owed (Go's `checkReceived`); `null` when empty or not such a count. */
function typedReceived(row: LineDraft): string | null {
  const parsed = row.receivedUnits.trim() === '' ? null : parseDecimal(row.receivedUnits)
  if (parsed === null) return null
  const sign = cmpDecimals(parsed, '0')
  return sign > 0 || (sign === 0 && owedOf(row) !== null) ? parsed : null
}

/** The units a line receives: its "Units received" when that is a count, else the units billed.
 * A line adopts at most this many rows (the server's bound, ruling 4). */
export function receivedOf(row: LineDraft, offerPack?: string): string | null {
  return typedReceived(row) ?? billedOf(row, offerPack)
}

/**
 * What came above the units billed (`{ free }`), or what neither came nor is owed (`{ short }`:
 * billed less received less owed, as Go's `short_units`); `null` for neither or not yet a number.
 */
export function receivedGap(row: LineDraft, offerPack?: string): { free: string } | { short: string } | null {
  const billed = billedOf(row, offerPack)
  const received = typedReceived(row)
  if (billed === null || received === null) return null
  if (cmpDecimals(received, billed) > 0) return { free: subDecimals(received, billed) }
  const short = subDecimals(subDecimals(billed, received), owedOf(row) ?? '0')
  return cmpDecimals(short, '0') > 0 ? { short } : null
}

/** What is wrong with each typed line, by line key; a line with nothing wrong has no entry. */
export function lineErrors(rows: LineDraft[]): LineErrors {
  const errors: LineErrors = {}
  const some = rows.some((row) => row.lineTax.trim() !== '')
  for (const row of rows) {
    const found: LineErrors[string] = {}
    if (!row.description.trim()) found.description = 'Describe the line.'
    if (quantityOf(row) === null) found.quantity = 'Enter a whole number of packs from 1 to 1000.'
    if (parseDecimal(row.unitPrice) === null) found.unitPrice = 'Enter a price such as 12.50.'
    if (row.lineTax.trim() !== '' && parseDecimal(row.lineTax) === null) found.lineTax = 'Enter a tax such as 1.40, or leave it empty.'
    else if (some && row.lineTax.trim() === '') found.lineTax = 'Give every line a tax, or none.'
    if (row.packSize.trim() !== '' && countOf(row.packSize) === null) found.packSize = 'Enter the units in a pack, such as 50, or leave it empty.'
    if (!receivesNothing(row.kind) && row.owedUnits.trim() !== '' && owedOf(row) === null) found.owedUnits = 'Enter the units still to come, a count above 0 such as 2, or leave it empty.'
    if (owedOf(row) !== null && row.receivedUnits.trim() === '') found.receivedUnits = 'Enter the units that came, 0 for none: this line has units still to come.'
    else if (row.receivedUnits.trim() !== '' && typedReceived(row) === null) found.receivedUnits = 'Enter the units that came, or leave it empty for as billed.'
    if (Object.keys(found).length) errors[row.key] = found
  }
  return errors
}

/** The body of `putInvoiceLines`; call it only for lines `lineErrors` passes. */
export function bodyOfLines(rows: LineDraft[]): InvoiceLineIn[] {
  return rows.map((row) => ({
    description: row.description.trim(),
    sku: row.sku.trim() || null,
    colour_code: row.colourCode.trim() || null,
    quantity: quantityOf(row)!,
    unit_price: parseDecimal(row.unitPrice)!,
    line_tax: row.lineTax.trim() === '' ? null : parseDecimal(row.lineTax),
    kind: row.kind,
    item_id: row.kind === 'personal' ? null : row.itemId || null,
    offer_id: row.kind === 'personal' ? null : row.offerId || null,
    pack_size: row.packSize.trim() === '' ? null : countOf(row.packSize),
    received_units: typedReceived(row),
    owed_units: owedOf(row),
    proposed_item: row.itemId || row.kind === 'personal' ? null : row.proposedItem,
    adopt_ids: receivesNothing(row.kind) ? [] : row.adoptIds,
  }))
}

/** What a confirm will do, for its dialog: lines that receive stock, rows adopted, new items, one price point per line with an item. A personal line does none of these. */
export function confirmCounts(rows: LineDraft[]): { stock: number; adopted: number; proposed: number; prices: number } {
  let stock = 0
  let adopted = 0
  let proposed = 0
  let prices = 0
  for (const row of rows) {
    if (row.kind === 'personal') continue
    const named = row.itemId !== '' || row.proposedItem != null
    if (named) prices += 1
    if (!row.itemId && row.proposedItem) proposed += 1
    if (row.kind !== 'expense' && named) {
      stock += 1
      adopted += row.adoptIds.length
    }
  }
  return { stock, adopted, proposed, prices }
}

/**
 * The spools on no invoice line that a filament line of `typeId` may adopt: of that type, or
 * with none. Those with no cost come first; a costed one's cost is replaced at confirm (#6700).
 * An archived (used-up) spool is one too: it was still bought, and the confirm leaves it
 * archived (#6707).
 */
export function fillable(spools: Spool[], typeId: string, taken: ReadonlySet<string>): Spool[] {
  const open = spools.filter((spool) => !spool.invoice_line_id && !taken.has(spool.id) && (spool.type_id === null || (typeId !== '' && spool.type_id === typeId)))
  return [...open.filter((spool) => spool.cost_per_kg === null), ...open.filter((spool) => spool.cost_per_kg !== null)]
}

/** The invoice's tax basis from its lines': one shared basis, or "per line"; `null` when no tax. */
export function taxBasisOf(lines: Pick<InvoiceLine, 'tax_basis'>[]): string | null {
  const bases = [...new Set(lines.map((line) => line.tax_basis))]
  if (bases.length !== 1 || bases[0] === 'none') return bases.length > 1 ? 'mixed' : null
  return bases[0] === 'line' ? 'per line' : bases[0]!
}

/** A count as a person reads it: `"100"`, `"0.5"`, never `"100.000000"`. */
export const countText = (value: string) => (value.includes('.') ? value.replace(/\.?0+$/, '') : value)
