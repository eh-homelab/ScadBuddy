import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { FilamentPresetOption, PresetRef, SlotNeed } from '../../api/types'
import { refKey } from '../../lib/printChoices'

type Props = {
  slot: SlotNeed
  /** The filament presets the nozzle size takes. */
  presets: FilamentPresetOption[]
  /** The preset chosen for the slot, if any. */
  chosen: PresetRef | undefined
  onChange: (slotId: number, key: string) => void
}

/** The select's value for the spool's own preset: Radix's select takes no empty value. */
const OWN = 'own'

/** "PLA" for "PLA Basic" or "PLA-CF": the material a preset and a slot are matched by. */
function materialFamily(material: string | null | undefined): string {
  return (material ?? '').trim().split(/[\s-]/)[0]?.toUpperCase() ?? ''
}

/**
 * A slot's filament preset, in place of the spool's own, in the slot's panel of the
 * Filaments step. A slot is offered only presets of its own material (#2166), and any
 * preset when its material is unknown; the one chosen stays listed.
 */
export function SlotPreset({ slot, presets, chosen, onChange }: Props) {
  const id = `preset-override-${slot.slot_id}`
  const family = materialFamily(slot.material)
  const offered = presets.filter(
    (row) =>
      !family ||
      !row.filament_type ||
      materialFamily(row.filament_type) === family ||
      (chosen !== undefined && refKey(row.ref) === refKey(chosen)),
  )
  return (
    <div className="grid gap-1">
      <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">
        Filament preset
      </Label>
      <Select value={chosen ? refKey(chosen) : OWN} onValueChange={(next) => onChange(slot.slot_id, next === OWN ? '' : next)}>
        <SelectTrigger id={id} className="h-8 w-full max-w-md text-xs" aria-label={`Filament preset for slot ${slot.slot_id}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={OWN}>The spool&apos;s own preset</SelectItem>
          {offered.map((row) => (
            <SelectItem key={refKey(row.ref)} value={refKey(row.ref)}>
              {row.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
