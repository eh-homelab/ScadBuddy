import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { getPreset, type PresetDetail } from '../../api/filamentPresets'
import { FORK_BASE } from '../../mocks/features/filament/presets'
import { T } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { ForkForColoursDialog } from './ForkForColoursDialog'

const problem = (status: number, code: string, detail: string) =>
  HttpResponse.json({ type: 'about:blank', title: detail, status, detail, code }, { status, headers: { 'Content-Type': 'application/problem+json' } })

const BASE_NAME = 'Bambu PLA Matte @H2C 0.4'
const H2C_JADE = { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL H2C' }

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
  const calls = { onDone: vi.fn(), onClose: vi.fn() }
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
  it('names each fork after the preset and the colour, and lets the name be edited', async () => {
    const { user, dialog } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    const name = within(rowOf(dialog, 'Jade White')).getByRole('textbox', { name: 'Name of the Jade White fork' })
    expect(name).toHaveValue(`${BASE_NAME} · Jade White`)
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

  it('forks once per type and binds each type to its fork', async () => {
    const { forks, binds } = watch()
    const { user, dialog, onDone } = await open()
    await pick(user, dialog, 'jade', /Jade White/)
    await pick(user, dialog, 'pink', /Hot Pink/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(within(rowOf(dialog, 'Hot Pink')).getByText('Bound')).toBeInTheDocument())
    expect(within(rowOf(dialog, 'Jade White')).getByText('Bound')).toBeInTheDocument()

    expect(forks.map((one) => one.body)).toEqual([{ name: `${BASE_NAME} · Jade White` }, { name: `${BASE_NAME} · Hot Pink` }])
    expect(new Set(forks.map((one) => one.key)).size).toBe(2)
    const jadeFork = within(rowOf(dialog, 'Jade White')).getByRole('link')
    const pinkFork = within(rowOf(dialog, 'Hot Pink')).getByRole('link')
    const refOf = (link: HTMLElement) => `sb-${link.getAttribute('href')!.split('/').pop()}`
    expect(binds).toEqual([
      {
        typeId: T.JADE,
        body: [H2C_JADE, { printer_model: 'Bambu Lab H2C', nozzle_diameter: '0.4', slicer_filament: refOf(jadeFork), slicer_filament_name: `${BASE_NAME} · Jade White` }],
      },
      {
        typeId: T.PINK,
        body: [H2C_JADE, { printer_model: 'Bambu Lab H2C', nozzle_diameter: '0.4', slicer_filament: refOf(pinkFork), slicer_filament_name: `${BASE_NAME} · Hot Pink` }],
      },
    ])
    await user.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone.mock.calls[0]![0]).toHaveLength(2)
  })

  it("replaces the type's binding for the preset's printer and nozzle", async () => {
    const { binds } = watch()
    const base = await getPreset(FORK_BASE)
    const { user, dialog } = await open({ ...base, printer_model: 'H2C' })
    await pick(user, dialog, 'jade', /Jade White/)
    await user.click(within(dialog).getByRole('button', { name: 'Fork and bind' }))
    await waitFor(() => expect(within(rowOf(dialog, 'Jade White')).getByText('Bound')).toBeInTheDocument())
    const ref = `sb-${within(rowOf(dialog, 'Jade White')).getByRole('link').getAttribute('href')!.split('/').pop()}`
    expect(binds).toEqual([{ typeId: T.JADE, body: [{ printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: ref, slicer_filament_name: `${BASE_NAME} · Jade White` }] }])
  })

  it("retries only what failed, with the same keys, and keeps a type's other bindings", async () => {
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

    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(within(rowOf(dialog, 'Hot Pink')).getByText('Bound')).toBeInTheDocument())
    expect(forks).toHaveLength(2)
    expect(binds.map((one) => one.typeId)).toEqual([T.JADE, T.PINK, T.PINK])
    for (const bind of binds) expect(bind.body).toContainEqual(H2C_JADE)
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
})
