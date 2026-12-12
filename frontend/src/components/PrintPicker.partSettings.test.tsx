import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { Output, PrintCheck } from '../api/types'
import { choicesView } from '../mocks/choices'
import * as fixtures from '../mocks/fixtures'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { PrintPicker } from './PrintPicker'

// #5627, #2998 — "Settings for this colour" in the filament step: every key of the process
// listed, each showing the slot's default (the mocked check's `process_part_settings` over
// the process's values) as its placeholder; only changed ones are sent, as typed, and they
// are remembered with the model's other choices. Any key a part takes is taken (#10024:
// the process-values answer's `part_keys`), with any value.

const output = fixtures.outputs[0] as Output

beforeEach(() => resetMockState())
afterEach(() => vi.restoreAllMocks())

async function loaded() {
  await screen.findByRole('switch', { name: 'Advanced' })
  await screen.findByTestId('filament-slot-1')
}

/** Opens a slot's settings, and waits for the check that reads the process's values. */
async function openSlot(slot: number): Promise<HTMLElement> {
  fireEvent.click(await screen.findByTestId(`part-settings-toggle-${slot}`))
  const settings = await screen.findByTestId(`part-settings-${slot}`)
  await waitFor(() => expect(field(settings, 'top_shell_layers')).toBeEnabled())
  return settings
}

/** A setting's value field in an open list, by its key. */
function field(settings: HTMLElement, key: string): HTMLElement {
  return within(settings).getByTestId(`${settings.dataset['testid']}-${key}-value`)
}

async function showAdvanced() {
  fireEvent.click(screen.getByRole('switch', { name: 'Advanced' }))
  await screen.findByRole('group', { name: /nozzles/i })
}

function printButton() {
  return screen.getByRole('button', { name: /^Print$/ })
}

describe('PrintPicker · settings per colour (#5627)', () => {
  it('opens each control on the process value and sends only what changed', async () => {
    const run = vi.spyOn(api, 'runPrint')
    const remember = vi.spyOn(api, 'putModelChoices')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(1)
    const top = field(slot, 'top_shell_layers')
    await waitFor(() => expect(top).toHaveAttribute('placeholder', '5'))

    fireEvent.change(top, { target: { value: '8' } })
    // The process's own value is no change: unset again.
    fireEvent.change(field(slot, 'wall_loops'), { target: { value: '2' } })
    expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)')

    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ part_settings: { '1': { top_shell_layers: '8' } } })
    await waitFor(() =>
      expect(remember).toHaveBeenCalledWith(
        output.slug,
        expect.objectContaining({ part_settings: { '1': { top_shell_layers: '8' } } }),
      ),
    )
  })

  it("opens a slot the template sets on the template's value, and sends the process's when chosen (#5626)", async () => {
    const real = api.checkPrint.bind(api)
    vi.spyOn(api, 'checkPrint').mockImplementation(async (outputId, body, processValues) => {
      const answer = await real(outputId, body, processValues)
      if (!processValues) return answer
      const process = { ...answer.process_part_settings, top_shell_layers: 3 }
      return {
        ...answer,
        process_part_settings: process,
        slot_part_settings: { '2': { ...process, top_shell_layers: 5 } },
      } as PrintCheck
    })
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(2)
    const top = field(slot, 'top_shell_layers')
    // What prints with nothing sent: the template's 5, not the process's 3.
    await waitFor(() => expect(top).toHaveAttribute('placeholder', '5'))

    fireEvent.change(top, { target: { value: '3' } })
    expect(screen.getByTestId('part-settings-toggle-2')).toHaveTextContent('(1 changed)')
    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ part_settings: { '2': { top_shell_layers: '3' } } })
  })

  it('keeps a value the user set when a later check reads a process whose default equals it', async () => {
    const real = api.checkPrint.bind(api)
    let flagged = 0
    let checks = 0
    vi.spyOn(api, 'checkPrint').mockImplementation(async (outputId, body, processValues) => {
      checks += 1
      const answer = await real(outputId, body, processValues)
      if (!processValues) return answer
      flagged += 1
      // The first answer's process has 5 top shell layers; every later one, 8.
      return {
        ...answer,
        process_part_settings: { ...answer.process_part_settings, top_shell_layers: flagged === 1 ? 5 : 8 },
      } as PrintCheck
    })
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(1)
    const top = field(slot, 'top_shell_layers')
    await waitFor(() => expect(top).toHaveAttribute('placeholder', '5'))

    const before = checks
    fireEvent.change(top, { target: { value: '8' } })
    // #5686: the edit checks again, but the process is the same, so its values are not read again.
    await waitFor(() => expect(checks).toBeGreaterThan(before))
    expect(flagged).toBe(1)

    // Another prime tower is another process: the check reads it, and now the default is 8 too.
    await showAdvanced()
    fireEvent.click(screen.getByRole('checkbox', { name: /No sparse layers/ }))
    await waitFor(() => expect(flagged).toBeGreaterThan(1))
    await waitFor(() => expect(printButton()).toBeEnabled())
    expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)')
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ part_settings: { '1': { top_shell_layers: '8' } } })
  })

  it('sends a whole-percent density that differs from a fractional process value', async () => {
    const real = api.checkPrint.bind(api)
    vi.spyOn(api, 'checkPrint').mockImplementation(async (outputId, body, processValues) => {
      const answer = await real(outputId, body, processValues)
      if (!processValues) return answer
      // The process's 15.5% shows as 16.
      return {
        ...answer,
        process_part_settings: { ...answer.process_part_settings, sparse_infill_density: 16 },
        process_inexact: ['sparse_infill_density'],
      } as PrintCheck
    })
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(1)
    const density = field(slot, 'sparse_infill_density')
    // The rounded 16 is not what the process prints: the process's own value is shown.
    await waitFor(() => expect(density).toHaveAttribute('placeholder', '15%'))

    fireEvent.change(density, { target: { value: '16' } })
    expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)')
    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ part_settings: { '1': { sparse_infill_density: '16' } } })
  })

  it('takes any key and any value, a key the process lacks with a note (#2998)', async () => {
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(1)
    // A value Bambu Studio's own range would not take is sent as typed: the slicer judges it.
    fireEvent.change(field(slot, 'sparse_infill_density'), { target: { value: '150' } })
    fireEvent.change(within(slot).getByTestId('part-settings-1-new-key'), { target: { value: 'ironing_speed' } })
    fireEvent.change(within(slot).getByTestId('part-settings-1-new-value'), { target: { value: '30' } })
    fireEvent.click(within(slot).getByTestId('part-settings-1-add'))
    expect(within(slot).getByTestId('part-settings-1-ironing_speed-unknown')).toBeInTheDocument()
    expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(2 changed)')
    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({
      part_settings: { '1': { sparse_infill_density: '150', ironing_speed: '30' } },
    })
  })

  it('lists and adds only the keys a part takes (#10024)', async () => {
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(1)
    // `skirt_loops` is a process value, but no part takes it.
    await waitFor(() => expect(within(slot).queryByTestId('part-settings-1-skirt_loops-value')).toBeNull())
    expect(field(slot, 'outer_wall_speed')).toBeInTheDocument()
    fireEvent.change(within(slot).getByTestId('part-settings-1-new-key'), { target: { value: 'layer_height' } })
    fireEvent.change(within(slot).getByTestId('part-settings-1-new-value'), { target: { value: '0.1' } })
    fireEvent.click(within(slot).getByTestId('part-settings-1-add'))
    expect(within(slot).getByTestId('part-settings-1-refused')).toHaveTextContent(
      'layer_height: Bambu Studio does not take this setting per part.',
    )
    expect(screen.getByTestId('part-settings-toggle-1')).not.toHaveTextContent('changed')
  })

  it('sends no field when nothing is changed, and the check sees what Print sends', async () => {
    const run = vi.spyOn(api, 'runPrint')
    const check = vi.spyOn(api, 'checkPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    await waitFor(() => expect(check).toHaveBeenCalled())
    expect(check.mock.calls.at(-1)?.[1]).not.toHaveProperty('part_settings')
    // The process's values are asked for only once a slot's settings are open.
    expect(check.mock.calls.every((call) => !call[2])).toBe(true)

    const slot = await openSlot(1)
    expect(check.mock.calls.at(-1)?.[2]).toBe(true)
    fireEvent.change(field(slot, 'bottom_shell_layers'), { target: { value: '6' } })
    await waitFor(() =>
      expect(check.mock.calls.at(-1)?.[1]).toMatchObject({ part_settings: { '1': { bottom_shell_layers: '6' } } }),
    )
    fireEvent.click(within(slot).getByTestId('part-settings-1-bottom_shell_layers-reset'))

    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).not.toHaveProperty('part_settings')
  })

  it('opens on the model’s remembered settings', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: { printer_id: null, filament_plan: [], part_settings: { '1': { wall_loops: 4 } } },
        }),
      ),
    )
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    expect(await screen.findByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)')
    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ part_settings: { '1': { wall_loops: 4 } } })
  })

  it("drops a remembered setting equal to the process's once the process is read", async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: {
            printer_id: null,
            filament_plan: [],
            part_settings: { '1': { top_shell_layers: 5, wall_loops: 4 } },
          },
        }),
      ),
    )
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    expect(await screen.findByTestId('part-settings-toggle-1')).toHaveTextContent('(2 changed)')
    await openSlot(1)
    await waitFor(() => expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)'))
  })

  it('offers the controls for a library file too (#5628)', async () => {
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    const slot = await openSlot(1)
    await waitFor(() => expect(field(slot, 'top_shell_layers')).toHaveAttribute('placeholder', '5'))
  })

  it('opens a library file on its remembered settings (#5628)', async () => {
    server.use(
      http.get('/api/v1/print/library/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: { printer_id: null, filament_plan: [], part_settings: { '1': { wall_loops: 4 } } },
        }),
      ),
    )
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    expect(await screen.findByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)')
  })

  it('takes backspace and a new value in a field, and a cleared field is the default again', async () => {
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const slot = await openSlot(1)
    const walls = field(slot, 'wall_loops')
    await waitFor(() => expect(walls).toHaveAttribute('placeholder', '2'))
    fireEvent.focus(walls)
    fireEvent.change(walls, { target: { value: '4' } })
    expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(1 changed)')
    fireEvent.change(walls, { target: { value: '' } })
    fireEvent.blur(walls)
    expect(walls).toHaveValue('')
    expect(screen.getByTestId('part-settings-toggle-1')).not.toHaveTextContent('changed')
  })

  it('an item print opens on the quote’s settings, sends them as the background slice does, and holds Print when changed', async () => {
    const start = vi.fn(async () => undefined)
    const checked = vi.spyOn(api, 'checkPrint')
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'output', output }}
        onClose={vi.fn()}
        onRan={vi.fn()}
        itemPrint={{ orderId: 'o1', itemId: 'i1', quoted: { '1': { top_shell_layers: 8 } }, start }}
      />,
    )
    await loaded()
    const slot = await openSlot(1)
    expect(field(slot, 'top_shell_layers')).toHaveValue('8')

    fireEvent.change(field(slot, 'top_shell_layers'), { target: { value: '9' } })
    expect(await screen.findByTestId('part-settings-unquoted')).toBeInTheDocument()
    expect(screen.getByTestId('run-item-print')).toBeDisabled()

    fireEvent.click(screen.getByTestId('part-settings-use-quoted'))
    await waitFor(() => expect(screen.getByTestId('run-item-print')).toBeEnabled())
    fireEvent.click(screen.getByTestId('run-item-print'))
    await waitFor(() => expect(start).toHaveBeenCalled())
    const sent = (start.mock.calls[0] as unknown[])[0] as { part_settings?: unknown }
    expect(sent.part_settings).toEqual({ '1': { top_shell_layers: 8 } })
    // The same settings as the check's body, which the background slice is made from
    // (`previewRequest`), so the print reuses that slice.
    expect(checked).toHaveBeenCalled()
    for (const call of checked.mock.calls) expect(call[1].part_settings).toEqual(sent.part_settings)
  })
})
