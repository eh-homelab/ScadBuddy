import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { getType, setCatalogAliases, setTypePresets, upsertCatalog, type TypePresetInput } from '../../api/filament'
import { getPreset, type PresetDetail } from '../../api/filamentPresets'
import { FORK_BASE } from '../../mocks/features/filament/presets'
import { M, T } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { ForkForColoursDialog } from './ForkForColoursDialog'

const problem = (status: number, code: string, detail: string) =>
  HttpResponse.json({ type: 'about:blank', title: detail, status, detail, code }, { status, headers: { 'Content-Type': 'application/problem+json' } })

/** The seed's binding of Jade White and Hot Pink for the base's printer and nozzle, which the fork replaces. */
const H2C_04 = { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL H2C' }
/** Each type's binding for another nozzle or printer, which the run must keep. */
const OTHER: Record<string, TypePresetInput> = {
  [T.JADE]: { printer_model: 'H2C', nozzle_diameter: '0.6', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL H2C 0.6 nozzle' },
  [T.PINK]: { printer_model: 'P1S', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL P1S' },
}

/** Gives Jade White and Hot Pink their binding for another nozzle or printer, after the seed's H2C 0.4 one. */
async function bindElsewhere() {
  for (const typeId of [T.JADE, T.PINK]) await setTypePresets(typeId, [H2C_04, OTHER[typeId]!])
}

/** The binding a fork gets: the base's printer and nozzle, the fork's ref and name. */
const forkRow = (row: HTMLElement, name: string) => ({
  printer_model: 'H2C',
  nozzle_diameter: '0.4',
  slicer_filament: `sb-${within(row).getByRole('link').getAttribute('href')!.split('/').pop()}`,
  slicer_filament_name: name,
})

/** Every fork and every type binding the dialog sends, in order; the mock answers unless an answer is given. */
function watch(answers: { fork?: () => Response | undefined; bind?: (typeId: string) => Response | undefined } = {}) {
  const forks: { body: unknown; key: string | null; ref?: string }[] = []
  const binds: { typeId: string; body: unknown }[] = []
  server.use(
    http.post(`/api/v1/filament/presets/${FORK_BASE}/fork`, async ({ request }) => {
      forks.push({ body: await request.clone().json(), key: request.headers.get('Idempotency-Key') })
      return answers.fork?.()
    }),
    http.put('/api/v1/filament/types/:id/presets', async ({ request, params }) => {
      binds.push({ typeId: String(params.id), body: await request.clone().json() })
      return answers.bind?.(String(params.id))
    }),
  )
  return { forks, binds }
}

async function open(preset?: PresetDetail) {
  const base = preset ?? (await getPreset(FORK_BASE))
  const calls = { onDone: vi.fn(), onClose: vi.fn(), onOff: vi.fn() }
  const view = renderPage(<ForkForColoursDialog preset={base} {...calls} />)
  const dialog = await screen.findByRole('dialog', { name: 'Fork for colours' })
  return { ...view, ...calls, dialog }
}

/** Searches the type list and ticks the type whose colour is `colour`. */
async function pick(user: ReturnType<typeof renderPage>['user'], dialog: HTMLElement, search: string, colour: RegExp) {
  const box = within(dialog).getByRole('searchbox', { name: 'Search types' })
  await user.clear(box)
  await user.type(box, search)
  await user.click(await within(dialog).findByRole('checkbox', { name: colour }))
}

const rowOf = (dialog: HTMLElement, colour: string) => within(dialog).getByRole('listitem', { name: new RegExp(colour) })

describe('ForkForColoursDialog', () => {
  it("lists only the types of the preset's material, its own brand first, then by colour", async () => {
    const { dialog } = await open()
    await within(dialog).findByRole('checkbox', { name: /Jade White/ })
    const boxes = within(dialog).getAllByRole('checkbox').map((box) => box.getAttribute('aria-label'))
    expect(boxes).toEqual([
      'Black (BL-PLA-BASIC-BLACK)',
      'Hot Pink (BL-PLA-BASIC-HOT-PINK)',
      'Jade White (BL-PLA-BASIC-JADE-WHITE)',
      'Mistletoe Green (BL-PLA-BASIC-MISTLETOE)',
      'Black (IN-PLA-BLACK)',
      'Gold (EL-PLA-SILK-GOLD)',
    ])
  })

  it('shows every type with "Show all types"', async () => {
    const { user, dialog } = await open()
    await within(dialog).findByRole('checkbox', { name: /Jade White/ })
    expect(within(dialog).queryByRole('checkbox', { name: /Translucent Orange/ })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('switch', { name: 'Show all types' }))
    expect(await within(dialog).findByRole('checkbox', { name: /Translucent Orange/ })).toBeInTheDocument()
    expect(within(dialog).getByRole('checkbox', { name: /Red/ })).toBeInTheDocument()
  })

  it('still filters by the search within the shown types', async () => {
    const { user, dialog } = await open()
    await user.type(await within(dialog).findByRole('searchbox', { name: 'Search types' }), 'orange')
    expect(await within(dialog).findByText(/No type matches/)).toBeInTheDocument()
  })

  it('shows every type and no switch for a preset with no material', async () => {
    const base = await getPreset(FORK_BASE)
    const { dialog } = await open({ ...base, filament_type: null })
    expect(await within(dialog).findByRole('checkbox', { name: /Translucent Orange/ })).toBeInTheDocument()
    expect(within(dialog).queryByRole('switch', { name: 'Show all types' })).not.toBeInTheDocument()
  })

  it('compares the material without regard to case', async () => {
    const base = await getPreset(FORK_BASE)
    const { dialog } = await open({ ...base, filament_type: 'pla' })
    await within(dialog).findByRole('checkbox', { name: /Jade White/ })
    expect(within(dialog).queryByRole('checkbox', { name: /Translucent Orange/ })).not.toBeInTheDocument()
  })

  it("lists the types of the preset's material after that material was archived", async () => {
    await upsertCatalog('materials', { archived: true } as never, M.PLA)
    const { dialog } = await open()
    expect(await within(dialog).findByRole('checkbox', { name: /Jade White/ })).toBeInTheDocument()
    expect(within(dialog).queryByRole('checkbox', { name: /Translucent Orange/ })).not.toBeInTheDocument()
  })

  it("lists the types of the material that has the preset's material as an alias", async () => {
    await setCatalogAliases('materials', M.PLA, ['PLA-CF'])
    const base = await getPreset(FORK_BASE)
    const { dialog } = await open({ ...base, filament_type: 'pla-cf' })
    expect(await within(dialog).findByRole('checkbox', { name: /Jade White/ })).toBeInTheDocument()
    expect(within(dialog).queryByRole('checkbox', { name: /Translucent Orange/ })).not.toBeInTheDocument()
  })

  it("matches the preset's material by the catalog's key, not by its lower case (#10062)", async () => {
    // `PLA-CF` and `PLA CF` share a key; `PLA+` reads as `PLA Plus`.
    await setCatalogAliases('materials', M.PLA, ['PLA CF', 'PLA Plus'])
    const base = await getPreset(FORK_BASE)
    for (const type of ['PLA-CF', 'PLA+']) {
      const { dialog, unmount } = await open({ ...base, filament_type: type })
      expect(await within(dialog).findByRole('checkbox', { name: /Jade White/ })).toBeInTheDocument()
      expect(within(dialog).queryByRole('checkbox', { name: /Translucent Orange/ })).not.toBeInTheDocument()
      unmount()
    }
  })

  it('names each fork after the preset and the colour, and lets the name be edited', async () => {
    const { user, dialog } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    const name = within(rowOf(dialog, 'Jade White')).getByRole('textbox', { name: 'Name of the Jade White fork' })
    expect(name).toHaveValue(`Bambu PLA Matte Jade White @H2C 0.4`)
    await user.clear(name)
    await user.type(name, 'Matte Jade')
    expect(name).toHaveValue('Matte Jade')
  })

  it('cuts a long default name to 200 characters', async () => {
    const base = await getPreset(FORK_BASE)
    const { user, dialog } = await open({ ...base, name: '🎨'.repeat(199) })
    await pick(user, dialog, 'jade', /Jade White/)
    const name = within(rowOf(dialog, 'Jade White')).getByRole('textbox', { name: 'Name of the Jade White fork' }) as HTMLInputElement
    expect(Array.from(name.value)).toHaveLength(200)
  })

  it('asks for the unarchived types only', async () => {
    const asked: string[] = []
    server.use(
      http.get('/api/v1/filament/types', ({ request }) => {
        asked.push(new URL(request.url).search)
      }),
    )
    const { dialog } = await open()
    await within(dialog).findByRole('checkbox', { name: /Jade White/ })
    expect(asked).toEqual([''])
  })

  it("forks once per type and replaces each type's binding for the printer and nozzle, keeping the rest", async () => {
    await bindElsewhere()
    const { forks, binds } = watch()
    const { user, dialog, onDone } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await pick(user, dialog, 'pink', /Hot Pink/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(within(rowOf(dialog, 'Hot Pink')).getByText('Bound')).toBeInTheDocument())
    expect(within(rowOf(dialog, 'Jade White')).getByText('Bound')).toBeInTheDocument()

    expect(forks.map((one) => one.body)).toEqual([
      { name: `Bambu PLA Matte Jade White @H2C 0.4`, type_id: T.JADE },
      { name: `Bambu PLA Matte Hot Pink @H2C 0.4`, type_id: T.PINK },
    ])
    expect(new Set(forks.map((one) => one.key)).size).toBe(2)
    const jade = forkRow(rowOf(dialog, 'Jade White'), `Bambu PLA Matte Jade White @H2C 0.4`)
    const pink = forkRow(rowOf(dialog, 'Hot Pink'), `Bambu PLA Matte Hot Pink @H2C 0.4`)
    expect(binds).toEqual([
      { typeId: T.JADE, body: [jade, OTHER[T.JADE]] },
      { typeId: T.PINK, body: [pink, OTHER[T.PINK]] },
    ])
    expect((await getType(T.JADE)).presets.map(({ type_id: _, ...row }) => row)).toEqual([jade, OTHER[T.JADE]])

    const done = within(dialog).getByRole('button', { name: 'Done' })
    await waitFor(() => expect(done).toHaveFocus())
    await user.click(done)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone.mock.calls[0]![0]).toHaveLength(2)
  })

  it('adds a binding to a type with none for the printer and nozzle', async () => {
    const { binds } = watch()
    const { user, dialog } = await open()
    await pick(user, dialog, 'BL-PLA-BASIC-BLACK', /BL-PLA-BASIC-BLACK/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(within(rowOf(dialog, 'Black')).getByText('Bound')).toBeInTheDocument())
    expect(binds).toEqual([{ typeId: T.BLACK, body: [forkRow(rowOf(dialog, 'Black'), `Bambu PLA Matte Black @H2C 0.4`)] }])
  })

  it('says each step in a live region', async () => {
    watch()
    const { user, dialog } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    const step = within(rowOf(dialog, 'Jade White')).getByRole('status')
    expect(step).toBeEmptyDOMElement()
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(step).toHaveTextContent('Bound'))
  })

  it("retries only what failed, with the same keys, and keeps a type's other bindings", async () => {
    await bindElsewhere()
    let pinkFailures = 1
    const { forks, binds } = watch({
      bind: (typeId) => {
        if (typeId !== T.PINK || pinkFailures === 0) return undefined
        pinkFailures -= 1
        return problem(500, 'internal', 'the database did not answer')
      },
    })
    const { user, dialog } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await pick(user, dialog, 'pink', /Hot Pink/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    expect(await within(rowOf(dialog, 'Hot Pink')).findByText('the database did not answer')).toBeInTheDocument()
    expect(within(rowOf(dialog, 'Hot Pink')).getByText('Forked')).toBeInTheDocument()
    expect(within(rowOf(dialog, 'Jade White')).getByText('Bound')).toBeInTheDocument()
    expect(within(rowOf(dialog, 'Hot Pink')).getByRole('textbox')).toBeDisabled()

    const retry = within(dialog).getByRole('button', { name: 'Try again' })
    await waitFor(() => expect(retry).toHaveFocus())
    await user.click(retry)
    await waitFor(() => expect(within(rowOf(dialog, 'Hot Pink')).getByText('Bound')).toBeInTheDocument())
    expect(forks).toHaveLength(2)
    expect(binds.map((one) => one.typeId)).toEqual([T.JADE, T.PINK, T.PINK])
    const fork: Record<string, ReturnType<typeof forkRow>> = {
      [T.JADE]: forkRow(rowOf(dialog, 'Jade White'), `Bambu PLA Matte Jade White @H2C 0.4`),
      [T.PINK]: forkRow(rowOf(dialog, 'Hot Pink'), `Bambu PLA Matte Hot Pink @H2C 0.4`),
    }
    for (const bind of binds) expect(bind.body).toEqual([fork[bind.typeId], OTHER[bind.typeId]])
    expect((await getType(T.PINK)).presets.map(({ type_id: _, ...row }) => row)).toEqual([fork[T.PINK], OTHER[T.PINK]])
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('sends a fork again under the same key and name after it failed', async () => {
    let failures = 1
    const { forks } = watch({
      fork: () => {
        if (failures === 0) return undefined
        failures -= 1
        return problem(503, 'preset_write_pending', 'the write has not finished')
      },
    })
    const { user, dialog } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    expect(await within(rowOf(dialog, 'Jade White')).findByText(/The write has not finished yet/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(within(rowOf(dialog, 'Jade White')).getByText('Bound')).toBeInTheDocument())
    expect(forks).toHaveLength(2)
    expect(forks[1]).toEqual(forks[0])
  })

  it('offers no retry of a refused name, and says what was made and not bound on close', async () => {
    const { forks } = watch({ fork: () => (forks.length === 2 ? problem(422, 'invalid_input', 'the name is not allowed') : undefined) })
    const { user, dialog, onClose } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await pick(user, dialog, 'pink', /Hot Pink/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    expect(await within(rowOf(dialog, 'Hot Pink')).findByRole('alert')).toHaveTextContent('The change is not valid: the name is not allowed. Close this, then fork this colour again.')
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    const close = within(dialog.querySelector<HTMLElement>('[data-slot="dialog-footer"]')!).getByRole('button', { name: 'Close' })
    await waitFor(() => expect(close).toHaveFocus())
    await user.click(close)
    expect(onClose).toHaveBeenCalledWith({ forks: [expect.objectContaining({ name: `Bambu PLA Matte Jade White @H2C 0.4` })], unbound: ['Hot Pink'] })
  })

  it('hands a server with no writes to the page', async () => {
    watch({ fork: () => problem(503, 'writes_not_configured', 'writes are off') })
    const { user, dialog, onClose, onOff } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(onOff).toHaveBeenCalledTimes(1))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('says what it made before handing the page a server whose writes went off mid-run', async () => {
    const { forks } = watch({ fork: () => (forks.length === 2 ? problem(503, 'writes_not_configured', 'writes are off') : undefined) })
    const { user, dialog, onClose, onOff } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await pick(user, dialog, 'pink', /Hot Pink/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(onOff).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledExactlyOnceWith({ forks: [expect.objectContaining({ name: `Bambu PLA Matte Jade White @H2C 0.4` })], unbound: ['Hot Pink'] })
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onOff.mock.invocationCallOrder[0]!)
  })
})
