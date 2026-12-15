import { z } from 'zod'
import { ok } from './call.js'
import { linkingTools } from './filamentLinks.js'
import { aliasOf } from './purchasing.js'
import { defineTool, json, type Tool } from './registry.js'

// Filament purchasing (#6266, epic #6260). Since #9006 (K3) the purchasing tools are generic
// (purchasing.ts); the filament names here are their aliases for one release (R-K3-8), which
// #9011 removes. Bambu Studio's colour table stays a filament tool.

const SOURCE = "ScadBuddy's filament purchasing records"

const tools: Tool[] = [
  defineTool({
    name: 'filament_bambu_colour',
    label: 'Look up a Bambu colour code',
    description:
      "Bambu Studio's colour table, by the `code` digits of a Bambu spool's SKU (the five digits after the " +
      'material, e.g. `10100`). Returns its `name`, `rgba` (`#RRGGBBAA`, one per colour; a translucent colour ' +
      'keeps its alpha, e.g. `80`), `fila_type` and `fila_id`. 404 means the table does not have the code: ' +
      'say so, and ask the user for the colour. 503 means this install has no table. Reads only.',
    input: z.object({ code: z.string().min(1).describe('The colour code: the digits of a Bambu SKU') }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/filament/bambu-colour-codes'],
    handler: async ({ code }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/filament/bambu-colour-codes', { params: { query: { code } } }),
          `look up Bambu colour code ${code}`,
        ),
      ),
  }),

];

/**
 * Each old filament purchasing name and the generic tool it stands for. A new name for
 * `invoice_confirm` also goes in `backend/scadbuddy/api/flows.py` `BUILTIN_GRANT_TOOLS`, which
 * refuses a grant of it for any version but the built-in invoice import's: a run's grant at a
 * start, an approval or an inherit from its parent run, and a trigger's standing grant (#9866).
 */
const ALIASES: Record<string, string> = {
  filament_supplier_list: 'supplier_list',
  filament_supplier_upsert: 'supplier_upsert',
  filament_supplier_stats: 'supplier_stats',
  filament_product_list: 'offer_list',
  filament_product_upsert: 'offer_upsert',
  filament_price_list: 'price_list',
  filament_price_add: 'price_add',
  filament_price_delete: 'price_delete',
  filament_price_sheet: 'price_sheet',
  filament_invoice_list: 'invoice_list',
  filament_invoice_get: 'invoice_get',
  filament_invoice_candidates: 'invoice_candidates',
  filament_invoice_upsert: 'invoice_upsert',
  filament_invoice_confirm: 'invoice_confirm',
  filament_invoice_delete: 'invoice_delete',
  filament_shopping_list: 'shopping_list',
  filament_shopping_add: 'shopping_add',
  filament_shopping_update: 'shopping_update',
  filament_shopping_remove: 'shopping_remove',
}

/** #6869: the colour table's answer carries no entity, so it gets only the paths note. */
export const filamentPurchasingTools: Tool[] = [
  ...linkingTools(tools, {}),
  ...Object.entries(ALIASES).map(([name, target]) => aliasOf(target, name)),
]
