import type { Resolved } from '../api/filament'
import { filamentLinks } from './filamentLinks'
import { inventoryPaths } from './inventoryLinks'

const NOUN: Record<Resolved['kind'], string> = {
  location: 'Place',
  spool: 'Spool',
  item_kind: 'Kind',
  spool_type: 'Type',
  item: 'Item',
  unit: 'Unit',
}

/** "Place L-4", "Spool S-142", "Type T-4", "Item I-9", "Kind K-3" or "Unit U-2": how the scan page names a thing a code resolved to (#7273, #6955, #8419). */
export const codeLabel = (resolved: Resolved) => `${NOUN[resolved.kind]} ${resolved.code}`

/** The thing's own page. A spool type opens its type page, an item its inventory page and a unit its unit page (#8419). An item kind opens the inventory list of its items (#6949). */
export function codeTarget(resolved: Resolved): string {
  if (resolved.kind === 'location') return filamentLinks.location(resolved.id)
  if (resolved.kind === 'item_kind') return inventoryPaths.kind(resolved.id)
  if (resolved.kind === 'spool_type') return filamentLinks.type(resolved.id)
  if (resolved.kind === 'item') return inventoryPaths.item(resolved.id)
  if (resolved.kind === 'unit') return inventoryPaths.unit(resolved.id)
  return filamentLinks.spool(resolved.id)
}
