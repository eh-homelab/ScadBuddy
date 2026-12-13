import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import type { FilamentPresetOption, PresetRef, SlotNeed, SpoolOption } from '../../api/types'
import { presetLabels, refKey } from '../../lib/printChoices'
import { SLOT_SELECT, SLOT_SELECT_ROW } from './slotSelect'

type Props = {
  slot: SlotNeed
  /** The filament presets the nozzle size takes. */
  presets: FilamentPresetOption[]
  /** The preset chosen for the slot, if any. */
  chosen: PresetRef | undefined
  /** The nozzle size the presets are for, in mm. */
  size: string
  /** The spool chosen for the slot: the slot slices with its preset when none is chosen. */
  spool: SpoolOption | undefined
  onChange: (slotId: number, key: string) => void
}

/** The select's value for the spool's own preset: Radix's select takes no empty value. */
const OWN = 'own'

/**
 * The option that keeps the spool's own preset, named as the slicer takes it
 * (`bambuddy/resolver.py` `resolve`, #9094): the spool's preset for the nozzle size, else
 * the tray's reported preset, else Bambu's Generic preset of the spool's material. The
 * server names the spool's preset for one nozzle size (`slicer_filament_size`); for any
 * other size the option states no name, only the order the slicer reads them in.
 */
function ownPreset(spool: SpoolOption | undefined, size: string, labels: Map<string, string>): { label: string; from: string | null } {
  if (!spool) return { label: "The spool's own preset", from: null }
  if (spool.slicer_filament_size && Number(spool.slicer_filament_size) !== Number(size)) {
    return {
      label: "The spool's own preset",
      from: `The slicer takes the spool's preset for a ${size} mm nozzle, else the tray's, else Bambu's Generic.`,
    }
  }
  if (spool.slicer_filament_name) {
    // A ScadBuddy preset that shares its name with another is named with its ref (#10093).
    const named = spool.slicer_filament_ref ? labels.get(refKey({ source: 'local', id: spool.slicer_filament_ref })) : undefined
    return {
      label: `Spool's preset: ${named ?? spool.slicer_filament_name}`,
      from:
        spool.slicer_filament_from === 'spool'
          ? `Set on the spool, for a ${size} mm nozzle.`
          : `From the spool's filament type, for a ${size} mm nozzle.`,
    }
  }
  if (spool.spool_id < 0 && spool.slicer_filament) {
    return {
      label: `Tray's preset: ${spool.slicer_filament}`,
      from: `The spool has no preset for a ${size} mm nozzle, so the slicer uses the preset the AMS reports for the tray.`,
    }
  }
  const generic = `Bambu's Generic ${spool.material}`
  return { label: generic, from: `The spool has no preset for a ${size} mm nozzle, so the slicer uses ${generic}.` }
}

/** "PLA" for "PLA Basic" or "PLA-CF": the material a preset and a slot are matched by. */
function materialFamily(material: string | null | undefined): string {
  return (material ?? '').trim().split(/[\s-]/)[0]?.toUpperCase() ?? ''
}

/**
 * A slot's filament preset, in place of the spool's own, in the slot's panel of the
 * Filaments step. A slot is offered only presets of its own material (#2166), and any
 * preset when its material is unknown; the one chosen stays listed.
 */
export function SlotPreset({ slot, presets, chosen, size, spool, onChange }: Props) {
  const id = `preset-override-${slot.slot_id}`
  const labels = presetLabels(presets)
  const own = ownPreset(spool, size, labels)
  const family = materialFamily(slot.material)
  const offered = presets.filter(
    (row) =>
      !family ||
      !row.filament_type ||
      materialFamily(row.filament_type) === family ||
      (chosen !== undefined && refKey(row.ref) === refKey(chosen)),
  )
  const chosenRow = chosen ? offered.find((row) => refKey(row.ref) === refKey(chosen)) : undefined
  // The whole name, for a value the select cuts (#10220).
  const shown = chosen ? (labels.get(refKey(chosen)) ?? chosenRow?.name ?? chosen.id) : own.label
  return (
    <div className={SLOT_SELECT_ROW}>
      <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">
        Filament preset
      </Label>
      <Select value={chosen ? refKey(chosen) : OWN} onValueChange={(next) => onChange(slot.slot_id, next === OWN ? '' : next)}>
        <SelectTrigger
          id={id}
          className={cn(SLOT_SELECT, 'h-8 w-full max-w-md text-xs')}
          aria-label={`Filament preset for slot ${slot.slot_id}`}
          title={shown || undefined}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={OWN}>{own.label}</SelectItem>
          {offered.map((row) => (
            <SelectItem key={refKey(row.ref)} value={refKey(row.ref)}>
              {labels.get(refKey(row.ref)) ?? row.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!chosen && own.from && (
        <p className="text-xs text-muted-foreground" data-testid={`slot-preset-from-${slot.slot_id}`}>
          {own.from}
        </p>
      )}
    </div>
  )
}
