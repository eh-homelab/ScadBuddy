import { LayoutGridIcon, ListIcon, TextSearchIcon, type LucideIcon } from 'lucide-react'
import { PICKER_STYLE_LABELS, type PickerStyle } from '../../../lib/spoolPickerChoice'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

const STYLES: readonly (readonly [PickerStyle, LucideIcon])[] = [
  ['list', ListIcon],
  ['tiles', LayoutGridIcon],
  ['palette', TextSearchIcon],
]

/**
 * #8704 — the switch between the "Pick by hand" styles: one radio group of icon buttons, each
 * named by its style. A press on the chosen style keeps it. A tick list (`multiple`) offers List
 * and Tiles only. The switch changes only the look: it never names a spool.
 */
export function StyleSwitch({ value, onChange, multiple }: { value: PickerStyle; onChange: (next: PickerStyle) => void; multiple: boolean }) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      aria-label="Picker style"
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next as PickerStyle)
      }}
      className="shrink-0"
    >
      {STYLES.filter(([style]) => !multiple || style !== 'palette').map(([style, Icon]) => (
        <ToggleGroupItem key={style} value={style} aria-label={PICKER_STYLE_LABELS[style]} title={PICKER_STYLE_LABELS[style]}>
          <Icon aria-hidden="true" />
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
