import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { setSpoolPresets, type PresetInput } from '../../api/filament'
import type { AmsView, SlotView } from '../../api/types'
import { spoolId } from '../../mocks/features/filament/seed'
import { H2C, H2C_SPOOL_ID, amsFor, dryingHt, setAmsBusy, setAmsPrinting, setAmsUnconfirmed, setMockAms, setMockPresetChoices, setMockSuggested } from '../../mocks/features/printerAmsSlots'
import { setLanLinked, setMockPrinterModel } from '../../mocks/features/printers'
import { PRINTERS_NOW, setPrintersNow } from '../../mocks/features/printersNow'
import { mockSettings } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { PrintersPage } from '../../pages/PrintersPage'
import { Route, Routes } from 'react-router'

/** The Printers page at both of its routes: with no id it goes to the chosen printer's. */
function Printers() {
  return (
    <Routes>
      <Route path="/printers" element={<PrintersPage />} />
      <Route path="/printers/:printerId" element={<PrintersPage />} />
    </Routes>
  )
}
import { renderPage } from '../../test/utils'
import { clearToasts, getToasts } from '../../lib/toast'
import { REMEMBER_ATTEMPTS } from './presetMemory'

/** The H2C row's card, as `printersNow.ts` names it. */
const H2C_NAME = '3DP-31B-598'
/** S-3: a Bambu PLA Basic spool. */
const S3 = spoolId(3)
const BASIC = 'Bambu PLA Basic @BBL H2C'
const MATTE = 'Bambu PLA Matte @BBL H2C'
const P1S_ROW: PresetInput = { printer_model: 'P1S', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL P1S' }

/** The bodies of the requests that match `method` and end with `suffix`, as they leave. */
let sent: { method: string; path: string; search: URLSearchParams; body: unknown; key: string | null }[]
const listen = async ({ request }: { request: Request }) => {
  const body = request.method === 'GET' ? null : await request.clone().json().catch(() => null)
  const url = new URL(request.url)
  sent.push({ method: request.method, path: url.pathname, search: url.searchParams, body, key: request.headers.get('Idempotency-Key') })
}
const bodies = (method: string, suffix: string) => sent.filter((one) => one.method === method && one.path.endsWith(suffix)).map((one) => one.body)

beforeEach(() => {
  sent = []
  server.events.on('request:start', listen)
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
})

afterEach(() => {
  clearToasts()
  server.events.removeListener('request:start', listen)
  vi.restoreAllMocks()
})

const card = () => screen.findByRole('region', { name: H2C_NAME })
const swatch = async (label: string) => within(await card()).findByRole('button', { name: new RegExp(`^${label}(?!\\d)`) })

/** Renders the page and opens the swatch of `label`; answers the dialog. */
async function open(label: string) {
  const view = renderPage(<Printers />, { route: '/printers' })
  await view.user.click(await swatch(label))
  const dialog = await screen.findByRole('dialog', { name: `${label} on ${H2C_NAME}` })
  return { ...view, dialog }
}

/** Picks S-3 (a PLA spool) in the spool picker, which lists the spools of the slot material. */
async function pickS3(user: ReturnType<typeof renderPage>['user'], dialog: HTMLElement) {
  await user.click(await within(dialog).findByRole('radio', { name: /^S-3 / }))
}

it('sets a slot from a spool in three clicks', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() => expect(bodies('POST', '/trays/0/2/configure')).toEqual([{ spool_id: S3 }]))
  const third = await swatch('AMS-A slot 3')
  await waitFor(() => expect(third).toHaveAttribute('title', 'Shop PLA'))
})

it('opens the spool picker with the slot material as the search', async () => {
  const { dialog } = await open('AMS-A slot 2')
  expect(await within(dialog).findByRole('searchbox', { name: 'Find a spool' })).toHaveValue('PETG')
})

it('shows the spool preset first and marks it suggested', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)

  const rows = within(await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })).getAllByRole('radio')
  expect(rows[0]).toHaveAccessibleName(expect.stringContaining(BASIC))
  expect(rows[0]).toHaveAccessibleName(expect.stringContaining('Suggested'))
  expect(rows.slice(1).some((row) => /Suggested/.test(row.textContent ?? ''))).toBe(false)
})

it('offers the list with no suggestion', async () => {
  setMockSuggested(null)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)

  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  expect(within(dialog).queryByText('Suggested')).toBeNull()
  expect(within(dialog).queryByRole('switch', { name: 'Remember for this spool' })).toBeNull()
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  expect(within(dialog).getByRole('switch', { name: 'Remember for this spool' })).toBeChecked()
})

it('sets a slot from a preset with its temperatures', async () => {
  setMockPresetChoices([
    {
      choice: {
        slicer_filament: 'Shop PLA Warm',
        name: 'Shop PLA Warm',
        source: 'scadbuddy',
        preset_id: 'GFL99',
        material: 'PLA',
        nozzle_temp_min: 200,
        nozzle_temp_max: 240,
        suggested: false,
      },
    },
  ])
  const { user, dialog } = await open('AMS-A slot 3')
  await user.click(within(dialog).getByRole('radio', { name: 'Choose a preset' }))
  await user.click(await within(dialog).findByRole('radio', { name: /^Shop PLA Warm/ }))
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() =>
    expect(bodies('POST', '/trays/0/2/configure')).toEqual([
      {
        material: 'PLA',
        colour: '#E83100FF',
        preset_id: 'GFL99',
        preset_name: 'Shop PLA Warm',
        nozzle_temp_min: 200,
        nozzle_temp_max: 240,
      },
    ]),
  )
})

it('remembers a preset that differs from the suggestion', async () => {
  await setSpoolPresets(S3, [P1S_ROW])
  sent = []
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  expect(within(dialog).getByRole('switch', { name: 'Remember for this spool' })).toBeChecked()
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() => expect(bodies('PUT', `/spools/${S3}/presets`)).toHaveLength(1))
  expect(bodies('POST', '/trays/0/2/configure')).toEqual([{ spool_id: S3, preset_id: 'GFA01', preset_name: MATTE }])
  expect(bodies('PUT', `/spools/${S3}/presets`)).toEqual([
    [P1S_ROW, { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: MATTE, slicer_filament_name: MATTE }],
  ])
  // A configure the printer confirmed closes the dialog.
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
})

it('with the toggle off writes no spool preset', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  await user.click(within(dialog).getByRole('switch', { name: 'Remember for this spool' }))
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  expect(getToasts().map((one) => one.title)).toContainEqual(expect.stringMatching(/^Set AMS-A slot 3: PLA/))
  expect(bodies('POST', '/trays/0/2/configure')).toHaveLength(1)
  expect(bodies('PUT', `/spools/${S3}/presets`)).toEqual([])
})

it('keeps the configured slot when an older read lands late', async () => {
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  // The slots as they are now: the read the dialog starts answers this, once released.
  const before = await api.printerAms(H2C)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get(
      '/api/v1/printers/:id/ams',
      async () => {
        await held
        return HttpResponse.json(before satisfies AmsView)
      },
      { once: true },
    ),
  )
  const reads = vi.spyOn(api, 'printerAms')
  // Opening the dialog reads the slots again (`refresh`): that read is held.
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  await waitFor(() => expect(reads).toHaveBeenCalled())
  const stale = reads.mock.results[0]!.value as Promise<AmsView>
  await pickS3(user, dialog)
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))
  await waitFor(() => expect(third).toHaveAttribute('title', 'Shop PLA'))

  release()
  await act(async () => {
    await stale
  })
  expect(third).toHaveAttribute('title', 'Shop PLA')
  expect(within(third).queryByText('Bambu PLA Matte')).toBeNull()
})

it('opens Advanced when the printer has no model', async () => {
  setMockPrinterModel(H2C, null)
  const { dialog } = await open('AMS-A slot 3')

  expect(await within(dialog).findByText(/This printer has no model/)).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true')
  expect(within(dialog).getByRole('textbox', { name: 'Preset id' })).toBeInTheDocument()
  expect(within(dialog).getByRole('spinbutton', { name: 'Nozzle min (°C)' })).toBeInTheDocument()
})

it('opens locked while the AMS is busy, and unlocks when its read answers', async () => {
  setAmsBusy(true)
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  setAmsBusy(false)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get(
      '/api/v1/printers/:id/ams',
      async () => {
        await held
        return HttpResponse.json(await api.printerAms(H2C))
      },
      { once: true },
    ),
  )
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  await pickS3(user, dialog)
  expect(within(dialog).getByText('The AMS is busy. Slot changes wait until it is idle.')).toHaveAttribute('role', 'status')
  expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeDisabled()

  release()
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeEnabled())
  expect(within(dialog).queryByText('The AMS is busy. Slot changes wait until it is idle.')).toBeNull()
})

it('locks when a print starts while the dialog is open', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeEnabled())

  setAmsPrinting(true)
  // The tab shows again: the card reads its slots at once.
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeDisabled())
  expect(within(dialog).getByText(`${H2C_NAME} is printing. Slot changes wait until the print has ended.`)).toBeInTheDocument()
})

it('locks the setting and the reset of a drying unit, with the API refusal, and still loads', async () => {
  setMockAms(H2C, { units: [...amsFor(H2C).units, dryingHt()] })
  const { dialog } = await open('HT-A')

  expect(within(dialog).getByText('HT-A is drying (137 min left). Set the slot when drying ends, or stop the drying first.')).toHaveAttribute('role', 'status')
  expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeDisabled()
  const commands = within(dialog).getByRole('region', { name: 'Commands for HT-A' })
  expect(within(commands).getByRole('button', { name: 'Reset' })).toBeDisabled()
  expect(within(commands).getByRole('button', { name: 'Load' })).toBeEnabled()
})

it('opens the hand way for an empty slot', async () => {
  const { dialog } = await open('AMS-A slot 4')
  expect(await within(dialog).findByRole('searchbox', { name: 'Find a spool' })).toHaveValue('')
})

it('sends no preset with no material for an empty slot', async () => {
  setMockPresetChoices([
    {
      choice: { slicer_filament: 'Odd', name: 'Odd', source: 'scadbuddy', preset_id: 'GFL99', material: null, nozzle_temp_min: 200, nozzle_temp_max: 240, suggested: false },
    },
  ])
  const { user, dialog } = await open('AMS-A slot 4')
  await user.click(within(dialog).getByRole('radio', { name: 'Choose a preset' }))
  await user.type(within(dialog).getByRole('textbox', { name: 'Colour' }), '#00AE42')
  await user.click(await within(dialog).findByRole('radio', { name: /^Odd/ }))
  expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeDisabled()
})

it('opens a remembered scan way paused, not the hand way', async () => {
  server.use(http.get('/api/v1/settings', () => HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'list', way: 'scan', remember: true } })))
  const { dialog } = await open('AMS-A slot 3')
  await waitFor(() => expect(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' })).toHaveAttribute('aria-checked', 'true'))
  expect(within(dialog).getByRole('button', { name: 'Start scan' })).toBeInTheDocument()
  expect(within(dialog).queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
})

it('shows a tagged slot’s values and asks nothing', async () => {
  const { dialog } = await open('AMS-A slot 1')
  const values = within(dialog).getByRole('region', { name: 'The values from the tag' })
  expect(within(values).getByText('PLA')).toBeInTheDocument()
  expect(within(values).getByText('Bambu PLA Basic')).toBeInTheDocument()
  expect(within(values).getByText('190–230 °C')).toBeInTheDocument()
  expect(within(dialog).queryByRole('radio', { name: 'Choose a spool' })).toBeNull()
  expect(within(dialog).queryByRole('radio', { name: 'Choose a preset' })).toBeNull()
  expect(within(dialog).queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
  expect(within(dialog).queryByRole('button', { name: 'Set slot' })).toBeNull()
  expect(within(dialog).getByRole('button', { name: 'Read the tag again' })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Unload' })).toBeInTheDocument()
})

it('uses the spool preset in one click', async () => {
  const { user, dialog } = await open('AMS-A slot 2')
  expect(within(dialog).getByText('GFA00')).toBeInTheDocument()
  await user.click(within(dialog).getByRole('button', { name: 'Use the spool’s preset' }))

  await waitFor(() => expect(bodies('POST', '/trays/0/1/configure')).toEqual([{ spool_id: H2C_SPOOL_ID }]))
})

it('asks before it unloads and sends once', async () => {
  const { user, dialog } = await open('AMS-A slot 1')
  await user.click(within(dialog).getByRole('button', { name: 'Unload' }))
  expect(within(dialog).getByText(`Unload AMS-A slot 1 on ${H2C_NAME}?`)).toBeInTheDocument()
  expect(bodies('POST', '/trays/0/0/unload')).toEqual([])
  await user.click(within(dialog).getByRole('button', { name: 'Confirm unload' }))

  expect(await within(dialog).findByText('Unload: sent to AMS-A slot 1.')).toBeInTheDocument()
  const unloads = sent.filter((one) => one.method === 'POST' && one.path.endsWith('/trays/0/0/unload'))
  expect(unloads).toHaveLength(1)
  expect(unloads[0]!.key).toEqual(expect.any(String))
})

it('turns the writes off while the printer prints', async () => {
  setAmsPrinting(true)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)

  expect(within(dialog).getByText(`${H2C_NAME} is printing. Slot changes wait until the print has ended.`)).toHaveAttribute('role', 'status')
  expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeDisabled()
  const commands = within(dialog).getByRole('region', { name: 'Commands for AMS-A slot 3' })
  const buttons = within(commands).getAllByRole('button')
  expect(buttons.map((button) => button.textContent)).toEqual(['Load', 'Read the tag again', 'Reset'])
  for (const button of buttons) expect(button).toBeDisabled()
})

it('names the spool preset by name when the listed choices hold it', async () => {
  setMockPresetChoices([
    {
      choice: { slicer_filament: 'Spool PETG', name: 'Spool PETG @BBL H2C', source: 'system', preset_id: 'GFA00', material: 'PETG', nozzle_temp_min: 230, nozzle_temp_max: 260, suggested: false },
    },
  ])
  const { dialog } = await open('AMS-A slot 2')
  expect(await within(dialog).findByText('Spool PETG @BBL H2C')).toBeInTheDocument()
  expect(within(dialog).queryByText('GFA00')).toBeNull()
})

it('keeps the spool and the preset ways on a mismatch slot', async () => {
  const { dialog } = await open('AMS-A slot 2')
  expect(within(dialog).getByRole('button', { name: 'Use the spool’s preset' })).toBeInTheDocument()
  expect(within(dialog).getByRole('radio', { name: 'Choose a spool' })).toBeInTheDocument()
  expect(within(dialog).getByRole('radio', { name: 'Choose a preset' })).toBeInTheDocument()
})

it('closes only the question on Escape', async () => {
  const { user, dialog } = await open('AMS-A slot 1')
  await user.click(within(dialog).getByRole('button', { name: 'Unload' }))
  expect(within(dialog).getByRole('button', { name: 'Confirm unload' })).toHaveFocus()
  await user.keyboard('{Escape}')

  expect(within(dialog).queryByText(`Unload AMS-A slot 1 on ${H2C_NAME}?`)).toBeNull()
  expect(screen.getByRole('dialog', { name: `AMS-A slot 1 on ${H2C_NAME}` })).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Unload' })).toHaveFocus()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('gives the focus back to the action once its command answers', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  await user.click(within(dialog).getByRole('button', { name: 'Reset' }))
  const confirm = within(dialog).getByRole('button', { name: 'Confirm reset' })
  expect(confirm).toHaveAttribute('data-variant', 'destructive')
  await user.click(confirm)

  expect(await within(dialog).findByText('Reset: sent to AMS-A slot 3.')).toBeInTheDocument()
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Reset' })).toHaveFocus())
})

it('says a reset kept the saved preset, from a read after it', async () => {
  setAmsUnconfirmed(true)
  const { user, dialog } = await open('AMS-A slot 2')
  await user.click(within(dialog).getByRole('button', { name: 'Reset' }))
  await user.click(within(dialog).getByRole('button', { name: 'Confirm reset' }))

  expect(
    await within(dialog).findByText(
      'Reset: sent to AMS-A slot 2; the printer did not confirm it. Read the AMS before you send it again. Its saved preset Bambu PETG Basic @BBL H2C was kept; use “Clear saved preset” to clear it.',
    ),
  ).toBeInTheDocument()
  expect(bodies('POST', '/trays/0/1/reset')).toHaveLength(1)
})

it('clears the saved preset after one confirm', async () => {
  const { user, dialog } = await open('AMS-A slot 2')
  await user.click(within(dialog).getByRole('button', { name: 'Clear saved preset' }))
  expect(bodies('DELETE', '/trays/0/1/preset')).toEqual([])
  const confirm = within(dialog).getByRole('button', { name: 'Confirm clear' })
  expect(confirm).toHaveAttribute('data-variant', 'destructive')
  await user.click(confirm)

  expect(await within(dialog).findByText('Cleared the saved preset of AMS-A slot 2.')).toBeInTheDocument()
  expect(bodies('DELETE', '/trays/0/1/preset')).toHaveLength(1)
  await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Clear saved preset' })).toBeNull())
  // The Clear button is gone: the focus goes to the first action that takes a press, not the body.
  const commands = within(dialog).getByRole('region', { name: 'Commands for AMS-A slot 2' })
  await waitFor(() => expect(within(commands).getAllByRole('button').find((button) => !button.hasAttribute('disabled'))).toHaveFocus())
})

it('turns the commands off while a configure runs', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.post('/api/v1/printers/:id/trays/:ams/:tray/configure', async () => {
      await held
    }),
  )
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  const commands = within(dialog).getByRole('region', { name: 'Commands for AMS-A slot 3' })
  await waitFor(() => expect(within(commands).getByRole('button', { name: 'Reset' })).toBeDisabled())
  release()
  // The held answer falls through to the mock, which confirms it: the dialog closes.
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
})

it('turns "Set slot" off while a command runs', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.post('/api/v1/printers/:id/trays/:ams/:tray/reset', async () => {
      await held
    }),
  )
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeEnabled())
  await user.click(within(dialog).getByRole('button', { name: 'Reset' }))
  await user.click(within(dialog).getByRole('button', { name: 'Confirm reset' }))

  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeDisabled())
  release()
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Set slot' })).toBeEnabled())
})

/** The H2C's AMS-A as the mock holds it, with `change` made to the slot of `tray`. */
async function withSlot(tray: number, change: Partial<SlotView>) {
  const before = await api.printerAms(H2C)
  const units = before.units.map((unit) =>
    unit.ams_id !== 0 ? unit : { ...unit, slots: unit.slots.map((one) => (one.tray_id === tray ? { ...one, ...change } : one)) },
  )
  setMockAms(H2C, { units, nozzles: before.nozzles })
}

/** Holds each slots read from now until the returned function runs; a held read then goes on to the mock. */
function holdReads() {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get('/api/v1/printers/:id/ams', async () => {
      await held
    }),
  )
  return release
}

it('asks for a colour on an empty slot with a stale tray colour', async () => {
  await withSlot(3, { colour: '#123456FF' })
  const { user, dialog } = await open('AMS-A slot 4')
  await user.click(within(dialog).getByRole('radio', { name: 'Choose a preset' }))
  await user.type(within(dialog).getByRole('textbox', { name: 'Colour' }), '#00AE42')
  await user.click(await within(dialog).findByRole('radio', { name: /^Shop PLA/ }))
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() => expect(bodies('POST', '/trays/0/3/configure')).toEqual([expect.objectContaining({ colour: '#00AE42' })]))
})

it('lists only the spool material’s presets, with the suggestion first', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)

  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  expect(within(group).getAllByRole('radio')[0]).toHaveAccessibleName(expect.stringContaining('Suggested'))
  expect(within(group).getByRole('radio', { name: /Bambu PLA Matte @BBL H2C/ })).toBeInTheDocument()
  expect(within(group).queryByRole('radio', { name: /PETG/ })).toBeNull()
  const spoolReads = sent.filter((one) => one.method === 'GET' && one.path.endsWith('/trays/0/2/preset-choices') && one.search.has('spool_id'))
  expect(spoolReads.map((one) => one.search.get('material'))).toContain('PLA')
})

it('lists every fitting preset for a spool of unknown material', async () => {
  const { user, dialog } = await open('AMS-A slot 4')
  await user.click(await within(dialog).findByRole('radio', { name: /^S-7 / }))

  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-7' })
  expect(within(group).getByRole('radio', { name: /Bambu PETG Basic @BBL H2C/ })).toBeInTheDocument()
  expect(within(group).getByRole('radio', { name: /Bambu PLA Basic @BBL H2C/ })).toBeInTheDocument()
  const spoolReads = sent.filter((one) => one.method === 'GET' && one.path.endsWith('/trays/0/3/preset-choices') && one.search.has('spool_id'))
  expect(spoolReads.length).toBeGreaterThan(0)
  expect(spoolReads.some((one) => one.search.has('material'))).toBe(false)
})

it('builds the written view on a read that landed while the configure ran', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.post('/api/v1/printers/:id/trays/:ams/:tray/configure', async () => {
      await held
    }),
  )
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  const fourth = await swatch('AMS-A slot 4')
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  await pickS3(user, dialog)
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))
  await waitFor(() => expect(bodies('POST', '/trays/0/2/configure')).toHaveLength(1))

  // A read lands while the configure runs: slot 4 now holds filament.
  await withSlot(3, { filled: true, material: 'ABS', colour: '#202020FF', preset_name: 'Shop ABS' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(fourth).toHaveAttribute('title', 'Shop ABS'))
  const releaseReads = holdReads()
  release()

  await waitFor(() => expect(third).toHaveAttribute('title', 'Shop PLA'))
  expect(fourth).toHaveAttribute('title', 'Shop ABS')
  releaseReads()
})

it('shows a spool whose filament nobody set as in its slot, with no load (#11783)', async () => {
  await withSlot(3, { filled: true, material: null, colour: null, preset_id: null, preset_name: null, spool_id: S3, spool_number: 3 })
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const fourth = await swatch('AMS-A slot 4')
  expect(within(fourth).getByTestId('slot-spool')).toHaveTextContent('S-3')
  expect(within(fourth).getByText('Filament not set')).toBeInTheDocument()

  await user.click(fourth)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 4 on ${H2C_NAME}` })
  expect(within(dialog).getByText('It holds a spool, but its filament is not set.')).toBeInTheDocument()
  expect(within(dialog).queryByRole('button', { name: /^Load/ })).toBeNull()
  expect(within(dialog).getByRole('button', { name: 'Reset' })).toBeInTheDocument()
})

it('shows the refusal of a load when the slot lost its filament since the read (#11819)', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  await within(dialog).findByRole('button', { name: 'Load' })
  await withSlot(2, { material: null, colour: null, preset_id: null, preset_name: null })
  await user.click(within(dialog).getByRole('button', { name: 'Load' }))
  await user.click(within(dialog).getByRole('button', { name: 'Confirm load' }))

  expect(await within(dialog).findByText(/holds a spool with no filament set; set the slot first/)).toBeInTheDocument()
  expect(bodies('POST', '/trays/0/2/load')).toHaveLength(1)
  expect(within(dialog).queryByText(/^Load: sent/)).toBeNull()
})

it('drops the old spool’s mismatch when another spool sets the slot', async () => {
  await withSlot(2, { spool_id: '00000000-0000-4000-8000-0000000000e9', spool_number: 9, spool_preset_id: 'GFA01', preset_mismatch: true })
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  expect(within(third).getByRole('img', { name: 'Preset does not match the spool' })).toBeInTheDocument()
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  await pickS3(user, dialog)
  const releaseReads = holdReads()
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() => expect(third).toHaveAttribute('title', 'Shop PLA'))
  expect(within(third).queryByRole('img', { name: 'Preset does not match the spool', hidden: true })).toBeNull()
  releaseReads()
})

it('keeps the dialog open with its message when the printer does not confirm', async () => {
  setAmsUnconfirmed(true)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  expect(await within(dialog).findByText(/the printer did not confirm it/)).toBeInTheDocument()
  expect(dialog).toBeInTheDocument()
  expect(getToasts()).toEqual([])
})

it('keeps the dialog open when the slot’s saved preset is not written', async () => {
  server.use(http.put('/api/v1/printers/:id/trays/:ams/:tray/preset', () => HttpResponse.json({ detail: 'The store refused the write.' }, { status: 409 })))
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  expect(await within(dialog).findByText(/The slot’s saved preset was not changed/)).toBeInTheDocument()
  expect(bodies('POST', '/trays/0/2/configure')).toHaveLength(1)
  expect(dialog).toBeInTheDocument()
  expect(getToasts()).toEqual([])
})

it('keeps the dialog open when the spool does not remember the preset', async () => {
  server.use(http.put('/api/v1/filament/spools/:id/presets', () => HttpResponse.json({ detail: 'The store refused the write.' }, { status: 409 })))
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  expect(within(dialog).getByRole('switch', { name: 'Remember for this spool' })).toBeChecked()
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  expect(await within(dialog).findByText(/S-3 does not remember the preset/)).toBeInTheDocument()
  expect(bodies('POST', '/trays/0/2/configure')).toEqual([{ spool_id: S3, preset_id: 'GFA01', preset_name: MATTE }])
  expect(dialog).toBeInTheDocument()
  expect(getToasts()).toEqual([])
})

it('says the spool does not remember the preset when every retry meets another edit', async () => {
  let writes = 0
  server.use(
    http.put('/api/v1/filament/spools/:id/presets', () => {
      writes += 1
      return HttpResponse.json(
        { detail: "the spool's presets changed since they were read: read them again", code: 'presets_changed' },
        { status: 412 },
      )
    }),
  )
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  expect(
    await within(dialog).findByText(/S-3 does not remember the preset: the spool's presets changed since they were read/),
  ).toBeInTheDocument()
  expect(writes).toBe(REMEMBER_ATTEMPTS)
  expect(getToasts()).toEqual([])
})

/** Opens Advanced in `dialog` and answers its form. */
async function advanced(user: ReturnType<typeof renderPage>['user'], dialog: HTMLElement) {
  await user.click(within(dialog).getByRole('button', { name: 'Advanced' }))
  return within(dialog).findByRole('form', { name: 'Values to send' })
}

it('starts Advanced from the chosen spool and its preset, and sends the spool with the changed values', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  const form = await advanced(user, dialog)

  expect(within(form).getByText(new RegExp(`values of S-3 and ${BASIC}`))).toBeInTheDocument()
  expect(within(form).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA00')
  expect(within(form).getByRole('textbox', { name: 'Material' })).toHaveValue('PLA')
  const high = within(form).getByRole('spinbutton', { name: 'Nozzle max (°C)' })
  await user.clear(high)
  await user.type(high, '235')
  expect(within(form).getByRole('status')).toHaveTextContent('You changed the nozzle max.')
  await user.click(within(form).getByRole('button', { name: 'Set slot with these values' }))

  await waitFor(() => expect(bodies('POST', '/trays/0/2/configure')).toHaveLength(1))
  expect(bodies('POST', '/trays/0/2/configure')[0]).toMatchObject({ spool_id: S3, preset_id: 'GFA00', preset_name: BASIC, nozzle_temp_max: 235 })
})

it('sends nothing when Enter is pressed in Find a preset', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  await user.type(within(form).getByRole('searchbox', { name: 'Find a preset' }), 'shop{Enter}')

  expect(await within(form).findByRole('radiogroup', { name: 'Presets found' })).toBeInTheDocument()
  expect(bodies('POST', '/trays/0/2/configure')).toEqual([])
  expect(dialog).toBeInTheDocument()
})

it('fills the values from a preset found in Advanced, and undoes the change', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  await user.type(within(form).getByRole('searchbox', { name: 'Find a preset' }), 'petg')
  const rows = await within(form).findByRole('radiogroup', { name: 'Presets found' })
  await user.click(within(rows).getByRole('radio', { name: /^Bambu PETG Basic @BBL H2C/ }))

  expect(within(form).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFG00')
  expect(within(form).getByRole('textbox', { name: 'Material' })).toHaveValue('PETG')
  expect(within(form).getByRole('spinbutton', { name: 'Nozzle min (°C)' })).toHaveValue(230)
  await user.click(within(form).getByRole('button', { name: 'Undo my changes' }))
  expect(within(form).getByRole('textbox', { name: 'Preset id' })).not.toHaveValue('GFG00')
})

it('fills the temperatures from an older version of a ScadBuddy preset', async () => {
  server.use(
    http.get('/api/v1/filament/presets/1', () =>
      HttpResponse.json({
        id: 1,
        name: 'Shop PLA',
        version: 2,
        document: { nozzle_temperature_range_low: ['200'], nozzle_temperature_range_high: ['240'] },
        versions: [
          { version: 2, sha256: 'b', made_by: 'edit', made_at: '2026-11-30T10:00:00Z', fetch_run_id: null, bb_updated_at: null },
          { version: 1, sha256: 'a', made_by: 'copy', made_at: '2026-11-29T10:00:00Z', fetch_run_id: null, bb_updated_at: null },
        ],
      }),
    ),
    http.get('/api/v1/filament/presets/1/diff', () =>
      HttpResponse.json({ preset_id: 1, from_version: 1, to_version: 2, changes: [{ key: 'nozzle_temperature_range_high', before: ['225'], after: ['240'] }] }),
    ),
  )
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  await user.type(within(form).getByRole('searchbox', { name: 'Find a preset' }), 'shop')
  await user.click(within(await within(form).findByRole('radiogroup', { name: 'Presets found' })).getByRole('radio', { name: /^Shop PLA/ }))

  const versions = await within(form).findByRole('combobox', { name: 'Preset version' })
  await user.click(versions)
  await user.click(await screen.findByRole('option', { name: /^Version 1,/ }))

  await waitFor(() => expect(within(form).getByRole('spinbutton', { name: 'Nozzle max (°C)' })).toHaveValue(225))
  expect(within(form).getByRole('spinbutton', { name: 'Nozzle min (°C)' })).toHaveValue(200)
  expect(within(form).getByRole('link', { name: 'Compare the versions' })).toHaveAttribute('href', '/filament/presets/1')
})

it('drops the mismatch once the spool remembers the sent preset', async () => {
  setMockSuggested(BASIC)
  await withSlot(2, { spool_id: S3, spool_number: 3, spool_preset_id: 'GFA00', preset_mismatch: true })
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  expect(within(third).getByRole('img', { name: 'Preset does not match the spool' })).toBeInTheDocument()
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  const releaseReads = holdReads()
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))

  await waitFor(() => expect(bodies('PUT', `/spools/${S3}/presets`)).toHaveLength(1))
  expect(bodies('POST', '/trays/0/2/configure')).toEqual([{ spool_id: S3, preset_id: 'GFA01', preset_name: MATTE }])
  // A confirmed set closes the dialog; its toast says what the spool now suggests.
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  expect(getToasts().map((one) => one.title)).toContainEqual(expect.stringMatching(/now suggests/))
  expect(within(third).queryByRole('img', { name: 'Preset does not match the spool' })).toBeNull()
  releaseReads()
})

it('builds the remembered view on a read that landed after the configure answered (#9697)', async () => {
  setMockSuggested(BASIC)
  await withSlot(2, { spool_id: S3, spool_number: 3, spool_preset_id: 'GFA00', preset_mismatch: true })
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.put('/api/v1/filament/spools/:id/presets', async () => {
      await held
    }),
  )
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  const fourth = await swatch('AMS-A slot 4')
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))
  // The configure answered; the spool's preset write is held.
  await waitFor(() => expect(bodies('PUT', `/spools/${S3}/presets`)).toHaveLength(1))

  // A read lands before the spool remembers the preset: slot 4 now holds filament.
  await withSlot(3, { filled: true, material: 'ABS', colour: '#202020FF', preset_name: 'Shop ABS' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(fourth).toHaveAttribute('title', 'Shop ABS'))
  expect(within(third).getByRole('img', { name: 'Preset does not match the spool' })).toBeInTheDocument()
  const releaseReads = holdReads()
  release()

  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  expect(third).toHaveAttribute('title', MATTE)
  expect(within(third).queryByRole('img', { name: 'Preset does not match the spool' })).toBeNull()
  expect(fourth).toHaveAttribute('title', 'Shop ABS')
  releaseReads()
})

it('fills Advanced again from a new read while nothing is changed', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  const material = within(form).getByRole('textbox', { name: 'Material' })
  expect(material).toHaveValue('PLA')

  await withSlot(2, { material: 'PETG', preset_name: 'Shop PETG' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(material).toHaveValue('PETG'))
  expect(within(form).queryByRole('button', { name: 'Use the new values' })).toBeNull()
})

it('keeps the changes in Advanced when the slot is read again with new values', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  const material = within(form).getByRole('textbox', { name: 'Material' })
  const high = within(form).getByRole('spinbutton', { name: 'Nozzle max (°C)' })
  await user.clear(high)
  await user.type(high, '235')

  // A new read: the slot holds another material.
  await withSlot(2, { material: 'PETG', preset_name: 'Shop PETG' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(within(form).getByRole('status')).toHaveTextContent('Your changes stay.'))
  expect(high).toHaveValue(235)
  expect(material).toHaveValue('PLA')

  await user.click(within(form).getByRole('button', { name: 'Use the new values' }))
  expect(material).toHaveValue('PETG')
  expect(high).not.toHaveValue(235)
  expect(within(form).getByRole('status')).toBeEmptyDOMElement()
})

it('keeps the changes in Advanced when the spool’s suggestion answers late', async () => {
  setMockSuggested(BASIC)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get('/api/v1/printers/:id/trays/:ams/:tray/preset-choices', async ({ request }) => {
      // The spool's read waits; a held read then goes on to the mock.
      if (new URL(request.url).searchParams.has('spool_id')) await held
    }),
  )
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const form = await advanced(user, dialog)
  const presetId = within(form).getByRole('textbox', { name: 'Preset id' })
  expect(presetId).toHaveValue('')
  const high = within(form).getByRole('spinbutton', { name: 'Nozzle max (°C)' })
  await user.clear(high)
  await user.type(high, '235')

  release()
  await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await waitFor(() => expect(within(form).getByRole('status')).toHaveTextContent('Your changes stay.'))
  expect(high).toHaveValue(235)
  expect(presetId).toHaveValue('')

  await user.click(within(form).getByRole('button', { name: 'Use the new values' }))
  expect(presetId).toHaveValue('GFA00')
})

it('fills Advanced again when the user picks another preset for the spool after a change', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  const form = await advanced(user, dialog)
  expect(within(form).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA00')
  const high = within(form).getByRole('spinbutton', { name: 'Nozzle max (°C)' })
  const start = Number((high as HTMLInputElement).value)
  expect(start).toBeGreaterThan(0)
  expect(start).not.toBe(235)
  await user.clear(high)
  await user.type(high, '235')

  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  const filled = await within(dialog).findByRole('form', { name: 'Values to send' })
  await waitFor(() => expect(within(filled).getByText(new RegExp(`values of S-3 and ${MATTE}`))).toBeInTheDocument())
  expect(within(filled).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA01')
  // The refilled form starts again from the spool and its row, not from the edit.
  expect(within(filled).getByRole('spinbutton', { name: 'Nozzle max (°C)' })).toHaveValue(start)
  expect(within(filled).queryByRole('button', { name: 'Use the new values' })).toBeNull()
})

it('fills Advanced again when the user picks another preset row after a change', async () => {
  const row = (name: string, presetId: string, high: number) => ({
    choice: { slicer_filament: name, name, source: 'scadbuddy' as const, preset_id: presetId, material: 'PLA', nozzle_temp_min: 200, nozzle_temp_max: high, suggested: false },
  })
  setMockPresetChoices([row('Shop PLA Warm', 'GFL98', 240), row('Shop PLA Cool', 'GFL99', 220)])
  const { user, dialog } = await open('AMS-A slot 3')
  await user.click(within(dialog).getByRole('radio', { name: 'Choose a preset' }))
  await user.click(await within(dialog).findByRole('radio', { name: /^Shop PLA Warm/ }))
  const form = await advanced(user, dialog)
  expect(within(form).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFL98')
  const low = within(form).getByRole('spinbutton', { name: 'Nozzle min (°C)' })
  await user.clear(low)
  await user.type(low, '205')

  await user.click(within(dialog).getByRole('radio', { name: /^Shop PLA Cool/ }))
  const filled = await within(dialog).findByRole('form', { name: 'Values to send' })
  await waitFor(() => expect(within(filled).getByText(/values of Shop PLA Cool/)).toBeInTheDocument())
  expect(within(filled).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFL99')
  expect(within(filled).getByRole('spinbutton', { name: 'Nozzle min (°C)' })).toHaveValue(200)
  expect(within(filled).getByRole('spinbutton', { name: 'Nozzle max (°C)' })).toHaveValue(220)
  expect(within(filled).queryByRole('button', { name: 'Use the new values' })).toBeNull()
})

it('keeps a changed nozzle in Advanced when the slot is read again with new values', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  const material = within(form).getByRole('textbox', { name: 'Material' })
  await user.click(within(form).getByRole('combobox', { name: 'Nozzle' }))
  await user.click(await screen.findByRole('option', { name: '0.6 mm' }))
  expect(within(form).getByRole('combobox', { name: 'Nozzle' })).toHaveTextContent('0.6 mm')

  await withSlot(2, { material: 'PETG', preset_name: 'Shop PETG' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(within(form).getByRole('status')).toHaveTextContent('Your changes stay.'))
  expect(material).toHaveValue('PLA')
  expect(within(form).getByRole('combobox', { name: 'Nozzle' })).toHaveTextContent('0.6 mm')
})

it('keeps a changed preset source in Advanced when the slot is read again with new values', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  const material = within(form).getByRole('textbox', { name: 'Material' })
  await user.click(within(form).getByRole('combobox', { name: 'Preset source' }))
  await user.click(await screen.findByRole('option', { name: 'Local' }))

  await withSlot(2, { material: 'PETG', preset_name: 'Shop PETG' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(within(form).getByRole('status')).toHaveTextContent('Your changes stay.'))
  expect(material).toHaveValue('PLA')
  expect(within(form).getByRole('combobox', { name: 'Preset source' })).toHaveTextContent('Local')
})

it('keeps the changes in Advanced when the user picks the suggested row the form already shows', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  const form = await advanced(user, dialog)
  expect(within(form).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA00')
  const high = within(form).getByRole('spinbutton', { name: 'Nozzle max (°C)' })
  await user.clear(high)
  await user.type(high, '235')

  const suggested = within(group).getByRole('radio', { name: new RegExp(BASIC) })
  await user.click(suggested)
  expect(suggested).toBeChecked()
  // The same form, not a new one: the change stays.
  expect(within(dialog).getByRole('form', { name: 'Values to send' })).toBe(form)
  expect(high).toHaveValue(235)
  expect(within(form).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA00')
})

it('fills Advanced again from the suggested row when the user picks it after another row', async () => {
  setMockSuggested(BASIC)
  const { user, dialog } = await open('AMS-A slot 3')
  await pickS3(user, dialog)
  const group = await within(dialog).findByRole('radiogroup', { name: 'Preset for S-3' })
  await advanced(user, dialog)
  await user.click(within(group).getByRole('radio', { name: new RegExp(MATTE) }))
  const other = await within(dialog).findByRole('form', { name: 'Values to send' })
  await waitFor(() => expect(within(other).getByText(new RegExp(`values of S-3 and ${MATTE}`))).toBeInTheDocument())
  expect(within(other).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA01')
  const high = within(other).getByRole('spinbutton', { name: 'Nozzle max (°C)' })
  const start = Number((high as HTMLInputElement).value)
  expect(start).toBeGreaterThan(0)
  expect(start).not.toBe(235)
  await user.clear(high)
  await user.type(high, '235')

  // The form's values came from the other row, so the suggested row fills the form again.
  await user.click(within(group).getByRole('radio', { name: new RegExp(BASIC) }))
  const filled = await within(dialog).findByRole('form', { name: 'Values to send' })
  await waitFor(() => expect(within(filled).getByText(new RegExp(`values of S-3 and ${BASIC}`))).toBeInTheDocument())
  expect(filled).not.toBe(other)
  expect(within(filled).getByRole('textbox', { name: 'Preset id' })).toHaveValue('GFA00')
  // The refilled form starts again from the spool and its row, not from the edit.
  expect(within(filled).getByRole('spinbutton', { name: 'Nozzle max (°C)' })).toHaveValue(start)
  expect(within(filled).queryByRole('button', { name: 'Use the new values' })).toBeNull()
})

it('sets the nozzle and the preset source back with Use the new values, so the next read fills the form', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const form = await advanced(user, dialog)
  const material = within(form).getByRole('textbox', { name: 'Material' })
  await user.click(within(form).getByRole('combobox', { name: 'Nozzle' }))
  await user.click(await screen.findByRole('option', { name: '0.6 mm' }))
  await user.click(within(form).getByRole('combobox', { name: 'Preset source' }))
  await user.click(await screen.findByRole('option', { name: 'Local' }))

  await withSlot(2, { material: 'PETG', preset_name: 'Shop PETG' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(within(form).getByRole('status')).toHaveTextContent('Your changes stay.'))

  await user.click(within(form).getByRole('button', { name: 'Use the new values' }))
  expect(material).toHaveValue('PETG')
  expect(within(form).getByRole('combobox', { name: 'Nozzle' })).toHaveTextContent('As the printer reports')
  expect(within(form).getByRole('combobox', { name: 'Preset source' })).toHaveTextContent('Bambu cloud')

  // Nothing is changed now: the next new read fills the form with no notice.
  await withSlot(2, { material: 'ABS', preset_name: 'Shop ABS' })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
  await waitFor(() => expect(material).toHaveValue('ABS'))
  expect(within(form).queryByRole('button', { name: 'Use the new values' })).toBeNull()
})

it('says a saved preset was saved for an earlier spool (#9921)', async () => {
  await withSlot(2, {
    preset_id: 'GFA00',
    preset_name: 'Bambu PLA Basic',
    saved_preset: { preset_id: 'GFA17', preset_name: 'Bambu PLA Translucent', tray_info_idx: 'GFA17' },
    saved_preset_stale: true,
  })
  const { user } = renderPage(<Printers />, { route: '/printers' })
  await user.click(await swatch('AMS-A slot 3'))
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })

  expect(within(dialog).getByText(/saved the preset/)).toHaveTextContent(
    'ScadBuddy saved the preset Bambu PLA Translucent for an earlier spool. The slot now has Bambu PLA Basic (GFA00).',
  )
  expect(within(dialog).getByRole('button', { name: 'Clear saved preset' })).toBeInTheDocument()
})

it('drops the earlier spool’s saved preset once a configure sets the slot (#9921)', async () => {
  await withSlot(2, {
    preset_id: 'GFA00',
    preset_name: 'Bambu PLA Basic',
    saved_preset: { preset_id: 'GFA17', preset_name: 'Bambu PLA Translucent', tray_info_idx: 'GFA17' },
    saved_preset_stale: true,
  })
  const { user } = renderPage(<Printers />, { route: '/printers' })
  const third = await swatch('AMS-A slot 3')
  await user.click(third)
  const dialog = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  expect(within(dialog).getByText(/saved the preset/)).toBeInTheDocument()
  await pickS3(user, dialog)
  const releaseReads = holdReads()
  await user.click(within(dialog).getByRole('button', { name: 'Set slot' }))
  await waitFor(() => expect(third).toHaveAttribute('title', 'Shop PLA'))

  // The written view, before any read: the saved preset is the one just sent.
  await user.click(third)
  const again = await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
  expect(within(again).queryByText(/saved the preset/)).toBeNull()
  releaseReads()
})

it('shows the linked spool at the top of the dialog', async () => {
  const { dialog } = await open('AMS-A slot 2')
  const linked = within(dialog).getByRole('region', { name: 'Linked spool' })
  expect(within(linked).getByRole('link', { name: 'S-9' })).toHaveAttribute('href', `/filament/spools/${H2C_SPOOL_ID}`)
  expect(await within(linked).findByText('Gold')).toBeInTheDocument()
  expect(within(linked).getByText('1000 g')).toBeInTheDocument()
  expect(within(linked).getByText('Grams from')).toBeInTheDocument()
  expect(within(linked).getByText('By hand')).toBeInTheDocument()
  expect(within(linked).getByText('Not the slot’s preset')).toBeInTheDocument()
  expect(within(linked).getByRole('link', { name: 'Log a weighing' })).toHaveAttribute('href', `/filament/spools/${H2C_SPOOL_ID}#weight`)
})

it('says when no spool is linked and opens the spool picker', async () => {
  const { user, dialog } = await open('AMS-A slot 3')
  const linked = within(dialog).getByRole('region', { name: 'Linked spool' })
  expect(within(linked).getByText('No spool is linked to this slot.')).toBeInTheDocument()
  // The spool way shows its search once the remembered picker choice is read.
  await within(dialog).findByRole('searchbox', { name: 'Find a spool' })
  await user.click(within(dialog).getByRole('radio', { name: 'Choose a preset' }))
  await user.click(within(linked).getByRole('button', { name: 'Link a spool' }))
  await waitFor(() => expect(within(dialog).getByRole('searchbox', { name: 'Find a spool' })).toHaveFocus())
})

it('unlinks the linked spool', async () => {
  const { user, dialog } = await open('AMS-A slot 2')
  const linked = within(dialog).getByRole('region', { name: 'Linked spool' })
  await user.click(within(linked).getByRole('button', { name: 'Unlink' }))
  await waitFor(() => expect(sent.some((one) => one.method === 'DELETE' && one.path.endsWith('/trays/0/1/spool'))).toBe(true))
  await waitFor(() => expect(getToasts().map((one) => one.title)).toContain('S-9 is no longer linked to AMS-A slot 2.'))
  // The dialog reads the slot again, which links no spool now (#10629).
  await waitFor(() => expect(within(linked).getByText('No spool is linked to this slot.')).toBeInTheDocument())
})

it('offers no spool change on a tagged slot', async () => {
  const { dialog } = await open('AMS-A slot 1')
  const linked = within(dialog).getByRole('region', { name: 'Linked spool' })
  expect(within(linked).queryByRole('button', { name: 'Link a spool' })).toBeNull()
})
