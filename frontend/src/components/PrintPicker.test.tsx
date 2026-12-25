import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, delay, http } from 'msw'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, printRunPoll, rackAlgorithmSave } from '../api/client'
import type { AnalysisRequest, OrderItemPrintRequest, Output, PrinterNow, PrinterRow, PrintRunRequest, PrintRunResult } from '../api/types'
import { analysisReport, openEdgesDiagnostic } from '../mocks/analyzers'
import { choicesView, nativeChoicesView, queuedResult } from '../mocks/choices'
import * as fixtures from '../mocks/fixtures'
import { setSilkPreview, silkPreview } from '../mocks/features/filamentProfiles'
import { printersState } from '../mocks/features/printers'
import { HOT_PRINTER, NO_BAMBUDDY, SHELF_NUMBER, hotFilaments, setHotPath } from '../mocks/features/hotPath'
import { MULTI_PLATE_FILE } from '../mocks/features/library'
import { mockRackCheck } from '../mocks/features/rack'
import { startedFresh } from '../mocks/features/printPreview'
import { spoolId } from '../mocks/features/filament/seed'
import { H2C_FILE, H2C_FILENAME } from '../mocks/h2c'
import { addMockOutput, lastArrangeRequest, problem, resetMockState, setMockSettings } from '../mocks/handlers'
import { emitRealtime } from '../mocks/realtime'
import { server } from '../mocks/server'
import { normalizeHex } from '../lib/format'
import { useAnalysis } from '../lib/useAnalysis'
import { usePrintCheck } from '../lib/usePrintCheck'
import type * as AnalysisModule from '../lib/useAnalysis'
import type * as PrintCheckModule from '../lib/usePrintCheck'
import { startTracing } from '../lib/tracing'
import { installTestTracing } from '../test/tracing'
import { renderPage } from '../test/utils'
import { PrintPicker } from './PrintPicker'
import { FILAMENT_VALUES_NONE_TEXT, FILAMENT_VALUES_OFF_TEXT } from './print/FilamentValuesSwitch'
import { chooseProject, openPicker } from '../test/projectPicker'
import { choose, optionDisabled, optionNames } from '../test/select'

/** #3669 — the option text for the value a native select took, in the shadcn select that replaced it. */
const OPTION_TEXT: Record<string, string | RegExp> = {
  true: 'On',
  false: 'Off',
  '': /^(Bambuddy default|Default)/,
  on: 'On',
  off: 'Off',
  default: /^Default/,
  tree: 'Tree supports',
  normal: 'Normal supports',
  'by object': 'By object',
  'by layer': 'By layer',
  fewest_swaps: 'Fewest filament swaps',
  'cloud:GFSB00_22': 'Bambu ABS @BBL H2C',
}

/**
 * Picks the rack algorithm `value` at once, as `fireEvent.change` did on the native
 * select: the keyboard opens the list, a click on the option chooses it.
 */
function pickAlgorithm(trigger: HTMLElement, value: string) {
  const names: Record<string, string> = {
    least_used: 'Least used',
    oldest_first: 'Oldest first',
    newest_first: 'Newest first',
    bambuddy: 'Let Bambuddy pick',
  }
  fireEvent.keyDown(trigger, { key: 'Enter' })
  fireEvent.click(screen.getByRole('option', { name: names[value] }))
}

/** #3652 — prints plate `index` alone: every plate prints until some are unticked. */
async function onlyPlate(user: { click: (element: Element) => Promise<void> }, index: number) {
  const plates = await screen.findByTestId('plate-choice')
  await user.click(within(plates).getByTestId('plates-none'))
  await user.click(within(plates).getByTestId(`plate-${index}`))
}

/** Picks `value` in a shadcn select as `user.selectOptions` did in a native one. */
async function pick(user: { click: (element: Element) => Promise<void> }, trigger: HTMLElement, value: string) {
  const printer = [
    ...(fixtures.targets.printers ?? []),
    { id: 3, name: '3DP-00C-003' },
  ].find((entry) => String(entry.id) === value)
  const name =
    trigger.id === 'supports-select' && value === 'off'
      ? 'No supports'
      : (OPTION_TEXT[value] ?? (printer ? new RegExp(`^${printer.name}`) : value))
  await choose(user as Parameters<typeof choose>[0], trigger, name)
}

// #1723 — jsdom draws no WebGL: the preview's scene shows what it was asked to draw.
vi.mock('./print/PlateScene', () => ({
  PlateScene: ({ url, colors }: { url: string; colors: Map<string, string> }) => (
    <div data-testid="plate-scene" data-url={url} data-colors={JSON.stringify([...colors])} />
  ),
}))

// #3768 review — the real hooks, spied on, so a test can read the request each render
// asked for (null: nothing is read) without waiting out a debounce.
vi.mock('../lib/usePrintCheck', async (importOriginal) => {
  const actual = await importOriginal<typeof PrintCheckModule>()
  return { ...actual, usePrintCheck: vi.fn(actual.usePrintCheck) }
})
vi.mock('../lib/useAnalysis', async (importOriginal) => {
  const actual = await importOriginal<typeof AnalysisModule>()
  return { ...actual, useAnalysis: vi.fn(actual.useAnalysis) }
})

const output = fixtures.outputs[0] as Output

function renderPicker(
  props: {
    onClose?: () => void
    onRan?: (result: PrintRunResult) => void
    onPrinterModel?: (model: string | null) => void
    printSettings?: Record<string, string>
  } = {},
) {
  return renderPage(
    <PrintPicker
      open
      source={{ kind: 'output', output }}
      onClose={props.onClose ?? vi.fn()}
      onRan={props.onRan ?? vi.fn()}
      onPrinterModel={props.onPrinterModel}
      printSettings={props.printSettings}
    />,
  )
}

/** The picker as a page holds it: Cancel really closes it, and Reopen opens it again. */
function renderReopenable() {
  function Reopenable() {
    const [open, setOpen] = useState(true)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        <PrintPicker
          open={open}
          source={{ kind: 'output', output }}
          onClose={() => setOpen(false)}
          onRan={vi.fn()}
        />
      </>
    )
  }
  return renderPage(<Reopenable />)
}

/** The dialog has read its choices once the Advanced switch and the spools are on screen. */
async function loaded() {
  await screen.findByRole('switch', { name: 'Advanced' })
  await screen.findByTestId('filament-slot-1')
}

describe('PrintPicker · a choices read that fails (#2550)', () => {
  it('still shows the preview, the plates and Preview in 3D, with the error and Retry', async () => {
    server.use(
      http.get('/api/v1/print/library/:id/choices', () =>
        problem(
          504,
          'Gateway Timeout',
          'could not reach Bambuddy to read the filament requirements of library file 67: ReadTimeout',
        ),
      ),
    )
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: MULTI_PLATE_FILE, filename: 'two-plates.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(/ReadTimeout/)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    const pane = await screen.findByTestId('preview-pane')
    // jsdom draws no WebGL, so the pane shows the plate's image in place of its mesh.
    expect(within(pane).getByRole('img', { name: 'The plate' })).toHaveAttribute(
      'src',
      expect.stringContaining(`/print/library/${MULTI_PLATE_FILE}/plates/1/thumbnail`),
    )
    expect(await screen.findByTestId('plate-choice')).toBeInTheDocument()
    expect(screen.getByTestId('plate-preview-open')).toBeInTheDocument()
    // The spool, printer and print controls still wait for the choices.
    expect(screen.queryByRole('switch', { name: 'Advanced' })).toBeNull()
    expect(screen.queryByTestId('filament-slot-1')).toBeNull()
    expect(screen.getByTestId('run-print')).toBeDisabled()
  })
})

describe('PrintPicker · 3D preview (#1723)', () => {
  it('shows the plate in the chosen spools over the dialog, and keeps every choice on close', async () => {
    renderPicker()
    await loaded()
    const slot = screen.getByTestId('filament-slot-1')
    fireEvent.click(screen.getByTestId('change-slot-1'))
    const other = within(slot)
      .getAllByRole('radio')
      .find((radio) => radio.getAttribute('aria-checked') !== 'true')!
    fireEvent.click(other)
    const chosen = (other as HTMLButtonElement).value
    // The mock's own answer: what the dialog read its slots and spools from.
    const options = await api.getFilaments(output.id, {})
    const design = options.slots!.find((need) => need.slot_id === 1)!.colour!
    // The spool's `rgba`, alpha included: the preview draws a spelled alpha (`plateColors.ts`).
    const picked = options.spools!.find((row) => String(row.spool_id) === chosen)!.rgba!

    fireEvent.click(screen.getByTestId('plate-preview-open'))
    const preview = await screen.findByRole('dialog', { name: /in 3D$/ })
    const scene = within(preview).getByTestId('plate-scene')
    expect(scene).toHaveAttribute('data-url', `/api/v1/outputs/${output.id}/preview.glb`)
    // Slot 1's design colour now draws in the spool just chosen for it.
    const colors = new Map(JSON.parse(scene.getAttribute('data-colors')!) as [string, string][])
    expect(colors.get(normalizeHex(design))).toBe(picked)

    fireEvent.click(within(preview).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /in 3D$/ })).toBeNull())
    expect(within(screen.getByTestId('filament-slot-1')).getByTestId(`spool-${chosen}`)).toBeChecked()
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()
  })
})

/**
 * Presses Print once it is enabled. It stays disabled until the dialog's reads have
 * answered, the project default's among them (#3651): a press before then does nothing.
 */
async function pressPrint(user?: { click: (element: Element) => Promise<void> }) {
  await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
  if (user) await user.click(screen.getByTestId('run-print'))
  else fireEvent.click(screen.getByTestId('run-print'))
}

/** #768 — the options, project and copies are Advanced steps; #6885 — Advanced groups the nozzle, quality and plate steps into sections. */
async function showAdvanced() {
  fireEvent.click(screen.getByRole('switch', { name: 'Advanced' }))
  await screen.findByRole('group', { name: /nozzles/i })
}

/** Every `watch` of the running test: `afterEach` waits until each request it saw has ended.
 *  Only these: a request no `watch` matches (the ad-hoc `request:start` listeners below,
 *  any route not watched) can still outlive its test. The two tests with such listeners
 *  (#2292, #2891) end on "Arranged onto 1 plate.", shown once the arrange and its save
 *  have been answered. */
const watching: { urls: string[]; ended: number }[] = []

/** The matching requests' URLs and bodies as they start, in order, and how many have
 *  been answered (under `/print/` by default; `/analyzers/run` is not one). A request
 *  still in flight when a test ends is aborted at teardown and the next test's fetch
 *  can miss MSW (it showed "could not reach its server"), so `afterEach` waits for
 *  every watched request to end. A watched route must therefore always end: never watch
 *  one held by `delay('infinite')` or a request the component aborts. */
function watch(method: string, suffix: string, prefix = '/api/v1/print/') {
  const seen = { bodies: [] as Record<string, unknown>[], urls: [] as string[], answered: 0, ended: 0 }
  watching.push(seen)
  const matches = (request: Request) => {
    const path = new URL(request.url).pathname
    return request.method === method && path.startsWith(prefix) && path.endsWith(suffix)
  }
  server.events.on('request:start', async ({ request }) => {
    if (matches(request)) {
      seen.urls.push(request.url)
      if (method !== 'GET') seen.bodies.push((await request.clone().json()) as Record<string, unknown>)
    }
  })
  server.events.on('response:mocked', ({ request }) => {
    if (matches(request)) seen.answered += 1
  })
  server.events.on('request:end', ({ request }) => {
    if (matches(request)) seen.ended += 1
  })
  return seen
}

beforeEach(() => resetMockState())
// Runs before Testing Library's cleanup unmounts the dialog (registered earlier, in
// vitest.setup.ts): vitest's default `sequence.hooks: 'stack'` runs afterEach hooks in
// reverse order. Under another order the wait would come after the unmount.
afterEach(async () => {
  try {
    // The wait is `asyncUtilTimeout` (3 s, vitest.setup.ts), as for any find in a test.
    await waitFor(() => {
      // Names the requests still in flight (the last to start, as most end in order).
      for (const seen of watching) {
        expect(seen.urls.slice(seen.ended), 'a watched request never ended: held, or aborted?').toEqual([])
      }
    })
  } finally {
    // Even when a request never ends: only the test that left it fails, not every later one.
    watching.length = 0
    server.events.removeAllListeners()
    vi.restoreAllMocks()
  }
})

describe('PrintPicker', () => {
  it('opens in Simple mode on the spools, the checks and Print alone, with no pipeline list (#768)', async () => {
    renderPicker()
    await loaded()
    expect(screen.getByRole('switch', { name: 'Advanced' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('group', { name: /nozzles/i })).toBeNull()
    expect(screen.queryByRole('group', { name: /quality/i })).toBeNull()
    expect(screen.queryByLabelText('Plate')).toBeNull()
    expect(screen.queryByLabelText('Copies')).toBeNull()
    expect(screen.queryByTestId('project-select')).toBeNull()
    expect(screen.queryByText('Options')).toBeNull()
    expect(screen.getByTestId('print-checks')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    expect(screen.queryByTestId('run-pipeline')).toBeNull()
    expect(screen.queryByText(/pipeline/i)).toBeNull()
  })

  it('judges a library file with the analyzers, as any print (#1753)', async () => {
    const { bodies } = watch('POST', '/run', '/api/v1/analyzers/')
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0))
    expect(bodies[0]).toMatchObject({ target: { library_file_id: 89 } })
    expect(await screen.findByTestId('checks-headline')).toBeInTheDocument()
  })

  it('marks Print user-only, since it queues a physical print', async () => {
    renderPicker()
    await loaded()
    expect(screen.getByTestId('run-print')).toHaveAttribute('data-agent-user-only')
  })

  it('sends the choices and the spool plan in one run request', async () => {
    const run = vi.spyOn(api, 'runPrint').mockResolvedValue(queuedResult)
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    await pressPrint()
    await waitFor(() => expect(run).toHaveBeenCalled())
    const [, body] = run.mock.calls[0]!
    expect(body.choices).toMatchObject({ nozzles: [{ size: '0.2' }, { size: '0.2' }], tier: 'standard' })
    expect(body.filament_plan.slots?.length).toBeGreaterThan(0)
    expect(body).not.toHaveProperty('pipeline_id')
  })

  /** The dialog on printer 1 as if it had no track switch, so each AMS is wired to a side. */
  function unswitched() {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          filaments: { ...choicesView.filaments, track_switch: false },
        }),
      ),
    )
  }

  it('rules out no spool for the nozzle size, and keeps the suggestion (#768)', async () => {
    unswitched()
    renderPicker()
    await loaded()
    await showAdvanced()
    const slot = screen.getByTestId('filament-slot-2')
    fireEvent.click(screen.getByTestId('change-slot-2'))
    // Spool 9 feeds the right extruder (the 0.2), spool 22 the left (the 0.4).
    expect(within(slot).getByTestId('spool-9')).toBeEnabled()
    fireEvent.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    expect(within(slot).getByTestId('spool-22')).toBeEnabled()
    expect(within(screen.getByTestId('filament-slot-1')).getByTestId('spool-21')).toBeChecked()
  })

  it('disables Print and names the slot when a spool has no preset for the size', async () => {
    vi.spyOn(api, 'runPrint').mockRejectedValue(
      new ApiError(422, 'Generic TPU has no slicer preset for a 0.2 mm nozzle. Pick one under Advanced.'),
    )
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    await pressPrint()
    expect(await screen.findByText(/no slicer preset for a 0\.2 mm nozzle/)).toBeInTheDocument()
    // Still open, and Print waits for a change rather than repeating the same refusal.
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: /0\.4 mm/i }))
    expect(screen.queryByText(/no slicer preset for a 0\.2 mm nozzle/)).toBeNull()
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
  })

  it('shows the Advanced process list only when toggled', async () => {
    renderPicker()
    expect(screen.queryByLabelText(/^process$/i)).toBeNull()
    fireEvent.click(await screen.findByRole('switch', { name: /advanced/i }))
    expect(screen.getByLabelText(/^process$/i)).toBeInTheDocument()
  })

  it('sends the whole run request, with the plan the server suggested', async () => {
    const { bodies } = watch('POST', '/run')
    const registry = watch('GET', '/printers', '/api/v1/printers')
    const { user } = renderPicker()
    await loaded()
    // `printer` goes out once the registry has answered (#4340 review M4).
    await waitFor(() => expect(registry.answered).toBeGreaterThan(0))

    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toEqual({
      // #3823 — the registry printer, and its Bambuddy id for a backend that reads only that.
      printer: '00000000-0000-4000-8000-000000000001',
      printer_id: 1,
      filament_plan: {
        slots: [
          { slot_id: 1, spool_id: 21 },
          { slot_id: 2, spool_id: 27 },
        ],
        force_colour_match: true,
        ids: 'sb',
      },
      choices: {
        nozzles: [
          { size: '0.4', flow: 'standard' },
          { size: '0.4', flow: 'standard' },
        ],
        tier: 'standard',
        process_name: null,
        bed_type: 'Textured PEI Plate',
        filament_overrides: {},
      },
      plate_id: 1,
      all_plates: false,
      project_id: null,
      options: {},
      rack_position: null,
      // Not chosen in this dialog, so the backend applies the printer's remembered one.
      rack_algorithm: null,
      // #10312: the source the choices were made for.
      choices_for: `output:${output.id}`,
      // Slot 1's spool is Bambu PLA Silk, so the Silk profile is suggested and on (#717).
      filament_profiles: ['silk-pla'],
      request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
  })

  it('sends a named process and a per-slot preset in Advanced mode', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    await pick(user, screen.getByLabelText('Process'), '0.24mm Standard @BBL H2C')
    // Only the presets the chosen size takes are on offer.
    const override = screen.getByLabelText('Filament preset for slot 1')
    expect((await optionNames(user, override)).filter((name) => /0\.2 nozzle/.test(name))).toEqual([])
    await pick(user, override, 'cloud:GFSB00_22')
    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({
      choices: {
        tier: null,
        process_name: '0.24mm Standard @BBL H2C',
        filament_overrides: { '1': { source: 'cloud', id: 'GFSB00_22' } },
      },
    })
  })

  it('drops the per-slot presets when the nozzle size changes', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    await pick(user, screen.getByLabelText('Filament preset for slot 1'), 'cloud:GFSB00_22')
    await user.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({ choices: { filament_overrides: {} } })
  })

  it('drops a per-slot preset override when the output changes under an open dialog', async () => {
    const first = fixtures.outputs[0] as Output
    const second = fixtures.outputs[1] as Output
    const { bodies } = watch('POST', '/run')
    const { user, rerender } = renderPage(
      <PrintPicker open source={{ kind: 'output', output: first }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()

    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    await pick(user, screen.getByLabelText('Filament preset for slot 1'), 'cloud:GFSB00_22')

    rerender(<PrintPicker open source={{ kind: 'output', output: second }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()

    await pressPrint(user)
    await screen.findByTestId('queued-items')

    const body = bodies[0] as { choices: { filament_overrides: Record<string, unknown> } }
    expect(body.choices.filament_overrides).toEqual({})
  })

  it('opens on another source without the last one’s spools while its choices are read (#2186)', async () => {
    const first = fixtures.outputs[0] as Output
    const second = fixtures.outputs[1] as Output
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async ({ params }) => {
        if (params.id === second.id) await held
        return undefined
      }),
    )
    // As the Library page holds it: no source while closed, a file's once Print is pressed.
    function Library() {
      const [shown, setShown] = useState<Output | null>(first)
      return (
        <>
          <button onClick={() => setShown(second)}>Print the second</button>
          <PrintPicker
            open={shown !== null}
            source={shown ? { kind: 'output', output: shown } : undefined}
            onClose={() => setShown(null)}
            onRan={vi.fn()}
          />
        </>
      )
    }
    const { user } = renderPage(<Library />)
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Print the second' }))

    expect(await screen.findByText('Reading the printer and the inventory')).toBeInTheDocument()
    expect(screen.queryByTestId('filament-slot-1')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Advanced' })).not.toBeInTheDocument()
    expect(screen.getByTestId('run-print')).toBeDisabled()

    release()
    await loaded()
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
  })

  it('sends the next source nothing of the last dialog’s choices: no check, slice, analysis or print (#10312)', async () => {
    const first = fixtures.outputs[0] as Output
    const second = fixtures.outputs[1] as Output
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async ({ params }) => {
        if (params.id === second.id) await held
        return HttpResponse.json(nativeChoicesView)
      }),
    )
    const checks = watch('POST', '/check')
    const slices = watch('POST', '/preview-slice')
    const runs = watch('POST', '/run')
    const analyses = watch('POST', '/run', '/api/v1/analyzers/')
    const forSecond = (seen: { urls: string[]; bodies: Record<string, unknown>[] }) =>
      seen.bodies.filter((_, at) => seen.urls[at]!.includes(second.id))
    // As the Library and History pages hold it: the last source while closed, the next once Print is pressed.
    function Page() {
      const [shown, setShown] = useState<Output>(first)
      const [open, setOpen] = useState(true)
      return (
        <>
          <button
            onClick={() => {
              setShown(second)
              setOpen(true)
            }}
          >
            Print the second
          </button>
          <PrintPicker open={open} source={{ kind: 'output', output: shown }} onClose={() => setOpen(false)} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Page />)
    await loaded()
    // The first dialog's choices: the repair on, Advanced with a preset for slot 1, two copies.
    await user.click(screen.getByTestId('mesh-repair'))
    await waitFor(() => expect(slices.bodies.at(-1)).toMatchObject({ repair_mesh: true }), { timeout: 5000 })
    const firstSlices = slices.bodies.length

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Print the second' }))
    expect(await screen.findByText('Reading the printer and the inventory')).toBeInTheDocument()
    expect(screen.getByTestId('run-print')).toBeDisabled()
    // Longer than each debounce: nothing of the last dialog is sent for the new source.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2200))
    })
    expect(forSecond(checks)).toEqual([])
    expect(forSecond(slices)).toEqual([])
    expect(analyses.bodies.filter((body) => (body.target as { output_id?: string }).output_id === second.id)).toEqual([])
    expect(slices.bodies).toHaveLength(firstSlices)

    release()
    await loaded()
    expect(screen.getByTestId('mesh-repair')).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(forSecond(slices).length).toBeGreaterThan(0), { timeout: 5000 })
    await pressPrint(user)
    await waitFor(() => expect(forSecond(runs)).toHaveLength(1))
    const sent = [...forSecond(checks), ...forSecond(slices), ...forSecond(runs)]
    for (const body of sent) {
      expect(body).not.toHaveProperty('repair_mesh')
      expect(body.choices_for).toBe(`output:${second.id}`)
    }
    for (const body of analyses.bodies) {
      const target = (body.target as { output_id: string }).output_id
      const request = body.request as Record<string, unknown>
      if (target === second.id) expect(request).not.toHaveProperty('repair_mesh')
      expect(request.choices_for).toBe(`output:${target}`)
    }
  }, 30_000)

  it('starts over with the new file’s own choices when its caller swaps the source of an open dialog (#10312)', async () => {
    // A caller that names its newest output (the Customize page) can swap the source while
    // the dialog is open: the choices made for the first file are not kept for the second.
    const first = fixtures.outputs[0] as Output
    const second = fixtures.outputs[1] as Output
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const slices = watch('POST', '/preview-slice')
    function Page() {
      const [shown, setShown] = useState<Output>(first)
      return (
        <>
          <button onClick={() => setShown(second)}>A new output</button>
          <PrintPicker open source={{ kind: 'output', output: shown }} onClose={vi.fn()} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Page />)
    await loaded()
    await user.click(screen.getByTestId('mesh-repair'))
    expect(screen.getByTestId('mesh-repair')).toHaveAttribute('aria-checked', 'true')

    await user.click(screen.getByRole('button', { name: 'A new output', hidden: true }))

    await loaded()
    expect(screen.getByTestId('mesh-repair')).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(slices.urls.some((url) => url.includes(second.id))).toBe(true), { timeout: 5000 })
    for (const [at, body] of slices.bodies.entries()) {
      if (!slices.urls[at]!.includes(second.id)) continue
      expect(body).not.toHaveProperty('repair_mesh')
      expect(body.choices_for).toBe(`output:${second.id}`)
    }
  }, 30_000)

  it('says that the printer is busy and that Bambuddy queues the print, on Bambuddy’s route (#10314)', async () => {
    // The mocks' printer 1 is paused on "Bracket" (`mocks/features/printersNow.ts`).
    const { user } = renderPicker()
    await loaded()

    const notice = await screen.findByTestId('printer-now')
    expect(notice).toHaveAttribute('data-activity', 'paused')
    expect(notice).toHaveTextContent('3DP-31B-598 is paused on “Bracket”.')
    expect(notice).toHaveTextContent('1h 21m left')
    expect(notice).toHaveTextContent("Print adds this print to Bambuddy's queue. It starts after the print that runs now.")
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())

    // Another printer's state is its own: printer 2 prints "Nova".
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByTestId('printer-now')).toHaveTextContent('3DP-77A-114 is printing “Nova”.'))
  })

  it('shows the run’s warnings once the print is queued', async () => {
    vi.spyOn(api, 'runPrint').mockResolvedValue({
      ...queuedResult,
      warnings: [
        {
          kind: 'not-installed',
          message: 'No 0.6 mm nozzle is installed. Install one before this prints.',
        },
        {
          kind: 'plate-differs',
          message: "The 3DP-31B-598's last print used Engineering Plate. Swap to Textured PEI Plate.",
        },
      ],
    })
    const onRan = vi.fn()
    const { user } = renderPicker({ onRan })
    await loaded()
    await showAdvanced()
    await pressPrint(user)

    const warnings = await screen.findByTestId('run-warnings')
    expect(warnings).toHaveTextContent('No 0.6 mm nozzle is installed')
    expect(warnings).toHaveTextContent('Swap to Textured PEI Plate')
    expect(screen.getByTestId('queued-items')).toHaveTextContent('Sliced and queued for 3DP-31B-598')
    expect(onRan).toHaveBeenCalledTimes(1)
  })

  it('shows why the dialog cannot open when the choices cannot be read', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Bad Gateway', status: 502, detail: 'Bambuddy refused the API key' },
          { status: 502, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    renderPicker()

    expect(await screen.findByRole('alert')).toHaveTextContent('Bambuddy refused the API key')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
  })

  it('reads the choices again on Retry after a failed read (#482)', async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => {
        reads += 1
        // Returning nothing falls through to the default handler, so the retry reads
        // real choices.
        if (reads > 1) return undefined
        return HttpResponse.json(
          { type: 'about:blank', title: 'Gateway Timeout', status: 504, detail: 'Bambuddy did not answer' },
          { status: 504, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const { user } = renderPicker()

    expect(await screen.findByRole('alert')).toHaveTextContent('Bambuddy did not answer')
    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await loaded()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(reads).toBe(2)
  })

  it('re-arranges for the chosen spools and switches to the new output', async () => {
    const { user } = renderPicker()
    await loaded()
    await pick(user, screen.getByLabelText('Arrange for'), 'fewest_swaps')
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    // Two copies: the mock writes one plate, and the job's empty `plates` says so.
    expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    const sent = lastArrangeRequest()
    expect(sent).toMatchObject({
      goal: 'fewest_swaps',
      colours: output.colors,
      objects: [{ output_id: output.id, part: 'piece-wall', count: 2 }],
      name: 'Reagan (arranged)',
    })
    expect(sent?.filament_plan?.slots?.length).toBeGreaterThan(0)
    // #4551: the registry row beside the Bambuddy id, as the run names them.
    const linked = printersState().find((row) => row.bambuddy_printer_id === choicesView.printer_id)!
    expect(sent).toMatchObject({ printer: linked.id, printer_id: choicesView.printer_id })
    // The dialog now reads the new output: its plates are asked for by the new id.
    await screen.findByTestId('filament-slot-1')
  })

  it('keeps a folder chosen before a Re-arrange replaces the source (#3790 review)', async () => {
    // A regression pin, not new behaviour: a Re-arrange swaps the dialog's own output,
    // never `source` or `content`, so the default is not asked again and the choice stays.
    const asked = vi.spyOn(api, 'getDefaultProject')
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    const list = await openPicker(user, await screen.findByTestId('project-select'))
    await user.click(within(list).getByTestId('folder-option-1'))
    expect(screen.getByTestId('project-select')).toHaveTextContent('Folder: MakerWorld')

    const before = asked.mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    await screen.findByTestId('filament-slot-1')

    expect(asked).toHaveBeenCalledTimes(before)
    expect(screen.getByTestId('project-select')).toHaveTextContent('Folder: MakerWorld')
  })

  it('re-arranges a recoloured output with a slot for every colour it prints in (#3637)', async () => {
    const entry = output.manifest![0]!
    const own = entry.colours[0]!.toUpperCase()
    const recoloured: Output = {
      ...output,
      id: '4'.repeat(32),
      // Its colours in lower case, and without the colour a copy was swapped to.
      colors: (output.colors ?? []).map((c) => c.toLowerCase()),
      manifest: [
        { ...entry, count: 1, recolour: {} },
        { ...entry, count: 1, recolour: { [own]: '#FF00FF' } },
      ],
    }
    addMockOutput(recoloured)
    const { user } = renderPage(
      <PrintPicker open source={{ kind: 'output', output: recoloured }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    expect(lastArrangeRequest()).toMatchObject({
      colours: [...(output.colors ?? []).map((c) => c.toUpperCase()), '#FF00FF'],
      objects: [
        { output_id: recoloured.id, part: entry.part, count: 1, recolour: {} },
        { output_id: recoloured.id, part: entry.part, count: 1, recolour: { [own]: '#FF00FF' } },
      ],
    })
  })

  it('re-arranges as one traced action, the save in the arrange’s trace (#2292)', async () => {
    const seen: { method: string; path: string; traceparent: string | null }[] = []
    const listen = ({ request }: { request: Request }) => {
      seen.push({
        method: request.method,
        path: new URL(request.url).pathname,
        traceparent: request.headers.get('traceparent'),
      })
    }
    server.events.on('request:start', listen)
    const stop = startTracing()
    try {
      const { user } = renderPicker()
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    } finally {
      server.events.removeListener('request:start', listen)
      await stop()
    }
    const arrange = seen.find((call) => call.method === 'POST' && call.path === '/api/v1/outputs/arrange')
    const save = seen.find((call) => call.method === 'POST' && /^\/api\/v1\/models\/[^/]+\/outputs$/.test(call.path))
    expect(arrange?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    // The save follows an await: it joins the arrange's trace only through the action.
    expect(save?.traceparent?.split('-')[1]).toBe(arrange?.traceparent?.split('-')[1])
  })

  it('names the arranged output on the arrange span, and the one it came from apart (#2891)', async () => {
    const tracing = installTestTracing()
    try {
      const { user } = renderPicker()
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
      const span = tracing.exporter.getFinishedSpans().find((s) => s.name === 'arrange')
      expect(span?.attributes['scadbuddy.source_output_id']).toBe(output.id)
      expect(span?.attributes['scadbuddy.output_id']).toEqual(expect.any(String))
      expect(span?.attributes['scadbuddy.output_id']).not.toBe(output.id)
      expect(span?.attributes['scadbuddy.outcome']).toBeUndefined()
    } finally {
      tracing.uninstall()
    }
  })

  it('keeps the spools and settings a re-arrange was made for', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    const slot1 = screen.getByTestId('filament-slot-1')
    await user.click(screen.getByTestId('change-slot-1'))
    const other = within(slot1)
      .getAllByRole('radio')
      .find((radio) => radio.getAttribute('aria-checked') !== 'true') as HTMLButtonElement
    const spool = Number(other.value)
    await user.click(other)
    await showAdvanced()
    await pick(user, screen.getByLabelText('Process'), '0.24mm Standard @BBL H2C')
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    expect(lastArrangeRequest()?.filament_plan?.slots).toContainEqual({ slot_id: 1, spool_id: spool })
    // The new output's choices are read again; the mapping and the process survive it.
    await waitFor(() =>
      expect(within(screen.getByTestId('filament-slot-1')).getByTestId(`spool-${spool}`)).toBeChecked(),
    )
    expect(screen.getByLabelText('Process')).toHaveTextContent('0.24mm Standard @BBL H2C')
    // The new output is checked again first; Print is disabled until it is, and a click
    // on it then does nothing (seen under load: the run was never sent).
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    // The run itself, not the queued items it later shows: under load the slice and
    // queue that follow can outlast a find (#3960).
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({
      filament_plan: { slots: expect.arrayContaining([{ slot_id: 1, spool_id: spool }]) },
      choices: { tier: null, process_name: '0.24mm Standard @BBL H2C' },
    })
  })

  it('remembers the chosen spools by SB number and sends the plan as ids: sb (#6262)', async () => {
    // Each option carries its SB number (Task 7: an option's spool_id is that number on
    // Bambuddy's path); the numbers here are far from any Bambuddy id.
    const sbNumber = (spoolId: number) => spoolId + 700
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          filaments: {
            ...choicesView.filaments,
            spools: (choicesView.filaments?.spools ?? []).map((option) => ({
              ...option,
              spool_id: sbNumber(option.spool_id),
              sb_number: sbNumber(option.spool_id),
            })),
            suggested: (choicesView.filaments?.suggested ?? []).map((choice) => ({
              ...choice,
              spool_id: sbNumber(choice.spool_id),
            })),
          },
        }),
      ),
    )
    const remember = vi.spyOn(api, 'putModelChoices')
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('change-slot-1'))
    const other = within(screen.getByTestId('filament-slot-1'))
      .getAllByRole('radio')
      .find((radio) => radio.getAttribute('aria-checked') !== 'true') as HTMLButtonElement
    const spool = Number(other.value)
    expect(spool).toBeGreaterThan(700)
    await user.click(other)
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({
      filament_plan: { slots: expect.arrayContaining([{ slot_id: 1, spool_id: spool }]), ids: 'sb' },
    })
    await waitFor(() => expect(remember).toHaveBeenCalled())
    // The remembered choices (`ModelPrintChoices`) hold the plan as a slot list by SB number
    // and carry no `ids` field by design: only the run request names the id space.
    const saved = remember.mock.calls[0]![1] as { filament_plan: unknown }
    expect(saved.filament_plan).toEqual(expect.arrayContaining([{ slot_id: 1, spool_id: spool }]))
    expect(saved).not.toHaveProperty('ids')
  })

  it("carries a restored archived spool into its slot on Bambuddy's path, and keeps the other picks (#8703)", async () => {
    const restored = {
      spool_id: 19,
      material: 'PLA',
      colour: '#1A1A1A',
      color_name: 'Black',
      remaining_g: 800,
      storage_location: null,
      sb_spool_id: spoolId(19),
      sb_number: 19,
    }
    let restoredYet = false
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          filaments: {
            ...choicesView.filaments,
            spools: [...(choicesView.filaments?.spools ?? []), ...(restoredYet ? [restored] : [])],
          },
        }),
      ),
    )
    const listen = ({ request }: { request: Request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/bulk-restore')) restoredYet = true
    }
    server.events.on('request:start', listen)
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    const slot1 = slot1Radios().checked.value
    await user.click(screen.getByTestId('change-slot-2'))
    await user.click(screen.getByTestId('find-spool-2'))
    await user.click(screen.getByRole('radio', { name: 'Scan a label, barcode or tag' }))
    await user.type(screen.getByLabelText('Spool code'), 'S-19{Enter}')
    await user.click(await screen.findByRole('button', { name: 'Restore and use' }))
    await waitFor(() => expect(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-19')).toBeChecked())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({
      filament_plan: { slots: expect.arrayContaining([{ slot_id: 1, spool_id: Number(slot1) }, { slot_id: 2, spool_id: 19 }]) },
    })
  })

  /** Slot 1's checked spool, and one that is not. */
  function slot1Radios() {
    if (screen.getByTestId('change-slot-1').getAttribute('aria-expanded') === 'false') {
      fireEvent.click(screen.getByTestId('change-slot-1'))
    }
    const radios = within(screen.getByTestId('filament-slot-1')).getAllByRole('radio') as HTMLButtonElement[]
    const isChecked = (radio: HTMLElement) => radio.getAttribute('aria-checked') === 'true'
    return { checked: radios.find(isChecked)!, other: radios.find((radio) => !isChecked(radio))! }
  }

  it('drops the carry when the dialog is closed', async () => {
    // Closing resets the dialog's choices; a carry left behind by a failed read must not
    // skip the seeding when it opens again.
    const originals = new Set(fixtures.outputs.map((entry) => entry.id))
    let failures = 1
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', ({ params }) => {
        if (originals.has(String(params.id)) || failures === 0) return undefined
        failures -= 1
        return HttpResponse.json(
          { type: 'about:blank', title: 'Bad Gateway', status: 502, detail: 'no choices' },
          { status: 502, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const shown = { ...output }
    function Reopening() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open it</button>
          <PrintPicker open={open} source={{ kind: 'output', output: shown }} onClose={() => setOpen(false)} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Reopening />)
    await loaded()
    const { checked, other } = slot1Radios()
    await user.click(other)
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('no choices')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Open it', hidden: true }))
    await loaded()
    await waitFor(() =>
      expect(within(screen.getByTestId('filament-slot-1')).getByTestId(`spool-${checked.value}`)).toBeChecked(),
    )
  })

  it('keeps the spools across a failed read of the arranged output and a Retry', async () => {
    const originals = new Set(fixtures.outputs.map((entry) => entry.id))
    let failures = 1
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', ({ params }) => {
        if (originals.has(String(params.id)) || failures === 0) return undefined
        failures -= 1
        return HttpResponse.json(
          { type: 'about:blank', title: 'Bad Gateway', status: 502, detail: 'no choices' },
          { status: 502, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const { user } = renderPicker()
    await loaded()
    const { other } = slot1Radios()
    const chosen = other.value
    await user.click(other)
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('no choices')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await loaded()
    await waitFor(() =>
      expect(within(screen.getByTestId('filament-slot-1')).getByTestId(`spool-${chosen}`)).toBeChecked(),
    )
  })

  it('carries nothing when the caller switches outputs while a re-arrange saves', async () => {
    let saved!: (output: Output) => void
    vi.spyOn(api, 'createOutput').mockImplementation(
      () => new Promise<Output>((resolve) => (saved = resolve)),
    )
    const choices = vi.spyOn(api, 'getChoices')
    const other = fixtures.outputs[1] as Output
    function Switching() {
      const [shown, setShown] = useState<Output>(output)
      return (
        <>
          <button onClick={() => setShown(other)}>Next output</button>
          <PrintPicker open source={{ kind: 'output', output: shown }} onClose={vi.fn()} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Switching />)
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    await waitFor(() => expect(api.createOutput).toHaveBeenCalled())
    await user.click(screen.getByRole('button', { name: 'Next output' }))
    saved({ ...output, id: 'o-arranged' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await loaded()
    expect(screen.queryByText(/Arranged onto/)).toBeNull()
    expect(choices.mock.calls.map(([id]) => id)).not.toContain('o-arranged')
  })

  it('carries nothing to an output the caller passes in', async () => {
    // The arranged output's choices are still on their way when the caller switches the
    // dialog to another output; that output opens on its own choices.
    const originals = new Set(fixtures.outputs.map((entry) => entry.id))
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async ({ params }) => {
        if (originals.has(String(params.id))) return undefined
        await delay('infinite')
        return undefined
      }),
    )
    const other = { ...(fixtures.outputs[1] as Output) }
    function Switching() {
      const [shown, setShown] = useState<Output>({ ...output })
      return (
        <>
          <button onClick={() => setShown(other)}>Next output</button>
          <PrintPicker open source={{ kind: 'output', output: shown }} onClose={vi.fn()} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Switching />)
    await loaded()
    const { checked, other: unchosen } = slot1Radios()
    await user.click(unchosen)
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next output' }))
    await loaded()
    await waitFor(() =>
      expect(within(screen.getByTestId('filament-slot-1')).getByTestId(`spool-${checked.value}`)).toBeChecked(),
    )
  })

  it('stops a re-arrange when the dialog closes, so nothing is saved after it', async () => {
    const created_at = '2026-09-28T12:00:00Z'
    let status = 'pending'
    server.use(
      http.post('/api/v1/outputs/arrange', () =>
        HttpResponse.json({ id: 'arrange-wait', slug: 'name-keychain', status: 'pending', created_at }, { status: 202 }),
      ),
      http.get('/api/v1/jobs/arrange-wait', () =>
        HttpResponse.json({ id: 'arrange-wait', slug: 'name-keychain', status, created_at }),
      ),
    )
    const save = vi.spyOn(api, 'createOutput')
    const shown = { ...output }
    function Closing() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button onClick={() => setOpen(false)}>Close it</button>
          <PrintPicker open={open} source={{ kind: 'output', output: shown }} onClose={vi.fn()} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Closing />)
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    await waitFor(() => expect(lastArrangeRequest()).toBeDefined())
    await user.click(screen.getByRole('button', { name: 'Close it', hidden: true }))
    status = 'done'
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(save).not.toHaveBeenCalled()
  })

  it('keeps its output when it is closed while the arranged one is being saved', async () => {
    let saved!: (output: Output) => void
    vi.spyOn(api, 'createOutput').mockImplementation(
      () => new Promise<Output>((resolve) => (saved = resolve)),
    )
    const choices = vi.spyOn(api, 'getChoices')
    const shown = { ...output }
    function Closing() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button onClick={() => setOpen(false)}>Close it</button>
          <button onClick={() => setOpen(true)}>Open it</button>
          <PrintPicker open={open} source={{ kind: 'output', output: shown }} onClose={vi.fn()} onRan={vi.fn()} />
        </>
      )
    }
    const { user } = renderPage(<Closing />)
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    await waitFor(() => expect(api.createOutput).toHaveBeenCalled())
    await user.click(screen.getByRole('button', { name: 'Close it', hidden: true }))
    saved({ ...output, id: 'o-arranged' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Reopened, it is still the output it was opened for.
    await user.click(screen.getByRole('button', { name: 'Open it', hidden: true }))
    await loaded()
    expect(screen.queryByText(/Arranged onto/)).toBeNull()
    expect(choices.mock.calls.map(([id]) => id)).not.toContain('o-arranged')
  })

  it('shows a failed re-arrange as an error, not as a note', async () => {
    server.use(
      http.post('/api/v1/outputs/arrange', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'nothing to arrange' },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    const alert = await screen.findByText('nothing to arrange')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveClass('text-destructive')
  })

  it('does not stack "(arranged)" on a re-arranged output', async () => {
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
    expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    const again = screen.getByRole('button', { name: 'Re-arrange for these spools' })
    await waitFor(() => expect(again).toBeEnabled())
    await user.click(again)
    await waitFor(() => expect(lastArrangeRequest()?.objects[0]?.output_id).not.toBe(output.id))
    expect(lastArrangeRequest()?.name).toBe('Reagan (arranged)')
  })

  describe('an output saved before Arrange (#902)', () => {
    const nova = fixtures.outputs[1] as Output
    const picker = (open = true) => (
      <PrintPicker open={open} source={{ kind: 'output', output: nova }} onClose={vi.fn()} onRan={vi.fn()} />
    )

    it('asks before re-rendering, and Cancel queues nothing', async () => {
      const backfill = vi.spyOn(api, 'backfillOutput')
      const { user } = renderPage(picker())
      await loaded()
      expect(screen.getByText('Nova was saved before Arrange existed; re-render to get its layout.')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      const prompt = screen.getByRole('group', { name: 'Re-render first' })
      expect(prompt).toHaveTextContent('Re-render Nova, then arrange?')
      await user.click(within(prompt).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('group', { name: 'Re-render first' })).not.toBeInTheDocument()
      expect(backfill).not.toHaveBeenCalled()
      expect(lastArrangeRequest()).toBeNull()
    })

    it('re-renders it, then re-arranges', async () => {
      const backfill = vi.spyOn(api, 'backfillOutput')
      const { user } = renderPage(picker())
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      await user.click(screen.getByRole('button', { name: 'Re-render' }))
      expect(await screen.findByText('Arranged onto 1 plate.', {}, { timeout: 5000 })).toBeInTheDocument()
      expect(backfill).toHaveBeenCalledExactlyOnceWith(nova.id, expect.any(AbortSignal))
      expect(lastArrangeRequest()).toMatchObject({
        objects: [{ output_id: nova.id, part: 'piece-body', count: 1 }],
        name: 'Nova (arranged)',
      })
    })

    it('says why a re-render failed and arranges nothing', async () => {
      server.use(
        http.post(`/api/v1/outputs/${nova.id}/backfill`, () =>
          HttpResponse.json(
            { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'revision abc is gone' },
            { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
          ),
        ),
      )
      const tracing = installTestTracing()
      try {
        const { user } = renderPage(picker())
        await loaded()
        await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
        await user.click(screen.getByRole('button', { name: 'Re-render' }))
        expect(await screen.findByRole('alert')).toHaveTextContent('Nova could not be re-rendered: revision abc is gone.')
        // #2891: the span ends without an error, but says the re-render failed.
        await waitFor(() =>
          expect(
            tracing.exporter.getFinishedSpans().find((s) => s.name === 'arrange')?.attributes['scadbuddy.outcome'],
          ).toBe('nothing_arranged'),
        )
      } finally {
        tracing.uninstall()
      }
      expect(lastArrangeRequest()).toBeNull()
    })

    it('starts the re-render in the arrange’s trace (#2891)', async () => {
      const seen: { method: string; path: string; traceparent: string | null }[] = []
      const listen = ({ request }: { request: Request }) => {
        seen.push({
          method: request.method,
          path: new URL(request.url).pathname,
          traceparent: request.headers.get('traceparent'),
        })
      }
      server.events.on('request:start', listen)
      const stop = startTracing()
      try {
        const { user } = renderPage(picker())
        await loaded()
        await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
        await user.click(screen.getByRole('button', { name: 'Re-render' }))
        expect(await screen.findByText('Arranged onto 1 plate.', {}, { timeout: 5000 })).toBeInTheDocument()
      } finally {
        server.events.removeListener('request:start', listen)
        await stop()
      }
      const backfill = seen.find((call) => call.method === 'POST' && call.path === `/api/v1/outputs/${nova.id}/backfill`)
      const arrange = seen.find((call) => call.method === 'POST' && call.path === '/api/v1/outputs/arrange')
      expect(backfill?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      expect(backfill?.traceparent?.split('-')[1]).toBe(arrange?.traceparent?.split('-')[1])
    })

    it('asks when Arrange itself says the output needs a re-render', async () => {
      // The caller's copy shows objects the server no longer records.
      const stale: Output = { ...nova, manifest: output.manifest }
      const { user } = renderPage(
        <PrintPicker open source={{ kind: 'output', output: stale }} onClose={vi.fn()} onRan={vi.fn()} />,
      )
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      expect(await screen.findByRole('group', { name: 'Re-render first' })).toHaveTextContent(
        'Re-render Nova, then arrange?',
      )
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('keeps a refusal and its prompt to the output they were for', async () => {
      const stale: Output = { ...nova, manifest: output.manifest }
      // ActionBar keeps one picker mounted and changes its source.
      function Switching() {
        const [source, setSource] = useState<Output>(stale)
        return (
          <>
            <button onClick={() => setSource(output)}>Show Reagan</button>
            <PrintPicker open source={{ kind: 'output', output: source }} onClose={vi.fn()} onRan={vi.fn()} />
          </>
        )
      }
      const { user } = renderPage(<Switching />)
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      await screen.findByRole('group', { name: 'Re-render first' })
      await user.click(screen.getByRole('button', { name: 'Show Reagan', hidden: true }))
      await waitFor(() => expect(screen.queryByRole('group', { name: 'Re-render first' })).not.toBeInTheDocument())
      expect(screen.queryByText(/saved before Arrange existed/)).not.toBeInTheDocument()
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      expect(screen.queryByRole('group', { name: 'Re-render first' })).not.toBeInTheDocument()
      expect(await screen.findByText('Arranged onto 1 plate.')).toBeInTheDocument()
    })

    it('stops polling when it is closed mid-re-render', async () => {
      server.use(
        http.get('/api/v1/jobs/:id', ({ params }) =>
          HttpResponse.json({
            id: String(params['id']),
            slug: 'name-keychain',
            status: 'running',
            created_at: '2026-09-28T12:00:00Z',
          }),
        ),
      )
      const read = vi.spyOn(api, 'getJob')
      const { user, rerender } = renderPage(picker())
      await loaded()
      await user.click(screen.getByRole('button', { name: 'Re-arrange for these spools' }))
      await user.click(screen.getByRole('button', { name: 'Re-render' }))
      await waitFor(() => expect(read).toHaveBeenCalled())
      rerender(picker(false))
      const polls = read.mock.calls.length
      await new Promise((resolve) => setTimeout(resolve, 1500))
      expect(read.mock.calls.length).toBe(polls)
      expect(lastArrangeRequest()).toBeNull()
    })
  })
})

describe('PrintPicker · Nozzle verdict (#755)', () => {
  // #768: the run checks no mounted nozzle any more; the verdict still shows what the
  // check answers.
  const refusal = "The two nozzles are different sizes. Bambuddy can't slice mixed nozzle sizes yet."

  it('holds Print, and still slices, on a printer no print can be started on', async () => {
    const slices = watch('POST', '/preview-slice')
    const refusal = "ScadBuddy can't start a print on 3DP-32X-898 yet: starting is still off for a Bambu Lab H3C."
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({ errors: [], start_refusal: refusal, warnings: [] }),
      ),
    )
    renderPicker()
    await loaded()

    expect(await screen.findByTestId('print-verdict-error')).toHaveTextContent(refusal)
    expect(screen.getByTestId('run-print')).toBeDisabled()
    await waitFor(() => expect(slices.bodies.length).toBeGreaterThan(0), { timeout: 5000 })
  })

  it('says before Print what the run would refuse for the nozzles, and holds Print', async () => {
    const checks = watch('POST', '/check')
    const run = vi.spyOn(api, 'runPrint')
    server.use(
      http.post('/api/v1/print/outputs/:id/check', async ({ request }) => {
        const body = (await request.json()) as { choices: { nozzles: { size: string }[] } }
        const errors = body.choices.nozzles[0]?.size === '0.2' ? [refusal] : []
        return HttpResponse.json({ errors, warnings: [] })
      }),
    )
    const { user } = renderPicker()
    await loaded()
    expect(screen.queryByTestId('print-verdict-error')).toBeNull()

    await showAdvanced()
    await user.click(screen.getByRole('radio', { name: /0\.2 mm/i }))

    const error = await screen.findByTestId('print-verdict-error')
    expect(error).toHaveTextContent(refusal)
    expect(within(screen.getByTestId('print-checks')).getByTestId('print-verdict-error')).toBe(error)
    expect(screen.getByTestId('run-print')).toBeDisabled()
    expect(run).not.toHaveBeenCalled()
    const last = checks.bodies.at(-1) as { choices: unknown; filament_plan: unknown; printer_id: unknown }
    expect(last.choices).toMatchObject({ nozzles: [{ size: '0.2' }, { size: '0.2' }] })
    expect(last.filament_plan).toMatchObject({ slots: expect.any(Array) })
    expect(last.printer_id).toBe(choicesView.printer_id)
  })

  it('lists the nozzle advisories without holding Print', async () => {
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({
          errors: [],
          warnings: [
            {
              kind: 'plate-differs',
              message: "The 3DP-31B-598's last print used Engineering Plate. Swap to Textured PEI Plate.",
            },
          ],
        }),
      ),
    )
    renderPicker()
    await loaded()

    expect(await screen.findByTestId('print-verdict-warning')).toHaveTextContent(
      'Swap to Textured PEI Plate',
    )
    expect(screen.queryByTestId('print-verdict-error')).toBeNull()
    expect(screen.getByTestId('run-print')).toBeEnabled()
  })
  it('shows the mounted High Flow and not-installed warnings in Simple and Advanced, and never holds Print on them (#797, #6885)', async () => {
    const highFlow =
      'The left nozzle is High Flow and this print is sliced for Standard flow, so if it ' +
      'prints on the left, the printer pauses at the first layer.'
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({
          errors: [],
          warnings: [
            { kind: 'hf-mounted', message: highFlow },
            { kind: 'not-installed', message: 'No 0.6 mm nozzle is installed. Install one before this prints.' },
          ],
        }),
      ),
    )
    renderPicker()
    await loaded()
    // Simple mode: both, since Simple has the nozzle step too (#6885).
    const simple = await screen.findAllByTestId('print-verdict-warning')
    expect(simple).toHaveLength(2)
    expect(simple[0]).toHaveTextContent('The left nozzle is High Flow')
    expect(simple[1]).toHaveTextContent('No 0.6 mm nozzle is installed')
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())

    await showAdvanced()
    const advanced = await screen.findAllByTestId('print-verdict-warning')
    expect(advanced[0]).toHaveTextContent('The left nozzle is High Flow')
    expect(advanced).toHaveLength(2)
    expect(screen.getByTestId('run-print')).toBeEnabled()
  })

  it('says when the check before Print could not run, and reads it again on request', async () => {
    let failing = true
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        failing
          ? HttpResponse.json({ detail: 'Bambuddy did not answer' }, { status: 502 })
          : HttpResponse.json({ errors: [refusal], warnings: [] }),
      ),
    )
    const { user } = renderPicker()
    await loaded()

    const failed = await screen.findByTestId('print-verdict-failed')
    expect(failed).toHaveTextContent('The check before Print could not run: Bambuddy did not answer')
    expect(screen.getByTestId('run-print')).toBeEnabled()

    failing = false
    await user.click(within(failed).getByRole('button', { name: 'Check again' }))
    expect(await screen.findByTestId('print-verdict-error')).toHaveTextContent(refusal)
    expect(screen.queryByTestId('print-verdict-failed')).toBeNull()
    expect(screen.getByTestId('run-print')).toBeDisabled()
  })
})

describe('PrintPicker · Advanced and refusals (fix round 1)', () => {
  it("offers each slot's filament preset in its panel, in Simple mode too", async () => {
    renderPicker()
    await loaded()

    expect(screen.queryByRole('switch', { name: /advanced/i })).not.toBeChecked()
    expect(within(screen.getByTestId('filament-slot-1')).getByLabelText('Filament preset for slot 1')).toBeInTheDocument()
  })

  it('puts the Advanced switch before the controls it reveals, and describes it', async () => {
    renderPicker()
    await loaded()
    await showAdvanced()

    const toggle = screen.getByRole('switch', { name: /advanced/i })
    const nozzles = screen.getByRole('group', { name: /nozzles/i })
    expect(toggle.compareDocumentPosition(nozzles) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(toggle).toHaveAccessibleDescription(/sides, supports, prime tower/i)
  })

  // #2166 — leaving Advanced puts the first side's flow on both sides, shown in the
  // summary row (#6885); the process is reset. A slot's preset stays: its panel shows it.
  it('leaving Advanced keeps one flow, shown in Simple, resets the process and keeps the slot presets', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    await user.click(screen.getByRole('radio', { name: 'Left High Flow' }))
    await user.click(screen.getByRole('radio', { name: 'Right High Flow' }))
    await pick(user, screen.getByLabelText('Process'), '0.24mm Standard @BBL H2C')
    await pick(user, screen.getByLabelText('Filament preset for slot 1'), 'cloud:GFSB00_22')
    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    expect(screen.getByTestId('print-summary-nozzle')).toHaveTextContent('0.4 mm High Flow')

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({
      choices: {
        nozzles: [
          { size: '0.4', flow: 'high_flow' },
          { size: '0.4', flow: 'high_flow' },
        ],
        tier: 'standard',
        process_name: null,
        filament_overrides: { '1': { source: 'cloud', id: 'GFSB00_22' } },
      },
    })
  })

  it('leaves Print enabled to retry after a refusal that is not a 422', async () => {
    const run = vi
      .spyOn(api, 'runPrint')
      .mockRejectedValueOnce(new ApiError(409, 'Bambuddy refused the API key.'))
      .mockResolvedValueOnce(queuedResult)
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('Bambuddy refused the API key.')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(run).toHaveBeenCalledTimes(2)
    // #470: each press is its own print, so the server does not answer the second with
    // the first's run.
    const ids = run.mock.calls.map(([, body]) => body.request_id)
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/)
    expect(ids[1]).toMatch(/^[0-9a-f]{32}$/)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('offers no Print after a failed run that had tried to queue (#470)', async () => {
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(
      new ApiError({
        title: 'Internal Server Error',
        status: 500,
        detail: 'Plate 2 failed to slice after plate 1 was queued.',
        may_have_queued: true,
      }),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Plate 2 failed to slice after plate 1 was queued.')
    expect(alert).toHaveTextContent(
      "The print may still have been queued. Check Bambuddy's queue before printing again, or it may print twice.",
    )
    expect(screen.queryByRole('button', { name: /^Print$/ })).toBeNull()
    expect(await screen.findByRole('button', { name: "Open Bambuddy's queue" })).toBeInTheDocument()
  })

  it('keeps Print after a failed run that never tried to queue, even a Bambuddy timeout', async () => {
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(
      new ApiError({
        type: 'https://scadbuddy.dev/problems/bambuddy-unavailable',
        title: 'Gateway Timeout',
        status: 504,
        detail: 'could not reach Bambuddy to slice the plate: ReadTimeout',
        may_have_queued: false,
      }),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('could not reach Bambuddy to slice the plate: ReadTimeout')
    expect(alert).not.toHaveTextContent('may still have been queued')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
  })

  it('says nothing was sent when the printer refused the start, never that it may be queued (#6871)', async () => {
    const detail =
      '3DP-31B-598 refused the print: ERROR STATE. Nothing was sent to print, so it is safe to print again.'
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(
      new ApiError({ title: 'Bad Gateway', status: 502, detail, may_have_queued: false }),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(detail)
    expect(alert).not.toHaveTextContent('may still have been queued')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
  })
})

/** #10295 — a run that failed after it may have been sent: the dialog offers no Print again. */
const LOST_RUN = new ApiError({
  title: 'Gateway Timeout',
  status: 504,
  detail: 'The server took too long to answer (HTTP 504).',
  may_have_queued: true,
})

describe('PrintPicker · A run that got no answer (#470)', () => {
  // runPrint re-sends an unanswered press (same request_id) before it gives up.
  beforeEach(() => {
    printRunPoll.intervalMs = 1
  })
  afterEach(() => {
    printRunPoll.intervalMs = 1000
  })

  function runAnswers(answer: () => Response) {
    const calls = watch('POST', '/run')
    server.use(http.post('/api/v1/print/outputs/:id/run', answer))
    return calls
  }

  it('says a proxy timeout may still have queued the print, and points at the queue', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null)
    const { bodies } = runAnswers(
      () =>
        new HttpResponse('<html>upstream request timeout</html>', {
          status: 504,
          headers: { 'Content-Type': 'text/html' },
        }),
    )
    const onRan = vi.fn()
    const { user } = renderPicker({ onRan })
    await loaded()
    await pressPrint(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The server took too long to answer (HTTP 504).')
    expect(alert).toHaveTextContent(
      "The print may still have been queued. Check Bambuddy's queue before printing again, or it may print twice.",
    )
    expect(alert).not.toHaveTextContent('Request failed')
    // No Print to press again: the way back to it is closing and reopening the dialog.
    expect(screen.queryByRole('button', { name: /^Print$/ })).toBeNull()
    await user.click(await screen.findByRole('button', { name: "Open Bambuddy's queue" }))
    expect(opened).toHaveBeenCalledWith(
      `${fixtures.settings.bambuddy_url}/queue`,
      expect.any(String),
      'noopener',
    )
    // One press, re-sent while unanswered: every try is the same run on the server.
    expect(bodies).toHaveLength(1 + printRunPoll.reattempts)
    expect(new Set(bodies.map((body) => body['request_id'])).size).toBe(1)
    expect(onRan).not.toHaveBeenCalled()
  })

  it('says the same when the connection drops after sending', async () => {
    runAnswers(() => HttpResponse.error())
    const { user } = renderPicker()
    await loaded()
    await pressPrint(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'ScadBuddy could not reach its server, or the connection dropped before it answered.',
    )
    expect(alert).toHaveTextContent('The print may still have been queued.')
    expect(screen.queryByRole('button', { name: /^Print$/ })).toBeNull()
    expect(await screen.findByRole('button', { name: "Open Bambuddy's queue" })).toBeInTheDocument()
  })

  it('says the same when the backend timed out on Bambuddy, which may have queued it', async () => {
    const { bodies } = runAnswers(() =>
      HttpResponse.json(
        {
          type: 'https://scadbuddy.dev/problems/bambuddy-unavailable',
          title: 'Gateway Timeout',
          status: 504,
          detail: 'could not reach Bambuddy to queue the print: ReadTimeout',
        },
        { status: 504, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    )
    const onRan = vi.fn()
    const { user } = renderPicker({ onRan })
    await loaded()
    await pressPrint(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('could not reach Bambuddy to queue the print: ReadTimeout')
    expect(alert).toHaveTextContent('The print may still have been queued.')
    expect(screen.queryByRole('button', { name: /^Print$/ })).toBeNull()
    expect(await screen.findByRole('button', { name: "Open Bambuddy's queue" })).toBeInTheDocument()
    expect(bodies).toHaveLength(1)
    expect(onRan).not.toHaveBeenCalled()
  })

  it('offers Print again once the dialog is reopened', async () => {
    runAnswers(() => new HttpResponse('timeout', { status: 524 }))
    const onClose = vi.fn()
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'output', output }}
        onClose={onClose}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    await pressPrint(user)
    await screen.findByRole('button', { name: "Open Bambuddy's queue" })

    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('stays open through a run, so a reopened dialog cannot print it twice', async () => {
    let release: () => void = () => undefined
    let calls = 0
    server.use(
      http.post('/api/v1/print/outputs/:id/run', async () => {
        calls += 1
        await new Promise<void>((resolve) => (release = resolve))
        // #470: the route answers with the run, here one already finished.
        return HttpResponse.json(
          {
            id: 'run-1',
            output_id: output.id,
            status: 'succeeded',
            created_at: '2026-09-28T10:00:00Z',
            finished_at: '2026-09-28T10:00:01Z',
            result: queuedResult,
            error: null,
            may_have_queued: false,
            repeated: false,
          },
          { status: 202 },
        )
      }),
    )
    const onClose = vi.fn()
    const onRan = vi.fn()
    const { user } = renderPicker({ onClose, onRan })
    await loaded()
    await pressPrint(user)
    await waitFor(() => expect(calls).toBe(1))

    // Escape while the print waits on a slow proxy: the dialog keeps it.
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /Print/ })).toBeDisabled()

    release()
    await waitFor(() => expect(onRan).toHaveBeenCalledTimes(1))
    expect(calls).toBe(1)
  })

  it('opens the queue without a double slash when Settings has a trailing one', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null)
    server.use(
      http.get('/api/v1/settings', () =>
        HttpResponse.json({ ...fixtures.settings, bambuddy_url: 'https://bambuddy.example/' }),
      ),
    )
    runAnswers(() => new HttpResponse('timeout', { status: 504 }))
    const { user } = renderPicker()
    await loaded()
    await pressPrint(user)
    await user.click(await screen.findByRole('button', { name: "Open Bambuddy's queue" }))
    expect(opened).toHaveBeenCalledWith(
      'https://bambuddy.example/queue',
      expect.any(String),
      'noopener',
    )
  })

  it('reads Settings for the queue link only once a run is unanswered', async () => {
    const { urls } = watch('GET', '/settings', '/api/v1/')
    runAnswers(() => new HttpResponse('timeout', { status: 504 }))
    const { user } = renderPicker()
    await loaded()
    expect(urls).toHaveLength(0)
    await pressPrint(user)
    await screen.findByRole('button', { name: "Open Bambuddy's queue" })
    expect(urls).toHaveLength(1)
  })

  it('offers to read the queue link again when Settings could not be read', async () => {
    let settingsFail = true
    server.use(
      http.get('/api/v1/settings', () =>
        settingsFail
          ? HttpResponse.error()
          : HttpResponse.json(fixtures.settings),
      ),
    )
    runAnswers(() => new HttpResponse('timeout', { status: 504 }))
    const { user } = renderPicker()
    await loaded()
    await pressPrint(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('may still have been queued')
    const retry = await screen.findByRole('button', { name: "Find Bambuddy's queue" })
    expect(screen.queryByRole('button', { name: "Open Bambuddy's queue" })).toBeNull()

    settingsFail = false
    await user.click(retry)
    expect(await screen.findByRole('button', { name: "Open Bambuddy's queue" })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: "Find Bambuddy's queue" })).toBeNull()
  })

  it('keeps Print when Bambuddy answered an error, which queued nothing', async () => {
    runAnswers(() =>
      HttpResponse.json(
        {
          type: 'https://scadbuddy.dev/problems/bambuddy-unavailable',
          title: 'Bad Gateway',
          status: 502,
          detail: 'Bambuddy answered 500 when asked to queue the print',
          bambuddy_status: 500,
        },
        { status: 502, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    )
    const { user } = renderPicker()
    await loaded()
    await pressPrint(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Bambuddy answered 500 when asked to queue the print')
    expect(alert).not.toHaveTextContent('may still have been queued')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
  })

  it('keeps Print for a 503, which nothing upstream took', async () => {
    runAnswers(() => new HttpResponse('no healthy upstream', { status: 503 }))
    const { user } = renderPicker()
    await loaded()
    await pressPrint(user)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The server is not answering right now (HTTP 503).')
    expect(alert).not.toHaveTextContent('may still have been queued')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
    expect(screen.queryByRole('button', { name: "Open Bambuddy's queue" })).toBeNull()
  })
})

describe('PrintPicker · Printer', () => {
  // #3636 — Escape closes the innermost layer: the open list, not the print dialog.
  it('closes only an open list on Escape, keeping the dialog and its choices', async () => {
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByLabelText('Printer'))
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()
    expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-31B-598')
  })

  it('asks which printer only when there is more than one, and re-reads for the one chosen', async () => {
    const { urls } = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()

    expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-31B-598')
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(urls.at(-1)).toContain('printer_id=2'))
  })

  it('names the registry printer only for a Bambuddy printer the registry links (#3823)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-77A-114'))
    await pressPrint(user)
    await screen.findByTestId('queued-items')

    const body = bodies[0] as { printer?: unknown; printer_id?: unknown }
    expect(body.printer_id).toBe(2)
    expect(body).not.toHaveProperty('printer')
  })

  it('names a registry printer linked elsewhere while the dialog is open (#4376)', async () => {
    const { bodies } = watch('POST', '/run')
    const registry = watch('GET', '/printers', '/api/v1/printers')
    const { user } = renderPicker()
    await loaded()
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-77A-114'))
    await waitFor(() => expect(registry.answered).toBeGreaterThan(0))

    // Another tab links Garage to Bambuddy's printer 2: the dialog reads the registry again.
    const garage = printersState()[1]!
    garage.bambuddy_printer_id = 2
    const before = registry.answered
    // Sent until it is read: the subscription may not be open yet.
    await waitFor(() => {
      emitRealtime('printer.changed', ['printers', `printer:${garage.id}`], { printer_id: garage.id })
      expect(registry.answered).toBeGreaterThan(before)
    })

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({ printer: garage.id, printer_id: 2 })
  })

  it('keeps the registry printer when a re-read of the registry fails (#4391 review)', async () => {
    const { bodies } = watch('POST', '/run')
    const registry = watch('GET', '/printers', '/api/v1/printers')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(registry.answered).toBeGreaterThan(0))

    server.use(http.get('/api/v1/printers', () => problem(503, 'Service Unavailable')))
    const before = registry.answered
    const linked = printersState()[0]!
    await waitFor(() => {
      emitRealtime('printer.changed', ['printers', `printer:${linked.id}`], { printer_id: linked.id })
      expect(registry.answered).toBeGreaterThan(before)
    })

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({ printer: linked.id, printer_id: 1 })
  })

  it('inherits no template sequence for a library file (#4391 review)', async () => {
    const checks = watch('POST', '/check')
    server.use(
      http.post('/api/v1/print/library/:id/check', () => HttpResponse.json({ errors: [], warnings: [], objects: 3 })),
    )
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
        // Only an output's template settings are a template's: a library file has none.
        printSettings={{ print_sequence: 'by object' }}
      />,
    )
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(checks.answered).toBeGreaterThan(0))
    expect(screen.queryByText(/objects need room between them/)).not.toBeInTheDocument()
  })

  it('lists a printer reached only over the LAN, not yet choosable (#3823)', async () => {
    printersState()[1]!.lan_host = '10.0.0.9'
    await api.createPrinter({ serial: '01P00A0000000BB', name: 'Attic', preferred_path: 'auto' })
    const { user } = renderPicker()
    await loaded()

    expect(await optionDisabled(user, screen.getByLabelText('Printer'), /^Garage/)).toBe(true)
    await user.click(screen.getByLabelText('Printer'))
    expect(await screen.findByRole('option', { name: /^Garage/ })).toHaveTextContent('not printable over the LAN yet')
    // A row neither Bambuddy nor the LAN reaches is not a printer to offer (#4340 review M3).
    expect(screen.queryByRole('option', { name: /^Attic/ })).toBeNull()
  })

  it('does not ask which printer when there is only one', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({ ...choicesView, printers: choicesView.printers!.slice(0, 1) }),
      ),
    )
    renderPicker()
    await loaded()
    expect(screen.queryByLabelText('Printer')).toBeNull()
  })

  it('reports the chosen printer’s model so the preview can draw its plate', async () => {
    const onPrinterModel = vi.fn()
    renderPicker({ onPrinterModel })
    await loaded()
    await waitFor(() => expect(onPrinterModel).toHaveBeenLastCalledWith('H2C'))
  })
})

describe("PrintPicker · ScadBuddy's process presets (#9991)", () => {
  it("names a chosen ScadBuddy process in the summary row by its name, not its ref", async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('print-summary-quality-open'))
    await choose(user, screen.getByLabelText('Process'), 'Strong walls 0.20mm @H2C')
    expect(screen.getByTestId('print-summary-quality')).toHaveTextContent('Strong walls 0.20mm @H2C')
    expect(screen.getByTestId('print-summary-quality')).not.toHaveTextContent('sb-32')
  })
})

describe('PrintPicker · "Apply filament process values" (#9992)', () => {
  const filamentSwitch = () => screen.getByRole('switch', { name: 'Apply filament process values' })

  /** Checks that answer the baselines with slot 1's filament values; each is held while `hold.on`. */
  function filamentBaselines() {
    const hold = { on: false, waiting: [] as (() => void)[] }
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      http.post('/api/v1/print/outputs/:id/check', async ({ request }) => {
        if (hold.on) await new Promise<void>((resolve) => hold.waiting.push(resolve))
        const asked = new URL(request.url).searchParams.get('process_values') === 'true'
        return HttpResponse.json({
          errors: [],
          warnings: [],
          ...(asked
            ? {
                process_part_settings: {},
                filament_process_values: [
                  {
                    slot: 1,
                    ref: 'sb-41',
                    name: 'PLA Speedy @H2C',
                    per_part: { outer_wall_speed: ['250', '250'] },
                    print_wide: { skirt_loops: '3' },
                  },
                ],
                filament_print_wide: { skirt_loops: '3' },
              }
            : {}),
        })
      }),
    )
    const release = () => {
      hold.on = false
      for (const resolve of hold.waiting.splice(0)) resolve()
    }
    return { hold, release }
  }

  async function openSlicerSettings() {
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('slicer-settings-toggle'))
    const list = await screen.findByTestId('slicer-settings')
    const field = (key: string) => within(list).getByTestId(`slicer-settings-${key}-value`)
    // The process says 0; the filament preset's print-wide value 3 is what the slice uses.
    await waitFor(() => expect(field('skirt_loops')).toHaveAttribute('placeholder', '3'))
    return field
  }

  it('keeps the filament values over a slicer-setting edit, and reads no preset again', async () => {
    const { hold, release } = filamentBaselines()
    const checks = watch('POST', '/check')
    renderPicker()
    const field = await openSlicerSettings()
    const asked = checks.urls.filter((url) => url.includes('process_values=true')).length

    hold.on = true
    fireEvent.change(field('wall_loops'), { target: { value: '4' } })
    // At once, and while the check for the edit is out: still the filament's 3.
    expect(field('skirt_loops')).toHaveAttribute('placeholder', '3')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { wall_loops: '4' } }))
    expect(field('skirt_loops')).toHaveAttribute('placeholder', '3')

    // The process's 0, typed while that check is out, differs from the filament's 3: it is sent.
    fireEvent.change(field('skirt_loops'), { target: { value: '0' } })
    release()
    await waitFor(() =>
      expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { wall_loops: '4', skirt_loops: '0' } }),
    )
    expect(field('skirt_loops')).toHaveAttribute('placeholder', '3')
    // A slicer setting does not decide the presets' values, so no later check reads them.
    expect(checks.urls.filter((url) => url.includes('process_values=true'))).toHaveLength(asked)
  })

  it('sends a value equal to the process while a spool change has the filament values read again', async () => {
    const { hold, release } = filamentBaselines()
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    const field = await openSlicerSettings()

    hold.on = true
    const slot = screen.getByTestId('filament-slot-2')
    await user.click(within(slot).getByTestId('change-slot-2'))
    await user.click(within(slot).getByTestId('spool-22'))
    // The spools decide the filament values: until the check answers, the process's 0 is
    // not known to be what the slice takes, so it is still sent.
    fireEvent.change(field('skirt_loops'), { target: { value: '0' } })
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { skirt_loops: '0' } }))
    release()
    await waitFor(() => expect(field('skirt_loops')).toHaveAttribute('placeholder', '3'))
  })

  it("sends the process's value typed after the baselines were read under a slicer setting (#10069)", async () => {
    const { hold, release } = filamentBaselines()
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    const field = await openSlicerSettings()
    fireEvent.change(field('skirt_loops'), { target: { value: '5' } })
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { skirt_loops: '5' } }))
    const asked = checks.urls.filter((url) => url.includes('process_values=true')).length

    // A spool change reads the baselines again, with the slicer setting still sent. The
    // check answers the filament's 3, what the slice takes without that setting.
    hold.on = true
    const slot = screen.getByTestId('filament-slot-2')
    await user.click(within(slot).getByTestId('change-slot-2'))
    await user.click(within(slot).getByTestId('spool-22'))
    await waitFor(() => expect(checks.urls.filter((url) => url.includes('process_values=true'))).toHaveLength(asked + 1))
    expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { skirt_loops: '5' } })
    release()
    await waitFor(() => expect(field('skirt_loops')).toHaveAttribute('placeholder', '3'))

    // The process's 0 differs from that baseline, so it is sent.
    fireEvent.change(field('skirt_loops'), { target: { value: '0' } })
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { skirt_loops: '0' } }))
    expect(field('skirt_loops')).toHaveValue('0')
  })

  it('shows the switch off and disabled when Bambuddy slices, and keeps what is remembered', async () => {
    const remembered = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()
    // On by default, but Bambuddy's slicer takes no filament values: shown off.
    expect(filamentSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(filamentSwitch()).toBeDisabled()

    const slot = await screen.findByTestId('filament-slot-2')
    await user.click(within(slot).getByTestId('change-slot-2'))
    await user.click(within(slot).getByTestId('spool-22'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(remembered.bodies).toHaveLength(1))
    expect(remembered.bodies[0]).not.toHaveProperty('filament_process_values')
  })

  it("opens on Print again's switch, and keeps the remembered one when the print names none", async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...nativeChoicesView,
          model_choices: { printer_id: null, filament_plan: [], filament_process_values: false },
        }),
      ),
    )
    const again = (seed: Partial<PrintRunRequest>) =>
      renderPage(<PrintPicker open source={{ kind: 'output', output }} again={{ seed }} onClose={vi.fn()} onRan={vi.fn()} />)
    const first = again({ printer_id: 1, plate_id: 1, copies: 1, filament_process_values: true })
    await loaded()
    await waitFor(() => expect(filamentSwitch()).toHaveAttribute('aria-checked', 'true'))
    first.unmount()

    again({ printer_id: 1, plate_id: 1, copies: 1 })
    await loaded()
    // The print's own seed is partial: a switch it names none of stays as remembered.
    await waitFor(() => expect(filamentSwitch()).toHaveAttribute('aria-checked', 'false'))
  })

  it("opens a batch step on its seed's switch, and on when a whole seed names none", async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...nativeChoicesView,
          model_choices: { printer_id: null, filament_plan: [], filament_process_values: false },
        }),
      ),
    )
    const step = (seed: PrintRunRequest) =>
      renderPage(
        <PrintPicker
          open
          source={{ kind: 'output', output }}
          onClose={vi.fn()}
          onRan={vi.fn()}
          batch={{
            title: 'File 1 of 2',
            strip: () => null,
            seed,
            seedIsOwn: true,
            seedSlots: [],
            onBack: null,
            onSkip: vi.fn(),
            onNext: vi.fn(),
            onJump: vi.fn(),
            last: false,
            busy: false,
          }}
        />,
      )
    const seed = { printer_id: 1, plate_id: 1, copies: 1 } as PrintRunRequest
    const first = step({ ...seed, filament_process_values: false })
    await loaded()
    await waitFor(() => expect(filamentSwitch()).toHaveAttribute('aria-checked', 'false'))
    first.unmount()

    // A whole seed that leaves it out was chosen with the switch on, whatever is remembered.
    step(seed)
    await loaded()
    await waitFor(() => expect(filamentSwitch()).toHaveAttribute('aria-checked', 'true'))
  })

  it("sends an order item's switch as shown, on as well as off, and names a change from the quote", async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const start = vi.fn<(body: OrderItemPrintRequest) => Promise<void>>(() => Promise.resolve())
    const seed = {
      printer_id: 1,
      choices: { nozzles: [{ size: '0.4', flow: 'standard' }] },
      all_plates: true,
      filament_process_values: false,
    } as PrintRunRequest
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'output', output }}
        onClose={vi.fn()}
        onRan={vi.fn()}
        itemPrint={{ orderId: 'o1', itemId: 'i1', seed, start }}
      />,
    )
    await loaded()
    // The quote was off: the dialog opens off, and that is no change.
    await waitFor(() => expect(filamentSwitch()).toHaveAttribute('aria-checked', 'false'))
    await waitFor(() => expect(screen.getByTestId('run-item-print')).toBeEnabled())
    // The seed names no tier, so the notice may name the quality; never the switch.
    expect(screen.queryByTestId('setup-unquoted')?.textContent ?? '').not.toContain('filament process values')

    await user.click(filamentSwitch())
    await waitFor(() => expect(screen.getByTestId('setup-unquoted')).toHaveTextContent(/filament process values/))
    await user.click(screen.getByTestId('run-item-print'))
    await waitFor(() => expect(start).toHaveBeenCalled())
    expect(start.mock.calls[0]![0]).toMatchObject({ filament_process_values: true })
  })

  it("says \"may\" while a chosen spool's preset is ScadBuddy's, read from the choices alone (#10073)", async () => {
    const spools = (nativeChoicesView.filaments?.spools ?? []).map((row) =>
      row.spool_id === 21 ? { ...row, sb_number: 21, slicer_filament: 'sb-41', slicer_filament_name: 'PLA Speedy @H2C' } : row,
    )
    const view = { ...nativeChoicesView, filaments: { ...nativeChoicesView.filaments!, spools } }
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(view)))
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    await loaded()
    expect(
      screen.getByText("A spool's ScadBuddy filament preset may give the slice its filament process values."),
    ).toBeInTheDocument()
    // The text came from the choices: no check had asked for the presets' values.
    expect(checks.urls.filter((url) => url.includes('process_values=true'))).toHaveLength(0)

    // Slot 1 takes another spool, whose preset is Bambu's: none of the spools' presets sets any.
    const slot = await screen.findByTestId('filament-slot-1')
    await user.click(within(slot).getByTestId('change-slot-1'))
    await user.click(within(slot).getByTestId('spool-26'))
    expect(await screen.findByText(FILAMENT_VALUES_NONE_TEXT)).toBeInTheDocument()
  })

  it('"Repair the mesh" is off by default and sends nothing (#10166)', async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    renderPicker()
    await loaded()
    expect(screen.getByTestId('mesh-repair')).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(checks.bodies.length).toBeGreaterThan(0))
    for (const body of checks.bodies) expect(body).not.toHaveProperty('repair_mesh')
    expect(screen.queryByTestId('mesh-repair-report')).not.toBeInTheDocument()
    expect(runs.bodies).toHaveLength(0)
  })

  it('"Repair the mesh" on sends repair_mesh, shows what it changes and is remembered (#10166)', async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const remembered = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()

    await user.click(screen.getByTestId('mesh-repair'))
    expect(screen.getByTestId('mesh-repair')).toHaveAttribute('aria-checked', 'true')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ repair_mesh: true }))
    expect(await screen.findByTestId('mesh-repair-report')).toHaveTextContent('2 loose pieces removed')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(remembered.bodies).toHaveLength(1))

    expect(runs.bodies[0]).toMatchObject({ repair_mesh: true })
    expect(remembered.bodies[0]).toMatchObject({ repair_mesh: true })
  })

  const OWN_SETTINGS = { kind: 'library', file: { id: H2C_FILE, filename: H2C_FILENAME } } as const

  it('shows what a library file\'s author changed in each list of settings (#11654)', async () => {
    renderPage(<PrintPicker open source={OWN_SETTINGS} onClose={vi.fn()} onRan={vi.fn()} />)
    const toggle = await screen.findByTestId('file-settings')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText(/This print uses the 5 settings its author changed\./)).toBeInTheDocument()

    await showAdvanced()
    const print = await screen.findByTestId('slicer-settings-toggle')
    expect(print).toHaveTextContent('Any setting, by key (4 changed in the file)')
    fireEvent.click(print)
    expect(await screen.findByTestId('slicer-settings-wall_loops-from')).toHaveTextContent('File: 4')
    expect(screen.getByTestId('filament-settings-toggle')).toHaveTextContent('(1 changed in the file)')
    // One colour: the whole print's settings a part takes, and the ones on its own parts.
    expect(screen.getByTestId('part-settings-toggle-1')).toHaveTextContent('(3 changed in the file)')
    expect(screen.getByTestId('part-settings-toggle-2')).toHaveTextContent('(4 changed in the file)')
    expect(screen.getByTestId('part-settings-mixed-2')).toHaveTextContent('ironing_type')
    // The steps of one setting each say it too.
    expect(screen.getByText('Default (file: tree supports)')).toBeInTheDocument()
  })

  it('"Use the file\'s settings" off sends file_settings false, shows none and is remembered (#11654)', async () => {
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const remembered = watch('PUT', '/choices')
    const { user } = renderPage(<PrintPicker open source={OWN_SETTINGS} onClose={vi.fn()} onRan={vi.fn()} />)

    await user.click(await screen.findByTestId('file-settings'))
    for (const body of checks.bodies.slice(0, 1)) expect(body).not.toHaveProperty('file_settings')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ file_settings: false }))
    expect(await screen.findByText(/This print uses the presets instead\./)).toBeInTheDocument()
    await showAdvanced()
    expect(await screen.findByTestId('slicer-settings-toggle')).not.toHaveTextContent('changed in the file')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))

    await pressPrint(user)
    await waitFor(() => expect(remembered.bodies).toHaveLength(1))
    expect(runs.bodies[0]).toMatchObject({ file_settings: false })
    expect(remembered.bodies[0]).toMatchObject({ file_settings: false })
  }, 20000)

  it('offers no "Use the file\'s settings" for a file that changed none, nor for an output (#11654)', async () => {
    const checks = watch('POST', '/check')
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await waitFor(() => expect(checks.bodies.length).toBeGreaterThan(0))
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    expect(screen.queryByTestId('file-settings')).not.toBeInTheDocument()
  })

  it('"Repair the mesh" on has the checks judge the repaired mesh (#10191)', async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const analyses = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(analyses.bodies.length).toBeGreaterThan(0))
    for (const body of analyses.bodies) expect(body.request).not.toHaveProperty('repair_mesh')
    expect(screen.queryByTestId('checks-mesh')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('mesh-repair'))
    await waitFor(() => expect(analyses.bodies.at(-1)).toMatchObject({ request: { repair_mesh: true } }))
    expect(await screen.findByTestId('checks-mesh')).toHaveTextContent('Mesh checks: after repair')
  })

  it('holds Print and starts no slice while the check says the repair could not run (#10219)', async () => {
    const refusal =
      'The mesh repair could not run, so this print cannot start with "Repair the mesh" on: the mesh repair failed: ConnectTimeout. ' +
      'Check again in a minute, or turn off "Repair the mesh" to print the file as it is.'
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      http.post('/api/v1/print/outputs/:id/check', async ({ request }) => {
        const body = (await request.json()) as { repair_mesh?: boolean }
        return HttpResponse.json({
          errors: body.repair_mesh === true ? [refusal] : [],
          warnings: [],
          filament_values_unknown: false,
          mesh_repair_pending: false,
          ...(body.repair_mesh === true
            ? {
                mesh_repair: {
                  changed: false,
                  skipped: 'unavailable',
                  detail: 'the mesh repair failed: ConnectTimeout',
                  summary: 'not checked: the repair could not run; a print with the repair on fails until it can',
                  objects: [],
                },
              }
            : {}),
        })
      }),
    )
    const checks = watch('POST', '/check')
    const slices = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())

    await user.click(screen.getByTestId('mesh-repair'))
    const failed = await screen.findByTestId('mesh-repair-failed')
    expect(failed).toHaveTextContent('The mesh repair could not run: the mesh repair failed: ConnectTimeout.')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    expect(screen.getByTestId('print-verdict-error')).toHaveTextContent(refusal)
    // No slice of the choices that repair the mesh was started.
    for (const body of slices.bodies) expect(body).not.toHaveProperty('repair_mesh')

    // "Check again" reads the check once more.
    const before = checks.bodies.length
    await user.click(within(failed).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(checks.bodies.length).toBeGreaterThan(before))

    // Off, the file prints as it is.
    await user.click(screen.getByTestId('mesh-repair'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    expect(screen.queryByTestId('mesh-repair-failed')).not.toBeInTheDocument()
  })

  it('holds Print when the slice ended on a failed repair, and says so at the switch and in the slice summary (#10219)', async () => {
    const detail =
      'The mesh repair failed, so the file was not sliced or sent: the read of the repaired file failed: ReadError. ' +
      'Try again, or turn off "Repair the mesh" to use the file as it is.'
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      http.post('/api/v1/print/outputs/:id/preview-slice', async ({ request }) => {
        const body = (await request.clone().json()) as { repair_mesh?: boolean }
        if (body.repair_mesh !== true) return undefined
        return HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/mesh-repair-failed',
            title: 'Service Unavailable',
            status: 503,
            detail,
            reason: 'mesh_repair_failed',
            repair_detail: 'the read of the repaired file failed: ReadError',
          },
          { status: 503, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('mesh-repair'))

    expect(await screen.findByTestId('slice-error', undefined, { timeout: 5_000 })).toHaveTextContent(detail)
    expect(screen.getByTestId('slice-error')).not.toHaveTextContent('Bambuddy')
    expect(await screen.findByTestId('mesh-repair-failed')).toHaveTextContent(
      'The mesh repair could not run: the read of the repaired file failed: ReadError.',
    )
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    expect(screen.getByTestId('footer-blocking')).toHaveTextContent('The mesh repair failed')
    // The check is read again, so it can say that the repair cannot run.
    const before = checks.bodies.length
    await waitFor(() => expect(checks.bodies.length).toBeGreaterThanOrEqual(before))

    await user.click(screen.getByTestId('mesh-repair'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
  })

  it.each([
    ['over the LAN', nativeChoicesView],
    ['through Bambuddy', choicesView],
  ])('holds Print and names the fault when the slice ended on a file that cannot be read, %s (#10311)', async (_route, view) => {
    const detail =
      'This file cannot be read, so it was not sliced or sent (ParseError: unclosed token: line 11662, column 5). ' +
      'It is damaged, or it is not a 3MF that ScadBuddy can read. Generate or export it again.'
    const slices = watch('POST', '/preview-slice')
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(view)),
      http.post('/api/v1/print/outputs/:id/preview-slice', () =>
        HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/layout-refused',
            title: 'Unprocessable Content',
            status: 422,
            detail,
            reason: 'layout_unreadable',
            layout_detail: 'ParseError: unclosed token: line 11662, column 5',
          },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    expect(await screen.findByTestId('slice-error', undefined, { timeout: 5_000 })).toHaveTextContent(detail)
    expect(screen.getByTestId('slice-error')).not.toHaveTextContent('Bambuddy')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    expect(screen.getByTestId('footer-blocking')).toHaveTextContent(detail)
    expect(screen.getByTestId('footer-blocking')).not.toHaveTextContent('Bambuddy')

    // Another choice does not make the file readable: Print stays held while it slices again.
    const before = slices.bodies.length
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    await user.click(screen.getByRole('radio', { name: /0\.2 mm/ }))
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    await waitFor(() => expect(slices.bodies.length).toBeGreaterThan(before), { timeout: 5_000 })
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    expect(runs.bodies).toHaveLength(0)
  }, 20_000)

  it('slices again on "Check again" after a slice ended on a failed repair, and frees Print when it succeeds (#10219)', async () => {
    let failing = true
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      http.post('/api/v1/print/outputs/:id/preview-slice', async ({ request }) => {
        const body = (await request.clone().json()) as { repair_mesh?: boolean }
        if (body.repair_mesh !== true || !failing) return undefined
        return HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/mesh-repair-failed',
            title: 'Service Unavailable',
            status: 503,
            detail: 'The mesh repair failed, so the file was not sliced or sent: a transfer failed.',
            reason: 'mesh_repair_failed',
            repair_detail: 'a transfer failed',
          },
          { status: 503, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const slices = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('mesh-repair'))
    const failed = await screen.findByTestId('mesh-repair-failed', undefined, { timeout: 5_000 })
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()

    failing = false
    const before = slices.bodies.length
    await user.click(within(failed).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(slices.bodies.length).toBeGreaterThan(before))
    expect(slices.bodies.at(-1)).toMatchObject({ repair_mesh: true })
    await waitFor(() => expect(screen.queryByTestId('mesh-repair-failed')).not.toBeInTheDocument(), { timeout: 5_000 })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled(), { timeout: 5_000 })
  })

  it('says the slice waits for the repair only while the check says the repair runs (#10287)', async () => {
    let pending = true
    let start: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      start = resolve
    })
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      http.post('/api/v1/print/outputs/:id/check', async ({ request }) => {
        const body = (await request.json()) as { repair_mesh?: boolean }
        const repairs = body.repair_mesh === true
        return HttpResponse.json({
          errors: [],
          warnings: [],
          filament_values_unknown: false,
          prime_tower_pending: false,
          mesh_repair_pending: repairs && pending,
          ...(repairs && pending ? { mesh_repair_running_s: 1 } : {}),
          ...(repairs && !pending
            ? { mesh_repair: { changed: false, skipped: null, summary: 'nothing to repair', objects: [] } }
            : {}),
        })
      }),
      // The start of a slice that repairs the mesh does not answer until the test lets it.
      http.post('/api/v1/print/outputs/:id/preview-slice', async ({ request }) => {
        const body = (await request.clone().json()) as { repair_mesh?: boolean }
        if (body.repair_mesh === true) await held
        return undefined
      }),
    )
    const { user } = renderPicker()
    await loaded()
    expect(screen.queryByTestId('slice-repair-wait')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('mesh-repair'))
    expect(await screen.findByTestId('slice-repair-wait', undefined, { timeout: 5_000 })).toHaveTextContent(
      'The slice waits for the mesh repair, then the slicing starts.',
    )

    // The repair ends: the check has its report, and the slice still makes its file.
    pending = false
    await screen.findByTestId('mesh-repair-report', undefined, { timeout: 5_000 })
    await waitFor(() => expect(screen.queryByTestId('slice-repair-wait')).not.toBeInTheDocument())
    expect(screen.getByTestId('slice-summary')).toHaveTextContent(/Slicing|Reslicing/)
    start()
  })

  it('says nothing of a repair wait for a file whose repair is there, while the slicer prepares (#10287)', async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      // Each read of the running slice says that the slicer prepares its file.
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', ({ params }) => {
        reads += 1
        return HttpResponse.json({
          job_id: Number(params['job']),
          status: 'running',
          slots: [],
          progress: null,
          preparing: true,
          slicer: 'native',
          warnings: [],
        })
      }),
    )
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('mesh-repair'))
    await screen.findByTestId('mesh-repair-report')
    const before = reads
    await waitFor(() => expect(reads).toBeGreaterThan(before), { timeout: 5_000 })
    expect(screen.queryByTestId('slice-repair-wait')).not.toBeInTheDocument()
  })

  it('opens on a remembered "Repair the mesh" (#10166)', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...nativeChoicesView,
          model_choices: { printer_id: null, filament_plan: [], repair_mesh: true },
        }),
      ),
    )
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByTestId('mesh-repair')).toHaveAttribute('aria-checked', 'true'))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ repair_mesh: true }))
  })

  it('the switch is on by default and sends nothing', async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const remembered = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()
    expect(filamentSwitch()).toHaveAttribute('aria-checked', 'true')
    expect(filamentSwitch()).toBeEnabled()
    // #10073 — every suggested spool's preset is Bambu's, so none can carry process values.
    expect(screen.getByText(FILAMENT_VALUES_NONE_TEXT)).toBeInTheDocument()
    // Print does not wait for the debounced check, so wait for one here.
    await waitFor(() => expect(checks.bodies.length).toBeGreaterThan(0))

    // A spool other than the suggestion, so the print remembers its choices.
    const slot = await screen.findByTestId('filament-slot-2')
    await user.click(within(slot).getByTestId('change-slot-2'))
    await user.click(within(slot).getByTestId('spool-22'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(remembered.bodies).toHaveLength(1))

    expect(checks.bodies.length).toBeGreaterThan(0)
    for (const body of checks.bodies) expect(body).not.toHaveProperty('filament_process_values')
    expect(runs.bodies[0]).not.toHaveProperty('filament_process_values')
    expect(remembered.bodies[0]).not.toHaveProperty('filament_process_values')
  })

  it('off sends filament_process_values false and remembers it', async () => {
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)))
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const remembered = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()

    await user.click(filamentSwitch())
    expect(filamentSwitch()).toHaveAttribute('aria-checked', 'false')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ filament_process_values: false }))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(remembered.bodies).toHaveLength(1))

    expect(runs.bodies[0]).toMatchObject({ filament_process_values: false })
    expect(remembered.bodies[0]).toMatchObject({ filament_process_values: false })
  })

  it('opens on a remembered off switch', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...nativeChoicesView,
          model_choices: { printer_id: null, filament_plan: [], filament_process_values: false },
        }),
      ),
    )
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(filamentSwitch()).toHaveAttribute('aria-checked', 'false'))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    expect(runs.bodies[0]).toMatchObject({ filament_process_values: false })
  })

  it('says filament values are not applied when Bambuddy slices', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: { printer_id: null, filament_plan: [], filament_process_values: false },
        }),
      ),
    )
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    expect(filamentSwitch()).toBeDisabled()
    expect(screen.getByText(FILAMENT_VALUES_OFF_TEXT)).toBeInTheDocument()

    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    for (const body of checks.bodies) expect(body).not.toHaveProperty('filament_process_values')
    expect(runs.bodies[0]).not.toHaveProperty('filament_process_values')
  })

  /** Checks that answer the baselines with `asked` laid over the process's own `wall_loops` 2. */
  function baselines(asked: Record<string, unknown>) {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json(nativeChoicesView)),
      http.post('/api/v1/print/outputs/:id/check', ({ request }) =>
        HttpResponse.json({
          errors: [],
          warnings: [],
          ...(new URL(request.url).searchParams.get('process_values') === 'true'
            ? { process_part_settings: { wall_loops: 2 }, ...asked }
            : {}),
        }),
      ),
    )
  }

  /** Opens slot 1's settings once the check has read the baselines; its field by key. */
  async function openSlotOne() {
    fireEvent.click(await screen.findByTestId('part-settings-toggle-1'))
    const list = await screen.findByTestId('part-settings-1')
    const field = (key: string) => within(list).getByTestId(`part-settings-1-${key}-value`)
    await waitFor(() => expect(field('wall_loops')).toBeEnabled())
    return field
  }

  const slotOne = (perPart: Record<string, string>) => ({
    slot: 1,
    ref: 'sb-41',
    name: 'PLA Speedy @H2C',
    per_part: perPart,
    print_wide: {},
  })

  it("sends a slot's value equal to the filament's when a slicer setting sets the key (review I1)", async () => {
    baselines({
      slot_part_settings: { '1': { wall_loops: 4 } },
      filament_process_values: [slotOne({ wall_loops: '4' })],
      filament_print_wide: {},
    })
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('slicer-settings-toggle'))
    const field = await openSlotOne()
    await waitFor(() => expect(field('wall_loops')).toHaveAttribute('placeholder', '4'))
    const slicer = await screen.findByTestId('slicer-settings')
    fireEvent.change(within(slicer).getByTestId('slicer-settings-wall_loops-value'), { target: { value: '3' } })

    // The slice writes no filament default for a key a slicer setting sets: the slot
    // prints the process's 2 under the print-wide 3, so the filament's 4 is a change.
    await waitFor(() => expect(field('wall_loops')).toHaveAttribute('placeholder', '2'))
    fireEvent.change(field('wall_loops'), { target: { value: '4' } })
    await waitFor(() =>
      expect(checks.bodies.at(-1)).toMatchObject({
        process_overrides: { wall_loops: '3' },
        part_settings: { '1': { wall_loops: '4' } },
      }),
    )
  })

  it('keeps a value equal to the baseline while the check covers several plates (review I2)', async () => {
    baselines({ filament_values_unknown: true })
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('slicer-settings-toggle'))
    const field = await openSlotOne()
    const slicer = await screen.findByTestId('slicer-settings')
    const wide = within(slicer).getByTestId('slicer-settings-skirt_loops-value')
    await waitFor(() => expect(wide).toHaveAttribute('placeholder', '0'))

    // A plate's filament values may differ from the process's: both values are sent.
    fireEvent.change(wide, { target: { value: '0' } })
    fireEvent.change(field('wall_loops'), { target: { value: '2' } })
    await waitFor(() =>
      expect(checks.bodies.at(-1)).toMatchObject({
        process_overrides: { skirt_loops: '0' },
        part_settings: { '1': { wall_loops: '2' } },
      }),
    )
  })

  it("sends a slot's rounded filament density as a change (review M6)", async () => {
    baselines({
      slot_part_settings: { '1': { wall_loops: 2, sparse_infill_density: 16 } },
      slot_inexact: { '1': ['sparse_infill_density'] },
      filament_process_values: [slotOne({ sparse_infill_density: '15.5%' })],
      filament_print_wide: {},
    })
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    const field = await openSlotOne()
    await waitFor(() => expect(field('sparse_infill_density')).toHaveAttribute('placeholder', '15.5%'))

    // The check rounds it to 16 for a control, but the slot prints 15.5%: 16 is sent, 15.5% is not.
    fireEvent.change(field('sparse_infill_density'), { target: { value: '16' } })
    await waitFor(() =>
      expect(checks.bodies.at(-1)).toMatchObject({ part_settings: { '1': { sparse_infill_density: '16' } } }),
    )
    fireEvent.change(field('sparse_infill_density'), { target: { value: '15.5%' } })
    await waitFor(() => expect(checks.bodies.at(-1)).not.toHaveProperty('part_settings'))
  })

  it('sends a print-wide value equal to the process but not to the filament', async () => {
    filamentBaselines()
    const checks = watch('POST', '/check')
    renderPicker()
    const field = await openSlicerSettings()
    const named = screen.getByTestId('filament-values-slots')
    // NozzlePlan's form of a slot: "Slot N: name".
    expect(named).toHaveTextContent('Slot 1: PLA Speedy @H2C')
    expect(named).toHaveTextContent('outer_wall_speed')
    expect(named).toHaveTextContent('skirt_loops')

    fireEvent.change(field('skirt_loops'), { target: { value: '0' } })
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ process_overrides: { skirt_loops: '0' } }))
  })
})

describe('PrintPicker · Plate type', () => {
  it('opens on the plate the server resolved and remembers the one printed on', async () => {
    const { bodies, urls } = watch('PUT', '/bed-type')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    expect(screen.getByLabelText('Plate')).toHaveTextContent('Textured PEI Plate')
    await pick(user, screen.getByLabelText('Plate'), 'Engineering Plate')
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(bodies).toHaveLength(1))

    // #5167 — kept under the registry id of Bambuddy printer 1.
    expect(urls[0]).toContain('/print/printers/00000000-0000-4000-8000-000000000001/bed-type')
    expect(bodies[0]).toEqual({ bed_type: 'Engineering Plate' })
  })
})

describe('PrintPicker · Simple-mode plate type (#768)', () => {
  it('sends the plate type the choices read chose, with the step not shown', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({ ...choicesView, bed_type: 'Engineering Plate' }),
      ),
    )
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    expect(screen.queryByLabelText('Plate')).toBeNull()
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({ choices: { bed_type: 'Engineering Plate' } })
  })
})

describe('PrintPicker · Copies', () => {
  /** Remembers print options the way Settings does, so the GET and the run both see them. */
  async function remember(scope: 'global' | 'printer' | 'model', options: object, key?: string) {
    await fetch('/api/v1/settings/print-options', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, key: key ?? null, options }),
    })
  }

  it('leaves copies to the remembered quantity until the box is set', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).not.toHaveProperty('copies')
  })

  it('sends the copies asked for and reports them', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await user.type(screen.getByLabelText('Copies'), '2')
    await pressPrint(user)

    expect(await screen.findByTestId('queued-items')).toHaveTextContent('2 copies')
    expect(bodies[0]).toMatchObject({ copies: 2 })
  })

  it('shows the remembered quantity the run will use (#145)', async () => {
    await remember('global', { quantity: 3 })
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    const box = screen.getByLabelText('Copies')
    await waitFor(() => expect(box).toHaveAttribute('placeholder', '3'))
    expect(box).toHaveValue(null)
    expect(screen.getByTestId('remembered-copies')).toHaveTextContent('3 remembered')
    expect(screen.getByTestId('filament-slot-1')).toHaveTextContent('for 3 copies')

    await user.type(box, '2')
    expect(screen.queryByTestId('remembered-copies')).not.toBeInTheDocument()
    expect(screen.getByTestId('filament-slot-1')).toHaveTextContent('for 2 copies')
  })

  it('lets the chosen printer’s remembered quantity beat the global one', async () => {
    await remember('global', { quantity: 2 })
    await remember('printer', { quantity: 4 }, '1')
    renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(screen.getByLabelText('Copies')).toHaveAttribute('placeholder', '4'))
  })

  it('applies the printer’s remembered quantity when the registry list fails (#6106)', async () => {
    await remember('printer', { quantity: 4 }, '1')
    server.use(http.get('/api/v1/printers', () => problem(503, 'Service Unavailable')))
    renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(screen.getByLabelText('Copies')).toHaveAttribute('placeholder', '4'))
  })

  it('lets the model’s remembered quantity beat the printer’s', async () => {
    await remember('printer', { quantity: 4 }, '1')
    await remember('model', { quantity: 5 }, 'name-keychain')
    renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(screen.getByLabelText('Copies')).toHaveAttribute('placeholder', '5'))
  })
})

describe('PrintPicker · Options', () => {
  it('offers the print options and sends this print’s overrides with the run', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await user.click(screen.getByText('Options'))
    await pick(user, await screen.findByLabelText('Timelapse'), 'true')
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))

    expect(bodies[0]).toMatchObject({ options: { timelapse: true } })
    expect(bodies[0]).not.toHaveProperty('copies')
  })

  it('keeps the Copies box and the Quantity row one value', async () => {
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await user.type(screen.getByLabelText('Copies'), '3')
    await user.click(screen.getByText('Options'))
    expect(await screen.findByLabelText('Quantity')).toHaveValue(3)
  })
})

describe('PrintPicker · grams from the background slice (#2365)', () => {
  it('shows the slice’s grams per slot, and a spool short of them in Checks', async () => {
    // An unsliced upload: the 3MF carries no grams, so only the slice can say.
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          filaments: {
            ...choicesView.filaments,
            slots: (choicesView.filaments.slots ?? []).map((slot) => ({ ...slot, used_grams: null })),
          },
        }),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    const slot = screen.getByTestId('filament-slot-1')
    expect(within(slot).getByText('grams unknown until this is sliced')).toBeInTheDocument()

    // The mock slice answers 3.3 g a slot.
    expect(await within(slot).findByText('3.3 g for 1 copy', {}, { timeout: 8000 })).toBeInTheDocument()
    expect(screen.queryByText(/this needs/)).toBeNull()

    await showAdvanced()
    await user.type(screen.getByLabelText('Copies'), '400')
    expect(await within(slot).findByText('1320 g for 400 copies')).toBeInTheDocument()
    const checks = screen.getByTestId('print-checks')
    await waitFor(() => expect(within(checks).getAllByText(/this needs 1320 g\./).length).toBeGreaterThan(0))
  }, 20000)

  it("never shows another plate's slice grams on the plate chosen next (#2714 review)", async () => {
    const unsliced = (slots: typeof choicesView.filaments.slots) =>
      (slots ?? []).map((slot) => ({ ...slot, used_grams: null }))
    let release = () => {}
    const plateTwoSlice = { gate: new Promise<void>((resolve) => (release = resolve)), release: () => release() }
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          filaments: { ...choicesView.filaments, slots: unsliced(choicesView.filaments.slots) },
        }),
      ),
      http.get('/api/v1/print/outputs/:id/filaments', () =>
        HttpResponse.json({ ...choicesView.filaments, slots: unsliced(choicesView.filaments.slots) }),
      ),
      // Plate 2's slice never finishes here, so plate 1's result stays, stale.
      http.post('/api/v1/print/outputs/:id/preview-slice', async ({ request }) => {
        const body = (await request.clone().json()) as { plate_id?: number }
        if (body.plate_id === 2) await plateTwoSlice.gate
        return undefined // on to the feature mock
      }),
    )
    const { user } = renderPicker()
    await loaded()
    await onlyPlate(user, 1)
    // Plate 1's slice: 3.3 g a slot.
    expect(
      await within(screen.getByTestId('filament-slot-1')).findByText('3.3 g for 1 copy', {}, { timeout: 8000 }),
    ).toBeInTheDocument()

    await onlyPlate(user, 2)
    await waitFor(() =>
      expect(
        within(screen.getByTestId('filament-slot-1')).getByText('grams unknown until this is sliced'),
      ).toBeInTheDocument(),
    )
    expect(screen.queryByText(/3\.3 g for 1 copy/)).toBeNull()
    plateTwoSlice.release()
  }, 20000)
})

describe('PrintPicker · Reslice (#4433)', () => {
  it('slices the choices again with fresh through the real hook, busy until the new slice lands', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const starts = watch('POST', '/preview-slice')
    server.use(
      // The fresh slice is held, so the button is seen busy while it runs.
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', async ({ params }) => {
        if (startedFresh(Number(params['job']))) await gate
        return undefined // on to the feature mock
      }),
    )
    const { user } = renderPicker()
    await loaded()
    // The first slice of the settled choices has landed.
    await screen.findByTestId('slice-time', {}, { timeout: 8000 })
    const button = screen.getByRole('button', { name: 'Slice again' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(starts.urls).toHaveLength(1)
    expect(new URL(starts.urls[0] ?? '').searchParams.get('fresh')).toBeNull()

    try {
      await user.click(button)
      await waitFor(() => expect(starts.urls).toHaveLength(2))
      expect(new URL(starts.urls[1] ?? '').searchParams.get('fresh')).toBe('true')
      await waitFor(() => expect(screen.getByRole('button', { name: 'Slice again' })).toBeDisabled())
      expect(screen.getByRole('button', { name: 'Slice again' })).toHaveAttribute('aria-busy', 'true')
    } finally {
      release()
    }
    await waitFor(() => expect(screen.getByRole('button', { name: 'Slice again' })).toBeEnabled(), { timeout: 8000 })
    expect(screen.getByRole('button', { name: 'Slice again' })).toHaveAttribute('aria-busy', 'false')
  }, 20000)
})

describe('PrintPicker · a slice for each choice of filaments (#11630)', () => {
  const spoolOf = (body: Record<string, unknown> | undefined, slot: number) =>
    (body?.filament_plan as { slots: { slot_id: number; spool_id: number }[] } | undefined)?.slots.find(
      (entry) => entry.slot_id === slot,
    )?.spool_id

  it('slices again when a filament is picked, and says so from the click on', async () => {
    const slices = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await screen.findByTestId('slice-time', {}, { timeout: 8000 })
    expect(spoolOf(slices.bodies.at(-1), 2)).toBe(27)

    await user.click(screen.getByTestId('change-slot-2'))
    await user.click(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-22'))

    expect(screen.getByTestId('slice-status')).toHaveTextContent('Checking your choices…')
    await waitFor(() => expect(spoolOf(slices.bodies.at(-1), 2)).toBe(22), { timeout: 8000 })
    await waitFor(() => expect(screen.queryByTestId('slice-status')).toBeNull(), { timeout: 8000 })
    expect(screen.getByRole('button', { name: 'Slice again' })).toBeEnabled()
  }, 30_000)

  it('slices while the check refuses only the start, and still holds Print', async () => {
    const slices = watch('POST', '/preview-slice')
    const refusal = 'H3C has an unknown spool in AMS-A slot 2: link it on the Filament page first.'
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({ errors: [refusal], start_errors: [refusal], warnings: [] }),
      ),
    )
    renderPicker()
    await loaded()

    expect(await screen.findByTestId('print-verdict-error')).toHaveTextContent(refusal)
    await waitFor(() => expect(slices.bodies.length).toBeGreaterThan(0), { timeout: 5000 })
    await screen.findByTestId('slice-time', {}, { timeout: 8000 })
    expect(screen.queryByTestId('slice-held')).toBeNull()
    expect(screen.getByTestId('run-print')).toBeDisabled()
  }, 20_000)

  it('says why nothing is sliced, and slices once "Check and slice" finds it settled', async () => {
    const slices = watch('POST', '/preview-slice')
    const refusal = "Generic PLA has no slicer preset for a 0.4 mm nozzle. Pick one under Advanced."
    let refused = true
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({ errors: refused ? [refusal] : [], start_errors: [], warnings: [] }),
      ),
    )
    const { user } = renderPicker()
    await loaded()

    expect(await screen.findByTestId('slice-held')).toHaveTextContent(`Not sliced yet. ${refusal}`)
    expect(slices.bodies).toHaveLength(0)

    refused = false
    await user.click(screen.getByRole('button', { name: 'Check and slice' }))
    await waitFor(() => expect(slices.bodies.length).toBeGreaterThan(0), { timeout: 5000 })
    await screen.findByTestId('slice-time', {}, { timeout: 8000 })
    expect(screen.queryByTestId('slice-held')).toBeNull()
  }, 20_000)

  it('slices nothing for a printer it has not read yet, then slices for that printer (#11708)', async () => {
    setHotPath(true)
    const garage: PrinterRow = {
      ...HOT_PRINTER,
      id: '00000000-0000-4000-8000-0000000000c3',
      serial: '31B8BP000000C3',
      name: 'Garage',
      bambuddy_printer_id: null,
      bambuddy_active: false,
    }
    let release = () => {}
    const back = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([HOT_PRINTER, garage])),
      http.get('/api/v1/print/outputs/:id/choices', async ({ request }) => {
        const asked = new URL(request.url).searchParams
        const lan = asked.get('printer') === garage.id
        if (asked.get('printer_id') !== null) await back
        return HttpResponse.json({
          ...choicesView,
          // A printer only the LAN reaches has no Bambuddy id.
          printer_id: lan ? null : HOT_PRINTER.bambuddy_printer_id,
          lan_printers: [HOT_PRINTER.id, garage.id],
        })
      }),
    )
    const slices = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await choose(user, await screen.findByRole('combobox', { name: 'Printer' }), /^Garage/)
    await waitFor(() => expect(slices.bodies.at(-1)?.printer).toBe(garage.id), { timeout: 8000 })
    const before = slices.bodies.length

    try {
      await choose(user, screen.getByRole('combobox', { name: 'Printer' }), /^3DP-31B-598/)
      expect(await screen.findByTestId('slice-status')).toHaveTextContent('Reading the print choices…')
      // Longer than the check and the slice wait for the choices to settle.
      await delay(3000)
      expect(slices.bodies).toHaveLength(before)
    } finally {
      release()
    }
    await waitFor(() => expect(slices.bodies.length).toBeGreaterThan(before), { timeout: 8000 })
    expect(slices.bodies.every((body) => body.printer != null || body.printer_id != null)).toBe(true)
    expect(slices.bodies.at(-1)?.printer).toBe(HOT_PRINTER.id)
  }, 30_000)

  it('asks for a printer, and slices nothing, where the dialog has none (#11708)', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json({ ...choicesView, printer_id: null })),
    )
    const slices = watch('POST', '/preview-slice')
    renderPicker()
    expect(await screen.findByTestId('slice-held', {}, { timeout: 8000 })).toHaveTextContent(
      'Not sliced yet. No printer is chosen. Choose a printer to slice for it.',
    )
    await delay(3000)
    expect(slices.bodies).toHaveLength(0)
  }, 20_000)
})

describe('PrintPicker · departures of a stale slice (#2702 review)', () => {
  it("drops no slot for the plate just chosen while another plate's slice is still shown", async () => {
    let release = () => {}
    const plateTwo = new Promise<void>((resolve) => (release = resolve))
    const planned = (slot_id: number, side: 'L' | 'R') => ({ slot_id, side, name: `Spool ${slot_id}`, by_hand: false })
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
      http.post('/api/v1/print/outputs/:id/preview-slice', async ({ request }) => {
        const body = (await request.clone().json()) as { plate_id?: number }
        if (body.plate_id === 2) await plateTwo
        return HttpResponse.json({
          job_id: 7700 + (body.plate_id ?? 1),
          plate_id: body.plate_id ?? 1,
          nozzle_plan: {
            left_flow: 'standard',
            right_flow: 'standard',
            size: '0.4',
            summary: 'Two nozzles',
            track_switch: false,
            slots: [planned(1, 'L'), planned(2, 'R')],
          },
        })
      }),
      // Plate 1's slice used slot 1 alone: on plate 1, slot 2 is truly dropped.
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', ({ params }) =>
        HttpResponse.json({
          job_id: Number(params['job']),
          status: 'completed',
          print_time_seconds: 600,
          filament_used_g: 3,
          slots: [{ slot_id: 1, grams: 3, side: 'L' }],
        }),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    await onlyPlate(user, 1)
    const notes = await screen.findByTestId('slice-departures', {}, { timeout: 8000 })
    expect(notes).toHaveTextContent("Spool 2 (slot 2) isn't used by the sliced plate")

    // Plate 2 is chosen; its slice is still on its way, so plate 1's stays shown, stale.
    // #3209: released however the assertions end, so a failure is not hidden by the
    // plate-2 request hanging until the test times out.
    try {
      await onlyPlate(user, 2)
      await waitFor(() => expect(screen.queryByText(/isn't used by the sliced plate/)).toBeNull())
    } finally {
      release()
    }
  }, 20000)
})

describe('PrintPicker · the nozzles as sliced (#2703)', () => {
  it('shows the sides the slicer used once a slice of these choices lands', async () => {
    // The H2C plans Mistletoe Green → right and Inland Black → left; this slicer swaps them.
    // The slice is held until the planned sides have been read (#2737 review: under load
    // it could land first).
    let land = () => {}
    const held = new Promise<void>((resolve) => (land = resolve))
    server.use(
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', async ({ params }) => {
        await held
        return HttpResponse.json({
          job_id: Number(params['job']),
          status: 'completed',
          print_time_seconds: 2843,
          filament_used_g: 15.5,
          slots: [
            { slot_id: 1, grams: 12.4, side: 'L' },
            { slot_id: 2, grams: 3.1, side: 'R' },
          ],
          filament_changes: 1,
        })
      }),
    )
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: H2C_FILE, filename: H2C_FILENAME } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    const line = await screen.findByTestId('nozzle-plan')
    expect(line).toHaveTextContent('Nozzles:Mistletoe Green → right')
    land()

    await waitFor(() => expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Nozzles, as sliced:'), {
      timeout: 8000,
    })
    expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Mistletoe Green → left')
    expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Inland Black → right')
    expect(screen.getByTestId('slice-departures')).toHaveTextContent('it groups filaments itself to cut purging')
  }, 20000)

  it('settles once the sides as sliced are shown, with no render loop (#2737 review)', async () => {
    const errors = vi.spyOn(console, 'error')
    server.use(
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', ({ params }) =>
        HttpResponse.json({
          job_id: Number(params['job']),
          status: 'completed',
          print_time_seconds: 2843,
          filament_used_g: 15.5,
          slots: [
            { slot_id: 1, grams: 12.4, side: 'L' },
            { slot_id: 2, grams: 3.1, side: 'R' },
          ],
          filament_changes: 1,
        }),
      ),
    )
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: H2C_FILE, filename: H2C_FILENAME } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await waitFor(() => expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Nozzles, as sliced:'), {
      timeout: 8000,
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const loops = errors.mock.calls.filter((call) => String(call[0]).includes('Maximum update depth'))
    errors.mockRestore()
    expect(loops).toEqual([])
  }, 20000)

  it("keeps the printed plate's sides as sliced while another plate is previewed (#2737 review)", async () => {
    server.use(
      http.get('/api/v1/print/library/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true },
          { index: 2, has_thumbnail: true },
        ]),
      ),
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', ({ params }) =>
        HttpResponse.json({
          job_id: Number(params['job']),
          status: 'completed',
          print_time_seconds: 2843,
          filament_used_g: 15.5,
          slots: [
            { slot_id: 1, grams: 12.4, side: 'L' },
            { slot_id: 2, grams: 3.1, side: 'R' },
          ],
          filament_changes: 1,
        }),
      ),
    )
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: H2C_FILE, filename: H2C_FILENAME } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await onlyPlate(user, 1)
    await waitFor(() => expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Nozzles, as sliced:'), {
      timeout: 8000,
    })

    // Plate 2 ticked and unticked again: still plate 1 alone to print, plate 2 in the pane.
    const plates = screen.getByTestId('plate-choice')
    await user.click(within(plates).getByTestId('plate-2'))
    await user.click(within(plates).getByTestId('plate-2'))
    expect(within(plates).getByTestId('plate-previewed-2')).toBeInTheDocument()
    expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Nozzles, as sliced:')
    expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Mistletoe Green → left')
  }, 20000)

  it("drops plate 1's sides as sliced once plate 2 is the one to print (#3595 review)", async () => {
    // Only the first slice (plate 1's) lands; the rest stay running, so nothing else
    // could put an as-sliced line back.
    let first: string | null = null
    server.use(
      http.get('/api/v1/print/library/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true },
          { index: 2, has_thumbnail: true },
        ]),
      ),
      http.get('/api/v1/print/:kind/:id/preview-slices/:job', ({ params }) => {
        first ??= String(params['job'])
        return HttpResponse.json(
          String(params['job']) === first
            ? {
                job_id: Number(params['job']),
                status: 'completed',
                print_time_seconds: 2843,
                filament_used_g: 15.5,
                slots: [
                  { slot_id: 1, grams: 12.4, side: 'L' },
                  { slot_id: 2, grams: 3.1, side: 'R' },
                ],
                filament_changes: 1,
              }
            : { job_id: Number(params['job']), status: 'running', slots: [] },
        )
      }),
    )
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: H2C_FILE, filename: H2C_FILENAME } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await onlyPlate(user, 1)
    await waitFor(() => expect(screen.getByTestId('nozzle-plan')).toHaveTextContent('Nozzles, as sliced:'), {
      timeout: 8000,
    })

    await onlyPlate(user, 2)
    // Plate 1 ticked and unticked again: plate 2 alone to print, plate 1 in the pane.
    const plates = screen.getByTestId('plate-choice')
    await user.click(within(plates).getByTestId('plate-1'))
    await user.click(within(plates).getByTestId('plate-1'))
    expect(within(plates).getByTestId('plate-previewed-1')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('nozzle-plan')).not.toHaveTextContent('Nozzles, as sliced:'))
  }, 20000)
})

describe('PrintPicker · Filament profiles (#717)', () => {
  it('suggests Silk for a silk spool, shows its change against the preset, and prints without it when switched off', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    const step = await screen.findByTestId('filament-profile-silk-pla')
    expect(step).toHaveTextContent('Silk PLA for slot 1 (Bambu Lab PLA Silk)')
    const checkbox = within(step).getByRole('checkbox', { name: /Silk PLA/ })
    expect(checkbox).toBeChecked()
    // Each distinct value the H2C preset has per extruder variant, then the profile's.
    expect(await within(step).findByText('Outer wall speed: 200 / 500 → 50 mm/s')).toBeInTheDocument()
    // Every page cited, once, with each passage it is cited for (#2804 review).
    const wiki = within(step).getByRole('link', { name: /Why: Bambu PLA Silk/ })
    expect(wiki).toHaveAttribute('href', 'https://wiki.bambulab.com/en/x1/manual/printing-with-silk-filaments')
    // The passages show in its tooltip.
    await user.hover(wiki)
    const tip = await screen.findByRole('tooltip')
    expect(tip).toHaveTextContent('Try 50 mm/s first.')
    expect(tip).toHaveTextContent('235℃')
    await user.unhover(wiki)
    expect(within(step).getByRole('link', { name: /Why: Bambu Studio PrintConfig\.cpp/ })).toHaveAttribute(
      'href',
      expect.stringContaining('PrintConfig.cpp'),
    )
    expect(within(step).getAllByRole('link')).toHaveLength(2)
    // #2799: the temperature is a change now, in the spool's filament preset.
    expect(within(step).getByText("Nozzle temperature (the spool's filament): → 235 °C")).toBeInTheDocument()
    expect(within(step).queryByTestId('filament-profile-silk-pla-filament-not-applied')).not.toBeInTheDocument()

    await user.click(checkbox)
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).not.toHaveProperty('filament_profiles')
  })

  it('turns a profile switched off for one output back on for the next (#2804 review)', async () => {
    const { user, rerender } = renderPicker()
    await loaded()
    await user.click(within(await screen.findByTestId('filament-profile-silk-pla')).getByRole('checkbox', { name: /Silk PLA/ }))
    expect(within(screen.getByTestId('filament-profile-silk-pla')).getByRole('checkbox', { name: /Silk PLA/ })).not.toBeChecked()

    const second = fixtures.outputs[1] as Output
    rerender(<PrintPicker open source={{ kind: 'output', output: second }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    const step = await screen.findByTestId('filament-profile-silk-pla')
    await waitFor(() => expect(within(step).getByRole('checkbox', { name: /Silk PLA/ })).toBeChecked())
  })

  it("says the temperature isn't applied on Bambuddy's slicer, and keeps the profile on (#2799)", async () => {
    setSilkPreview(
      silkPreview({
        filament_applied: false,
        filament_reason:
          "Bambuddy's slicer has no filament setting override, so set them in the spool's filament preset. The native slicer applies them",
      }),
    )
    renderPicker()
    await loaded()

    const step = await screen.findByTestId('filament-profile-silk-pla')
    expect(await within(step).findByTestId('filament-profile-silk-pla-filament-not-applied')).toHaveTextContent(
      "Nozzle temperature and Nozzle temperature (first layer) not applied: Bambuddy's slicer has no filament setting override",
    )
    expect(within(step).getByRole('checkbox', { name: /Silk PLA/ })).toBeChecked()
  })

  it("says why a profile can't apply, and leaves it off", async () => {
    setSilkPreview(silkPreview({ applicable: false, reason: "couldn't read the preset's outer wall speed (Bambuddy's slicer is not reachable)", changes: [] }))
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    const step = await screen.findByTestId('filament-profile-silk-pla')
    expect(await within(step).findByRole('status')).toHaveTextContent(
      "Not applied: couldn't read the preset's outer wall speed (Bambuddy's slicer is not reachable). The print uses the preset as it is.",
    )
    const checkbox = within(step).getByRole('checkbox', { name: /Silk PLA/ })
    expect(checkbox).not.toBeChecked()
    expect(checkbox).toBeDisabled()

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).not.toHaveProperty('filament_profiles')
  })
})

describe('PrintPicker · Filament profiles, checked and unchecked (#2804 review)', () => {
  it('sends the profiles left on with the check, so Checks can say one will not apply', async () => {
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    await loaded()
    const step = await screen.findByTestId('filament-profile-silk-pla')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ filament_profiles: ['silk-pla'] }))

    await user.click(within(step).getByRole('checkbox', { name: /Silk PLA/ }))
    await waitFor(() => expect(checks.bodies.at(-1)).not.toHaveProperty('filament_profiles'))
  })

  it("says the change wasn't checked when the preview can't be read", async () => {
    server.use(
      http.post('/api/v1/print/filament-profiles/preview', () =>
        HttpResponse.json({ detail: 'Bambuddy is unreachable' }, { status: 502 }),
      ),
    )
    renderPicker()
    await loaded()

    const step = await screen.findByTestId('filament-profile-silk-pla')
    expect(
      await within(step).findByText(/Couldn't read the preset, so this wasn't checked against this print/),
    ).toBeInTheDocument()
    // No "current →" claim it never read; the profile stays on, and the run reports it.
    expect(within(step).getByText('Outer wall speed: → 50 mm/s')).toBeInTheDocument()
    expect(within(step).getByRole('checkbox', { name: /Silk PLA/ })).toBeChecked()
  })
})

describe('PrintPicker · Prime tower (#3628)', () => {
  it('stays out of Simple mode, and sends nothing for Default', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    expect(screen.queryByLabelText('Prime tower')).not.toBeInTheDocument()
    await showAdvanced()

    const select = screen.getByLabelText('Prime tower')
    expect(select).toHaveTextContent(/^Default/)
    expect(await optionNames(user, select)).toEqual([
      'Default (process: usually on with more than one filament)',
      'On',
      'Off',
    ])
    // Default is on, so No sparse layers is offered, and off.
    expect(screen.getByRole('checkbox', { name: /No sparse layers/ })).not.toBeChecked()
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('prime_tower')
  })

  it('sends the tower on with No sparse layers', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await user.click(screen.getByRole('checkbox', { name: /No sparse layers/ }))
    expect(screen.getByLabelText('Prime tower')).toHaveTextContent(/^On$/)
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]?.['prime_tower']).toEqual({ enabled: true, no_sparse_layers: true })
  })

  it('sends the tower off as only `enabled: false`, and hides No sparse layers', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await user.click(screen.getByRole('checkbox', { name: /No sparse layers/ }))
    await pick(user, screen.getByLabelText('Prime tower'), 'off')
    expect(screen.queryByRole('checkbox', { name: /No sparse layers/ })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]?.['prime_tower']).toEqual({ enabled: false })
  })

  it("counts a plate's objects when by object is the template's default (#3222)", async () => {
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], objects: 3 })),
    )
    renderPicker({ printSettings: { print_sequence: 'by object' } })
    await loaded()
    await showAdvanced()

    expect(screen.getByLabelText('Print sequence')).toHaveTextContent('Default (template or process)')
    expect(await screen.findByText(/This plate has 3 objects\./)).toBeInTheDocument()
  })

  it('says what Default means for a template that declares the tower, and strikes it when overridden', async () => {
    const { user } = renderPicker({
      printSettings: { enable_prime_tower: '1', wipe_tower_no_sparse_layers: '1' },
    })
    await loaded()
    await showAdvanced()

    expect(screen.getByLabelText('Prime tower')).toHaveTextContent('Default (template: on)')
    expect(screen.getByRole('checkbox', { name: /No sparse layers/ })).toBeChecked()
    const list = screen.getByRole('region', { name: 'Slicer defaults from this template' })
    const struck = (name: string) => within(list).getByText(name).nextElementSibling?.querySelector('del') !== null
    expect(struck('No sparse layers on the prime tower')).toBe(false)
    await pick(user, screen.getByLabelText('Prime tower'), 'off')
    expect(struck('Prime tower')).toBe(true)
    expect(struck('No sparse layers on the prime tower')).toBe(true)
  })

  it('drops the tower chosen in Advanced when switched back to Simple (#3648 review)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    expect(screen.getByText('(slicer default)')).toBeInTheDocument()

    await pick(user, screen.getByLabelText('Prime tower'), 'off')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    await waitFor(() => expect(screen.queryByLabelText('Prime tower')).not.toBeInTheDocument())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('prime_tower')
  })

  it('does not claim a library file’s No sparse layers under Default (#3648 review)', async () => {
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    await showAdvanced()
    expect(screen.getByLabelText('Prime tower')).toHaveTextContent(
      'Default (file or process)',
    )
    expect(screen.queryByRole('checkbox', { name: /No sparse layers/ })).not.toBeInTheDocument()
    await pick(user, screen.getByLabelText('Prime tower'), 'on')
    expect(screen.getByRole('checkbox', { name: /No sparse layers/ })).not.toBeChecked()
  })

  it('checks and reslices for the chosen tower, as the run will slice it', async () => {
    const checks = watch('POST', '/check')
    const previews = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(previews.bodies.length).toBeGreaterThan(0), { timeout: 5000 })
    expect(checks.bodies.at(-1)).not.toHaveProperty('prime_tower')
    expect(previews.bodies.at(-1)).not.toHaveProperty('prime_tower')

    await user.click(screen.getByRole('checkbox', { name: /No sparse layers/ }))
    const wanted = { prime_tower: { enabled: true, no_sparse_layers: true } }
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject(wanted))
    await waitFor(() => expect(previews.bodies.at(-1)).toMatchObject(wanted), { timeout: 5000 })
  })

  it('judges the print with the chosen tower, and again when it changes (#6721)', async () => {
    const { bodies } = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0))
    expect(bodies.at(-1)?.['request']).not.toHaveProperty('prime_tower')

    await pick(user, screen.getByLabelText('Prime tower'), 'on')
    await waitFor(() => expect(bodies.at(-1)).toMatchObject({ request: { prime_tower: { enabled: true } } }))
    await pick(user, screen.getByLabelText('Prime tower'), 'off')
    await waitFor(() => expect(bodies.at(-1)).toMatchObject({ request: { prime_tower: { enabled: false } } }))
  })
})

describe('PrintPicker · Supports (#1899)', () => {
  it('offers Default, none, tree and normal, and sends nothing for Default', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    const select = screen.getByLabelText('Support type')
    expect(select).toHaveTextContent(/^Default/)
    expect(await optionNames(user, select)).toEqual([
      'Default (process)',
      'No supports',
      'Tree supports',
      'Normal supports',
    ])
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('supports')
  })

  it('sends tree supports with an angle and on the build plate only', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'tree')
    await user.type(screen.getByLabelText('Threshold angle (°)'), '40')
    await user.click(screen.getByLabelText('On build plate only'))
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({
      supports: { enabled: true, type: 'tree', threshold_angle: 40, on_build_plate_only: true },
    })
  })

  it('leaves an angle out of range out of the print, and says why', async () => {
    const run = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'normal')
    await user.type(screen.getByLabelText('Threshold angle (°)'), '95')
    // The typed value stays, with why it is not sent (#2837 review). Checked before the
    // print: once the run is answered the dialog shows what was queued, not the form.
    expect(screen.getByLabelText('Threshold angle (°)')).toHaveValue(95)
    expect(screen.getByLabelText('Threshold angle (°)')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/A whole number of degrees from 0 to 90/)).toBeInTheDocument()

    await pressPrint(user)
    await waitFor(() => expect(run.answered).toBe(1))
    expect(run.bodies[0]?.['supports']).toEqual({ enabled: true, type: 'normal', on_build_plate_only: false })
  })

  it('clears an angle out of range with supports off', async () => {
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'normal')
    await user.type(screen.getByLabelText('Threshold angle (°)'), '95')
    await pick(user, screen.getByLabelText('Support type'), 'off')
    expect(screen.queryByLabelText('Threshold angle (°)')).toBeNull()
    await pick(user, screen.getByLabelText('Support type'), 'tree')
    expect(screen.getByLabelText('Threshold angle (°)')).toHaveValue(null)
  })

  it("calls a library file's Default the file's or the process's, which the dialog cannot read (#2837 review)", async () => {
    // A library file's check and analyzer runs start after the dialog settles: waited
    // for below, or they land in the next test and its own fetch misses MSW (#3381).
    const check = watch('POST', '/check')
    const analyzers = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    await showAdvanced()
    expect(screen.getByLabelText('Support type')).toHaveTextContent(
      'Default (file or process)',
    )
    // The file may carry its own angle, so the empty field does not say "Preset" either.
    await pick(user, screen.getByLabelText('Support type'), 'tree')
    expect(screen.getByLabelText('Threshold angle (°)')).toHaveAttribute('placeholder', 'Default')
    await waitFor(() => {
      expect(check.answered).toBeGreaterThan(0)
      expect(check.answered).toBe(check.urls.length)
      expect(analyzers.answered).toBeGreaterThan(0)
      expect(analyzers.answered).toBe(analyzers.urls.length)
    })
  })

  it('takes only digits for the angle: an exponent form is not a whole number of degrees (#3180)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'tree')
    fireEvent.change(screen.getByLabelText('Threshold angle (°)'), { target: { value: '1e1' } })
    expect(screen.getByLabelText('Threshold angle (°)')).toHaveAttribute('aria-invalid', 'true')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]?.['supports']).not.toHaveProperty('threshold_angle')
  })

  it('prints with no supports as only `enabled: false` (#2837 review)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'off')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]?.['supports']).toEqual({ enabled: false })
  })

  it('starts On build plate only at the template’s, and keeps it when only the type changes', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker({ printSettings: { support_on_build_plate_only: '1' } })
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'normal')
    expect(screen.getByLabelText('On build plate only')).toBeChecked()
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ supports: { enabled: true, type: 'normal', on_build_plate_only: true } })
  })

  it('says what Default means for a template that declares supports, and strikes it when overridden', async () => {
    const { user } = renderPicker({
      printSettings: { enable_support: '1', support_type: 'tree(auto)', support_threshold_angle: '25' },
    })
    await loaded()
    await showAdvanced()

    expect(screen.getByLabelText('Support type')).toHaveTextContent('Default (template: tree supports, 25°)')
    expect(screen.getByText('25°')).toBeInTheDocument()
    await pick(user, screen.getByLabelText('Support type'), 'off')
    expect(screen.getByText('25°').tagName).toBe('DEL')
  })

  it('strikes the template’s angle only once a print angle replaces it (#2837 review)', async () => {
    const { user } = renderPicker({
      printSettings: { enable_support: '1', support_type: 'tree(auto)', support_threshold_angle: '25' },
    })
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'normal')
    expect(screen.getByText('25°').tagName).not.toBe('DEL')
    await user.type(screen.getByLabelText('Threshold angle (°)'), '40')
    expect(screen.getByText('25°').tagName).toBe('DEL')
  })

  it('sends nothing once set back to Default', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Support type'), 'tree')
    await pick(user, screen.getByLabelText('Support type'), 'default')
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('supports')
  })

  it('does not carry over to another output', async () => {
    const { bodies } = watch('POST', '/run')
    const { user, rerender } = renderPicker()
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Support type'), 'off')

    const second = fixtures.outputs[1] as Output
    rerender(<PrintPicker open source={{ kind: 'output', output: second }} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    if (!screen.queryByLabelText('Support type')) await showAdvanced()
    expect(screen.getByLabelText('Support type')).toHaveTextContent(/^Default/)
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('supports')
  })

  it('is not remembered: a reopened dialog is back on Default', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderReopenable()
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Support type'), 'off')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await loaded()
    // The reopened dialog shows the last read's choices; Print waits for this open's.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    if (!screen.queryByLabelText('Support type')) await showAdvanced()
    expect(screen.getByLabelText('Support type')).toHaveTextContent(/^Default/)
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('supports')
  })
})

describe('PrintPicker · Print sequence (#1862)', () => {
  const LIBRARY = { kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } } as const

  it('offers Default, By layer and By object, and sends nothing for Default', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    const select = screen.getByLabelText('Print sequence')
    expect(select).toHaveTextContent('Default (template or process)')
    expect(await optionNames(user, select)).toEqual([
      'Default (template or process)',
      'By layer',
      'By object',
    ])
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('print_sequence')
  })

  it('sends the chosen sequence with an output’s run', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Print sequence'), 'by object')
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ print_sequence: 'by object' })
  })

  it('sends the chosen sequence with a library file’s run', async () => {
    const { bodies, urls } = watch('POST', '/run')
    const { user } = renderPage(
      <PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Print sequence'), 'by layer')
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(urls[0]).toContain('/print/library/89/run')
    expect(bodies[0]).toMatchObject({ print_sequence: 'by layer' })
  })

  // #9463 review: plate fit reads "No sparse layers" with the sequence, as the send does.
  it('sends the chosen sequence with the plate fit analysis', async () => {
    const analyses = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Print sequence'), 'by object')
    await waitFor(() => expect(analyses.bodies.at(-1)).toMatchObject({ request: { print_sequence: 'by object' } }))
  })

  it('checks and reslices for the chosen sequence, as the run will slice it (#2367)', async () => {
    const checks = watch('POST', '/check')
    const previews = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(previews.bodies.length).toBeGreaterThan(0), { timeout: 5000 })
    expect(previews.bodies.at(-1)).not.toHaveProperty('print_sequence')

    await pick(user, screen.getByLabelText('Print sequence'), 'by object')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ print_sequence: 'by object' }))
    await waitFor(() => expect(previews.bodies.at(-1)).toMatchObject({ print_sequence: 'by object' }), {
      timeout: 5000,
    })

    // And the run queues that slice (#2825): Print sends the sequence the last slice had.
    const runs = watch('POST', '/run')
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    const last = previews.bodies.at(-1) as { print_sequence?: string }
    expect(runs.bodies[0]).toMatchObject({ print_sequence: last.print_sequence })
  })

  it('checks and reslices for the chosen supports, as the run will slice them (#2804 review)', async () => {
    const checks = watch('POST', '/check')
    const previews = watch('POST', '/preview-slice')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    await waitFor(() => expect(previews.bodies.length).toBeGreaterThan(0), { timeout: 5000 })
    expect(checks.bodies.at(-1)).not.toHaveProperty('supports')
    expect(previews.bodies.at(-1)).not.toHaveProperty('supports')

    await pick(user, screen.getByLabelText('Support type'), 'off')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ supports: { enabled: false } }))
    await waitFor(() => expect(previews.bodies.at(-1)).toMatchObject({ supports: { enabled: false } }), {
      timeout: 5000,
    })
  })

  it('does not carry over to another source', async () => {
    const { bodies } = watch('POST', '/run')
    const { user, rerender } = renderPicker()
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Print sequence'), 'by object')

    rerender(<PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />)
    // The file's own read opens it as a fresh open does, in Simple (#2186).
    await loaded()
    await showAdvanced()
    expect(screen.getByLabelText('Print sequence')).toHaveTextContent('Default (template or process)')
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('print_sequence')
  })

  it('clears a refused run when the sequence changes (#2136)', async () => {
    const refusal = 'By object is refused: the plate has a part taller than the gantry clearance.'
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(new ApiError(422, refusal))
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await pick(user, screen.getByLabelText('Print sequence'), 'by object')
    await pressPrint(user)
    expect(await screen.findByText(refusal)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()

    await pick(user, screen.getByLabelText('Print sequence'), 'by layer')
    expect(screen.queryByText(refusal)).toBeNull()
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
  })

  it('names the plate of a run the slicer refused for an object conflict (#6737)', async () => {
    const message = 'Plate 1: the slicer found the prime tower stands on an object, or objects overlap.'
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(
      new ApiError({
        title: 'Slice failed',
        status: 502,
        detail: 'Object conflicts were detected',
        warnings: [{ kind: 'object-conflict', plate_id: 1, message }],
      }),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    expect(await screen.findByTestId('run-warnings')).toHaveTextContent(message)
    expect(screen.getByText('Object conflicts were detected')).toBeInTheDocument()
  })

  it('names the plate of a followed run that fails for an object conflict (#6743)', async () => {
    const message = 'Plate 2: the slicer found the prime tower stands on an object, or objects overlap.'
    server.use(
      http.post('/api/v1/print/outputs/:id/run', () =>
        HttpResponse.json(
          {
            id: 'run-6743',
            output_id: output.id,
            status: 'failed',
            created_at: '2026-09-28T10:00:00Z',
            finished_at: '2026-09-28T10:00:01Z',
            result: null,
            error: {
              title: 'Slice failed',
              status: 502,
              detail: 'Object conflicts were detected',
              extensions: { warnings: [{ kind: 'object-conflict', plate_id: 2, message }] },
            },
            may_have_queued: false,
            repeated: false,
          },
          { status: 202 },
        ),
      ),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    expect(await screen.findByTestId('run-warnings')).toHaveTextContent(message)
    expect(screen.getByText('Object conflicts were detected')).toBeInTheDocument()
  })

  it('shows a warning of a kind it does not know in the quiet tone (#6743)', async () => {
    const message = 'Plate 1: a warning a newer API sends.'
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(
      new ApiError({
        title: 'Slice failed',
        status: 502,
        detail: 'The slice failed',
        warnings: [{ kind: 'from-a-newer-api', plate_id: 1, message }],
      }),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    const list = await screen.findByTestId('run-warnings')
    expect(within(list).getByText(message)).toHaveClass('text-subtle')
  })

  it('is remembered for the model once it prints (#4970)', async () => {
    const remember = vi.spyOn(api, 'putModelChoices')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Print sequence'), 'by object')
    await pressPrint(user)
    await waitFor(() =>
      expect(remember).toHaveBeenCalledWith(output.slug, expect.objectContaining({ print_sequence: 'by object' })),
    )
  })

  it('is remembered for a library file once it prints (#4970)', async () => {
    const remember = vi.spyOn(api, 'putLibraryChoices')
    const { user } = renderPage(<PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Print sequence'), 'by layer')
    await pressPrint(user)
    await waitFor(() => expect(remember).toHaveBeenCalledWith(89, expect.objectContaining({ print_sequence: 'by layer' })))
  })

  it('opens on the remembered sequence, in Advanced so it is not sent unseen (#4970)', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: { printer_id: null, filament_plan: [], print_sequence: 'by object' },
        }),
      ),
    )
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByLabelText('Print sequence')).toHaveTextContent('By object')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ print_sequence: 'by object' })
  })

  it('is not sent unseen: back to Simple drops it (#4970)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Print sequence'), 'by object')
    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('print_sequence')
  })

  it('is not remembered unprinted: a reopened dialog is back on Default', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderReopenable()
    await loaded()
    await showAdvanced()
    await pick(user, screen.getByLabelText('Print sequence'), 'by object')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await loaded()
    if (!screen.queryByLabelText('Print sequence')) await showAdvanced()
    expect(screen.getByLabelText('Print sequence')).toHaveTextContent('Default (template or process)')
    // The reopened dialog shows the last read's choices; Print waits for this open's.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('print_sequence')
  })
})

describe('PrintPicker · Projects', () => {
  it('files the print under the chosen project once the queue entries are known', async () => {
    const { bodies } = watch('POST', '/project')
    server.use(
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json({ ...fixtures.queuedSliceProgress, settled: true }),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await chooseProject(user, await screen.findByTestId('project-select'), 2)
    await pressPrint(user)

    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toEqual({ project_id: 2, queue_item_ids: [4471] })
  })

  it("follows a library file's print and files it under the chosen project, as an output's (#1751)", async () => {
    const { bodies, urls } = watch('POST', '/project')
    server.use(
      http.get('/api/v1/print/library/:id/progress', () =>
        HttpResponse.json({ ...fixtures.queuedSliceProgress, settled: true }),
      ),
    )
    const { user } = renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
      />,
    )
    await loaded()
    await showAdvanced()

    await chooseProject(user, await screen.findByTestId('project-select'), 2)
    await pressPrint(user)

    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(urls[0]).toContain('/print/library/89/project')
    expect(bodies[0]).toEqual({ project_id: 2, queue_item_ids: [4471] })
    expect(screen.getByTestId('print-progress')).toBeInTheDocument()
  })

  it('files the print under the project the run chose when the project list could not be read (#1830)', async () => {
    // The server's default project is 2.
    await fetch('/api/v1/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ last_project_id: 2 }),
    })
    const runs = watch('POST', '/run')
    const { bodies } = watch('POST', '/project')
    server.use(
      http.get('/api/v1/print/projects', () =>
        HttpResponse.json({ detail: 'Bambuddy unreachable' }, { status: 502 }),
      ),
      // #3651 — the default is read from Bambuddy too.
      http.get('/api/v1/print/projects/default', () =>
        HttpResponse.json({ detail: 'Bambuddy unreachable' }, { status: 502 }),
      ),
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json({ ...fixtures.queuedSliceProgress, settled: true }),
      ),
    )
    const { user } = renderPicker()
    await loaded()

    const print = screen.getByRole('button', { name: /^Print$/ })
    await waitFor(() => expect(print).toBeEnabled())
    await user.click(print)

    // #1045: with the default unknown the run leaves the project to the server…
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    expect(runs.bodies[0]).not.toHaveProperty('project_id')
    // …and the print is filed under the project the run says it used.
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toEqual({ project_id: 2, queue_item_ids: [4471] })
  })

  it('does not file a print that was sent without a project', async () => {
    const { bodies } = watch('POST', '/project')
    server.use(
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json({ ...fixtures.queuedSliceProgress, settled: true }),
      ),
    )
    const { user } = renderPicker()
    await loaded()

    await pressPrint(user)
    await waitFor(() => expect(screen.getByTestId('print-progress')).toBeInTheDocument())
    expect(bodies).toEqual([])
  })

  /** A `POST` that waits until the returned function is called, then falls through. */
  function hold(path: string): () => void {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.post(path, async () => {
        await gate
        return undefined
      }),
    )
    return release
  }

  it('refuses to close while its own "Create project" is in flight, and disables the select (#710 review)', async () => {
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <PrintPicker
          open={open}
          source={{ kind: 'output', output }}
          onClose={() => setOpen(false)}
          onRan={vi.fn()}
        />
      )
    }
    const { user } = renderPage(<Harness />)
    await loaded()
    await showAdvanced()

    // The picker shows once the dialog's project list has answered.
    const picker = await screen.findByTestId('project-select')
    await chooseProject(user, picker, 'new')
    await user.type(screen.getByTestId('new-project-name'), 'Workshop Bins')

    const release = hold('/api/v1/print/projects')
    await user.click(screen.getByTestId('create-project'))
    // The picker's own in-flight save must not look reselectable, mid-create.
    await waitFor(() => expect(picker).toBeDisabled())
    // Print would go out with the project selected before the create lands.
    expect(screen.getByTestId('run-print')).toBeDisabled()

    // Closing (Cancel here; Escape and the backdrop go through the same `close()`) would
    // unmount the picker and drop its guard before the abandoned request lands. The new-project
    // form has its own Cancel; the dialog's is the footer's, rendered last.
    await user.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!)
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()
    expect(picker).toBeDisabled()

    release()
    await waitFor(() => expect(picker).toBeEnabled())
    expect(picker).toHaveTextContent(/Workshop Bins/)
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print' })).toBeNull())
  })

  it('holds the Advanced switch, and a picker behind it, mid-create (#710 review)', async () => {
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <PrintPicker
          open={open}
          source={{ kind: 'output', output }}
          onClose={() => setOpen(false)}
          onRan={vi.fn()}
        />
      )
    }
    const { user } = renderPage(<Harness />)
    await loaded()
    await showAdvanced()

    await chooseProject(user, await screen.findByTestId('project-select'), 'new')
    await user.type(screen.getByTestId('new-project-name'), 'Workshop Bins')
    const release = hold('/api/v1/print/projects')
    await user.click(screen.getByTestId('create-project'))
    await waitFor(() => expect(screen.getByTestId('project-select')).toBeDisabled())

    // Switching modes would unmount the picker running the create, so it is held.
    const advanced = screen.getByRole('switch', { name: 'Advanced' })
    expect(advanced).toBeDisabled()
    await user.click(advanced)
    expect(screen.getByTestId('project-select')).toBeDisabled()
    expect(screen.getByTestId('run-print')).toBeDisabled()
    await user.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!)
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()

    release()
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    expect(advanced).toBeEnabled()
    // Remounted by a mode round-trip once the create has settled, the picker is usable again.
    await user.click(advanced)
    await user.click(advanced)
    expect(screen.getByTestId('project-select')).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print' })).toBeNull())
  })

  it('sends the last project in Simple mode, with no project from the page (#772 review)', async () => {
    const { bodies } = watch('POST', '/run')
    server.use(
      http.get('/api/v1/print/projects/default', async () => {
        await delay(150)
        return HttpResponse.json({ project_id: 2, reason: 'settings' })
      }),
    )
    const { user } = renderPicker()
    await loaded()
    expect(screen.queryByTestId('project-select')).toBeNull()

    // Print is held until the default (#3651) has seeded the project.
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ project_id: 2 })
  })

  it('holds Print for the default again when it is reopened, not on the last open’s answer', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderReopenable()
    await loaded()
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    // The default is asked once the path is known, so a held registry read holds it.
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/printers', async () => {
        await held
        return HttpResponse.json(printersState())
      }),
      http.get('/api/v1/print/projects/default', () => HttpResponse.json({ project_id: 2, reason: 'settings' })),
    )
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await loaded()
    await expect(
      waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled(), { timeout: 500 }),
    ).rejects.toThrow()

    release()
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ project_id: 2 })
  })
})

describe('PrintPicker · Default High Flow (#1895)', () => {
  const STANDARD = [
    { size: '0.4', flow: 'standard' },
    { size: '0.4', flow: 'standard' },
  ] as const
  const RIGHT_HIGH_FLOW = [
    { size: '0.4', flow: 'standard' },
    { size: '0.4', flow: 'high_flow' },
  ] as const

  /** Each printer's defaults, as the server derives them from its nozzles. */
  function defaultsByPrinter(byPrinter: Record<number, readonly object[]>, modelChoices: object = {}) {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', ({ request }) => {
        const asked = new URL(request.url).searchParams.get('printer_id')
        const printerId = asked === null ? 1 : Number(asked)
        return HttpResponse.json({
          ...choicesView,
          printer_id: printerId,
          default_nozzles: byPrinter[printerId] ?? STANDARD,
          model_choices: { printer_id: null, filament_plan: [], ...modelChoices },
        })
      }),
    )
  }

  it('opens on High Flow where the printer has it, and prints with it', async () => {
    defaultsByPrinter({ 1: RIGHT_HIGH_FLOW })
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    // Advanced, so the flow is not sent unseen.
    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Right High Flow' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Left Standard' })).toBeChecked()
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ choices: { nozzles: RIGHT_HIGH_FLOW } })
  })

  it('takes the next printer’s defaults while the nozzles are untouched', async () => {
    defaultsByPrinter({ 1: STANDARD, 2: RIGHT_HIGH_FLOW })
    const { user } = renderPicker()
    await loaded()
    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'false')

    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Right High Flow' })).toBeChecked())
    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'true')
  })

  it('keeps what the user chose when the printer changes', async () => {
    defaultsByPrinter({ 1: STANDARD, 2: RIGHT_HIGH_FLOW })
    const { urls } = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    await user.click(screen.getByRole('radio', { name: 'Left High Flow' }))

    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(urls.at(-1)).toContain('printer_id=2'))
    await loaded()
    expect(screen.getByRole('radio', { name: 'Left High Flow' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Right Standard' })).toBeChecked()
  })

  it('a remembered Standard wins over the printer’s High Flow', async () => {
    defaultsByPrinter({ 1: RIGHT_HIGH_FLOW }, { printer_id: 1, nozzles: STANDARD, tier: 'standard' })
    const { user } = renderPicker()
    await loaded()

    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    expect(screen.getByRole('radio', { name: 'Right Standard' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Left Standard' })).toBeChecked()
  })
})

describe('PrintPicker · Remembered choices', () => {
  async function putChoices(body: object) {
    await fetch('/api/v1/print/models/name-keychain/choices', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it('reopens on the spools this model last printed with', async () => {
    await putChoices({ printer_id: 1, filament_plan: [{ slot_id: 1, spool_id: 26 }] })
    renderPicker()
    await loaded()

    // The shelf's blue, over the loaded blue the auto-match picks.
    expect(within(screen.getByTestId('filament-slot-1')).getByTestId('spool-26')).toBeChecked()
    // A slot with nothing remembered still opens on the auto-match.
    expect(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-27')).toBeChecked()
  })

  it('does not reopen on a remembered spool whose colour no longer fits the slot (#933)', async () => {
    // Hot Pink was what slot 2 last printed with; the slot is #FF1493 now.
    await putChoices({ printer_id: 1, filament_plan: [{ slot_id: 2, spool_id: 22 }] })
    renderPicker()
    await loaded()

    expect(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-27')).toBeChecked()
  })

  it('reopens on the nozzle size and quality this model last printed with', async () => {
    await putChoices({
      printer_id: 1,
      filament_plan: [],
      nozzles: [
        { size: '0.2', flow: 'standard' },
        { size: '0.2', flow: 'standard' },
      ],
      tier: 'fine',
      process_name: null,
    })
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    // Simple mode shows neither, and sends both (#768).
    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'false')
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({
      choices: { nozzles: [{ size: '0.2' }, { size: '0.2' }], tier: 'fine', process_name: null },
    })
  })

  it('reopens in Advanced on a remembered process', async () => {
    await putChoices({
      printer_id: 1,
      filament_plan: [],
      nozzles: [
        { size: '0.4', flow: 'high_flow' },
        { size: '0.4', flow: 'standard' },
      ],
      tier: null,
      process_name: '0.24mm Standard @BBL H2C',
    })
    renderPicker()
    await loaded()

    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByLabelText('Process')).toHaveTextContent('0.24mm Standard @BBL H2C')
    expect(screen.getByRole('radio', { name: 'Left High Flow' })).toBeChecked()
  })

  it('reopens in Advanced on a remembered High Flow with no named process', async () => {
    await putChoices({
      printer_id: 1,
      filament_plan: [],
      nozzles: [
        { size: '0.4', flow: 'high_flow' },
        { size: '0.4', flow: 'standard' },
      ],
      tier: 'standard',
      process_name: null,
    })
    renderPicker()
    await loaded()

    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Left High Flow' })).toBeChecked()
    // No named process: Advanced shows the remembered tier's own.
    expect(screen.getByLabelText('Process')).toHaveTextContent('0.20mm Standard @BBL H2C')
  })

  it('keeps a remembered size and quality sent with no printer and no spool plan', async () => {
    // The backend forgets only an all-default body; the mock once forgot this one too.
    await putChoices({
      printer_id: null,
      filament_plan: [],
      nozzles: [
        { size: '0.2', flow: 'standard' },
        { size: '0.2', flow: 'standard' },
      ],
      tier: 'fine',
      process_name: null,
    })
    renderPicker()
    await loaded()
    await showAdvanced()

    expect(screen.getByRole('radio', { name: /0\.2 mm/ })).toBeChecked()
    expect(screen.getByLabelText('Process')).toHaveTextContent(
      choicesView.tiers?.['0.2']?.find((row) => row.tier === 'fine')?.process_name ?? 'missing',
    )
  })

  it('re-seeds from memory when the same mounted dialog is closed and reopened', async () => {
    await putChoices({
      printer_id: 1,
      filament_plan: [],
      nozzles: [
        { size: '0.2', flow: 'standard' },
        { size: '0.2', flow: 'standard' },
      ],
      tier: 'fine',
      process_name: null,
    })
    // ActionBar's shape: one PrintPicker stays mounted and `open` toggles.
    const target = { ...output, library_file_id: undefined }
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen
          </button>
          <PrintPicker
            open={open}
            source={{ kind: 'output', output: target }}
            onClose={() => setOpen(false)}
            onRan={vi.fn()}
          />
        </>
      )
    }
    const { user } = renderPage(<Harness />)
    await loaded()
    await showAdvanced()
    expect(screen.getByRole('radio', { name: /0\.2 mm/ })).toBeChecked()

    // Move off everything remembered (Advanced included), then cancel.
    await user.click(screen.getByRole('radio', { name: /0\.4 mm/ }))
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-77A-114'))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print' })).toBeNull())

    // What the model remembers changed while the dialog was closed.
    await putChoices({
      printer_id: 1,
      filament_plan: [],
      nozzles: [
        { size: '0.6', flow: 'standard' },
        { size: '0.6', flow: 'standard' },
      ],
      tier: 'draft',
      process_name: null,
    })
    await user.click(screen.getByRole('button', { name: 'Reopen' }))

    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-31B-598'))
    // The reopened dialog shows the last read's choices; Print waits for this open's.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    expect(screen.getByRole('switch', { name: /advanced/i })).toHaveAttribute('aria-checked', 'false')
    await showAdvanced()
    await waitFor(() => expect(screen.getByRole('radio', { name: /0\.6 mm/ })).toBeChecked())
    expect(screen.getByLabelText('Process')).toHaveTextContent(
      choicesView.tiers?.['0.6']?.find((row) => row.tier === 'draft')?.process_name ?? 'missing',
    )
  })

  it('opens on 0.4 mm and Standard when nothing is remembered', async () => {
    renderPicker()
    await loaded()
    await showAdvanced()
    expect(screen.getByRole('radio', { name: /0\.4 mm/ })).toBeChecked()
    expect(screen.getByLabelText('Process')).toHaveTextContent(
      choicesView.tiers?.['0.4']?.find((row) => row.tier === 'standard')?.process_name ?? 'missing',
    )
  })

  it('falls back to the auto-match for a remembered spool no longer in the inventory', async () => {
    await putChoices({ printer_id: null, filament_plan: [{ slot_id: 2, spool_id: 999 }] })
    renderPicker()
    await loaded()
    expect(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-27')).toBeChecked()
  })

  it('remembers the nozzle size and quality it printed with', async () => {
    const { bodies } = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()

    await user.click(screen.getByRole('radio', { name: /0\.2 mm/ }))
    await pick(user, 
      screen.getByLabelText('Process'),
      choicesView.tiers!['0.2']!.find((row) => row.tier === 'fine')!.process_name,
    )
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(bodies).toHaveLength(1))

    expect(bodies[0]).toMatchObject({
      printer_id: 1,
      nozzles: [
        { size: '0.2', flow: 'standard' },
        { size: '0.2', flow: 'standard' },
      ],
      tier: null,
      process_name: choicesView.tiers!['0.2']!.find((row) => row.tier === 'fine')!.process_name,
    })
  })

  it('remembers the printer and the spools it printed with', async () => {
    const { bodies } = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()

    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-77A-114'))
    const slot = await screen.findByTestId('filament-slot-2')
    await user.click(within(slot).getByTestId('change-slot-2'))
    await user.click(within(slot).getByTestId('spool-22'))
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(bodies).toHaveLength(1))

    expect(bodies[0]).toEqual({
      printer_id: 2,
      printer: null,
      filament_plan: expect.arrayContaining([
        { slot_id: 1, spool_id: 21 },
        { slot_id: 2, spool_id: 22 },
      ]),
      nozzles: [
        { size: '0.4', flow: 'standard' },
        { size: '0.4', flow: 'standard' },
      ],
      tier: 'standard',
      process_name: null,
      print_sequence: null,
      force_colour_match: true,
      // #5627 — no settings per colour changed: none remembered.
      part_settings: null,
      // #2998 — no slicer settings set: none remembered.
      process_overrides: null,
      filament_settings: null,
    })
  })

  it('waits for the right colour by default, and remembers it switched off (#6218)', async () => {
    const runs = watch('POST', '/run')
    const remembered = watch('PUT', '/choices')
    const { user } = renderPicker()
    await loaded()
    const colourMatch = screen.getByRole('switch', { name: /wait for the right colour/i })
    expect(colourMatch).toHaveAttribute('aria-checked', 'true')

    await user.click(colourMatch)
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    await waitFor(() => expect(remembered.bodies).toHaveLength(1))

    expect(runs.bodies[0]).toMatchObject({ filament_plan: { force_colour_match: false } })
    expect(remembered.bodies[0]).toMatchObject({ force_colour_match: false })
  })

  it('opens on the remembered colour match (#6218)', async () => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: { printer_id: null, filament_plan: [], force_colour_match: false },
        }),
      ),
    )
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: /wait for the right colour/i })).toHaveAttribute('aria-checked', 'false'),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ filament_plan: { force_colour_match: false } })
  })

  it('still prints when the choices cannot be saved', async () => {
    server.use(
      http.put('/api/v1/print/models/:slug/choices', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Internal Server Error', status: 500, detail: 'disk full' },
          { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const onRan = vi.fn()
    const { user } = renderPicker({ onRan })
    await loaded()
    await user.click(screen.getByTestId('change-slot-2'))
    await user.click(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-22'))
    await pressPrint(user)

    expect(await screen.findByTestId('queued-items')).toBeInTheDocument()
    expect(onRan).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('PrintPicker · Superseded reads', () => {
  /** A response held back until `release` is called, so reads can answer out of order. */
  function held() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    return { gate, release }
  }

  it('keeps the latest printer when an earlier printer read answers last', async () => {
    const printers = [
      ...(choicesView.printers ?? []),
      { id: 3, name: '3DP-00C-003', model: 'H2C', is_active: true, nozzle_count: 2 },
    ]
    const slow = held()
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async ({ request }) => {
        const asked = Number(new URL(request.url).searchParams.get('printer_id') ?? '1')
        if (asked === 2) await slow.gate
        return HttpResponse.json({ ...choicesView, printers, printer_id: asked })
      }),
    )
    const reads = vi.spyOn(api, 'getChoices')
    const { user } = renderPicker()
    await loaded()

    await pick(user, screen.getByLabelText('Printer'), '2')
    await pick(user, screen.getByLabelText('Printer'), '3')
    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-00C-003'))
    expect(reads.mock.calls.map(([, printerId]) => printerId)).toEqual([null, 2, 3])

    slow.release()
    await act(async () => {
      await reads.mock.results[1]!.value
    })
    expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-00C-003')
  })

  it("keeps the latest plate's slots when an earlier plate's read answers last", async () => {
    const plateTwo = {
      ...choicesView.filaments,
      slots: (choicesView.filaments.slots ?? []).filter((slot) => slot.slot_id === 1),
      suggested: (choicesView.filaments.suggested ?? []).filter((c) => c.slot_id === 1),
    }
    const slow = held()
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
      http.get('/api/v1/print/outputs/:id/filaments', async ({ request }) => {
        if (new URL(request.url).searchParams.get('plate_id') !== '2') return undefined
        await slow.gate
        return HttpResponse.json(plateTwo)
      }),
    )
    const reads = vi.spyOn(api, 'getFilaments')
    const { user } = renderPicker()
    await loaded()

    await onlyPlate(user, 2)
    const plateTwoRead = reads.mock.calls.findIndex(([, query]) => query?.plateId === 2)
    expect(plateTwoRead).toBeGreaterThanOrEqual(0)
    // Back to plate 1, whose slots are in the choices read already, before plate 2 answers.
    await onlyPlate(user, 1)

    slow.release()
    await act(async () => {
      await reads.mock.results[plateTwoRead]!.value
    })
    expect(screen.getByTestId('filament-slot-2')).toBeInTheDocument()
  })
})

describe('PrintPicker · Plates of a 3MF', () => {
  // #2169, #3652 — the plate last ticked or unticked is the one the docked pane shows.
  it('shows the plate last clicked in the preview pane, and says so on its card', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true, name: 'Lid' },
          { index: 2, has_thumbnail: true, name: 'Base' },
        ]),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    const plates = await screen.findByTestId('plate-choice')
    // The pane is remounted for each plate, so it is found afresh each time.
    const label = () => within(screen.getByTestId('preview-pane')).getByTestId('preview-label')
    expect(label()).toHaveTextContent('Showing Lid')
    expect(within(plates).getByTestId('plate-previewed-1')).toHaveTextContent('Previewing')

    await user.click(within(plates).getByTestId('plate-2'))
    expect(label()).toHaveTextContent('Showing Base')
    expect(within(screen.getByTestId('preview-pane')).getByRole('img', { name: 'The plate' })).toHaveAttribute(
      'src',
      expect.stringContaining('/plates/2/'),
    )
    // Previewed is said in words on the card, not drawn as a second selection.
    expect(within(plates).getByTestId('plate-previewed-2')).toHaveTextContent('Previewing')
    expect(within(plates).queryByTestId('plate-previewed-1')).toBeNull()
    expect(within(plates).getByTestId('plate-2')).not.toBeChecked()
    expect(within(plates).getByTestId('plate-1')).toBeChecked()
  })

  // #3652 — one click target per card: the image and the name tick the same box.
  it('ticks a plate from anywhere on its card', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true, name: 'Lid' },
          { index: 2, has_thumbnail: true, name: 'Base' },
        ]),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    const plates = await screen.findByTestId('plate-choice')
    await user.click(within(within(plates).getByTestId('plate-card-2')).getByText('Base'))
    expect(within(plates).getByTestId('plate-2')).not.toBeChecked()
    await user.click(within(plates).getByTestId('plate-card-2').querySelector('img')!)
    expect(within(plates).getByTestId('plate-2')).toBeChecked()
  })

  it('does not ask which plate of a one-plate output to print', async () => {
    renderPicker()
    await loaded()
    expect(screen.queryByTestId('plate-choice')).not.toBeInTheDocument()
  })

  it('never GETs /filaments for plate 1 without all plates', async () => {
    // #525 finding 3: the msw mock's per-plate filtering in `handlers.ts` is only
    // safe because plate 1 without `all_plates` is seeded from the bulk
    // `choices.filaments` payload and never hits this route. Pin that directly.
    const reads = watch('GET', '/filaments')
    renderPicker()
    await loaded()
    expect(reads.urls).toHaveLength(0)
  })

  it('offers each plate of a multi-plate output, reading the slots of the one chosen', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: true },
        ]),
      ),
    )
    const reads = watch('GET', '/filaments')
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    const plates = await screen.findByTestId('plate-choice')
    expect(within(plates).getByTestId('plate-card-2').querySelector('img')).toHaveAttribute(
      'src',
      expect.stringContaining(`/outputs/${output.id}/plates/2/thumbnail`),
    )
    await user.click(within(plates).getByTestId('plate-1'))
    await waitFor(() => expect(reads.urls.at(-1)).toContain('plate_id=2'))
    expect(screen.getByTestId('plates-summary')).toHaveTextContent('Plate 2 (1 of 2)')
    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({ plate_id: 2, all_plates: false })
    expect(bodies[0]).not.toHaveProperty('plate_ids')
  })

  // #3652 — any set of plates, sent as one print request, reading only their slots.
  it('prints a set of plates as one request, reading only those plates’ slots', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
          { index: 3, has_thumbnail: false },
        ]),
      ),
    )
    const reads = watch('GET', '/filaments')
    const analyses = watch('POST', '/run', '/api/v1/analyzers/')
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    const plates = await screen.findByTestId('plate-choice')
    expect(screen.getByTestId('plates-summary')).toHaveTextContent('All 3 plates')

    await user.click(within(plates).getByTestId('plate-2'))
    expect(screen.getByTestId('plates-summary')).toHaveTextContent('Plates 1 and 3 (2 of 3). One queue item per plate.')
    await waitFor(() => expect(reads.urls.at(-1)).toContain('plate_ids=1&plate_ids=3'))
    await waitFor(() =>
      expect(analyses.bodies.at(-1)).toMatchObject({ request: { plate_ids: [1, 3], all_plates: false } }),
    )
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({ plate_id: 1, plate_ids: [1, 3], all_plates: false })
  })

  it('holds Print with no plate chosen, and All chooses every plate again', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: true },
        ]),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    const plates = await screen.findByTestId('plate-choice')
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).not.toBeNull()
    expect(vi.mocked(useAnalysis).mock.lastCall?.[1]).not.toBeNull()

    await user.click(within(plates).getByTestId('plates-none'))
    expect(screen.getByTestId('plates-summary')).toHaveTextContent('No plate chosen. Choose at least one to print.')
    expect(screen.getByTestId('run-print')).toBeDisabled()
    // #3762 review: no plate is checked or judged for a print that names none.
    expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).toBeNull()
    expect(vi.mocked(useAnalysis).mock.lastCall?.[1]).toBeNull()

    await user.click(within(plates).getByTestId('plates-all'))
    expect(screen.getByTestId('plates-summary')).toHaveTextContent('All 2 plates')
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
  })

  // #2249: a failed read of another plate's filaments holds Print, says so, and retries.
  it('holds Print after a failed filament read, says why, and reads again on Retry', async () => {
    let fail = true
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: true },
        ]),
      ),
      http.get('/api/v1/print/outputs/:id/filaments', () =>
        fail ? HttpResponse.json({ detail: 'Bambuddy is down.' }, { status: 503 }) : undefined,
      ),
    )
    const reads = watch('GET', '/filaments')
    const { user } = renderPicker()
    await screen.findByTestId('filaments-unavailable')
    await user.click(within(await screen.findByTestId('plate-choice')).getByTestId('plate-1'))

    const warning = await screen.findByTestId('filaments-unavailable')
    expect(warning).toHaveTextContent(
      'ScadBuddy could not read the filament inventory: Bambuddy is down. Print is unavailable until it loads.',
    )
    expect(screen.getByTestId('run-print')).toBeDisabled()

    fail = false
    const before = reads.urls.length
    await user.click(within(warning).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(reads.urls.length).toBe(before + 1))
    expect(reads.urls.at(-1)).toContain('plate_id=2')
    await waitFor(() => expect(screen.queryByTestId('filaments-unavailable')).toBeNull())
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
  })

  // #2823: without a plan the checks have nothing to judge, so they wait idle, not busy.
  it('sends no analysis and shows no busy checks while the filament read has failed', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: true },
        ]),
      ),
      http.get('/api/v1/print/outputs/:id/filaments', () =>
        HttpResponse.json({ detail: 'Bambuddy is down.' }, { status: 503 }),
      ),
    )
    const analyses = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    // Every plate prints by default, and their read fails at once.
    await screen.findByTestId('filaments-unavailable')
    await waitFor(() => expect(screen.getByTestId('print-checks')).toHaveAttribute('aria-busy', 'false'))
    const before = analyses.bodies.length

    await user.click(within(await screen.findByTestId('plate-choice')).getByTestId('plate-1'))
    const warning = await screen.findByTestId('filaments-unavailable')
    expect(within(warning).getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    const checks = screen.getByTestId('print-checks')
    await waitFor(() => expect(checks).toHaveAttribute('aria-busy', 'false'))
    expect(checks.querySelector('.animate-spin')).toBeNull()
    expect(analyses.bodies.slice(before)).toEqual([])
  })

  it("names a one-plate output's plate, with nothing to choose (#986)", async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () => HttpResponse.json([{ index: 1, has_thumbnail: true, name: 'Gear + Axle' }])),
    )
    renderPicker()
    await loaded()

    expect(await screen.findByTestId('single-plate')).toHaveTextContent('Plate: Gear + Axle')
    expect(screen.queryByTestId('plate-choice')).not.toBeInTheDocument()
  })

  it('says nothing about an unnamed single plate (#986)', async () => {
    server.use(http.get('/api/v1/outputs/:id/plates', () => HttpResponse.json([{ index: 1, has_thumbnail: true }])))
    renderPicker()
    await loaded()

    expect(screen.queryByTestId('single-plate')).not.toBeInTheDocument()
  })

  it('labels each plate by its name, with the number only as secondary text (#929)', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true, name: 'Body' },
          { index: 2, has_thumbnail: false, name: null },
        ]),
      ),
    )
    renderPicker()
    await loaded()

    const plates = await screen.findByTestId('plate-choice')
    expect(within(plates).getByRole('checkbox', { name: 'Body' })).toBeInTheDocument()
    const number = within(within(plates).getByTestId('plate-card-1')).getByText('Plate 1')
    expect(number).toHaveClass('text-muted-foreground', 'sb-num')
    // No name from the 3MF: "Plate N" is the label itself, the last resort.
    expect(within(plates).getByRole('checkbox', { name: 'Plate 2' })).toBeInTheDocument()
  })

  // #3652 — two plates of one name are told apart by their number.
  it('names plates that share a name by their number too', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true, name: 'Side' },
          { index: 2, has_thumbnail: true, name: 'Side' },
        ]),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    const plates = await screen.findByTestId('plate-choice')
    expect(within(plates).getByRole('checkbox', { name: 'Side (plate 2)' })).toBeInTheDocument()
    await user.click(within(plates).getByTestId('plate-2'))
    expect(screen.getByTestId('preview-label')).toHaveTextContent('Showing Side (plate 2)')
  })

  it('queues every plate by default (#3652)', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
    )
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await screen.findByTestId('plate-choice')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({ all_plates: true, plate_id: 1 })
  })

  it('reads every plate for all plates, not plate 1 alone', async () => {
    // #480: the default mock gives plate N only slot N and `all_plates` the union, so a
    // read that dropped `all_plates` would come back with slot 1 alone.
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
    )
    const reads = watch('GET', '/filaments')
    const { user } = renderPicker()
    await loaded()
    const plates = await screen.findByTestId('plate-choice')

    await user.click(within(plates).getByTestId('plate-1'))
    await waitFor(() => expect(screen.queryByTestId('filament-slot-1')).not.toBeInTheDocument())
    await user.click(within(plates).getByTestId('plates-all'))

    expect(await screen.findByTestId('filament-slot-1')).toBeInTheDocument()
    expect(screen.getByTestId('filament-slot-2')).toBeInTheDocument()
    expect(reads.urls.at(-1)).toContain('all_plates=true')
  })

  it('offers a row for a slot only a later plate uses when printing all plates', async () => {
    // Final review 1 / spec §2 step 1: plate 1 uses only slot 1, so the choices read
    // carries one row; "All plates" reads every plate's slots and slot 2 gets a spool.
    const plateOne = {
      ...choicesView.filaments,
      slots: (choicesView.filaments.slots ?? []).filter((slot) => slot.slot_id === 1),
      suggested: (choicesView.filaments.suggested ?? []).filter((c) => c.slot_id === 1),
    }
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({ ...choicesView, filaments: plateOne }),
      ),
      http.get('/api/v1/print/outputs/:id/filaments', ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get('all_plates') === 'true'
            ? choicesView.filaments
            : plateOne,
        ),
      ),
    )
    const reads = watch('GET', '/filaments')
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    expect(await screen.findByTestId('filament-slot-2')).toBeInTheDocument()
    expect(reads.urls.at(-1)).toContain('all_plates=true')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    const slots = (bodies[0]?.filament_plan as { slots: { slot_id: number }[] }).slots
    expect(slots.map((slot) => slot.slot_id).sort()).toEqual([1, 2])
  })

  it("drops the previous output's plates while the next output's load", async () => {
    // Both outputs are ones the mock knows, so the second's choices read lands and the
    // dialog stays up: only the reset can take the first output's plates away.
    const [firstFixture, secondFixture] = fixtures.outputs
    expect(firstFixture, 'fixtures.outputs[0]').toBeDefined()
    expect(secondFixture, 'fixtures.outputs[1]').toBeDefined()
    const first = { ...(firstFixture as Output), library_files: [] }
    const second = { ...(secondFixture as Output), library_files: [] }
    server.use(
      http.get('/api/v1/outputs/:id/plates', async ({ params }) => {
        if (params.id === second.id) await delay('infinite')
        return HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ])
      }),
    )
    const reads = watch('GET', '/choices')
    const { rerender } = renderPage(
      <PrintPicker open source={{ kind: 'output', output: first }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await screen.findByTestId('plate-choice')

    rerender(<PrintPicker open source={{ kind: 'output', output: second }} onClose={vi.fn()} onRan={vi.fn()} />)
    await waitFor(() => expect(reads.urls.at(-1)).toContain(`/print/outputs/${second.id}/choices`))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    expect(screen.queryByTestId('plate-choice')).not.toBeInTheDocument()
  })
})

describe('PrintPicker · Checks (#284)', () => {
  it('judges the request the dialog would print with, and again when a choice changes', async () => {
    const { bodies } = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0))
    expect(bodies.at(-1)).toMatchObject({
      target: { output_id: output.id },
      detail: 'advanced',
      request: {
        printer_id: 1,
        plate_id: 1,
        choices: { nozzles: [{ size: '0.4' }, { size: '0.4' }], bed_type: 'Textured PEI Plate' },
        filament_plan: { force_colour_match: true },
      },
    })
    expect(await screen.findByTestId('diagnostic-SB1003')).toBeVisible()

    await showAdvanced()
    await user.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    await waitFor(() =>
      expect(bodies.at(-1)).toMatchObject({
        request: { choices: { nozzles: [{ size: '0.2' }, { size: '0.2' }] } },
      }),
    )
  })

  it('judges an all-plates print on every plate, and a set of plates on those (#3652)', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
    )
    const { bodies } = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(bodies.at(-1)).toMatchObject({ request: { all_plates: true, plate_id: 1 } }))

    await user.click(within(await screen.findByTestId('plate-choice')).getByTestId('plate-1'))
    await waitFor(() =>
      expect(bodies.at(-1)).toMatchObject({ request: { all_plates: false, plate_id: 2 } }),
    )
  })

  it('leaves Print enabled when a check reports a problem', async () => {
    server.use(
      http.post('/api/v1/analyzers/run', async ({ request }) => {
        const body = (await request.json()) as { request: AnalysisRequest }
        return HttpResponse.json(
          analysisReport(output, body.request, [
            { ...openEdgesDiagnostic, id: 'SB1001', key: 'SB1001:part-2', severity: 'error' },
          ]),
        )
      }),
    )
    renderPicker()
    await loaded()
    expect(await screen.findByTestId('diagnostic-SB1001:part-2')).toHaveTextContent('Problem')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled()
  })
})

describe('PrintPicker · A library file (#313)', () => {
  const LIBRARY = { kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } } as const

  it('prints a library file through the library run and remembers per file', async () => {
    const run = vi.spyOn(api, 'runLibraryPrint')
    const remember = vi.spyOn(api, 'putLibraryChoices')
    const outputRun = vi.spyOn(api, 'runPrint')
    const modelRemember = vi.spyOn(api, 'putModelChoices')
    const { user } = renderPage(
      <PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await showAdvanced()
    // A library file is no model, so its options cannot be remembered per model.
    await user.click(screen.getByText('Options'))
    expect(await screen.findByLabelText('Remember for')).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'This model' })).toBeNull()

    await user.click(screen.getByRole('radio', { name: /0\.2 mm/ }))
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(run).toHaveBeenCalledWith(
      89,
      expect.objectContaining({ printer_id: expect.any(Number) }),
      expect.any(AbortSignal),
      expect.any(Function),
    )
    await waitFor(() =>
      expect(remember).toHaveBeenCalledWith(89, expect.objectContaining({ nozzles: expect.any(Array) })),
    )
    expect(outputRun).not.toHaveBeenCalled()
    expect(modelRemember).not.toHaveBeenCalled()
    // #1751 — followed as an output's print is, through the file's own progress route.
    expect(await screen.findByTestId('print-progress')).toHaveTextContent('Queue entry #8803')
    expect(screen.getByRole('button', { name: 'Open in queue' })).toBeInTheDocument()
  })

  it('opens on the one project all of its content is in, asking about every piece it names (#3651)', async () => {
    const asked: URLSearchParams[] = []
    server.use(
      http.get('/api/v1/print/projects/default', ({ request }) => {
        asked.push(new URL(request.url).searchParams)
        return HttpResponse.json({ project_id: 1, reason: 'content' })
      }),
    )
    const run = vi.spyOn(api, 'runLibraryPrint')
    const { user } = renderPage(
      <PrintPicker open source={LIBRARY} content={{ libraryFileIds: [89, 67] }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()

    // "project 1" until the project list has answered with its name.
    await waitFor(() => expect(screen.getByTestId('print-filed-under')).toHaveTextContent('Filed under: Reagan Keychain'))
    expect(asked[0]?.getAll('library_file_id')).toEqual(['89', '67'])
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(run).toHaveBeenCalledWith(
      89,
      expect.objectContaining({ project_id: 1 }),
      expect.any(AbortSignal),
      expect.any(Function),
    )
  })

  it('prints into a library folder chosen in place of a project (#3651)', async () => {
    const run = vi.spyOn(api, 'runLibraryPrint')
    const { user } = renderPage(<PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    const list = await openPicker(user, await screen.findByTestId('project-select'))
    await user.click(within(list).getByTestId('folder-option-1'))

    expect(screen.getByTestId('project-select')).toHaveTextContent('Folder: MakerWorld')
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    const body = run.mock.calls[0]?.[1]
    expect(body).toMatchObject({ folder_id: 1 })
    expect(body).not.toHaveProperty('project_id')
  })

  it('files a Simple-mode print under the default project, with no picker shown (#768)', async () => {
    await api.putSettings({ last_project_id: 2 })
    const run = vi.spyOn(api, 'runLibraryPrint')
    const { user } = renderPage(
      <PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()

    expect(screen.getByRole('switch', { name: 'Advanced' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByTestId('project-select')).toBeNull()
    const print = screen.getByRole('button', { name: /^Print$/ })
    await waitFor(() => expect(print).toBeEnabled())
    await user.click(print)
    await screen.findByTestId('queued-items')
    expect(run).toHaveBeenCalledWith(
      89,
      expect.objectContaining({ project_id: 2 }),
      expect.any(AbortSignal),
      expect.any(Function),
    )
  })

  it('reopens on the spools this file last printed with', async () => {
    server.use(
      http.get('/api/v1/print/library/89/choices', () =>
        HttpResponse.json({
          ...choicesView,
          model_choices: {
            printer_id: 1,
            // Slot 1's suggestion is 21; 26 is in the inventory and the same blue, 99999
            // is not in the inventory.
            filament_plan: [
              { slot_id: 1, spool_id: 26 },
              { slot_id: 2, spool_id: 99999 },
            ],
          },
        }),
      ),
    )
    renderPage(<PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />)
    await loaded()
    expect(within(screen.getByTestId('filament-slot-1')).getByTestId('spool-26')).toBeChecked()
    // A remembered spool that is no longer in the inventory falls back to the suggestion.
    const suggested = choicesView.filaments.suggested?.find((c) => c.slot_id === 2)?.spool_id
    expect(within(screen.getByTestId('filament-slot-2')).getByTestId(`spool-${suggested}`)).toBeChecked()
  })

  it('carries nothing of an output over when the source becomes a library file', async () => {
    server.use(
      http.get('/api/v1/outputs/:id/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: false },
          { index: 2, has_thumbnail: false },
        ]),
      ),
    )
    const reads = watch('GET', '/choices')
    const { bodies, urls } = watch('POST', '/run')
    const first = fixtures.outputs[0] as Output
    const { user, rerender } = renderPage(
      <PrintPicker open source={{ kind: 'output', output: first }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()

    // A changed spool, a plate, a preset override and an option, all for the output.
    await user.click(screen.getByTestId('change-slot-2'))
    await user.click(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-22'))
    await onlyPlate(user, 2)
    await user.click(screen.getByRole('switch', { name: /advanced/i }))
    // Plate 2 uses only slot 2 (#480's mock), so the override is slot 2's.
    await pick(user, await screen.findByLabelText('Filament preset for slot 2'), 'cloud:GFSB00_22')
    await user.click(screen.getByText('Options'))
    await pick(user, await screen.findByLabelText('Timelapse'), 'true')

    rerender(<PrintPicker open source={LIBRARY} onClose={vi.fn()} onRan={vi.fn()} />)
    await waitFor(() => expect(reads.urls.at(-1)).toContain('/print/library/89/choices'))
    await loaded()
    await waitFor(() => expect(screen.queryByTestId('plate-choice')).not.toBeInTheDocument())
    expect(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-27')).toBeChecked()

    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(urls).toEqual([expect.stringContaining('/print/library/89/run')])
    // toMatchObject would take `{}` as "any object": the cleared halves are compared exactly.
    const body = bodies[0] as { options: unknown; choices: { filament_overrides: unknown } }
    expect(body).toMatchObject({
      plate_id: 1,
      all_plates: false,
      filament_plan: { slots: expect.arrayContaining([{ slot_id: 2, spool_id: 27 }]) },
    })
    expect(body.options).toEqual({})
    expect(body.choices.filament_overrides).toEqual({})
  })
})

describe('PrintPicker · rack nozzle (#836)', () => {
  const rack = {
    group_id: null,
    position: 3,
    reason: 'already loaded with this color',
    unsafe_material: false,
    glow_unchecked: false,
    options: [
      { position: 2, nozzle_diameter: '0.4', flow: 'standard', color: '#00629B', nozzle_type: 'HS01', material: null, prints: 4, print_seconds: 7200 },
      { position: 3, nozzle_diameter: '0.4', flow: 'standard', color: '#FF6A13', nozzle_type: 'HS01', material: null, prints: 0, print_seconds: 0 },
    ],
  }

  it('shows the pick and the unsafe-material warning in Simple mode without holding Print', async () => {
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({
          errors: [],
          warnings: [{ kind: 'rack-unsafe-material', slot_id: null, message: 'No hardened 0.4 nozzle in the rack for PLA-CF; position 3 is not known to be hardened.' }],
          rack: { ...rack, unsafe_material: true },
        }),
      ),
    )
    renderPicker()
    await loaded()
    expect(await screen.findByTestId('rack-nozzle-line')).toHaveTextContent('position 3 (0.4 Standard)')
    expect(await screen.findByTestId('print-verdict-warning')).toHaveTextContent('No hardened 0.4 nozzle')
    expect(screen.getByTestId('run-print')).toBeEnabled()
  })

  it('sends a hand-picked position and the chosen algorithm, and remembers the algorithm', async () => {
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const runs = watch('POST', '/run')
    const checks = watch('POST', '/check')
    const puts = watch('PUT', '/rack-algorithm')
    renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'newest_first')
    fireEvent.click(screen.getByTestId('rack-position-2'))
    await waitFor(() =>
      expect(checks.bodies.at(-1)).toMatchObject({ rack_position: 2, rack_algorithm: 'newest_first' }),
    )
    await pressPrint()

    await waitFor(() => expect(runs.bodies.length).toBe(1))
    expect(runs.bodies[0]).toMatchObject({ rack_position: 2, rack_algorithm: 'newest_first' })
    expect(puts.bodies).toEqual([{ algorithm: 'newest_first', version: expect.any(Number) }])
  })

  it("never builds a check of one printer with another's hand-picked nozzle (#4347)", async () => {
    // As the algorithm above: a rack position is the printer's own, cleared on a switch.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    await waitFor(() => expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).toMatchObject({ rack_position: 2 }))
    vi.mocked(usePrintCheck).mockClear()
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).toMatchObject({ printer_id: 2 }))
    const built = vi.mocked(usePrintCheck).mock.calls.map(([, request]) => request)
    expect(built.filter((request) => request?.printer_id === 2)).not.toContainEqual(
      expect.objectContaining({ rack_position: 2 }),
    )
  })

  it('never builds a check with a hand-picked nozzle once Advanced is left (#4361 review)', async () => {
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    await waitFor(() => expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).toMatchObject({ rack_position: 2 }))
    vi.mocked(usePrintCheck).mockClear()
    fireEvent.click(screen.getByRole('switch', { name: 'Advanced' }))
    await waitFor(() => expect(screen.queryByTestId('rack-position-2')).not.toBeInTheDocument())
    const built = vi.mocked(usePrintCheck).mock.calls.map(([, request]) => request)
    expect(built).not.toContainEqual(expect.objectContaining({ rack_position: 2 }))
  })

  it('goes back to Automatic when the nozzle size changes', async () => {
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    expect(screen.getByTestId('rack-position-2')).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    await waitFor(() => expect(screen.getByTestId('rack-position-auto')).toBeChecked())
  })

  it('keeps the rack step on screen when the hand pick is refused, and holds Print', async () => {
    server.use(
      http.post('/api/v1/print/outputs/:id/check', async ({ request }) => {
        const body = (await request.json()) as { rack_position?: number | null }
        return HttpResponse.json(
          body.rack_position === 2
            ? { errors: ['Rack position 2 holds a 0.4 Standard nozzle, not the 0.2 this print needs.'], warnings: [], rack }
            : { errors: [], warnings: [], rack },
        )
      }),
    )
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    expect(await screen.findByTestId('print-verdict-error')).toHaveTextContent(/Rack position 2 holds/)
    expect(screen.getByLabelText('Rack nozzle position')).toBeInTheDocument()
    expect(screen.getByTestId('run-print')).toBeDisabled()

    fireEvent.click(screen.getByTestId('rack-position-auto'))
    await waitFor(() => expect(screen.queryByTestId('print-verdict-error')).toBeNull())
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
  })

  it('drops a hand pick the check no longer offers, so it is never sent unseen', async () => {
    // claude-review on #1043, finding 3: the re-check with the pick comes back without
    // the rack (unreadable this time), so the step and its select vanish.
    server.use(
      http.post('/api/v1/print/outputs/:id/check', async ({ request }) => {
        const body = (await request.json()) as { rack_position?: number | null }
        return HttpResponse.json({ errors: [], warnings: [], rack: body.rack_position === 2 ? null : rack })
      }),
    )
    const runs = watch('POST', '/run')
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_position: 2 }))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_position: null }))
    await pressPrint()

    await waitFor(() => expect(runs.bodies.length).toBe(1))
    expect(runs.bodies[0]).toMatchObject({ rack_position: null })
  })

  it('drops a hand pick whose position a re-check no longer lists', async () => {
    let options = rack.options
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack: { ...rack, options } })))
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_position: 2 }))
    options = rack.options.filter((option) => option.position !== 2)
    pickAlgorithm(screen.getByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_algorithm: 'oldest_first' }))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_position: null }))
    expect(screen.getByTestId('rack-position-auto')).toBeChecked()
  })

  it('says when the algorithm could not be remembered, and still prints with it', async () => {
    // claude-review on #1043, finding 3: a failed PUT was swallowed.
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })),
      http.put('/api/v1/print/printers/:id/rack-algorithm', () =>
        HttpResponse.json({ title: 'Service Unavailable', status: 503 }, { status: 503 }),
      ),
    )
    const runs = watch('POST', '/run')
    renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    expect(await screen.findByTestId('rack-algorithm-unsaved')).toHaveTextContent(
      'Not remembered for this printer',
    )
    await pressPrint()
    await waitFor(() => expect(runs.bodies.length).toBe(1))
    expect(runs.bodies[0]).toMatchObject({ rack_algorithm: 'oldest_first' })
  })

  it("never sends one printer's algorithm for another", async () => {
    // claude-review on #1043, finding 4: after a printer switch, the old printer's
    // algorithm went out until the new choices arrived, overriding the remembered one.
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })),
      // Printer 2's choices arrive late: the window the old algorithm leaked through.
      http.get('/api/v1/print/outputs/:id/choices', async ({ request }) => {
        const asked = new URL(request.url).searchParams.get('printer_id')
        if (asked === '2') await delay(400)
        return HttpResponse.json({ ...choicesView, printer_id: asked === null ? choicesView.printer_id : Number(asked) })
      }),
    )
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_algorithm: 'oldest_first' }))
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ printer_id: 2 }))
    expect(checks.bodies.filter((b) => (b as { printer_id?: number }).printer_id === 2)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ rack_algorithm: 'oldest_first' })]),
    )
  })

  it("never builds a check of one printer with another's algorithm (#4347)", async () => {
    // The check is debounced, so the test above sees only the requests sent. A request
    // built for a render is sent if nothing replaces it within the debounce, and under load
    // the render that clears the old printer's algorithm came later than that (#4347):
    // so no render may build one.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() =>
      expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).toMatchObject({ rack_algorithm: 'oldest_first' }),
    )
    vi.mocked(usePrintCheck).mockClear()
    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(vi.mocked(usePrintCheck).mock.lastCall?.[1]).toMatchObject({ printer_id: 2 }))
    const built = vi.mocked(usePrintCheck).mock.calls.map(([, request]) => request)
    expect(built.filter((request) => request?.printer_id === 2)).not.toContainEqual(
      expect.objectContaining({ rack_algorithm: 'oldest_first' }),
    )
  })

  it('forgets the chosen algorithm and its failed save when the dialog is closed', async () => {
    // #1084: close() reset the hand pick but not the algorithm, so a reopen on the same
    // printer sent the old session's choice and still said it was not remembered.
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })),
      http.put('/api/v1/print/printers/:id/rack-algorithm', () =>
        HttpResponse.json({ title: 'Service Unavailable', status: 503 }, { status: 503 }),
      ),
    )
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await screen.findByTestId('rack-algorithm-unsaved')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await loaded()
    expect(screen.queryByTestId('rack-algorithm-unsaved')).toBeNull()
    await pressPrint()
    await waitFor(() => expect(runs.bodies.length).toBe(1))
    expect(runs.bodies[0]).toMatchObject({ rack_algorithm: null })
  })

  it('ignores a save that fails after the dialog was closed', async () => {
    // #1086 review: a PUT still in flight at close() would land its failure on the next
    // session and say an algorithm nobody chose there was not remembered.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })),
      http.put('/api/v1/print/printers/:id/rack-algorithm', async () => {
        await held
        return HttpResponse.json({ title: 'Service Unavailable', status: 503 }, { status: 503 })
      }),
    )
    const saves: Promise<unknown>[] = []
    const put = api.putPrinterRackAlgorithm.bind(api)
    vi.spyOn(api, 'putPrinterRackAlgorithm').mockImplementation((...args) => {
      const save = put(...args)
      saves.push(save)
      return save
    })
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() => expect(saves.length).toBe(1))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await loaded()
    // close() puts the dialog back in Simple mode, which has no rack step.
    expect(screen.queryByLabelText('Rack algorithm')).toBeNull()
    await showAdvanced()
    await screen.findByLabelText('Rack algorithm')
    release()
    // The picker's own .catch was chained first, so it has run once this settles.
    await act(() => Promise.allSettled(saves))
    expect(screen.queryByTestId('rack-algorithm-unsaved')).toBeNull()
  })

  it('shows a save that lands after a close and reopen, and leaves it to the server', async () => {
    // #1086 review: the reopened dialog read the old algorithm before the save landed, so
    // it labelled one the backend no longer used. It re-reads the choices, and sends no
    // choice of its own: the stored one is the server's to apply.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    // The printer's stored algorithm, as the choices read reports it.
    let stored = 'least_used'
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () => HttpResponse.json({ ...choicesView, rack_algorithm: stored })),
      http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })),
      http.put('/api/v1/print/printers/:id/rack-algorithm', async () => {
        await held
        stored = 'oldest_first'
        return HttpResponse.json({ algorithm: 'oldest_first' })
      }),
    )
    const saves: Promise<unknown>[] = []
    const put = api.putPrinterRackAlgorithm.bind(api)
    vi.spyOn(api, 'putPrinterRackAlgorithm').mockImplementation((...args) => {
      const save = put(...args)
      saves.push(save)
      return save
    })
    const checks = watch('POST', '/check')
    const choiceReads = watch('GET', '/choices')
    const { user } = renderReopenable()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() => expect(saves.length).toBe(1))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await loaded()
    await showAdvanced()
    const select = await screen.findByLabelText<HTMLSelectElement>('Rack algorithm')
    expect(select).toHaveTextContent('Least used')
    // What the reopened dialog sets before the save lands must survive it.
    await pick(user, screen.getByLabelText('Plate'), 'Engineering Plate')
    fireEvent.click(screen.getByTestId('change-slot-2'))
    const spool = within(screen.getByTestId('filament-slot-2')).getByTestId('spool-22')
    fireEvent.click(spool)
    expect(spool).toBeChecked()
    const reads = choiceReads.urls.length
    release()
    await act(() => Promise.allSettled(saves))

    await waitFor(() => expect(select).toHaveTextContent('Oldest first'))
    expect(screen.getByLabelText('Plate')).toHaveTextContent('Engineering Plate')
    expect(within(screen.getByTestId('filament-slot-2')).getByTestId('spool-22')).toBeChecked()
    expect(choiceReads.urls.length).toBe(reads)
    expect(checks.bodies.at(-1)).toMatchObject({ rack_algorithm: null })

    // A third open reads the choices again, which now carry the saved algorithm.
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await loaded()
    await showAdvanced()
    const third = await screen.findByLabelText<HTMLSelectElement>('Rack algorithm')
    await waitFor(() => expect(third).toHaveTextContent('Oldest first'))
  })

  /** Holds each algorithm PUT until the test answers it, in any order. */
  function heldSaves() {
    /** Answers each save, by the order its `version` was first sent. */
    const answers: ((status: number) => void)[] = []
    /** The `version` each save was sent with, in the order sent, each once. */
    const versions: number[] = []
    // Every PUT the handler holds for each save, and the answer once given. A save can
    // reach the handler twice: the test setup resends one MSW let through after an aborted
    // request (src/test/resend.ts), and here the handler had seen that one too, so a count
    // of PUTs read three for two saves. A save is its version, which a resend repeats.
    const held: ((status: number) => void)[][] = []
    const given: (number | undefined)[] = []
    /** Every PUT the handler has seen, a resend included. */
    let seen = 0
    // The printer's stored algorithm, as the choices read reports it.
    let stored = 'least_used'
    // While set, each choices read answers with what was stored when it started, but only
    // once the test releases it.
    let holdReads = false
    const heldReads: (() => void)[] = []
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async ({ request }) => {
        const asked = new URL(request.url).searchParams.get('printer_id')
        const printer_id = asked === null ? choicesView.printer_id : Number(asked)
        const rack_algorithm = stored
        if (holdReads) await new Promise<void>((resolve) => heldReads.push(resolve))
        return HttpResponse.json({ ...choicesView, printer_id, rack_algorithm })
      }),
      http.put('/api/v1/print/printers/:id/rack-algorithm', async ({ request }) => {
        const { algorithm, version } = (await request.json()) as { algorithm: string; version: number }
        seen += 1
        let index = versions.indexOf(version)
        if (index === -1) {
          index = versions.push(version) - 1
          held.push([])
          answers.push((status) => {
            given[index] = status
            held[index]?.splice(0).forEach((resolve) => resolve(status))
          })
        }
        const status = await new Promise<number>((resolve) => {
          const answered = given[index]
          if (answered === undefined) held[index]?.push(resolve)
          else resolve(answered)
        })
        if (status !== 200) return HttpResponse.json({ title: 'Service Unavailable', status }, { status })
        stored = algorithm
        return HttpResponse.json({ algorithm })
      }),
    )
    const saves: Promise<unknown>[] = []
    const put = api.putPrinterRackAlgorithm.bind(api)
    vi.spyOn(api, 'putPrinterRackAlgorithm').mockImplementation((...args) => {
      const save = put(...args)
      saves.push(save)
      return save
    })
    /** Answer the `index`th save with `status`. */
    const answer = (index: number, status: number) => answers[index]?.(status)
    const holdChoiceReads = (hold: boolean) => {
      holdReads = hold
    }
    /** Answer every held choices read. */
    const releaseReads = () => heldReads.splice(0).forEach((resolve) => resolve())
    /** What the printer stores now. */
    const storedNow = () => stored
    const puts = () => seen
    return { answers, answer, saves, versions, puts, heldReads, holdChoiceReads, releaseReads, stored: storedNow }
  }

  /** One save's PUT, as the dialog sends it, for the tests of the fake below. */
  const sendSave = () =>
    fetch('/api/v1/print/printers/1/rack-algorithm', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ algorithm: 'oldest_first', version: 7 }),
    })

  it('counts a save its handler sees twice once, and answers both while held', async () => {
    // What the test setup's resend can do (see heldSaves): one save, two PUTs, both held
    // by the handler when the save is answered.
    const { answers, answer, versions, puts } = heldSaves()
    const first = sendSave()
    const resent = sendSave()
    await waitFor(() => expect(puts()).toBe(2))
    expect(answers).toHaveLength(1)
    answer(0, 200)
    expect((await first).status).toBe(200)
    expect((await resent).status).toBe(200)
    expect(versions).toEqual([7])
  })

  it('answers a resent save that arrives after the save was answered', async () => {
    const { answers, answer, puts } = heldSaves()
    const first = sendSave()
    await waitFor(() => expect(puts()).toBe(1))
    answer(0, 200)
    expect((await first).status).toBe(200)
    // The resend comes after: answered as the save was, not held for an answer.
    expect((await sendSave()).status).toBe(200)
    expect(puts()).toBe(2)
    expect(answers).toHaveLength(1)
  })

  it('lets only the latest of two saves say it was not remembered', async () => {
    // #1086 review: an earlier save failing after a later one succeeded said the later
    // choice was not remembered.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves } = heldSaves()
    renderPicker()
    await loaded()
    await showAdvanced()
    const select = await screen.findByLabelText('Rack algorithm')
    pickAlgorithm(select, 'oldest_first')
    pickAlgorithm(select, 'least_used')
    await waitFor(() => expect(answers.length).toBe(1))

    answer(0, 503)
    await waitFor(() => expect(answers.length).toBe(2))
    answer(1, 200)
    await act(() => Promise.allSettled(saves))
    expect(screen.queryByTestId('rack-algorithm-unsaved')).toBeNull()
  })

  it('shows what two saves landing after a close and reopen left stored', async () => {
    // #1086 review: the first to arrive was adopted, and the later choice then ignored.
    const checks = watch('POST', '/check')
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves } = heldSaves()
    const { user } = renderReopenable()
    await loaded()
    await showAdvanced()
    const first = await screen.findByLabelText('Rack algorithm')
    pickAlgorithm(first, 'oldest_first')
    pickAlgorithm(first, 'bambuddy')
    await waitFor(() => expect(answers.length).toBe(1))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await loaded()
    await showAdvanced()
    const select = await screen.findByLabelText<HTMLSelectElement>('Rack algorithm')
    answer(0, 200)
    await waitFor(() => expect(answers.length).toBe(2))
    answer(1, 200)
    await act(() => Promise.allSettled(saves))

    await waitFor(() => expect(select).toHaveTextContent('Let Bambuddy pick'))
    expect(checks.bodies.at(-1)).toMatchObject({ rack_algorithm: null })
  })

  it('sends a save only once the one before it is answered, so the last choice is stored', async () => {
    // #1086 review: two PUTs in flight at once could be applied in either order, leaving
    // the printer on a choice the user had replaced.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves, stored } = heldSaves()
    renderPicker()
    await loaded()
    await showAdvanced()
    const select = await screen.findByLabelText('Rack algorithm')
    pickAlgorithm(select, 'oldest_first')
    pickAlgorithm(select, 'bambuddy')
    await waitFor(() => expect(answers.length).toBe(1))
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(answers.length).toBe(1)

    answer(0, 200)
    await waitFor(() => expect(answers.length).toBe(2))
    answer(1, 200)
    await act(() => Promise.allSettled(saves))
    expect(stored()).toBe('bambuddy')
  })

  it('sends growing versions and treats a 409 for its superseded save as nothing to report', async () => {
    // #1216: the server refuses a save older than the stored one with 409, so a newer save
    // won and the dialog has nothing to say about it.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves, versions } = heldSaves()
    renderPicker()
    await loaded()
    await showAdvanced()
    const select = await screen.findByLabelText('Rack algorithm')
    pickAlgorithm(select, 'oldest_first')
    pickAlgorithm(select, 'bambuddy')
    await waitFor(() => expect(answers.length).toBe(1))
    answer(0, 200)
    await waitFor(() => expect(answers.length).toBe(2))
    answer(1, 409)
    await act(() => Promise.allSettled(saves))
    expect(versions).toHaveLength(2)
    expect(versions[1]).toBeGreaterThan(versions[0] ?? Infinity)
    expect(screen.queryByTestId('rack-algorithm-unsaved')).toBeNull()
  })

  it('counts a save that never answers as not remembered, and sends the next one', async () => {
    // #1086 review: saves go one at a time, so one PUT left unanswered held every later
    // save back for the life of the page, with nothing shown.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves, stored } = heldSaves()
    const timeoutMs = rackAlgorithmSave.timeoutMs
    rackAlgorithmSave.timeoutMs = 100
    try {
      renderPicker()
      await loaded()
      await showAdvanced()
      const select = await screen.findByLabelText('Rack algorithm')
      pickAlgorithm(select, 'oldest_first')
      expect(await screen.findByTestId('rack-algorithm-unsaved')).toBeInTheDocument()

      // Only the first save is meant to run out of time. Each save reads the timeout as it
      // starts: at 100 ms the second, answered below, also timed out whenever its answer
      // took that long to arrive under load, and the dialog showed it as not remembered.
      rackAlgorithmSave.timeoutMs = timeoutMs
      pickAlgorithm(select, 'bambuddy')
      await waitFor(() => expect(answers.length).toBe(2))
      answer(1, 200)
      await act(() => Promise.allSettled(saves))
      expect(stored()).toBe('bambuddy')
      expect(screen.queryByTestId('rack-algorithm-unsaved')).toBeNull()
    } finally {
      rackAlgorithmSave.timeoutMs = timeoutMs
    }
  })

  it('keeps showing a save that lands while the reopened dialog is still reading', async () => {
    // #1086 review: a choices read that started before the save landed answered with the
    // old algorithm and cleared the save's label, so the dialog showed least_used while the
    // print used oldest_first.
    const checks = watch('POST', '/check')
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves, heldReads, holdChoiceReads, releaseReads } = heldSaves()
    const { user } = renderReopenable()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() => expect(answers.length).toBe(1))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    holdChoiceReads(true)
    await user.click(screen.getByRole('button', { name: 'Reopen' }))
    await waitFor(() => expect(heldReads.length).toBe(1))
    answer(0, 200)
    await act(() => Promise.allSettled(saves))
    holdChoiceReads(false)
    releaseReads()

    await loaded()
    await showAdvanced()
    const select = await screen.findByLabelText<HTMLSelectElement>('Rack algorithm')
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_algorithm: null }))
    expect(select).toHaveTextContent('Oldest first')
  })

  it('shows a save on another printer nowhere, and leaves this one alone', async () => {
    // #1086 review: a save on printer 1 landing after a switch to printer 2 re-read
    // printer 2's choices and reset what had been set there.
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const { answers, answer, saves } = heldSaves()
    const choiceReads = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    pickAlgorithm(await screen.findByLabelText('Rack algorithm'), 'oldest_first')
    await waitFor(() => expect(answers.length).toBe(1))

    await pick(user, screen.getByLabelText('Printer'), '2')
    await waitFor(() => expect(screen.getByLabelText('Printer')).toHaveTextContent('3DP-77A-114'))
    await loaded()
    const select = await screen.findByLabelText<HTMLSelectElement>('Rack algorithm')
    await waitFor(() => expect(select).toHaveTextContent('Least used'))
    await pick(user, screen.getByLabelText('Plate'), 'Engineering Plate')
    const reads = choiceReads.urls.length
    answer(0, 200)
    await act(() => Promise.allSettled(saves))

    expect(select).toHaveTextContent('Least used')
    expect(screen.getByLabelText('Plate')).toHaveTextContent('Engineering Plate')
    expect(choiceReads.urls.length).toBe(reads)
  })

  it('drops the hand pick when going back to Simple, which cannot show it', async () => {
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [], warnings: [], rack })))
    const runs = watch('POST', '/run')
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await showAdvanced()
    fireEvent.click(await screen.findByTestId('rack-position-2'))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_position: 2 }))
    fireEvent.click(screen.getByRole('switch', { name: 'Advanced' }))
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ rack_position: null }))
    await pressPrint()

    await waitFor(() => expect(runs.bodies.length).toBe(1))
    expect(runs.bodies[0]).toMatchObject({ rack_position: null })
    await waitFor(() => expect(runs.answered).toBe(1))
  })
})

describe('PrintPicker · Slicer defaults from the template (#1294)', () => {
  const SETTINGS = { enable_prime_tower: '1', enable_support: '0', ironing_type: 'top' }

  it('lists them read-only in Advanced, by readable name', async () => {
    renderPicker({ printSettings: SETTINGS })
    await loaded()
    expect(screen.queryByRole('region', { name: 'Slicer defaults from this template' })).toBeNull()

    await showAdvanced()
    const list = screen.getByRole('region', { name: 'Slicer defaults from this template' })
    expect(within(list).getByText('Prime tower').nextElementSibling).toHaveTextContent('On')
    expect(within(list).getByText('Supports').nextElementSibling).toHaveTextContent('Off')
    // A key with no readable name shows as itself.
    expect(within(list).getByText('ironing_type').nextElementSibling).toHaveTextContent('top')
    expect(within(list).queryByRole('textbox')).toBeNull()
    expect(within(list).queryByRole('combobox')).toBeNull()
  })

  // #2112: every key a template may set has a name; brim width has its unit.
  it('names the brim width, in millimetres', async () => {
    renderPicker({ printSettings: { brim_width: '5', brim_type: 'outer_only' } })
    await loaded()
    await showAdvanced()
    const list = screen.getByRole('region', { name: 'Slicer defaults from this template' })
    expect(within(list).getByText('Brim width').nextElementSibling).toHaveTextContent('5 mm')
    expect(within(list).queryByText('brim_width')).toBeNull()
  })

  it('names the support angle in degrees and the build-plate-only switch (#1899)', async () => {
    renderPicker({ printSettings: { support_threshold_angle: '25', support_on_build_plate_only: '1' } })
    await loaded()
    await showAdvanced()
    const list = screen.getByRole('region', { name: 'Slicer defaults from this template' })
    expect(within(list).getByText('Support threshold angle').nextElementSibling).toHaveTextContent(/^25°$/)
    expect(within(list).getByText('Supports on the build plate only').nextElementSibling).toHaveTextContent(/^On$/)
    expect(within(list).queryByText('support_threshold_angle')).toBeNull()
  })

  // #2112: a sequence picked in the step above replaces the template's, so the list says so.
  it("marks the template's print sequence overridden once one is picked above", async () => {
    const { user } = renderPicker({ printSettings: { print_sequence: 'by layer' } })
    await loaded()
    await showAdvanced()
    const list = screen.getByRole('region', { name: 'Slicer defaults from this template' })
    const value = () => within(list).getByText('Print sequence').nextElementSibling
    expect(value()).toHaveTextContent(/^by layer$/)

    await pick(user, screen.getByRole('combobox', { name: 'Print sequence' }), 'by object')
    expect(value()).toHaveTextContent('by layer (overridden above)')
    expect(value()?.querySelector('del')).toHaveTextContent('by layer')

    await pick(user, screen.getByRole('combobox', { name: 'Print sequence' }), '')
    expect(value()).toHaveTextContent(/^by layer$/)
  })

  // #9476 — History, an arranged output and an order item pass none: the dialog reads them.
  it("reads them from the output's model when the caller passes none", async () => {
    server.use(
      http.get('/api/v1/models/:slug', ({ params }) =>
        params['slug'] === output.slug ? HttpResponse.json({ slug: output.slug, name: 'Model', print_settings: SETTINGS }) : undefined,
      ),
    )
    renderPicker()
    await loaded()
    await showAdvanced()
    const list = await screen.findByRole('region', { name: 'Slicer defaults from this template' })
    expect(within(list).getByText('ironing_type').nextElementSibling).toHaveTextContent('top')
  })

  it('shows nothing for a template with none', async () => {
    renderPicker({ printSettings: {} })
    await loaded()
    await showAdvanced()
    expect(screen.queryByRole('region', { name: 'Slicer defaults from this template' })).toBeNull()
  })

  it('shows nothing for a library file, which has no ScadBuddy template', async () => {
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'library', file: { id: 89, filename: 'bag-clip.3mf' } }}
        onClose={vi.fn()}
        onRan={vi.fn()}
        printSettings={SETTINGS}
      />,
    )
    await loaded()
    await showAdvanced()
    expect(screen.queryByRole('region', { name: 'Slicer defaults from this template' })).toBeNull()
  })
})

describe('PrintPicker · a sliced library file (#2671)', () => {
  const SLICED = { kind: 'library', file: { id: 104, filename: 'bag-clip.gcode.3mf' } } as const

  function renderSliced() {
    return renderPage(<PrintPicker open source={SLICED} onClose={vi.fn()} onRan={vi.fn()} />)
  }

  it('shows what it was sliced for, read-only, in place of the slicer steps', async () => {
    const previews = watch('POST', '/preview-slice')
    renderSliced()
    await loaded()
    const settings = await screen.findByTestId('sliced-settings')
    expect(settings).toHaveTextContent('Bambu Lab H2C')
    expect(settings).toHaveTextContent('0.4 mm')
    expect(settings).toHaveTextContent('0.20mm Standard @BBL H2C')
    expect(settings).toHaveTextContent('Textured PEI Plate')
    // Advanced still offers the print options, project and copies, but no slicer step.
    fireEvent.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(await screen.findByLabelText('Copies')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: /nozzles/i })).toBeNull()
    expect(screen.queryByRole('group', { name: /quality/i })).toBeNull()
    expect(screen.queryByTestId('plate-preview-open')).toBeNull()
    // Bambu Studio's own estimate stands in for a background slice, which it never gets.
    expect(await screen.findByTestId('slice-time')).toHaveTextContent('45')
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    expect(previews.urls).toEqual([])
    // #4433: a sliced file is never sliced again, so the pane offers no Reslice.
    expect(screen.queryByRole('button', { name: 'Slice again' })).toBeNull()
  })

  // #9476 — Quote is held for a sliced file, and the footer says why.
  it('holds Quote for a sliced file and says why', async () => {
    renderPage(
      <PrintPicker
        open
        source={SLICED}
        onClose={vi.fn()}
        onRan={vi.fn()}
        quote={{ orderId: 'o', itemId: 'i', filaments: {}, start: vi.fn() }}
      />,
    )
    await loaded()
    expect(await screen.findByTestId('footer-blocking')).toHaveTextContent(
      'This file is sliced already, so it cannot be sliced again here.',
    )
    expect(screen.getByTestId('run-quote')).toBeDisabled()
  })

  it('never sends a remembered print sequence it does not show (#4970)', async () => {
    const view = (await (await fetch('/api/v1/print/library/104/choices')).json()) as Record<string, unknown>
    server.use(
      http.get('/api/v1/print/library/104/choices', () =>
        HttpResponse.json({
          ...view,
          model_choices: { printer_id: null, filament_plan: [], print_sequence: 'by object' },
        }),
      ),
    )
    const runs = watch('POST', '/run', '/api/v1/print/library/')
    const { user } = renderSliced()
    await loaded()
    expect(screen.getByRole('switch', { name: 'Advanced' })).toHaveAttribute('aria-checked', 'false')
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    expect(runs.bodies[0]).not.toHaveProperty('print_sequence')
  })

  it('prints through the library run with the spools chosen', async () => {
    const runs = watch('POST', '/run', '/api/v1/print/library/')
    const { user } = renderSliced()
    await loaded()
    await pressPrint(user)
    await waitFor(() => expect(runs.urls).toHaveLength(1))
    expect(runs.urls[0]).toContain('/print/library/104/run')
    expect((runs.bodies[0]?.filament_plan as { slots: unknown[] }).slots.length).toBeGreaterThan(0)
  })

  it('offers only the plates it holds G-code for, and prints the first of them', async () => {
    server.use(
      http.get('/api/v1/print/library/104/plates', () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true },
          { index: 2, has_thumbnail: true, name: 'Lid' },
        ]),
      ),
      http.get('/api/v1/print/library/104/choices', () =>
        HttpResponse.json({
          ...choicesView,
          sliced: {
            printer_model: 'Bambu Lab H2C',
            nozzle_diameters: ['0.4'],
            plates: [{ index: 2, print_seconds: 600, weight_g: 3 }],
          },
        }),
      ),
    )
    const runs = watch('POST', '/run', '/api/v1/print/library/')
    const { user } = renderSliced()
    await loaded()
    expect(await screen.findByTestId('single-plate')).toHaveTextContent('Lid')
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    expect(runs.bodies[0]).toMatchObject({ plate_id: 2, all_plates: false })
  })
})

describe('PrintPicker · a sliced file that does not fit is warned of, never held (#2671)', () => {
  it('shows a nozzle or model mismatch as a warning, with Print enabled', async () => {
    server.use(
      http.post('/api/v1/print/library/104/check', () =>
        HttpResponse.json({
          errors: [],
          warnings: [
            {
              kind: 'sliced-nozzle-missing',
              slot_id: null,
              message: 'Sliced for a 0.6 mm nozzle; 0.4 mm is mounted on H2C. Held for a manual start: swap it before you start the print.',
            },
            { kind: 'sliced-other-model', slot_id: null, message: 'Sliced for a Bambu Lab X1 Carbon; H2C is a Bambu Lab H2C. Held for a manual start.' },
          ],
          rack: null,
        }),
      ),
    )
    renderPage(
      <PrintPicker open source={{ kind: 'library', file: { id: 104, filename: 'clip.gcode.3mf' } }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    expect(await screen.findByText(/Sliced for a 0\.6 mm nozzle; 0\.4 mm is mounted/)).toBeInTheDocument()
    expect(screen.getByText(/Sliced for a Bambu Lab X1 Carbon/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
  })
})

describe('PrintPicker · Queue (#2288)', () => {
  it('queues the print to wait for a manual start, unless that is unticked', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPage(
      <PrintPicker open queue source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    expect(await screen.findByRole('dialog', { name: 'Queue' })).toBeInTheDocument()
    await loaded()
    await showAdvanced()
    await user.click(screen.getByText('Options'))
    expect(await screen.findByLabelText('Wait for a manual start')).toHaveTextContent(/^On$/)
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({ options: { manual_start: true } })
  })

  it('starts as Print does once the manual start is unticked', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPage(
      <PrintPicker open queue source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await showAdvanced()
    await user.click(screen.getByText('Options'))
    await pick(user, await screen.findByLabelText('Wait for a manual start'), 'false')
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).toMatchObject({ options: { manual_start: false } })
  })

  it('never remembers the Queue\'s own manual start (#2786 review)', async () => {
    const { bodies } = watch('PUT', '/settings/print-options', '/api/v1/')
    const { user } = renderPage(
      <PrintPicker open queue source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await showAdvanced()
    await user.click(screen.getByText('Options'))
    await pick(user, await screen.findByLabelText('Timelapse'), 'true')
    await user.click(screen.getByRole('button', { name: 'Remember' }))
    await waitFor(() => expect(bodies).toHaveLength(1))
    // What the user set is saved; the seed every Queue starts with is not, or every
    // later Print at that scope would wait for a manual start.
    expect(bodies[0]).toMatchObject({ options: { timelapse: true } })
    expect(bodies[0]).not.toHaveProperty('options.manual_start')
  })

  it('remembers a manual start chosen as Yes once it was changed (#2786 review)', async () => {
    const { bodies } = watch('PUT', '/settings/print-options', '/api/v1/')
    const { user } = renderPage(
      <PrintPicker open queue source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await showAdvanced()
    await user.click(screen.getByText('Options'))
    const start = await screen.findByLabelText('Wait for a manual start')
    await pick(user, start, 'false')
    await pick(user, start, 'true')
    await user.click(screen.getByRole('button', { name: 'Remember' }))
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({ options: { manual_start: true } })
  })

  it('hands the manual start back to the default when that is chosen (#2786 review)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPage(
      <PrintPicker open queue source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
    await loaded()
    await showAdvanced()
    await user.click(screen.getByText('Options'))
    const start = await screen.findByLabelText('Wait for a manual start')
    await pick(user, start, 'false')
    await pick(user, start, '')
    expect(start).toHaveTextContent(/^Bambuddy default/)
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect((bodies[0]?.options as Record<string, unknown> | undefined)?.manual_start ?? null).toBeNull()
  })

  it('leaves the manual start to the remembered options for Print', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderPicker()
    expect(await screen.findByRole('dialog', { name: 'Print' })).toBeInTheDocument()
    await loaded()
    await pressPrint(user)
    await screen.findByTestId('queued-items')
    expect(bodies[0]).not.toHaveProperty('options.manual_start')
  })
})

// #3818 (plan 2026-10-18 D2, D6) — with no Bambuddy and the native backends, the dialog
// opens on the printer whose path is native, names it on every read, and files in a
// native folder. Until plan 3a Task 9 a run needs the row's Bambuddy printer
// (`print_run.py` `_not_on_bambuddy`), so the scenario's H2C is linked to one.
describe('PrintPicker · the hot path without Bambuddy', () => {
  /** The view opens on the H2C (Bambuddy's printer 1); a read for another printer waits `wait` ms. */
  function hybridChoices(wait: number, { fail = false }: { fail?: boolean } = {}) {
    return http.get('/api/v1/print/outputs/:id/choices', async ({ request }) => {
      const asked = new URL(request.url).searchParams.get('printer_id')
      const other = asked !== null && Number(asked) !== HOT_PRINTER.bambuddy_printer_id
      if (other) {
        await delay(wait)
        if (fail) return problem(504, 'Gateway Timeout', 'could not reach Bambuddy')
      }
      return HttpResponse.json({
        ...choicesView,
        printer_id: other ? Number(asked) : HOT_PRINTER.bambuddy_printer_id,
        filaments: other ? { ...fixtures.filamentOptions, printer_id: Number(asked) } : hotFilaments(),
        model_choices: { printer_id: null, filament_plan: [] },
        lan_printers: [HOT_PRINTER.id],
      })
    })
  }
  const otherPrinter = () => choicesView.printers![1]!

  it('reads the slice and the run for the registry printer beside its Bambuddy id, with no project', async () => {
    setHotPath(true)
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const analyses = watch('POST', '/run', '/api/v1/analyzers/')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText('Choose the trays, and the nozzle, bed plate and quality in the summary row. ScadBuddy slices it and sends it to the printer over the LAN.')).toBeInTheDocument())
    expect(within(screen.getByTestId('filament-slot-1')).getByRole('radio', { name: /PLA Blue in AMS-A slot 1/ })).toBeInTheDocument()
    expect(screen.getByText('Filed under:')).toHaveTextContent('the template’s folder')
    expect(screen.queryByText(NO_BAMBUDDY)).not.toBeInTheDocument()
    const pair = { printer: HOT_PRINTER.id, printer_id: HOT_PRINTER.bambuddy_printer_id }
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject(pair))
    // The analysis names the row too, so its read stays off Bambuddy (#4629).
    await waitFor(() => expect(analyses.bodies.at(-1)).toMatchObject({ request: pair }))

    await pressPrint(user)
    expect(await screen.findByTestId('queued-items')).toHaveTextContent('Sliced and sent to H2C over the LAN')
    expect(runs.bodies[0]).toMatchObject(pair)
    expect(runs.bodies[0]).not.toHaveProperty('project_id')
  })

  /** #10314 — the H2C's card as `GET /print/printers/now` answers it, in a state of the test's. */
  function hotCard(card: Partial<PrinterNow>): PrinterNow {
    return {
            id: HOT_PRINTER.id,
            path: 'native',
            printer_id: HOT_PRINTER.bambuddy_printer_id ?? null,
            name: HOT_PRINTER.name,
            activity: 'idle',
            state: 'IDLE',
            job_name: null,
            progress: null,
            layer: null,
            total_layers: null,
            remaining_minutes: null,
            hms: [],
            awaiting_plate_clear: false,
            archive_id: null,
            linked: false,
            bambuddy_url: null,
            bambuddy_archive_page: false,
            error: null,
            camera_live: false,
            lan_print: 'starts',
            ...card,
    }
  }
  function hotPrinterNow(card: Partial<PrinterNow>) {
    return http.get('/api/v1/print/printers/now', () => HttpResponse.json({ printers: [hotCard(card)] }))
  }
  const RUNNING: Partial<PrinterNow> = {
    activity: 'printing',
    state: 'RUNNING',
    job_name: 'Bracket',
    progress: 19,
    layer: 112,
    total_layers: 525,
    remaining_minutes: 783,
  }

  it('says that the LAN printer prints, and that Print puts the print in ScadBuddy’s queue (#10314)', async () => {
    setHotPath(true)
    server.use(hotPrinterNow({ ...RUNNING, lan_print: 'queues' }))
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()

    const notice = await screen.findByTestId('printer-now')
    expect(notice).toHaveTextContent('H2C is printing “Bracket”.')
    expect(notice).toHaveTextContent('19%')
    expect(notice).toHaveTextContent('13h 3m left')
    expect(notice).toHaveTextContent("Print puts this print in ScadBuddy's queue. It starts when that print has ended and someone says the plate is clear.")
    expect(notice).not.toHaveTextContent('Bambuddy')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
  })

  it('holds Print while the LAN printer prints and would refuse another print (#10314)', async () => {
    setHotPath(true)
    server.use(hotPrinterNow({ ...RUNNING, lan_print: 'refused' }))
    const runs = watch('POST', '/run')
    renderPicker()
    await loaded()

    const notice = await screen.findByTestId('printer-now')
    expect(notice).toHaveAttribute('data-holds', 'true')
    expect(notice).toHaveTextContent('The printer refuses a new print while this one runs, and “Queue when the printer is busy” is off in Settings.')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    expect(await screen.findByTestId('footer-blocking')).toHaveTextContent(
      'H2C is printing “Bracket”. Print is held until the printer has finished.',
    )
    expect(runs.bodies).toHaveLength(0)
  })

  it('frees Print when the LAN printer has finished, on the printers’ next news (#10314)', async () => {
    setHotPath(true)
    let card: Partial<PrinterNow> = { ...RUNNING, lan_print: 'refused' }
    server.use(http.get('/api/v1/print/printers/now', () => HttpResponse.json({ printers: [hotCard(card)] })))
    renderPicker()
    await loaded()
    await screen.findByTestId('printer-now')
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()

    card = { activity: 'idle', state: 'IDLE', lan_print: 'starts' }
    emitRealtime('printer.report', ['printers'], { printer_id: HOT_PRINTER.id })
    await waitFor(() => expect(screen.queryByTestId('printer-now')).not.toBeInTheDocument(), { timeout: 5_000 })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
  })

  it.each([
    ['paused', { ...RUNNING, activity: 'paused', state: 'PAUSE', lan_print: 'queues' }, 'H2C is paused on “Bracket”.', "Print puts this print in ScadBuddy's queue."],
    [
      'holding a finished print, with a cleared plate asked for',
      { activity: 'finished', state: 'FINISH', job_name: 'Bracket', awaiting_plate_clear: true, lan_print: 'queues_for_plate' },
      'H2C holds a finished print.',
      'It starts when someone says the plate is clear.',
    ],
    ['offline', { activity: 'offline', state: null, lan_print: 'unreachable' }, 'H2C is offline.', 'ScadBuddy has no report from it.'],
  ] as [string, Partial<PrinterNow>, string, string][])('says that the LAN printer is %s, and leaves Print free (#10314)', async (_state, card, title, says) => {
    setHotPath(true)
    server.use(hotPrinterNow(card))
    renderPicker()
    await loaded()

    const notice = await screen.findByTestId('printer-now')
    expect(notice).toHaveTextContent(title)
    expect(notice).toHaveTextContent(says)
    expect(notice).not.toHaveTextContent('Bambuddy')
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
  })

  it('says nothing of an idle LAN printer (#10314)', async () => {
    setHotPath(true)
    server.use(hotPrinterNow({}))
    const reads = watch('GET', '/printers/now')
    renderPicker()
    await loaded()
    await waitFor(() => expect(reads.urls.length).toBeGreaterThan(0))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    expect(screen.queryByTestId('printer-now')).not.toBeInTheDocument()
    expect(screen.queryByTestId('print-plate-warning')).not.toBeInTheDocument()
  })
  it("sends a LAN run with no answer to the printer and ScadBuddy's queue, never Bambuddy's (#10295)", async () => {
    setHotPath(true)
    let settingsReads = 0
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(LOST_RUN)
    server.use(
      http.get('/api/v1/settings', () => {
        settingsReads += 1
        return HttpResponse.json(fixtures.settings)
      }),
    )
    const onClose = vi.fn()
    const { user } = renderPicker({ onClose })
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN\.$/)).toBeInTheDocument())
    const before = settingsReads
    await pressPrint(user)

    const alert = await screen.findByTestId('run-unanswered')
    expect(alert).toHaveTextContent(
      "The print may still have started. Check the printer and ScadBuddy's queue before printing again, or it may print twice.",
    )
    expect(alert).not.toHaveTextContent('Bambuddy')
    expect(screen.getByRole('link', { name: 'Open the queue' })).toHaveAttribute('href', '/history')
    expect(screen.queryByRole('button', { name: /Bambuddy's queue/ })).toBeNull()
    // A LAN run reads no Bambuddy setting for a queue link.
    expect(settingsReads).toBe(before)
    expect(screen.queryByRole('button', { name: /^Print$/ })).toBeNull()
    // The link is a way out of the dialog: it closes with the click.
    await user.click(screen.getByRole('link', { name: 'Open the queue' }))
    expect(onClose).toHaveBeenCalled()
  })

  /**
   * #10313 — every text the page shows from now on, sampled at each change of the
   * document. A text that names Bambuddy for a moment (while a read is on its way) is
   * caught as one that stays.
   */
  function sampleTexts() {
    const seen: string[] = []
    const sample = () => seen.push(document.body.textContent ?? '')
    const observer = new MutationObserver(sample)
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
    return {
      /** Each place a sampled text names Bambuddy, with the words around it. */
      named() {
        sample()
        observer.disconnect()
        const hits = new Set<string>()
        for (const text of seen) {
          for (const match of text.matchAll(/Bambuddy/g)) hits.add(text.slice(Math.max(0, match.index - 60), match.index + 60))
        }
        return [...hits]
      },
    }
  }

  it.each([
    ['in Simple, with nothing remembered', {}, false],
    ['in Advanced, as a remembered print sequence opens it', { print_sequence: 'by object' as const }, true],
  ])('names Bambuddy at no point of loading on a LAN print, %s (#10313)', async (_name, remembered, advanced) => {
    setHotPath(true)
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let releaseOptions: () => void = () => undefined
    const optionsHeld = new Promise<void>((resolve) => {
      releaseOptions = resolve
    })
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async () => {
        await held
        return HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [], ...remembered },
          lan_printers: [HOT_PRINTER.id],
          // The printer's remembered ranking leaves the rack's pick to whoever sends the print.
          rack_algorithm: 'bambuddy',
        })
      }),
      // The H2C's rack, so the rack's line and step show.
      http.post('/api/v1/print/outputs/:id/check', () =>
        HttpResponse.json({ ...mockRackCheck(null), rack: { ...mockRackCheck(null).rack!, position: null, reason: null } }),
      ),
      // The options read answers last, as on prod: the Options line shows before it.
      http.get('/api/v1/settings/print-options', async () => {
        await optionsHeld
        return undefined
      }),
    )
    const texts = sampleTexts()
    const { user } = renderPicker()
    await screen.findByTestId('print-loading')
    release()
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN\.$/)).toBeInTheDocument())
    if (advanced) {
      expect(screen.getByRole('switch', { name: 'Advanced' })).toBeChecked()
      // The Options line, before the remembered options are read and after.
      expect(await screen.findByTestId('print-options-summary')).toHaveTextContent('The defaults')
    }
    releaseOptions()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    if (!advanced) await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    // Every section's text, and every option's row.
    const options = await screen.findByTestId('print-options')
    await user.click(within(options).getByRole('button', { name: /Options/ }))
    // Each option's row names where its value comes from, and its list names the default.
    expect((await within(options).findAllByText(/the default/)).length).toBeGreaterThan(0)
    expect(within(options).getByTestId('print-options-summary')).toHaveTextContent('The defaults')
    await user.click(within(options).getByLabelText('Bed levelling'))
    expect((await screen.findAllByRole('option', { name: /^Default/ })).length).toBeGreaterThan(0)
    await user.keyboard('{Escape}')
    // The rack: its line, and each way to rank it.
    expect(await screen.findByTestId('rack-nozzle-line')).toHaveTextContent('Right nozzle from the rack: the printer picks')
    await user.click(within(await screen.findByTestId('rack-step')).getByRole('combobox', { name: 'Rack algorithm' }))
    expect(await screen.findByRole('option', { name: 'Let the printer pick' })).toBeInTheDocument()
    await user.keyboard('{Escape}')

    expect(texts.named()).toEqual([])
  })

  it('names Bambuddy in the Options line only on Bambuddy’s route (#10313)', async () => {
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    const options = await screen.findByTestId('print-options')
    expect(within(options).getByTestId('print-options-summary')).toHaveTextContent("Bambuddy's defaults")
  })
  it('names no route until it knows the route, then the LAN route (#10288)', async () => {
    setHotPath(true)
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // The choices say which printers a run reaches over the LAN: held, the route is not known.
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async () => {
        await held
        return undefined
      }),
    )
    renderPicker()
    await screen.findByTestId('print-loading')
    const neutral = 'Choose the spools, and the nozzle, bed plate and quality in the summary row.'
    expect(screen.getByText(neutral)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/Bambuddy slices|Bambu presets|over the LAN/)

    release()
    await loaded()
    await waitFor(() => expect(screen.getByText(/ScadBuddy slices it and sends it to the printer over the LAN\.$/)).toBeInTheDocument())
    expect(screen.queryByText(neutral)).not.toBeInTheDocument()
    expect(screen.queryByText(/Bambuddy slices and queues it/)).not.toBeInTheDocument()
  })

  it('names no route when the choices read failed, with a LAN row offered (#10288)', async () => {
    setHotPath(true)
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json(
          {
            title: 'Bad Gateway',
            status: 502,
            detail: 'Bambuddy answered 599 when asked to list the printers',
            lan_printers: [HOT_PRINTER.id],
          },
          { status: 502, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    renderPicker()
    expect(await screen.findByRole('alert')).toHaveTextContent('Bambuddy answered 599')
    expect(await screen.findByRole('button', { name: 'Print on H2C over the LAN' })).toBeInTheDocument()
    expect(
      screen.getByText('Choose the spools, and the nozzle, bed plate and quality in the summary row.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/Bambuddy slices|Bambu presets|over the LAN\./)
  })

  it('names Bambuddy only once it knows the print takes Bambuddy\u2019s route (#10288)', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async () => {
        await held
        return undefined
      }),
    )
    renderPicker()
    await screen.findByTestId('print-loading')
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/Bambuddy slices|Bambu presets/)

    release()
    await loaded()
    await waitFor(() =>
      expect(
        screen.getByText(
          'Choose the spools, and the nozzle, bed plate and quality in the summary row. ScadBuddy picks the Bambu presets, then Bambuddy slices and queues it.',
        ),
      ).toBeInTheDocument(),
    )
    expect(screen.getByText("Bambuddy's queue holds the print until each colour is loaded.")).toBeInTheDocument()
  })

  it('offers "Wait for the right colour" on a LAN run too, on by default (#8683)', async () => {
    setHotPath(true)
    renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText('Choose the trays, and the nozzle, bed plate and quality in the summary row. ScadBuddy slices it and sends it to the printer over the LAN.')).toBeInTheDocument())
    const toggle = await screen.findByRole('switch', { name: /wait for the right colour/i })
    expect(toggle).toBeChecked()
    expect(screen.getByText('The print waits on the printer until each chosen spool is loaded.')).toBeInTheDocument()
  })

  it("offers the LAN printer a failed Bambuddy read names, and opens on it (#4601)", async () => {
    setHotPath(true)
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', ({ request }) => {
        if (new URL(request.url).searchParams.has('printer')) return undefined
        return HttpResponse.json(
          {
            title: 'Bad Gateway',
            status: 502,
            detail: 'Bambuddy answered 599 when asked to list the printers',
            lan_printers: [HOT_PRINTER.id],
          },
          { status: 502, headers: { 'Content-Type': 'application/problem+json' } },
        )
      }),
    )
    const { user } = renderPicker()
    expect(await screen.findByRole('alert')).toHaveTextContent('Bambuddy answered 599')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Print on H2C over the LAN' }))
    await loaded()
    expect(
      screen.getByText('Choose the trays, and the nozzle, bed plate and quality in the summary row. ScadBuddy slices it and sends it to the printer over the LAN.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Print on H2C over the LAN' })).toBeNull()
  })

  it('asks for no Bambuddy destination while it learns its path, with no page project', async () => {
    setHotPath(true)
    const asked: string[] = []
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/v1/print/projects')) asked.push(`${url.pathname}${url.search}`)
    }
    server.events.on('request:start', listener)
    try {
      const { user } = renderPicker()
      await loaded()
      await waitFor(() => expect(screen.getByText('Filed under:')).toHaveTextContent('the template’s folder'))
      await user.click(screen.getByRole('switch', { name: 'Advanced' }))
      await screen.findByRole('combobox', { name: 'Folder' })
      expect(asked.length).toBeGreaterThan(0)
      expect(asked.filter((entry) => !new URL(entry, 'http://x').searchParams.has('native'))).toEqual([])
      expect(screen.queryByText(NO_BAMBUDDY)).not.toBeInTheDocument()
    } finally {
      server.events.removeListener('request:start', listener)
    }
  })

  it('reads the destinations once the first choices read failed, rather than waiting on it', async () => {
    setHotPath(true)
    server.use(http.get('/api/v1/print/outputs/:id/choices', () => problem(504, 'Gateway Timeout', 'could not reach the printer')))
    const asked: string[] = []
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/v1/print/projects')) asked.push(url.pathname)
    }
    server.events.on('request:start', listener)
    try {
      renderPicker()
      expect(await screen.findByText(/could not reach the printer/)).toBeInTheDocument()
      // The failed read settles the path as ActionBar's failed Settings read does.
      await waitFor(() => expect(asked.length).toBeGreaterThan(0))
    } finally {
      server.events.removeListener('request:start', listener)
    }
  })

  it('lists a LAN-only row the server reaches no run on as not yet printable, and never opens on it', async () => {
    setHotPath(true)
    const lanOnly = { ...HOT_PRINTER, bambuddy_printer_id: null, bambuddy_active: false }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([lanOnly])),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printer_id: null,
          filaments: { ...fixtures.filamentOptions, printer_id: null },
          model_choices: { printer_id: null, filament_plan: [] },
        }),
      ),
    )
    const choices = watch('GET', '/choices')
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    await loaded()
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)))
    expect(printer).toHaveTextContent('Choose a printer')
    expect(choices.urls.every((url) => !new URL(url).searchParams.has('printer'))).toBe(true)
    expect(checks.bodies.every((body) => body['printer'] !== lanOnly.id)).toBe(true)
    expect(screen.queryByText(/sends it to the printer over the LAN/)).not.toBeInTheDocument()
    expect(await optionDisabled(user, printer, /not printable over the LAN yet/)).toBe(true)
    // No reasons from the server: the dialog says none of its own.
    expect(screen.queryByTestId('lan-blocked')).not.toBeInTheDocument()
  })

  it('says what the server says a LAN-only row lacks, each with a link to the setting', async () => {
    setHotPath(true)
    const lanOnly = { ...HOT_PRINTER, bambuddy_printer_id: null, bambuddy_active: false }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([lanOnly])),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          lan_printers: [],
          lan_blocked: [{ printer: lanOnly.id, reasons: ['slicer_backend', 'no_access_code'], seen_at: null }],
        }),
      ),
    )
    renderPicker()
    await loaded()
    const said = await screen.findByTestId('lan-blocked')
    expect(said).toHaveTextContent(
      `${lanOnly.name} is not in Bambuddy and cannot print over the LAN yet: the slicer backend is not native (Settings); it has no access code (Settings).`,
    )
    const links = within(said).getAllByRole('link', { name: 'Settings' })
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/settings/library/projects#projects',
      '/settings/printers/printers#printers',
    ])
  })

  it('names no Bambuddy for a blocked LAN-only row on a LAN print, though Bambuddy lists printers (#10313)', async () => {
    setHotPath(true)
    const blocked = { ...HOT_PRINTER, id: '00000000-0000-4000-8000-0000000000d4', name: 'Shed', bambuddy_printer_id: null, bambuddy_active: false }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([HOT_PRINTER, blocked])),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id],
          lan_blocked: [{ printer: blocked.id, reasons: ['no_access_code'], seen_at: null }],
        }),
      ),
    )
    renderPicker()
    await loaded()
    // The print in view goes over the LAN, and Bambuddy lists printers of its own.
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN\.$/)).toBeInTheDocument())
    expect((choicesView.printers ?? []).length).toBeGreaterThan(0)
    const said = await screen.findByTestId('lan-blocked')
    expect(said).toHaveTextContent('Shed cannot print over the LAN yet: it has no access code (Settings).')
    expect(said).not.toHaveTextContent('Bambuddy')
  })
  it('names no Bambuddy for a LAN-only row while Bambuddy lists no printer (#10295)', async () => {
    setHotPath(true)
    const lanOnly = { ...HOT_PRINTER, bambuddy_printer_id: null, bambuddy_active: false }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([lanOnly])),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printers: [],
          printer_id: null,
          lan_printers: [],
          lan_blocked: [{ printer: lanOnly.id, reasons: ['no_access_code'], seen_at: null }],
        }),
      ),
    )
    renderPicker()
    const said = await screen.findByTestId('lan-blocked')
    expect(said).toHaveTextContent(`${lanOnly.name} cannot print over the LAN yet: it has no access code (Settings).`)
    expect(said).not.toHaveTextContent('Bambuddy')
  })

  it('keeps another printer chosen after it opened on the native one, while its read is out', async () => {
    setHotPath(true)
    server.use(hybridChoices(300))
    const choices = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN/)).toBeInTheDocument())
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    await choose(user, printer, new RegExp(`^${otherPrinter().name}`))
    await waitFor(() => expect(choices.urls.at(-1)).toContain(`printer_id=${otherPrinter().id}`))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Printer' })).toHaveTextContent(otherPrinter().name))
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))
    expect(screen.getByRole('combobox', { name: 'Printer' })).toHaveTextContent(otherPrinter().name)
    expect(screen.queryByText(/sends it to the printer over the LAN/)).not.toBeInTheDocument()
    // No read after the choice went back to the H2C.
    expect(choices.urls.at(-1)).toContain(`printer_id=${otherPrinter().id}`)
  })

  it('names the picked printer on the trigger while its read is out', async () => {
    setHotPath(true)
    server.use(hybridChoices(600))
    const choices = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN/)).toBeInTheDocument())
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    await choose(user, printer, new RegExp(`^${otherPrinter().name}`))
    await waitFor(() => expect(choices.urls.at(-1)).toContain(`printer_id=${otherPrinter().id}`))
    // The read is still out: the old view names the H2C, the trigger the pick.
    expect(choices.answered).toBeLessThan(choices.urls.length)
    expect(screen.getByRole('combobox', { name: 'Printer' })).toHaveTextContent(otherPrinter().name)
  })

  it('never names the native row once another printer is picked, though its read fails', async () => {
    setHotPath(true)
    server.use(hybridChoices(200, { fail: true }))
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ printer: HOT_PRINTER.id }))
    const before = checks.bodies.length
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    await choose(user, printer, new RegExp(`^${otherPrinter().name}`))
    expect(await screen.findByText(/could not reach Bambuddy/)).toBeInTheDocument()
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)))
    // The old view is gone with the failed read: nothing prints until a read lands.
    expect(screen.getByRole('button', { name: /^Print$/ })).toBeDisabled()
    expect(runs.bodies).toEqual([])
    for (const body of checks.bodies.slice(before)) {
      expect(body['printer']).not.toBe(HOT_PRINTER.id)
    }
  })

  it("names a tray question's candidate by its SB spool number (#6262)", async () => {
    setHotPath(true)
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id],
        }),
      ),
    )
    renderPicker()
    await loaded()
    const question = await screen.findByTestId('tray-question-0-1')
    expect(within(question).getByText(new RegExp(`spool #${SHELF_NUMBER}`))).toBeInTheDocument()
  })

  it('asks no Bambuddy tray question while the registry read is out (#9102)', async () => {
    setHotPath(true)
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/printers', async () => {
        await held
        return HttpResponse.json([HOT_PRINTER])
      }),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id],
        }),
      ),
    )
    renderPicker()
    await loaded()
    // The choices are in, the registry is not: the path is not known, so no question.
    await expect(
      waitFor(() => expect(screen.getByTestId('tray-question-0-1')).toBeInTheDocument(), { timeout: 500 }),
    ).rejects.toThrow()
    release()
    // Once the registry lands the row prints natively: its own question, on the shelf.
    const question = await screen.findByTestId('tray-question-0-1')
    expect(within(question).getByText(new RegExp(`spool #${SHELF_NUMBER}`))).toBeInTheDocument()
  })

  it('asks no Bambuddy tray question for a native row while another, non-native row is asked (#9667)', async () => {
    setHotPath(true)
    const garage: PrinterRow = {
      ...HOT_PRINTER,
      id: '00000000-0000-4000-8000-0000000000c3',
      serial: '31B8BP000000C3',
      name: 'Garage',
      bambuddy_printer_id: null,
      bambuddy_active: false,
    }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([HOT_PRINTER, garage])),
      http.get('/api/v1/print/outputs/:id/choices', ({ request }) => {
        const lan = new URL(request.url).searchParams.get('printer') === garage.id
        // Garage's read still names the H2C's Bambuddy id, and the LAN no longer reaches Garage.
        return HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: lan ? [HOT_PRINTER.id] : [HOT_PRINTER.id, garage.id],
        })
      }),
    )
    const choices = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    await screen.findByTestId('tray-question-0-1')
    await choose(user, await screen.findByRole('combobox', { name: 'Printer' }), /^Garage/)
    await waitFor(() => expect(choices.urls.some((url) => url.includes(`printer=${garage.id}`))).toBe(true))
    await waitFor(() => expect(choices.answered).toBe(choices.urls.length))
    // The asked row is not native, so it has no question of its own. The Bambuddy printer
    // in view prints natively through the H2C's row, so Bambuddy's question is never asked.
    await expect(
      waitFor(() => expect(screen.getByTestId('tray-question-0-1')).toBeInTheDocument(), { timeout: 500 }),
    ).rejects.toThrow()
  })

  it('offers a shelf row one tray claimed to no other tray, until the re-read lands', async () => {
    setHotPath(true)
    const answer = hotFilaments()
    const untagged = answer.trays![0]!
    // Two untagged trays, both asked about the one SB spool on the shelf.
    const twoTrays = {
      ...answer,
      trays: [untagged, { ...untagged, tray_id: 2, label: 'AMS-A slot 3', spool_id: -3, fingerprint: 'PLA|FF1493' }],
    }
    let reads = 0
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', async () => {
        reads += 1
        if (reads > 1) await delay(800)
        return HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: twoTrays,
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id],
        })
      }),
    )
    const choices = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    const first = await screen.findByTestId('tray-question-0-1')
    expect(screen.getByTestId('tray-question-0-2')).toBeInTheDocument()
    expect(twoTrays.shelf?.map((spool) => spool.spool_id)).toEqual([SHELF_NUMBER])
    const asked = choices.urls.length
    await user.click(within(first).getByRole('button', { name: 'Yes, that one' }))
    // The link is made and the re-read is out: neither tray is asked about the record now.
    // The other tray is still asked, with only a new spool from it to offer (R-7150-9).
    await waitFor(() => expect(choices.urls.length).toBeGreaterThan(asked))
    expect(choices.answered).toBeLessThan(choices.urls.length)
    expect(screen.queryByTestId('tray-question-0-1')).not.toBeInTheDocument()
    const second = screen.getByTestId('tray-question-0-2')
    expect(within(second).queryByRole('button', { name: /^Yes/ })).toBeNull()
    expect(within(second).getByRole('button', { name: 'New spool from this tray' })).toBeInTheDocument()
  })

  it('asks about a native tray with no candidate, offering a new spool from it (R-7150-9)', async () => {
    setHotPath(true)
    const answer = hotFilaments()
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: { ...answer, shelf: [] },
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id],
        }),
      ),
    )
    renderPicker()
    await loaded()
    const question = await screen.findByTestId('tray-question-0-1')
    expect(within(question).getByRole('button', { name: 'New spool from this tray' })).toBeInTheDocument()
    expect(within(question).getByRole('button', { name: 'Print from the tray as it is' })).toBeInTheDocument()
    expect(within(question).queryByRole('button', { name: /^Yes/ })).toBeNull()
  })

  it("carries no tray question's error or key from one native printer to the next (#7150)", async () => {
    setHotPath(true)
    const garage: PrinterRow = {
      ...HOT_PRINTER,
      id: '00000000-0000-4000-8000-0000000000c3',
      serial: '31B8BP000000C3',
      name: 'Garage',
      bambuddy_printer_id: null,
      bambuddy_active: false,
    }
    const keys: (string | null)[] = []
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([HOT_PRINTER, garage])),
      http.get('/api/v1/print/outputs/:id/choices', ({ request }) => {
        const lan = new URL(request.url).searchParams.get('printer') === garage.id
        return HttpResponse.json({
          ...choicesView,
          printer_id: lan ? null : HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id, garage.id],
        })
      }),
      http.post('/api/v1/printers/:printer/trays/:ams/:tray/new-spool', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        return HttpResponse.json({ detail: 'The printer reports no filament in this tray.' }, { status: 409 })
      }),
    )
    const choices = watch('GET', '/choices')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN/)).toBeInTheDocument())
    const first = await screen.findByTestId('tray-question-0-1')
    await user.click(within(first).getByRole('button', { name: 'New spool from this tray' }))
    expect(await within(first).findByRole('alert')).toHaveTextContent('no filament in this tray')
    await choose(user, await screen.findByRole('combobox', { name: 'Printer' }), /^Garage/)
    await waitFor(() => expect(choices.urls.some((url) => url.includes(`printer=${garage.id}`))).toBe(true))
    await waitFor(() => expect(choices.answered).toBe(choices.urls.length))
    const next = await screen.findByTestId('tray-question-0-1')
    expect(within(next).queryByRole('alert')).toBeNull()
    await user.click(within(next).getByRole('button', { name: 'New spool from this tray' }))
    await waitFor(() => expect(keys).toHaveLength(2))
    expect(keys[1]).toBeTruthy()
    expect(keys[1]).not.toBe(keys[0])
  })

  it('sends no Bambuddy id beside a LAN-only row, even while the old view is in (#4516 Task 9)', async () => {
    setHotPath(true)
    const garage: PrinterRow = {
      ...HOT_PRINTER,
      id: '00000000-0000-4000-8000-0000000000c3',
      serial: '31B8BP000000C3',
      name: 'Garage',
      bambuddy_printer_id: null,
      bambuddy_active: false,
    }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([HOT_PRINTER, garage])),
      http.get('/api/v1/print/outputs/:id/choices', async ({ request }) => {
        const lan = new URL(request.url).searchParams.get('printer') === garage.id
        // The LAN row's read is slow: the view still shows the H2C's Bambuddy id meanwhile.
        if (lan) await delay(400)
        return HttpResponse.json({
          ...choicesView,
          printer_id: lan ? null : HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id, garage.id],
        })
      }),
    )
    const choices = watch('GET', '/choices')
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN/)).toBeInTheDocument())
    await choose(user, await screen.findByRole('combobox', { name: 'Printer' }), /^Garage/)
    await waitFor(() => expect(checks.bodies.some((body) => body['printer'] === garage.id)).toBe(true))
    await waitFor(() => expect(choices.answered).toBe(choices.urls.length))
    for (const body of checks.bodies.filter((body) => body['printer'] === garage.id)) {
      expect(body['printer_id']).toBeNull()
    }
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies[0]).toMatchObject({ printer: garage.id, printer_id: null }))
  })

  it('keeps a calibration value when the printer turns native (#8725)', async () => {
    setHotPath(true)
    server.use(hybridChoices(0))
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN/)).toBeInTheDocument())
    await choose(user, await screen.findByRole('combobox', { name: 'Printer' }), new RegExp(`^${otherPrinter().name}`))
    await waitFor(() => expect(screen.queryByText(/sends it to the printer over the LAN/)).not.toBeInTheDocument())
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    await user.click(await screen.findByText('Options'))
    await choose(user, await screen.findByRole('combobox', { name: 'Flow calibration' }), 'On')
    await choose(user, screen.getByRole('combobox', { name: 'Timelapse' }), 'On')

    await choose(user, screen.getByRole('combobox', { name: 'Printer' }), new RegExp(`^${choicesView.printers![0]!.name}`))
    await waitFor(() => expect(screen.getByText(/sends it to the printer over the LAN/)).toBeInTheDocument())
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies).toHaveLength(1))
    // The LAN start sends every calibration, so the choice goes with the run as it is.
    expect(screen.getByRole('combobox', { name: 'Flow calibration' })).toHaveTextContent('On')
    expect(runs.bodies[0]?.options).toEqual({ flow_cali: 'on', timelapse: true })
  })

  it('offers the folders, not projects, in Advanced', async () => {
    setHotPath(true)
    const { user } = renderPicker()
    await loaded()
    await waitFor(() => expect(screen.getByText(/over the LAN/)).toBeInTheDocument())
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(await screen.findByRole('combobox', { name: 'Folder' })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /Project/ })).not.toBeInTheDocument()
  })
})

// #9494 — with Bambuddy set up, its virtual printers are printers like any other: listed by
// their own names in the printer choice, in Simple and in Advanced, and chosen by their
// registry row alone, with no Bambuddy id beside it.
describe("PrintPicker · Bambuddy's virtual printers", () => {
  const VIRTUAL: PrinterRow = {
    ...HOT_PRINTER,
    id: '00000000-0000-4000-8000-0000000000f1',
    serial: 'bambuddy-vp-1',
    kind: 'bambuddy_virtual',
    name: 'Bambuddy',
    bambuddy_printer_id: null,
    bambuddy_vp_id: 1,
    forwards_to: HOT_PRINTER.id,
    vp_mode: 'queue',
    lan_host: null,
    has_access_code: false,
  }
  function withVirtual(reason: string | null = null) {
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([HOT_PRINTER, VIRTUAL])),
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          printer_id: HOT_PRINTER.bambuddy_printer_id,
          filaments: hotFilaments(),
          model_choices: { printer_id: null, filament_plan: [] },
          lan_printers: [HOT_PRINTER.id],
          virtual_printers: [
            { printer: VIRTUAL.id, name: 'Bambuddy', mode: 'queue', target: HOT_PRINTER.id, model: 'H2C', reason },
          ],
        }),
      ),
    )
  }

  it('lists it by its own name and sends its row alone once chosen, in Simple', async () => {
    setHotPath(true)
    withVirtual()
    const checks = watch('POST', '/check')
    const { user } = renderPicker()
    await loaded()
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    const names = await optionNames(user, printer)
    expect(names).toContain('Bambuddy (H2C) queue')
    expect(names.some((name) => /Bambuddy queue for/.test(name))).toBe(false)
    await choose(user, printer, /^Bambuddy \(H2C\)/)
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject({ printer: VIRTUAL.id }))
    expect(checks.bodies.at(-1)?.printer_id ?? null).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Printer' })).toHaveTextContent('Bambuddy')
  })

  it('sends a hand-over with no answer to Bambuddy, with no queue of either kind (#10295)', async () => {
    setHotPath(true)
    withVirtual()
    vi.spyOn(api, 'runPrint').mockRejectedValueOnce(LOST_RUN)
    const { user } = renderPicker()
    await loaded()
    await choose(user, await screen.findByRole('combobox', { name: 'Printer' }), /^Bambuddy \(H2C\)/)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Print$/ })).toBeEnabled())
    await pressPrint(user)

    expect(await screen.findByTestId('run-unanswered')).toHaveTextContent(
      'The file may still have reached Bambuddy. Look for it there before printing again, or it may print twice.',
    )
    expect(screen.queryByRole('link', { name: 'Open the queue' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Bambuddy's queue/ })).toBeNull()
  })

  it('offers it in Advanced too', async () => {
    setHotPath(true)
    withVirtual()
    const { user } = renderPicker()
    await loaded()
    await showAdvanced()
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    expect(await optionNames(user, printer)).toContain('Bambuddy (H2C) queue')
  })

  it('lists one that cannot take a print as not choosable, with the reason', async () => {
    setHotPath(true)
    withVirtual('it is a proxy for its target')
    const { user } = renderPicker()
    await loaded()
    const printer = await screen.findByRole('combobox', { name: 'Printer' })
    expect(await optionDisabled(user, printer, /^Bambuddy \(H2C\) queue: it is a proxy/)).toBe(true)
  })
})

describe('PrintPicker · the registry printer it names', () => {
  it("keeps the project and Bambuddy's projects for a row set to the LAN that the server routes through Bambuddy", async () => {
    // Linked both ways and set to the LAN, but no run goes over it before plan 3a Task 9:
    // the server lists no LAN printer, and the dialog takes its word over the row's.
    const linked = printersState().find((row) => row.bambuddy_printer_id === choicesView.printer_id)!
    Object.assign(linked, { lan_host: '10.0.0.9', has_access_code: true, preferred_path: 'native' })
    // The hot path's backends, beside a Bambuddy: what the row alone would call native.
    setMockSettings({ ...fixtures.settings, slicer_backend: 'native', library_backend: 'native', store_backend: 's3' })
    server.use(http.get('/api/v1/print/projects/default', () => HttpResponse.json({ project_id: 2, reason: 'settings' })))
    const asked: string[] = []
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/v1/print/projects')) asked.push(`${url.pathname}${url.search}`)
    }
    server.events.on('request:start', listener)
    try {
      const runs = watch('POST', '/run')
      const { user } = renderPicker()
      await loaded()
      // Bambuddy's default project, never the native "template's folder".
      await waitFor(() => expect(screen.getByTestId('print-filed-under')).toHaveTextContent('Filed under: Gridfinity Bins'))
      // #9992: the filament values switch's own note names the LAN on Bambuddy's slicer.
      expect(
        screen.queryByText(/over the LAN/, { ignore: 'script, style, #print-filament-values-help' }),
      ).not.toBeInTheDocument()
      await user.click(screen.getByRole('switch', { name: 'Advanced' }))
      expect(await screen.findByRole('combobox', { name: /Project/ })).toBeInTheDocument()
      expect(screen.queryByRole('combobox', { name: 'Folder' })).not.toBeInTheDocument()
      expect(asked.length).toBeGreaterThan(0)
      expect(asked.filter((entry) => new URL(entry, 'http://x').searchParams.has('native'))).toEqual([])
      await pressPrint(user)
      expect(await screen.findByTestId('queued-items')).toHaveTextContent('Sliced and queued for')
      expect(runs.bodies[0]).toMatchObject({ project_id: 2, printer: linked.id })
    } finally {
      server.events.removeListener('request:start', listener)
    }
  })

  it('names the row linking the Bambuddy printer in view on the check and the run, beside its id', async () => {
    const linked = printersState().find((row) => row.bambuddy_printer_id === choicesView.printer_id)!
    const checks = watch('POST', '/check')
    const runs = watch('POST', '/run')
    const { user } = renderPicker()
    await loaded()
    // One physical printer, by both of its names: the registry row and its Bambuddy id.
    const pair = { printer: linked.id, printer_id: choicesView.printer_id }
    await waitFor(() => expect(checks.bodies.at(-1)).toMatchObject(pair))
    await pressPrint(user)
    await waitFor(() => expect(runs.bodies[0]).toMatchObject(pair))
  })

  it('sends no `printer` on the check when no printer is in view, though a LAN-only row exists', async () => {
    printersState()[1]!.lan_host = '10.0.0.9'
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({ ...choicesView, printer_id: null, filaments: { ...fixtures.filamentOptions, printer_id: null } }),
      ),
    )
    const checks = watch('POST', '/check')
    renderPicker()
    await loaded()
    await waitFor(() => expect(checks.bodies.length).toBeGreaterThan(0))
    for (const body of checks.bodies) expect(body).not.toHaveProperty('printer')
  })
})

/** #9480 — Print again: the dialog on a past print's file, seeded with what it chose. */
describe('PrintPicker · Print again', () => {
  function renderAgain(seed: Partial<PrintRunRequest>) {
    return renderPage(
      <PrintPicker open source={{ kind: 'output', output }} again={{ seed }} onClose={vi.fn()} onRan={vi.fn()} />,
    )
  }

  it("opens on the print's choices and prints them", async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderAgain({
      printer_id: 1,
      plate_id: 1,
      copies: 1,
      filament_plan: { slots: [{ slot_id: 1, spool_id: 21 }], force_colour_match: false, ids: 'sb' },
      print_sequence: 'by object',
      process_overrides: { wall_loops: '3' },
    })
    const dialog = await screen.findByRole('dialog', { name: 'Print again' })
    expect(dialog).toHaveTextContent('It opens on what this print chose')
    await loaded()

    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({
      printer_id: 1,
      plate_id: 1,
      filament_plan: { force_colour_match: false },
      print_sequence: 'by object',
      process_overrides: { wall_loops: '3' },
    })
  })

  it('prints on the bed plate the print recorded (#9562)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderAgain({
      printer_id: 1,
      plate_id: 1,
      copies: 1,
      choices: {
        nozzles: [{ size: '0.4', flow: 'standard' }],
        tier: 'standard',
        process_name: null,
        bed_type: 'Engineering Plate',
        filament_overrides: {},
        sides: {},
      },
    })
    await loaded()

    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({ choices: { bed_type: 'Engineering Plate' } })
  })

  it('prints each slot on the side the print chose by hand, and says so in Simple (#9740)', async () => {
    const { bodies } = watch('POST', '/run')
    const { user } = renderAgain({
      printer_id: 1,
      plate_id: 1,
      copies: 1,
      choices: {
        nozzles: [{ size: '0.4', flow: 'standard' }],
        tier: 'standard',
        process_name: null,
        bed_type: 'Textured PEI Plate',
        filament_overrides: {},
        sides: { '1': 'R' },
      },
    })
    await loaded()

    expect(await screen.findByTestId('simple-hand-sides')).toHaveTextContent(
      'This print keeps the nozzle sides chosen before: slot 1 right. Switch on Advanced to change them.',
    )
    await pressPrint(user)
    await screen.findByTestId('queued-items')

    expect(bodies[0]).toMatchObject({ choices: { sides: { '1': 'R' } } })
  })

  it('keeps the choices the print did not record', async () => {
    const { bodies } = watch('POST', '/run')
    const registry = watch('GET', '/printers', '/api/v1/printers')
    const { user } = renderAgain({ printer_id: 1, plate_id: 1, copies: 1 })
    await loaded()
    await waitFor(() => expect(registry.answered).toBeGreaterThan(0))

    await pressPrint(user)
    await screen.findByTestId('queued-items')

    // No profiles recorded: the suggested Silk profile stays on, as a plain Print has it.
    expect(bodies[0]).toMatchObject({ plate_id: 1, filament_profiles: ['silk-pla'] })
  })
})
