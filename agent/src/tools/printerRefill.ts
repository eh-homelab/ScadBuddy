import { z } from 'zod'
import { printerRefillClient } from '../api/printerRefill.js'
import { ok } from './call.js'
import { LAN_SOURCE, printerCommand } from './printerCommand.js'
import { defineTool, json, ToolError } from './registry.js'

// #9452: a printer's AMS auto-refill groups, read from ScadBuddy's stored LAN report, and the
// switch that turns auto-refill on or off over the LAN link. Go core serves both routes
// (`tools/go/core/internal/printerrefill`); Python does not, so the types are hand-written
// (`api/printerRefill.ts`) and the tools have `routes: []`.

const AREA_OFF = 'this server does not serve them (core area printer-refill)'

/** A 404 with no reason: core does not serve the area. */
function areaOff(response: Response, error: unknown, what: string): void {
  const reason = typeof error === 'object' && error !== null ? (error as { reason?: unknown }).reason : undefined
  if (response.status === 404 && reason === undefined) throw new ToolError(`${what} failed (HTTP 404): ${AREA_OFF}`, 404)
}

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
      '`supported` (the report shows auto-refill, so printer_refill_set may switch it; null with no report) and ' +
      '`groups`. Each slot is `ams_id` and `slot_id`, as printer_ams_get lists them (`ams_id`, `tray_id`), ' +
      "with the tray's reported `material`, `colour` and `tray_info_idx`. A group of one slot backs nothing up. " +
      'With no stored report the fields are null and `groups` is empty. 404 `printer_not_found` for an unknown ' +
      'printer.',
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
      areaOff(response, error, 'read the auto-refill groups')
      return json(await ok(answer, 'read the auto-refill groups'))
    },
  }),
  defineTool({
    name: 'printer_refill_set',
    label: "Switch a printer's auto-refill on or off",
    description:
      "Turns a LAN-linked printer's AMS auto-refill on (`enabled: true`) or off over ScadBuddy's LAN link: " +
      "Bambu Studio's `print_option` command with `auto_switch_filament`. The printer does the switching. Bambu " +
      "Studio waits for no reply to this command, so the answer's one `replies` entry may have `confirmed` false: " +
      'read printer_refill_get after a few seconds for `enabled`. Sent once under this call\'s key: a lost answer ' +
      'is sent again under the same key and reaches the printer once. A slow printer answers `status: "running"` ' +
      'with a `command_id`: read it with printer_command_get, never send it again. Only what the user asks. ' +
      'Changes the printer; approved first. 404 `printer_not_found`; 409 `not_lan_linked` for a printer not linked ' +
      'over the LAN; 409 `refill_not_supported` when its stored report shows no auto-refill (printer_refill_get ' +
      '`supported` false or null); 409 `printer_refused`, 502 `printer_no_answer` or `printer_unreachable`, 503 ' +
      '`lan_unavailable`, 503 `writes_not_configured` (core has no Temporal address).',
    input: z.object({
      printer_id: z.string().uuid().describe("A registry printer's id (the `id` get_printers_now lists)"),
      enabled: z.boolean().describe('true turns auto-refill on, false turns it off'),
    }),
    risk: 'outward',
    keyed: true,
    source: LAN_SOURCE,
    routes: [],
    summarize: ({ printer_id, enabled }) => `Turn auto-refill ${enabled ? 'on' : 'off'} on printer ${printer_id}`,
    handler: async ({ printer_id, enabled }, ctx) => {
      const what = `turn auto-refill ${enabled ? 'on' : 'off'}`
      return json(
        await printerCommand(ctx, printer_id, what, async (headers) => {
          const answer = await printerRefillClient(ctx.backend).PUT('/api/v1/printers/{printer_id}/refill', {
            params: { path: { printer_id }, header: headers },
            body: { enabled },
            signal: ctx.signal,
          })
          areaOff(answer.response, answer.error, what)
          return answer
        }),
      )
    },
  }),
]
