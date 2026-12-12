import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { SlotProcessValues } from '../../api/types'
import { SWITCH_HELP, SWITCH_ROW } from './switchRow'

type Props = {
  checked: boolean
  onChange: (on: boolean) => void
  /** Whether this print can apply them: ScadBuddy slices (`own_process_presets_applied`). */
  applied: boolean
  /** The check's `filament_process_values`: each slot's preset and the values it sets. */
  slots?: readonly SlotProcessValues[] | null
  /**
   * Whether a chosen slot slices with a ScadBuddy filament preset (`lib/printChoices.ts`
   * `ownPresetChosen`): `false` says that none can give the slice process values.
   */
  ownPresets?: boolean | null
}

export const FILAMENT_VALUES_OFF_TEXT =
  'Filament process values apply only when ScadBuddy slices, on a printer it reaches over the LAN.'

export const FILAMENT_VALUES_NONE_TEXT = "None of these spools' presets sets process values."

/** A slot's keys, per part and print-wide, once each and sorted. */
function slotKeys(slot: SlotProcessValues): string[] {
  return [...new Set([...Object.keys(slot.per_part), ...Object.keys(slot.print_wide)])].sort()
}

/**
 * #9992 — the request's `filament_process_values`. On (the default), each slot's ScadBuddy
 * filament preset sets its process values in the slice; off, none does. Remembered per
 * model or library file. Bambuddy's slicer takes none, so there it shows off, disabled.
 */
export function FilamentValuesSwitch({ checked, onChange, applied, slots = null, ownPresets = null }: Props) {
  // Where none can apply it shows off; `checked` (what is remembered) is kept as it is.
  const on = applied && checked
  const named = on ? (slots ?? []).filter((slot) => slotKeys(slot).length > 0) : []
  return (
    <div className={SWITCH_ROW}>
      <Switch
        id="print-filament-values"
        checked={on}
        disabled={!applied}
        onCheckedChange={onChange}
        aria-describedby="print-filament-values-help"
        data-testid="filament-values"
      />
      <Label htmlFor="print-filament-values">Apply filament process values</Label>
      <span id="print-filament-values-help" className={SWITCH_HELP}>
        {!applied
          ? FILAMENT_VALUES_OFF_TEXT
          : !checked
            ? 'The slice takes no filament process values.'
            : ownPresets === false && named.length === 0
              ? FILAMENT_VALUES_NONE_TEXT
              : "A spool's ScadBuddy filament preset may give the slice its filament process values."}
      </span>
      {named.length > 0 && (
        <ul className="col-start-2 grid gap-0.5 text-xs text-muted-foreground" data-testid="filament-values-slots">
          {named.map((slot) => (
            <li key={slot.slot}>
              <span className="text-foreground">
                Slot {slot.slot}: {slot.name}
              </span>
              <span className="block font-mono break-all">{slotKeys(slot).join(', ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
