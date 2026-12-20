import { z } from 'zod'
import { ok } from './call.js'
import { linkingTools } from './filamentLinks.js'
import { defineTool, json, type Tool } from './registry.js'

// Filament purchasing (#6266, epic #6260). Since #9006 (K3) the purchasing tools are generic
// (purchasing.ts); Bambu Studio's colour table stays a filament tool.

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

/** #6869: the colour table's answer carries no entity, so it gets only the paths note. */
export const filamentPurchasingTools: Tool[] = linkingTools(tools, {})
