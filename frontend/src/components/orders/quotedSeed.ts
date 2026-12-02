import type { PartSettingsMap, PrintRunRequest, Quote } from '../../api/types'

/**
 * #4673 — the quote's recorded print setup as the dialog's seed (a slice quote's
 * `choices` and `filament_plan`, order operations spec §5.4), so Print sends what was
 * quoted, and a new quote opens on the last one's setup (#9476). None for a quote that
 * records no setup (manual, archive, or older).
 */
export function quotedSeed(quote: Quote | undefined): PrintRunRequest | null {
  const setup = quote?.choices as QuotedSetup | null | undefined
  if (!quote || !setup?.choices) return null
  return {
    printer_id: setup.printer_id ?? undefined,
    // A LAN-only printer is named by its registry row alone (#5761 review).
    ...(setup.printer ? { printer: setup.printer } : {}),
    // No plan seed for a quote with none: the dialog keeps its own spool picks.
    ...(quote.filament_plan ? { filament_plan: quote.filament_plan as PrintRunRequest['filament_plan'] } : {}),
    choices: setup.choices,
    all_plates: true,
    ...(setup.prime_tower ? { prime_tower: setup.prime_tower } : {}),
    ...(setup.supports ? { supports: setup.supports } : {}),
    ...(setup.print_sequence ? { print_sequence: setup.print_sequence } : {}),
    // #2998: the quote's slicer settings, which its print sends again.
    ...(setup.process_overrides ? { process_overrides: setup.process_overrides } : {}),
    // #9179: and its filament settings by key (#9230).
    ...(setup.filament_settings ? { filament_settings: setup.filament_settings } : {}),
    // #9492: and the accepted analyzer fixes it sliced with.
    ...(setup.accepted_fixes?.length ? { accepted_fixes: setup.accepted_fixes } : {}),
    ...(quote.part_settings ? { part_settings: quote.part_settings as PartSettingsMap } : {}),
  } as PrintRunRequest
}

/** A slice quote's `choices` column (`orders/quote.py` `print_setup`). */
type QuotedSetup = {
  printer_id?: number | null
  printer?: string | null
  choices?: PrintRunRequest['choices'] | null
  prime_tower?: PrintRunRequest['prime_tower'] | null
  supports?: PrintRunRequest['supports'] | null
  print_sequence?: PrintRunRequest['print_sequence'] | null
  process_overrides?: PrintRunRequest['process_overrides'] | null
  filament_settings?: PrintRunRequest['filament_settings'] | null
  accepted_fixes?: string[] | null
}
