import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { getSpoolPresets, setSpoolPresets, type PresetInput } from '../../api/filament'
import { spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { rememberSpoolPreset } from './presetMemory'

/** S-3: a Bambu PLA Basic spool whose type has a preset for ('H2C', '0.4'). */
const S3 = spoolId(3)
const P1S: PresetInput = { printer_model: 'P1S', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL P1S' }
const H2C_02: PresetInput = { printer_model: 'H2C', nozzle_diameter: '0.2', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic 0.2 @BBL H2C' }
const MATTE = { slicer_filament: 'Bambu PLA Matte @BBL H2C', name: 'Bambu PLA Matte @BBL H2C' }

/** The bodies of each `PUT …/presets` the spool is sent. */
let puts: unknown[]
const listen = async ({ request }: { request: Request }) => {
  if (request.method === 'PUT' && new URL(request.url).pathname.endsWith(`/spools/${S3}/presets`)) puts.push(await request.clone().json())
}

beforeEach(() => {
  puts = []
  server.events.on('request:start', listen)
})

afterEach(() => {
  server.events.removeListener('request:start', listen)
})

it('replaces the row of the same key and keeps the other own rows', async () => {
  await setSpoolPresets(S3, [P1S, { ...H2C_02, nozzle_diameter: '0.4', slicer_filament_name: 'old' }, H2C_02])
  puts = []
  await rememberSpoolPreset(S3, { printer_model: 'H2C', nozzle_diameter: '0.4' }, MATTE)
  expect(puts).toEqual([
    [
      P1S,
      { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: MATTE.slicer_filament, slicer_filament_name: MATTE.name },
      H2C_02,
    ],
  ])
})

it('adds a row for a new key', async () => {
  await setSpoolPresets(S3, [P1S])
  puts = []
  await rememberSpoolPreset(S3, { printer_model: 'H2C', nozzle_diameter: '0.4' }, MATTE)
  expect(puts).toEqual([
    [P1S, { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: MATTE.slicer_filament, slicer_filament_name: MATTE.name }],
  ])
})

it('sends no type row', async () => {
  // S-3 has no own rows; its type gives ('H2C', '0.4').
  await rememberSpoolPreset(S3, { printer_model: 'P1S', nozzle_diameter: '0.4' }, { slicer_filament: 'GFA00', name: 'Bambu PLA Basic @BBL P1S' })
  expect(puts).toEqual([[P1S]])
})

it('reads again and keeps an edit that came between its read and its write (#9225)', async () => {
  await setSpoolPresets(S3, [P1S])
  const before = await getSpoolPresets(S3)
  // The first read is from before another tab added the P1S row: its version is stale.
  let stale = true
  server.use(
    http.get('*/filament/spools/:id/presets', () => {
      if (!stale) return undefined
      stale = false
      return HttpResponse.json(before.filter((row) => !row.overridden), { headers: { ETag: '"before"' } })
    }),
  )
  puts = []
  await rememberSpoolPreset(S3, { printer_model: 'H2C', nozzle_diameter: '0.4' }, MATTE)
  const matte = { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: MATTE.slicer_filament, slicer_filament_name: MATTE.name }
  // The stale write was refused (412); the second is built from a fresh read.
  expect(puts).toEqual([[matte], [P1S, matte]])
})
