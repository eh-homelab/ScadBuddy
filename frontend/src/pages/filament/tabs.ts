import { filamentLinks } from '../../lib/filamentLinks'
import { inventoryPaths } from '../../lib/inventoryLinks'

/**
 * #6262 — the Filament section's tabs, in spec §10's order, with Presets (#7204) after Types
 * (`docs/superpowers/specs/2026-11-14-filament-management-design.md`). The section shows
 * only the available ones. Suppliers, Invoices and Shopping list are #6266's, and link out to
 * the purchasing pages for every item at `/inventory/*` (#9006 K3); Metrics is #6269's.
 */
export type TabId =
  | 'spools'
  | 'types'
  | 'presets'
  | 'tags'
  | 'suppliers'
  | 'invoices'
  | 'locations'
  | 'catalog'
  | 'metrics'
  | 'shopping-list'
  | 'ledger'

export interface FilamentTab {
  id: TabId
  title: string
  path: string
  available: boolean
}

const tab = (id: TabId, title: string, available: boolean, path = `/filament/${id}`): FilamentTab => ({ id, title, path, available })

export const FILAMENT_TABS: readonly FilamentTab[] = [
  tab('spools', 'Spools', true),
  tab('types', 'Types', true),
  tab('presets', 'Presets', true),
  tab('tags', 'Tags', true),
  tab('suppliers', 'Suppliers', true, inventoryPaths.suppliers),
  tab('invoices', 'Invoices', true, inventoryPaths.invoices),
  tab('locations', 'Locations', true),
  tab('catalog', 'Catalog', true),
  tab('metrics', 'Metrics', true),
  tab('shopping-list', 'Shopping list', true, inventoryPaths.shoppingList),
  tab('ledger', 'Ledger', true),
]

/** A tab whose page is in the Filament section; the others link out. */
export const inFilament = (one: FilamentTab) => one.path.startsWith('/filament/')

/** Where `/filament` opens. */
export const FILAMENT_HOME = filamentLinks.spools
