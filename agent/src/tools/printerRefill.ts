import { z } from 'zod'
import { printerRefillClient } from '../api/printerRefill.js'
import { ok } from './call.js'
import { defineTool, json, ToolError } from './registry.js'

// #9452: a printer's AMS auto-refill groups, read from ScadBuddy's stored LAN report. Go core
// serves the route (`tools/go/core/internal/printerrefill`); Python does not, so the types are
// hand-written (`api/printerRefill.ts`) and the tool has `routes: []`.

export const printerRefillTools = [
  defineTool({
    name: 'printer_refill_get',
    label: "Read a printer's auto-refill groups",
    description:
      "A printer's AMS auto-refill groups (Bambu Studio's filament backup): sets of slots holding the same " +
      'filament, from which the printer feeds in turn when a spool runs out. Read from the printer\'s latest ' +
      'stored LAN report; sends no command. Answers `format` (`fila_backup`: older firmware, groups per ' +
      '`extruder`, slots in slot order; `refill_info`: newer firmware, each group with its `tag`, `filament_id`, ' +
      '`colours` and `nozzle`, slots in the order of use, each `created` `auto` or `manual`), `enabled` ' +
      '(auto-refill is on), `editable` (the printer lets its groups be changed), `seen_at` (the report\'s time) ' +
      'and `groups`. Each slot is `ams_id` and `slot_id`, as printer_ams_get lists them (`ams_id`, `tray_id`), ' +
      "with the tray's reported `material`, `colour` and `tray_info_idx`. A group of one slot backs nothing up. " +
      'With no stored report the fields are null and `groups` is empty. Whether the printer model supports ' +
      'auto-refill is not in the report, so it is not answered. 404 `printer_not_found` for an unknown printer.',
    input: z.object({
      printer_id: z.string().uuid().describe("A registry printer's id (the `id` get_printers_now lists)"),
    }),
    risk: 'read',
    source: "ScadBuddy's stored LAN report of the printer",
    routes: [],
    summarize: ({ printer_id }) => `Read the auto-refill groups of printer ${printer_id}`,
    handler: async ({ printer_id }, { backend }) => {
      const answer = printerRefillClient(backend).GET('/api/v1/printers/{printer_id}/refill', {
        params: { path: { printer_id } },
      })
      const { response, error } = await answer
      const reason = typeof error === 'object' && error !== null ? (error as { reason?: unknown }).reason : undefined
      if (response.status === 404 && reason === undefined) {
        throw new ToolError(
          "read the auto-refill groups failed (HTTP 404): this server does not serve them (core area printer-refill)",
          404,
        )
      }
      return json(await ok(answer, 'read the auto-refill groups'))
    },
  }),
]
