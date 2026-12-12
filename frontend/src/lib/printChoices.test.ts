import { describe, expect, it } from 'vitest'
import type { FilamentPresetOption, SpoolOption } from '../api/types'
import { ownPresetChosen } from './printChoices'

const SPEEDY: FilamentPresetOption = { ref: { source: 'local', id: 'sb-41' }, name: 'PLA Speedy @H2C' }
const BASIC: FilamentPresetOption = { ref: { source: 'cloud', id: 'GFSA00_22' }, name: 'Bambu PLA Basic @BBL H2C' }
const PRESETS = [SPEEDY, BASIC]

/** A Bambuddy-path row: an SB spool under its number, its preset's ref in `slicer_filament`. */
const bambuddyRow = (slicer: string | null, name: string | null = null): SpoolOption => ({
  spool_id: 7,
  sb_number: 7,
  material: 'PLA',
  slicer_filament: slicer,
  slicer_filament_name: name,
  slicer_filament_size: '0.4',
})

/** A native tray holding an SB spool: `slicer_filament` is the tray's, the spool's preset is named only. */
const trayRow = (name: string | null, size = '0.4'): SpoolOption => ({
  spool_id: -1,
  sb_number: 3,
  material: 'PLA',
  slicer_filament: 'GFA05',
  slicer_filament_name: name,
  slicer_filament_size: size,
  tray_only: true,
})

const chosen = (spool: SpoolOption, overrides = {}) => ownPresetChosen([{ slot_id: 1, spool_id: spool.spool_id }], [spool], overrides, PRESETS, '0.4')

describe('ownPresetChosen (#10073)', () => {
  it("tells a Bambuddy-path spool's preset by its ref", () => {
    expect(chosen(bambuddyRow('sb-41', SPEEDY.name))).toBe(true)
    expect(chosen(bambuddyRow('GFA00', 'Bambu PLA Basic @BBL H2C 0.4 nozzle'))).toBe(false)
    // No preset for the size: the tray's, else Bambu's Generic.
    expect(chosen(bambuddyRow(null))).toBe(false)
  })

  it("tells a native tray's SB spool by its preset's name among the size's presets", () => {
    expect(chosen(trayRow(SPEEDY.name))).toBe(true)
    expect(chosen(trayRow(BASIC.name))).toBe(false)
    expect(chosen(trayRow(null))).toBe(false)
    // A name the list does not hold, or a name read for another size, cannot be told.
    expect(chosen(trayRow('Someone else @H2C'))).toBeNull()
    expect(chosen(trayRow(SPEEDY.name, '0.2'))).toBeNull()
  })

  it("tells a native tray's SB spool by its preset's ref when two presets share its name (#10093)", () => {
    const shared = 'Inland PLA+/Pro Blue (3DFP tSyCloTJg) @H2C'
    const presets: FilamentPresetOption[] = [
      { ref: { source: 'local', id: 'sb-147' }, name: shared },
      { ref: { source: 'cloud', id: 'GFSA04' }, name: shared },
    ]
    const tray = { ...trayRow(shared), slicer_filament_ref: 'sb-147' }
    expect(ownPresetChosen([{ slot_id: 1, spool_id: tray.spool_id }], [tray], {}, presets, '0.4')).toBe(true)
    const bambu = { ...trayRow(shared), slicer_filament_ref: null }
    // No ref: the spool's preset is not ScadBuddy's, though an own preset shares its name.
    expect(ownPresetChosen([{ slot_id: 1, spool_id: bambu.spool_id }], [bambu], {}, presets, '0.4')).toBe(false)
  })

  it("cannot tell a native SB spool on a Bambu system preset: its stored name lacks the listed name's suffix (#10081)", () => {
    // The resolver adds ` @BBL H2C` when it looks the preset up (`bambuddy/resolver.py` `_fits`); the list
    // names it with the suffix, so a name read without it finds no row and the dialog keeps its hedged text.
    expect(chosen(trayRow('Bambu PLA Basic'))).toBeNull()
  })

  it("a tray with no SB spool takes the tray's preset, never ScadBuddy's", () => {
    expect(chosen({ spool_id: -2, material: 'PLA', slicer_filament: 'GFA00', tray_only: true })).toBe(false)
  })

  it("a slot's chosen preset wins over its spool's", () => {
    expect(chosen(bambuddyRow('GFA00'), { '1': SPEEDY.ref })).toBe(true)
    expect(chosen(bambuddyRow('sb-41', SPEEDY.name), { '1': BASIC.ref })).toBe(false)
  })

  it('any slot with a ScadBuddy preset is enough; an unknown one leaves it open', () => {
    const own = { ...bambuddyRow('sb-41'), spool_id: 8, sb_number: 8 }
    const other = bambuddyRow('GFA00')
    const plan = [
      { slot_id: 1, spool_id: other.spool_id },
      { slot_id: 2, spool_id: own.spool_id },
    ]
    expect(ownPresetChosen(plan, [other, own], {}, PRESETS, '0.4')).toBe(true)
    const unknown = trayRow('Someone else @H2C')
    expect(ownPresetChosen([plan[0]!, { slot_id: 2, spool_id: unknown.spool_id }], [other, unknown], {}, PRESETS, '0.4')).toBeNull()
  })

  it('says nothing before a slot has a spool', () => {
    expect(ownPresetChosen([], [], {}, PRESETS, '0.4')).toBeNull()
    expect(ownPresetChosen([{ slot_id: 1, spool_id: 99 }], [], {}, PRESETS, '0.4')).toBeNull()
  })
})
