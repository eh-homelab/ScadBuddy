import { LayoutGridIcon, ListIcon, TextSearchIcon, type LucideIcon } from 'lucide-react'
import type { PickerStyle } from '../../../lib/spoolPickerChoice'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

const STYLES: readonly (readonly [PickerStyle, string, LucideIcon])[] = [
  ['list', 'List', ListIcon],
  ['tiles', 'Tiles', LayoutGridIcon],
  ['palette', 'Palette', TextSearchIcon],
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
      {STYLES.filter(([style]) => !multiple || style !== 'palette').map(([style, name, Icon]) => (
        <ToggleGroupItem key={style} value={style} aria-label={name} title={name}>
          <Icon aria-hidden="true" />
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
