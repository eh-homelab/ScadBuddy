/**
 * #6869 — every filament entity's page, from one place, so a route change moves every link
 * (plan `docs/superpowers/plans/2026-11-15-filament-ui.md`, R-6869-2). The paths are
 * relative router paths: a link stays on the host the user is on (R-6869-3). An entity with
 * no page of its own links to the list that shows it: a catalog entry to its catalog, an
 * invoice line and a supplier product
 * to their row on the page that holds them (an anchor `useHashTarget` scrolls to). A shopping
 * item is a row of the one shopping list, and a printer's page is Settings › Printers' list.
 * `test-fixtures/filament/ui-paths.json` pins these; the agent's copy
 * (`agent/src/tools/filamentLinks.ts`) is tested against the same vectors.
 */
import type { CatalogKind } from '../api/filament'
import { inventoryAnchors, inventoryPaths } from './inventoryLinks'

const BASE = '/filament'
const at = (list: string, id: string | number) => `${list}/${encodeURIComponent(String(id))}`
const query = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params).toString()}`

const spools = `${BASE}/spools`
const types = `${BASE}/types`
const presets = `${BASE}/presets`
const catalog = `${BASE}/catalog`

/** The anchor ids the pages give an invoice line and a supplier product (`inventoryAnchors`). */
export const anchors = {
  invoiceLine: inventoryAnchors.invoiceLine,
  supplierProduct: inventoryAnchors.supplierOffer,
}

export const filamentLinks = {
  spools,
  newSpool: `${spools}/new`,
  /** #7273 — the hand-held Scan mode: the phone page that reads and writes tags through Web NFC. Top-level, as it opens any thing a tag names. */
  scan: '/scan',
  /** #7168 — the swap wizard: name a spool, then its new place, and the page moves it. */
  swap: `${BASE}/swap`,
  /** #7150 — a new spool filled from an existing one. */
  copySpool: (id: string) => query(`${spools}/new`, { copy: id }),
  /** #7684 — a respooled spool continued as a new one, with its final filament as the new spool's grams. */
  continueSpool: (id: string, grams: number) => query(`${spools}/new`, { copy: id, continue: '1', grams: String(grams) }),
  spool: (id: string) => at(spools, id),
  types,
  newType: `${types}/new`,
  type: (id: string) => at(types, id),
  /** #7204 — the Presets tab, and a preset's page (its id is a number). */
  presets,
  preset: (id: number | string) => at(presets, id),
  /** #9006 K3 — the purchasing pages are Inventory's for every item (R-K3-6). */
  suppliers: inventoryPaths.suppliers,
  supplier: inventoryPaths.supplier,
  /** A supplier's offer or price sheet row: both live on the supplier's page. */
  supplierProduct: inventoryPaths.supplierOffer,
  invoices: inventoryPaths.invoices,
  supplierInvoices: inventoryPaths.supplierInvoices,
  invoice: inventoryPaths.invoice,
  invoiceLine: inventoryPaths.invoiceLine,
  locations: `${BASE}/locations`,
  /** #6955 — a place's own page, the target of `/x/L-<n>`. */
  location: (id: string) => at(`${BASE}/locations`, id),
  /** The spools in a place (the Spools tab's `place` filter, by id, so two places of one name stay apart). */
  locationSpools: (id: string) => query(spools, { place: id }),
  /** #6955 — the labels page for one printer's places. */
  printerLabels: (printerId: string) => `${BASE}/labels?printers=${encodeURIComponent(printerId)}`,
  /** #6955 — the labels page for one place. */
  locationLabel: (id: string) => `${BASE}/labels?locations=${encodeURIComponent(id)}`,
  /** #9828 — the labels page for the places picked on the Locations tab. */
  locationLabels: (ids: readonly string[]) => `${BASE}/labels?locations=${ids.map(encodeURIComponent).join(',')}`,
  /** #7169 — the labels page for one spool type. */
  typeLabel: (id: string) => `${BASE}/labels?types=${encodeURIComponent(id)}`,
  /** #7169 — the labels page for one inventory item. */
  itemLabel: (id: string) => `${BASE}/labels?items=${encodeURIComponent(id)}`,
  /** #8419 — the labels page for one inventory unit. */
  unitLabel: (id: string) => `${BASE}/labels?units=${encodeURIComponent(id)}`,
  /** #7169 — the labels page for one item kind. */
  kindLabel: (id: string) => `${BASE}/labels?kinds=${encodeURIComponent(id)}`,
  /** A catalog entry's list (the Catalog tab opens on materials). */
  catalog: (kind: CatalogKind) => (kind === 'materials' ? catalog : query(catalog, { kind })),
  shoppingList: inventoryPaths.shoppingList,
  labels: (ids: readonly string[]) => `${BASE}/labels?ids=${ids.map(encodeURIComponent).join(',')}`,
  /** Settings › Printers' list of printers, where a printer is added and linked. */
  printers: '/settings/printers/printers#printers',
} as const
