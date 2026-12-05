import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #8774: an invoice's proposal. Go serves it (`tools/go/core/internal/invoiceproposal`, area
// `invoice-proposals`), so `pnpm gen:api`, which exports Python's OpenAPI only, has no types for
// it. These types are written by hand from `proposal.go` (`Answer`, `Header`, `Line`,
// `LineInput`), `colours.go` (`Colour`) and `wire/invoices.go` (`ProposedItem`).

/** A Bambu colour code's entry: the table's, with `fila_type` and `fila_id`, or one the body gave, with neither. */
export interface ProposalColour {
  name: string
  /** `#RRGGBBAA`, one per colour of the spool. */
  rgba: string[]
  fila_type: string | null
  fila_id: string | null
}

/** The invoice's own facts. `shipping_tax` is the tax on shipping, which no line prints (Ruling T4-1). */
export interface ProposalHeader {
  number: string
  invoice_date: string
  currency: string
  subtotal: string
  shipping: string
  shipping_tax: string
  tax: string
  total: string
}

/** An item a line proposes (`wire.ProposedItem`): a filament line's spool type is `spool_type`. */
export interface ProposalItem {
  kind: string
  name?: string
  manufacturer?: string
  properties?: Record<string, unknown>
  spool_type?: Record<string, unknown>
}

/** A line as `PUT …/invoices/{invoice_id}/lines` takes it. */
export interface ProposalLineInput {
  description: string
  sku: string
  quantity: number
  unit_price: string
  line_subtotal: string
  line_tax: string
  colour_code: string | null
  kind: string
  pack_size: string
  proposed_item: ProposalItem | null
}

/** One parsed line: what the invoice prints, what core read of it, and the line to write. */
export interface ProposalLine {
  position: number
  sku: string
  description: string
  quantity: number
  list_price: string
  discount: string
  line_subtotal: string
  line_tax: string
  gift: boolean
  filament: boolean
  variant_id: string | null
  refill: boolean
  colour_code: string | null
  colour: ProposalColour | null
  line: ProposalLineInput
}

/** The proposal: `read` with its parser, supplier, header and lines, or `unread` with its reason and detail. */
export interface InvoiceProposal {
  outcome: 'read' | 'unread'
  reason: string | null
  detail: string | null
  parser: string | null
  supplier_name: string | null
  header: ProposalHeader | null
  lines: ProposalLine[]
}

/** The body: a colour by code, used in place of the table's entry for that code. */
export interface InvoiceProposalAsk {
  colours?: Record<string, { name: string; rgba: string[] }>
}

type Problem = { code?: string; detail?: string; title?: string }

export interface InvoiceProposalPaths {
  '/api/v1/inventory/invoices/{invoice_id}/proposal': {
    post: {
      parameters: { query?: never; header?: never; path: { invoice_id: string }; cookie?: never }
      requestBody: { content: { 'application/json': InvoiceProposalAsk } }
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': InvoiceProposal } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for this route: the same client, as `unknownTrayClient` is. */
export const invoiceProposalClient = (backend: BackendClient): Client<InvoiceProposalPaths> =>
  backend as unknown as Client<InvoiceProposalPaths>
