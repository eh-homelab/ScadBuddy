import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { SlotProcessValues } from '../../api/types'

type Props = {
  checked: boolean
  onChange: (on: boolean) => void
  /** Whether this print can apply them: ScadBuddy slices (`own_process_presets_applied`). */
  applied: boolean
  /** The check's `filament_process_values`: each slot's preset and the values it sets. */
  slots?: readonly SlotProcessValues[] | null
}

export const FILAMENT_VALUES_OFF_TEXT =
  'Filament process values apply only when ScadBuddy slices, on a printer it reaches over the LAN.'

/** A slot's keys, per part and print-wide, once each and sorted. */
function slotKeys(slot: SlotProcessValues): string[] {
  return [...new Set([...Object.keys(slot.per_part), ...Object.keys(slot.print_wide)])].sort()
}

/**
 * #9992 — the request's `filament_process_values`. On (the default), each slot's ScadBuddy
 * filament preset sets its process values in the slice; off, none does. Remembered per
 * model or library file. Bambuddy's slicer takes none, so there it shows off, disabled.
 */
export function FilamentValuesSwitch({ checked, onChange, applied, slots = null }: Props) {
  // Where none can apply it shows off; `checked` (what is remembered) is kept as it is.
  const on = applied && checked
  const named = on ? (slots ?? []).filter((slot) => slotKeys(slot).length > 0) : []
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Switch
        id="print-filament-values"
        checked={on}
        disabled={!applied}
        onCheckedChange={onChange}
        aria-describedby="print-filament-values-help"
        data-testid="filament-values"
      />
      <Label htmlFor="print-filament-values">Apply filament process values</Label>
      <span id="print-filament-values-help" className="text-xs text-muted-foreground">
        {!applied
          ? FILAMENT_VALUES_OFF_TEXT
          : checked
            ? "A spool's ScadBuddy filament preset may give the slice its filament process values."
            : 'The slice takes no filament process values.'}
      </span>
      {named.length > 0 && (
        <ul className="grid w-full gap-0.5 text-xs text-muted-foreground" data-testid="filament-values-slots">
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
