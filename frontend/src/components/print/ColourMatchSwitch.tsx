import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { PrintRoute } from '../../lib/printRoute'
import { SWITCH_HELP, SWITCH_ROW } from './switchRow'

type Props = {
  value: boolean
  onChange: (on: boolean) => void
  /**
   * #8683, #10288 — the print's route: on a native run ScadBuddy's own queue waits, on
   * Bambuddy's route Bambuddy's. `null` while the dialog does not know: the help then
   * names neither.
   */
  route?: PrintRoute | null
}

/**
 * #6218 — the plan's `force_colour_match`. On (the default), Bambuddy's queue holds the
 * print until a tray of each slot's colour is loaded; off, it may print a slot in another
 * colour. Remembered with the spools, per model or library file.
 *
 * #8683 — a native run honours it too: on, the run queues on the printer and waits until
 * a tray holds each chosen spool, then maps that tray; off, it prints from the trays it
 * planned and is refused when a chosen spool is in none.
 */
export function ColourMatchSwitch({ value, onChange, route = null }: Props) {
  return (
    <div className={SWITCH_ROW}>
      <Switch
        id="print-colour-match"
        checked={value}
        onCheckedChange={onChange}
        aria-describedby="print-colour-match-help"
        data-testid="colour-match"
      />
      <Label htmlFor="print-colour-match">Wait for the right colour</Label>
      <span id="print-colour-match-help" className={SWITCH_HELP}>
        {route === 'native'
          ? 'The print waits on the printer until each chosen spool is loaded.'
          : route === 'bambuddy'
            ? "Bambuddy's queue holds the print until each colour is loaded."
            : 'The print waits until each colour is loaded.'}
      </span>
    </div>
  )
}
