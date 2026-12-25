import { HttpResponse, http } from 'msw'
import type {
  AmsLabelSaved,
  AmsUnitView,
  AmsView,
  NozzleView,
  SavedSlotPreset,
  SlotCommandSent,
  SlotConfigureBody,
  SlotConfigured,
  SlotPresetBody,
  SlotPresetChoice,
  SlotPresetChoices,
  SlotView,
} from '../../api/types'
import { answersAtOnce, commandAnswer, joined, lanRefusal } from './printerCommands'
import { printersState } from './printers'
import { spoolId } from './filament/seed'

/**
 * #7153, #7276 — a printer's AMS slots over ScadBuddy's LAN link
 * (`backend/scadbuddy/api/printer_slots.py`). The printer's last report has AMS-A with three
 * spools and an empty slot, and an empty external holder. A printer `lan_linked` is false on is
 * refused 409 `not_lan_linked` (`printerCommands.ts` `lanRefusal`), so a test links printer 1's
 * row first. `setAmsPrinting(true)` makes the printer print, so every printer write is the route's
 * 409 `printer_busy`; `setAmsUnconfirmed(true)` makes the printer leave every write
 * unacknowledged; `printerCommands.ts` `setPrinterCommandSlow` makes every write a 202 to follow.
 * The saved presets and the labels are ScadBuddy's own and need only the printer's row. A
 * configure from a spool sends its type's preset's filament id, `GFL99`.
 *
 * #8948 — each printer id has its own AMS state (`amsFor`), seeded with the H2C's units for any
 * id; `setMockAms` replaces one. Slot labels are 1-based (`AMS-A slot 1` is tray 0). The H2C's
 * seed has a tagged first slot, and a second slot whose linked spool S-9 wants another preset
 * than the slot holds (`preset_mismatch`). S-9 has no place in the filament seed, so the spool
 * page names no other place for it (#10629). An unlink (`filament/index.ts`) clears the link
 * (`unlinkMockSlot`). The preset choices of a slot
 * (`GET /printers/{id}/trays/{ams}/{tray}/preset-choices`) come from a fixed list, kept by the
 * printer's model and the slot's nozzle as the backend keeps them. `setMockPresetChoices`
 * replaces that list, `setMockSuggested` names the preset it suggests for a spool, and
 * `setMockPresetsUnavailable(true)` makes it answer as an image with no slicer profiles.
 *
 * #9252 — each printer's view carries the H2C's sensors of 2026-12-01 (`h2cSensors`), which
 * `setMockAms`'s `sensors` override; `dryingHt` is a drying AMS-HT unit to add.
 */

export const H2C = '00000000-0000-4000-8000-000000000001'
const FEATURE = 'AMS'
/** S-9 of the filament seed, so the slot dialog reads the spool it shows (#9920). */
export const H2C_SPOOL_ID = spoolId(9)
const SENT = 'sent'
const UNCONFIRMED = 'sent; the printer did not acknowledge it in time'

function slot(tray_id: number, values: Partial<SlotView>): SlotView {
  return {
    tray_id,
    label: `AMS-A slot ${tray_id + 1}`,
    filled: true,
    loaded: false,
    material: 'PLA',
    colour: '#FFFFFFFF',
    preset_id: 'GFA00',
    preset_name: 'Bambu PLA Basic',
    nozzle_temp_min: 190,
    nozzle_temp_max: 230,
    saved_preset: null,
    loadable: true,
    refreshable: true,
    extruder: 0,
    nozzle_diameter: '0.4',
    rfid: false,
    preset_mismatch: false,
    saved_preset_stale: false,
    spool_names: null,
    spool_colour_name: null,
    spool_disagrees: false,
    ...values,
  }
}

function seedUnits(): AmsUnitView[] {
  return [
    {
      ams_id: 0,
      unit: 'AMS-A',
      label: null,
      place_id: '00000000-0000-4000-8000-00000000a0a0',
      place_name: 'H2C AMS-A',
      humidity: 29,
      humidity_level: 3,
      temp: 26.1,
      dry_sf_reason: [],
      slots: [
        slot(0, { colour: '#000000FF', loaded: true, rfid: true }),
        slot(1, {
          spool_id: H2C_SPOOL_ID,
          spool_number: 9,
          spool_preset_id: 'GFA00',
          preset_mismatch: true,
          // S-9 is a gold silk PLA (`filament/seed.ts`); the slot reports green PETG.
          spool_names: {
            brand: 'Elegoo',
            material: 'PLA',
            subtype: 'Silk',
            category: null,
            effect: 'Silk',
            insert_type: null,
            location: null,
          },
          spool_colour_name: 'Gold',
          spool_disagrees: true,
          material: 'PETG',
          colour: '#00AE42FF',
          preset_id: 'GFG00',
          preset_name: 'Bambu PETG Basic',
          saved_preset: { preset_id: 'GFSG00', preset_name: 'Bambu PETG Basic @BBL H2C', tray_info_idx: 'GFG00' },
        }),
        slot(2, { colour: '#E83100FF', preset_name: 'Bambu PLA Matte' }),
        slot(3, {
          filled: false,
          material: null,
          colour: null,
          preset_id: null,
          preset_name: null,
          nozzle_temp_min: null,
          nozzle_temp_max: null,
        }),
      ],
    },
    {
      ams_id: 255,
      unit: 'External',
      label: null,
      place_id: null,
      place_name: null,
      dry_sf_reason: [],
      slots: [0, 1].map((tray_id) => ({
        ...slot(tray_id, {
          filled: false,
          material: null,
          colour: null,
          preset_id: null,
          preset_name: null,
          nozzle_temp_min: null,
          nozzle_temp_max: null,
          refreshable: false,
          extruder: null,
          nozzle_diameter: null,
        }),
        label: `External slot ${tray_id + 1}`,
      })),
    },
  ]
}

/** One extruder, one AMS of four filled slots, all on extruder 0 with a 0.4 nozzle. */
export const ONE_NOZZLE_UNITS: AmsUnitView[] = [
  {
    ams_id: 0,
    unit: 'AMS-A',
    label: null,
    place_id: null,
    place_name: null,
    dry_sf_reason: [],
    slots: [0, 1, 2, 3].map((tray_id) => slot(tray_id, { colour: '#FFFFFFFF' })),
  },
]

/**
 * #9252 — an AMS-HT drying TPU, as the H2C reported HT-A on 2026-12-01 (137 min left, 75 °C for
 * 18 h, `dry_sf_reason` [6]), with one PETG slot. A test gives it to a printer with `setMockAms`.
 */
export function dryingHt(): AmsUnitView {
  return {
    ams_id: 128,
    unit: 'HT-A',
    label: null,
    place_id: null,
    place_name: null,
    humidity: 7,
    humidity_level: 4,
    temp: 75.5,
    dry_minutes_left: 137,
    dry_filament: 'TPU',
    dry_temperature: 75,
    dry_duration_hours: 18,
    dry_sf_reason: [6],
    slots: [slot(0, { label: 'HT-A', material: 'PETG', colour: '#7D7D7DFF', preset_name: 'Bambu PETG HF', extruder: 1 })],
  }
}

const H2C_NOZZLES: NozzleView[] = [
  {
    extruder: 0,
    diameter: '0.4',
    nozzle_type: 'hardened_steel',
    active: true,
    temp: 38,
    target_temp: null,
    slot_now: null,
    slot_previous: 'AMS-C slot 2',
    slot_target: null,
    state_code: 0,
  },
  {
    extruder: 1,
    diameter: '0.4',
    nozzle_type: 'hardened_steel',
    active: false,
    temp: 34,
    target_temp: null,
    slot_now: null,
    slot_previous: 'AMS-D slot 3',
    slot_target: null,
    state_code: 0,
  },
]

/** The printer-wide sensor fields of `AmsView` (#9252). */
export type MockSensors = Pick<
  AmsView,
  'tray_tar' | 'ams_exist_bits' | 'bed' | 'chamber' | 'track_switch' | 'hw_switch_state' | 'fans' | 'airduct_mode' | 'lights'
>

/** The H2C's sensors as its report of 2026-12-01 gave them, idle. */
function h2cSensors(): MockSensors {
  return {
    tray_tar: 255,
    ams_exist_bits: '1f',
    bed: { temp: 36, target: null },
    chamber: { temp: 32, target: null },
    track_switch: { inlets: [-1, -1], outlets: [0, 1], state_code: 0 },
    hw_switch_state: 0,
    fans: ['cooling_fan_speed', 'big_fan1_speed', 'big_fan2_speed', 'heatbreak_fan_speed'].map((key) => ({ key, value: '0' })),
    airduct_mode: 1,
    lights: [
      { key: 'chamber_light', value: 'on' },
      { key: 'work_light', value: 'flashing' },
      { key: 'chamber_light2', value: 'on' },
    ],
  }
}

interface AmsState {
  units: AmsUnitView[]
  nozzles: NozzleView[]
  sensors: MockSensors
}

export interface MockChoice {
  choice: SlotPresetChoice
  /** The models the preset names (`fits_printer`); none names none, so it fits any printer. */
  models?: string[]
  /** The nozzle diameters the preset names; none names none, so it fits any nozzle. */
  nozzles?: string[]
}

function choice(slicer_filament: string, name: string, preset_id: string, material: string, source: 'scadbuddy' | 'system', temps = [190, 230]): SlotPresetChoice {
  return {
    slicer_filament,
    name,
    source,
    preset_id,
    material,
    nozzle_temp_min: temps[0]!,
    nozzle_temp_max: temps[1]!,
    suggested: false,
  }
}

/** ScadBuddy's own presets first, then the system's, each by name, as the backend sorts them. */
const CHOICES: MockChoice[] = [
  { choice: choice('sb-1', 'Shop PLA', 'GFL99', 'PLA', 'scadbuddy') },
  { choice: choice('Bambu PLA Basic @BBL H2C', 'Bambu PLA Basic @BBL H2C', 'GFA00', 'PLA', 'system'), models: ['H2C'] },
  { choice: choice('Bambu PLA Matte @BBL H2C', 'Bambu PLA Matte @BBL H2C', 'GFA01', 'PLA', 'system', [190, 230]), models: ['H2C'] },
  { choice: choice('Bambu PETG Basic @BBL H2C', 'Bambu PETG Basic @BBL H2C', 'GFG00', 'PETG', 'system', [230, 260]), models: ['H2C'] },
  { choice: choice('Bambu PLA Basic 0.2 @BBL H2C', 'Bambu PLA Basic 0.2 @BBL H2C', 'GFA00', 'PLA', 'system'), models: ['H2C'], nozzles: ['0.2'] },
  { choice: choice('Bambu PLA Basic @BBL A1', 'Bambu PLA Basic @BBL A1', 'GFA00', 'PLA', 'system'), models: ['A1'] },
]

/** Replaces the presets the choices route lists; one with `models` fits only those models. */
export function setMockPresetChoices(rows: MockChoice[]): void {
  state.choices = rows
}

/** The `slicer_filament` of the preset the choices route suggests for a request with a `spool_id`; `null` suggests none. */
export function setMockSuggested(slicerFilament: string | null): void {
  state.suggested = slicerFilament
}

/** The image has no slicer profiles: the choices route answers `available: false` and no choices. */
export function setMockPresetsUnavailable(on: boolean): void {
  state.presetsUnavailable = on
}

const state = {
  amses: new Map<string, AmsState>(),
  printing: false,
  amsBusy: false,
  unconfirmed: false,
  sent: [] as string[],
  presets: [] as SlotPresetBody[],
  trayNow: undefined as number | null | undefined,
  choices: CHOICES,
  suggested: null as string | null,
  presetsUnavailable: false,
}

export function reset(): void {
  state.amses = new Map()
  state.printing = false
  state.amsBusy = false
  state.unconfirmed = false
  state.sent = []
  state.presets = []
  state.trayNow = undefined
  state.choices = CHOICES
  state.suggested = null
  state.presetsUnavailable = false
}

/** The AMS state of printer `id`: the H2C's units until `setMockAms` says otherwise. */
export function amsFor(id: string): AmsState {
  let ams = state.amses.get(id)
  if (!ams) {
    ams = { units: seedUnits(), nozzles: H2C_NOZZLES.map((nozzle) => ({ ...nozzle })), sensors: h2cSensors() }
    state.amses.set(id, ams)
  }
  return ams
}

/** Replaces printer `id`'s units and, when given, its nozzles and the sensors it changes. */
export function setMockAms(
  id: string,
  ams: { units: AmsUnitView[]; nozzles?: NozzleView[]; sensors?: Partial<MockSensors> },
): void {
  state.amses.set(id, {
    units: structuredClone(ams.units),
    nozzles: ams.nozzles ?? H2C_NOZZLES.map((nozzle) => ({ ...nozzle })),
    sensors: { ...h2cSensors(), ...ams.sensors },
  })
}

export function setAmsPrinting(on: boolean): void {
  state.printing = on
}

/** Makes the view report the AMS busy (`ams_busy`). */
export function setAmsBusy(on: boolean): void {
  state.amsBusy = on
}

/** Overrides the view's `tray_now` (`null` is a status that did not say); `undefined` derives it. */
export function setAmsTrayNow(value: number | null | undefined): void {
  state.trayNow = value
}

/** Marks only AMS-A's tray `tray` loaded, or none with `null`, on printer `id` (the H2C by default). */
export function setAmsLoaded(tray: number | null, id: string = H2C): void {
  amsFor(id).units.forEach((u) => u.slots.forEach((s) => (s.loaded = u.ams_id === 0 && s.tray_id === tray)))
}

/** Every printer write answers that the printer did not acknowledge it in time. */
export function setAmsUnconfirmed(on: boolean): void {
  state.unconfirmed = on
}

/** The saved-preset bodies the mock was sent, in order. */
export function amsPresetsSaved(): SlotPresetBody[] {
  return state.presets
}

/** What the mock was asked to do, in order (`load 0/1`, `configure 0/3`, …). */
export function amsSent(): string[] {
  return state.sent
}

/** The backend's `preset_model`: the row's model without the "Bambu Lab " brand. */
function modelOf(id: string): string | null {
  const model = printersState().find((row) => row.id === id)?.model
  return model ? model.replace(/^Bambu Lab /, '') : null
}

/** The route's rules (`ams_slots.py` `preset_choices`): no model or no nozzle gives no choices. */
function choicesFor(id: string, slot: SlotView, material: string | null, withSpool: boolean): SlotPresetChoices {
  const model = modelOf(id)
  const nozzle = slot.nozzle_diameter ?? null
  const head = { printer_model: model, nozzle_diameter: nozzle, extruder: slot.extruder ?? null }
  if (state.presetsUnavailable) return { ...head, available: false, suggested: null, choices: [] }
  if (model === null || nozzle === null) return { ...head, available: true, suggested: null, choices: [] }
  const pick = withSpool && state.suggested ? state.choices.find((row) => row.choice.slicer_filament === state.suggested) : undefined
  const suggested = pick ? { ...pick.choice, suggested: true } : null
  const rest = state.choices
    .filter((row) => row !== pick)
    .filter((row) => !row.models || row.models.includes(model))
    .filter((row) => !row.nozzles || row.nozzles.includes(nozzle))
    .filter((row) => material === null || (row.choice.material ?? '').toUpperCase() === material.toUpperCase())
    .map((row) => row.choice)
  return { ...head, available: true, suggested, choices: suggested ? [suggested, ...rest] : rest }
}

function view(id: string): AmsView {
  const { units, nozzles, sensors } = amsFor(id)
  return {
    ...sensors,
    printer_id: id,
    name: printersState().find((row) => row.id === id)?.name ?? 'H2C',
    connected: true,
    state: state.printing ? 'RUNNING' : 'IDLE',
    printing: state.printing,
    ams_busy: state.amsBusy,
    tray_now: state.trayNow !== undefined ? state.trayNow : units[0]?.slots.find((s) => s.loaded) ? 0 : 255,
    printer_model: modelOf(id),
    nozzles,
    units,
  }
}

/** The backend's `ams_slots.py` `GENERIC_FILAMENT_IDS`, as Bambuddy's configure route maps them. */
const GENERIC_FILAMENT_IDS: Record<string, string> = {
  PLA: 'GFL99',
  PETG: 'GFG99',
  ABS: 'GFB99',
  ASA: 'GFB98',
  PC: 'GFC99',
  PA: 'GFN99',
  NYLON: 'GFN99',
  TPU: 'GFU99',
  PVA: 'GFS99',
  HIPS: 'GFS98',
  'PLA-CF': 'GFL98',
  'PETG-CF': 'GFG98',
  'PA-CF': 'GFN98',
  'PETG HF': 'GFG96',
  'PLA SILK': 'GFL96',
  'PLA HIGH SPEED': 'GFL95',
  PCTG: 'GFG97',
  PE: 'GFP99',
  PP: 'GFP97',
}

/** `ams_slots.py` `generic_filament_id`: the whole name, then its first word; "" when none is known. */
function genericFilamentId(material: string): string {
  const name = material.toUpperCase().trim()
  return GENERIC_FILAMENT_IDS[name] ?? GENERIC_FILAMENT_IDS[name.split('-')[0]!.split(' ')[0]!] ?? ''
}

const problem = (status: number, detail: string, code?: string) =>
  HttpResponse.json({ title: detail, status, detail, ...(code ? { code } : {}) }, { status })

/** A saved preset or a label is ScadBuddy's own: the printer needs only a row (`_owner`). */
const noPrinter = (id: string) =>
  printersState().some((row) => row.id === id) ? undefined : problem(404, `no printer ${id}`)

function find(id: string, ams: number, tray: number): SlotView | undefined {
  return amsFor(id).units.find((u) => u.ams_id === ams)?.slots.find((s) => s.tray_id === tray)
}

/** The unlink of a slot's spool: the slot links none after it. */
export function unlinkMockSlot(id: string, ams: number, tray: number): void {
  const slot = find(id, ams, tray)
  if (slot) Object.assign(slot, {
      spool_id: null,
      spool_number: null,
      spool_names: null,
      spool_colour_name: null,
      spool_disagrees: false,
      spool_preset_id: null,
      preset_mismatch: false,
    })
}

export const handlers = [
  http.get('/api/v1/printers/:id/ams', ({ params }) => lanRefusal(String(params.id), FEATURE) ?? HttpResponse.json(view(String(params.id)))),
  http.get('/api/v1/printers/:id/trays/:ams/:tray/preset-choices', ({ params, request }) => {
    const id = String(params.id)
    const refused = lanRefusal(id, FEATURE)
    if (refused) return refused
    const slot = find(id, Number(params.ams), Number(params.tray))
    if (!slot) return problem(422, `no slot ${params.ams}/${params.tray}`)
    const query = new URL(request.url).searchParams
    return HttpResponse.json(choicesFor(id, slot, query.get('material'), query.has('spool_id')))
  }),
  http.post('/api/v1/printers/:id/trays/:ams/:tray/:action', async ({ params, request }) => {
    const id = String(params.id)
    const refused = lanRefusal(id, FEATURE) ?? joined(id, request)
    if (refused) return refused
    const action = String(params.action) as SlotCommandSent['action']
    const ams = Number(params.ams)
    const tray = Number(params.tray)
    const label = ams === 255 ? `External slot ${tray + 1}` : `AMS-A slot ${tray + 1}`
    if (state.printing) {
      return problem(409, `H2C is printing (RUNNING); ${action} the slot once the print has ended`, 'printer_busy')
    }
    const target = find(id, ams, tray)
    if (!target) return problem(409, `H2C reports no ${label}`, 'no_slot')
    const message = state.unconfirmed ? UNCONFIRMED : SENT
    if (action === 'configure') {
      const body = (await request.json()) as SlotConfigureBody
      const colour = (body.colour ?? '#808080').toUpperCase()
      const fromSpool = body.spool_id != null
      Object.assign(target, {
        filled: true,
        material: body.material ?? 'PLA',
        colour: colour.length === 7 ? `${colour}FF` : colour,
        // With no preset, the material's generic filament id, "" for one it has none for
        // (`ams_slots.py` `configure_values`).
        preset_id: body.preset_id || genericFilamentId(body.material ?? 'PLA'),
        preset_name: body.preset_name ?? (fromSpool ? 'Shop PLA' : (body.material ?? 'PLA')),
        nozzle_temp_min: body.nozzle_temp_min ?? 190,
        nozzle_temp_max: body.nozzle_temp_max ?? 230,
      })
      state.sent.push(`${action} ${ams}/${tray}`)
      return commandAnswer(id, request, {
        ams_id: ams,
        tray_id: tray,
        spool_id: body.spool_id ?? null,
        material: target.material!,
        colour: target.colour!,
        preset_id: target.preset_id!,
        preset_name: target.preset_name!,
        preset_source: null,
        nozzle_temp_min: target.nozzle_temp_min!,
        nozzle_temp_max: target.nozzle_temp_max!,
        nozzle_diameter: body.nozzle_diameter ?? '0.4',
        cali_idx: null,
        k_value: null,
        message,
      } satisfies SlotConfigured)
    }
    if (action === 'load') {
      if (!target.filled) return problem(409, `H2C's ${label} holds no spool to load`, 'tray_empty')
      if (!target.material) return problem(409, `H2C's ${label} holds a spool with no filament set; set the slot first`, 'no_filament_set')
      if (target.loaded) return problem(409, `H2C is already loaded from ${label}`, 'already_loaded')
      amsFor(id).units.forEach((u) => u.slots.forEach((s) => (s.loaded = false)))
      target.loaded = true
    }
    if (action === 'unload') {
      if (!target.loaded) return problem(409, `H2C is not loaded from ${label}`, 'not_loaded')
      target.loaded = false
    }
    // As `ams_slots.any_loaded`: a slot shows `loaded`, or `tray_now` names a slot.
    const trayNow = view(id).tray_now
    const anyLoaded = (trayNow != null && trayNow !== 255) || amsFor(id).units.some((u) => u.slots.some((s) => s.loaded))
    if (action === 'refresh' && anyLoaded) {
      return problem(409, 'H2C has filament loaded; unload it before the AMS can read a tag again', 'filament_loaded')
    }
    if (action === 'reset') {
      Object.assign(target, { material: null, colour: null, preset_id: null, preset_name: null })
      // As the route: only a reset the printer acknowledged in this answer clears the saved preset (P43).
      if (message === SENT && answersAtOnce()) target.saved_preset = null
    }
    state.sent.push(`${action} ${ams}/${tray}`)
    return commandAnswer(id, request, { ams_id: ams, tray_id: tray, action, message } satisfies SlotCommandSent)
  }),
  http.put('/api/v1/printers/:id/trays/:ams/:tray/preset', async ({ params, request }) => {
    const refused = noPrinter(String(params.id))
    if (refused) return refused
    const body = (await request.json()) as SlotPresetBody
    state.presets.push(body)
    const target = find(String(params.id), Number(params.ams), Number(params.tray))
    const saved = {
      preset_id: body.preset_id,
      preset_name: body.preset_name,
      tray_info_idx: body.tray_info_idx ?? null,
    } satisfies SavedSlotPreset
    if (target) target.saved_preset = saved
    return HttpResponse.json(saved)
  }),
  http.delete('/api/v1/printers/:id/trays/:ams/:tray/preset', ({ params }) => {
    const refused = noPrinter(String(params.id))
    if (refused) return refused
    const target = find(String(params.id), Number(params.ams), Number(params.tray))
    if (target) target.saved_preset = null
    return new HttpResponse(null, { status: 204 })
  }),
  http.put('/api/v1/printers/:id/ams/:ams/label', async ({ params, request }) => {
    const refused = noPrinter(String(params.id))
    if (refused) return refused
    const { label } = (await request.json()) as { label: string }
    const unit = amsFor(String(params.id)).units.find((u) => u.ams_id === Number(params.ams))
    if (unit) Object.assign(unit, { label, place_name: label })
    return HttpResponse.json({ ams_id: Number(params.ams), label, place: null, place_problem: null } satisfies AmsLabelSaved)
  }),
  http.delete('/api/v1/printers/:id/ams/:ams/label', ({ params }) => {
    const refused = noPrinter(String(params.id))
    if (refused) return refused
    const unit = amsFor(String(params.id)).units.find((u) => u.ams_id === Number(params.ams))
    if (unit) Object.assign(unit, { label: null, place_name: `H2C ${unit.unit}` })
    return HttpResponse.json({ ams_id: Number(params.ams), label: null, place: null, place_problem: null } satisfies AmsLabelSaved)
  }),
]
