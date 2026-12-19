import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { Output } from '../api/types'
import { choicesView, queuedResult } from '../mocks/choices'
import * as fixtures from '../mocks/fixtures'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { choose } from '../test/select'
import { renderPage } from '../test/utils'
import { SECTIONS_KEY } from './print/printSections'
import { PrintPicker } from './PrintPicker'
import { setUseCostsServed } from '../mocks/features/filamentUseCosts'

// #6885 — the dialog's layout: one summary row in both modes (printer, nozzle, bed plate,
// quality), Advanced's collapsible sections, the footer's estimate and blocking check, and
// a remembered held option as a neutral chip.

vi.mock('./print/PlateScene', () => ({ PlateScene: () => <div data-testid="plate-scene" /> }))

const output = fixtures.outputs[0] as Output

beforeEach(() => {
  resetMockState()
  window.localStorage.removeItem(SECTIONS_KEY)
})
afterEach(() => vi.restoreAllMocks())

function renderPicker(queue = false) {
  return renderPage(
    <PrintPicker open queue={queue} source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />,
  )
}

async function loaded() {
  await screen.findByRole('switch', { name: 'Advanced' })
  await screen.findByTestId('filament-slot-1')
}

describe('PrintPicker · the summary row (#6885)', () => {
  it('shows in Simple what will print: the printer, the nozzle, the bed plate and the quality', async () => {
    renderPicker()
    await loaded()
    const row = screen.getByTestId('print-summary')
    expect(within(row).getByRole('combobox', { name: 'Printer' })).toHaveTextContent('3DP-31B-598')
    expect(within(row).getByTestId('print-summary-nozzle')).toHaveTextContent(/^0\.4 mm (Standard|High Flow)$/)
    expect(within(row).getByTestId('print-summary-plate')).toHaveTextContent('Textured PEI Plate')
    expect(within(row).getByTestId('print-summary-quality')).toHaveTextContent('0.20mm Standard @BBL H2C')
    // Each step stays shut until its cell is opened.
    expect(screen.queryByLabelText('Plate')).toBeNull()
    expect(screen.queryByRole('group', { name: /nozzles/i })).toBeNull()
  })

  it('opens the bed plate in place in Simple, sends the plate chosen there, and says to swap it (#6884)', async () => {
    const run = vi.spyOn(api, 'runPrint').mockResolvedValue(queuedResult)
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('print-summary-plate-open'))
    await choose(user, screen.getByLabelText('Plate'), 'Engineering Plate')
    expect(screen.getByTestId('print-summary-plate')).toHaveTextContent('Engineering Plate')
    // Shut again, the row still says to swap the plate.
    await user.click(screen.getByTestId('print-summary-plate-open'))
    expect(screen.queryByLabelText('Plate')).toBeNull()
    expect(screen.getByTestId('print-summary-plate-note')).toHaveTextContent(
      "The 3DP-31B-598's last print used Textured PEI Plate. Swap to Engineering Plate before this starts.",
    )

    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    await user.click(screen.getByTestId('run-print'))
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]![1].choices).toMatchObject({ bed_type: 'Engineering Plate' })
  })

  it('has one nozzle control: the nozzle cell opens the nozzle step in Simple, and Advanced has it once', async () => {
    const run = vi.spyOn(api, 'runPrint').mockResolvedValue(queuedResult)
    const { user } = renderPicker()
    await loaded()
    expect(screen.queryByTestId('flow-high_flow')).toBeNull()

    await user.click(screen.getByTestId('print-summary-nozzle-open'))
    const step = screen.getByRole('group', { name: /nozzles/i })
    await user.click(within(step).getByRole('radio', { name: 'Left High Flow' }))
    await user.click(within(step).getByRole('radio', { name: 'Right High Flow' }))
    expect(screen.getByTestId('print-summary-nozzle')).toHaveTextContent('0.4 mm High Flow')

    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(screen.getAllByRole('group', { name: /nozzles/i })).toHaveLength(1)
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))

    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    await user.click(screen.getByTestId('run-print'))
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]![1].choices?.nozzles).toEqual([
      { size: '0.4', flow: 'high_flow' },
      { size: '0.4', flow: 'high_flow' },
    ])
  })
})

describe('PrintPicker · a round trip through Advanced (#6885 review)', () => {
  it("puts Simple back on the tier's process and one flow, as leaving Advanced always has", async () => {
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('print-summary-quality-open'))
    await choose(user, screen.getByLabelText('Process'), '0.24mm Standard @BBL H2C')
    expect(screen.getByTestId('print-summary-quality')).toHaveTextContent('0.24mm Standard @BBL H2C')

    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    await user.click(screen.getByRole('radio', { name: 'Right High Flow' }))
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(screen.getByTestId('print-summary-quality')).toHaveTextContent('0.20mm Standard @BBL H2C')
    expect(screen.getByTestId('print-summary-nozzle')).not.toHaveTextContent(/left|right/)
  })
})

describe('PrintPicker · Advanced sections (#6885)', () => {
  it('groups the steps into sections, and remembers a closed one for this viewer', async () => {
    const { user, unmount } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))

    const titles = screen
      .getAllByRole('region')
      .filter((region) => region.id.startsWith('print-section-'))
      .map((region) => document.getElementById(region.getAttribute('aria-labelledby') ?? '')?.textContent)
    expect(titles).toEqual([
      'Nozzles',
      'Quality and plate',
      'Supports, prime tower and print sequence',
      'Filing and copies',
      'Slicer settings',
    ])
    const tower = screen.getByRole('region', { name: 'Supports, prime tower and print sequence' })
    const sequence = within(tower).getAllByText('Print sequence')[0]!
    expect(sequence).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Supports, prime tower and print sequence' }))
    expect(sequence).not.toBeVisible()
    expect(JSON.parse(window.localStorage.getItem(SECTIONS_KEY) ?? '{}')).toMatchObject({ tower: false, nozzles: true })

    unmount()
    const again = renderPicker()
    await loaded()
    await again.user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(screen.getByRole('button', { name: 'Supports, prime tower and print sequence' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.getByRole('button', { name: 'Nozzles' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('opens a closed section from its summary cell', async () => {
    window.localStorage.setItem(SECTIONS_KEY, JSON.stringify({ nozzles: false }))
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(screen.getByRole('button', { name: 'Nozzles' })).toHaveAttribute('aria-expanded', 'false')
    await user.click(screen.getByTestId('print-summary-nozzle-open'))
    expect(screen.getByRole('button', { name: 'Nozzles' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('names in a closed section what it still sends: a remembered hold, the sequence', async () => {
    window.localStorage.setItem(SECTIONS_KEY, JSON.stringify({ filing: false, tower: false }))
    server.use(
      http.get('/api/v1/settings/print-options', () =>
        HttpResponse.json({ ...fixtures.printOptions, global_options: { manual_start: true } }),
      ),
    )
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    const filing = screen.getByRole('button', { name: 'Filing and copies' })
    expect(filing).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(filing).toHaveTextContent('Waits for a manual start'))

    const tower = screen.getByRole('button', { name: 'Supports, prime tower and print sequence' })
    expect(tower).not.toHaveTextContent('Print sequence by object')
    await user.click(tower)
    await choose(user, screen.getByLabelText('Print sequence'), 'By object')
    await user.click(tower)
    expect(tower).toHaveTextContent('Print sequence by object')
  })

  it("follows the options' own saves in a closed section's header", async () => {
    let stored: Record<string, unknown> = { manual_start: true }
    server.use(
      http.get('/api/v1/settings/print-options', () =>
        HttpResponse.json({ ...fixtures.printOptions, global_options: stored }),
      ),
      http.put('/api/v1/settings/print-options', async ({ request }) => {
        stored = ((await request.json()) as { options: Record<string, unknown> }).options
        return HttpResponse.json({ ...fixtures.printOptions, global_options: stored })
      }),
    )
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    const section = screen.getByRole('region', { name: 'Filing and copies' })
    const chip = await within(section).findByTestId('holding-manual_start')
    await user.click(within(chip).getByRole('button', { name: 'Stop remembering' }))
    await waitFor(() => expect(within(section).queryByTestId('holding-manual_start')).toBeNull())

    const filing = screen.getByRole('button', { name: 'Filing and copies' })
    await user.click(filing)
    expect(filing).toHaveAttribute('aria-expanded', 'false')
    expect(filing).not.toHaveTextContent('Waits for a manual start')
  })

  it('keeps the plate swap reminder in sight while "Quality and plate" is closed', async () => {
    window.localStorage.setItem(SECTIONS_KEY, JSON.stringify({ quality: false }))
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByTestId('print-summary-plate-open'))
    await choose(user, screen.getByLabelText('Plate'), 'Engineering Plate')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(screen.getByTestId('print-summary-plate-note')).toHaveTextContent('Swap to Engineering Plate before this starts.')

    // The plate cell opens the section; the step says it, and the row does not say it twice.
    await user.click(screen.getByTestId('print-summary-plate-open'))
    expect(screen.getByRole('button', { name: 'Quality and plate' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByTestId('print-summary-plate-note')).toBeNull()
    expect(screen.getAllByText(/Swap to Engineering Plate before this starts\./)).toHaveLength(1)
  })

  it('keeps every section open when the storage cannot be read', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const { user } = renderPicker()
    await loaded()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(screen.getByRole('button', { name: 'Slicer settings' })).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('PrintPicker · the footer (#6885)', () => {
  it('shows the slice estimate beside Print', async () => {
    renderPicker()
    await loaded()
    const footer = await screen.findByTestId('footer-estimate', {}, { timeout: 8000 })
    expect(within(footer).getByTestId('footer-time')).toHaveTextContent('30m')
    expect(within(footer).getByTestId('footer-grams')).toHaveTextContent('6.7 g')
  })

  it('shows the slice\'s filament cost at the chosen spools (#10757)', async () => {
    let asked: unknown = null
    server.events.on('request:start', async ({ request }) => {
      if (request.url.endsWith('/filament/use-costs')) asked = await request.clone().json()
    })
    renderPicker()
    await loaded()
    const cost = await screen.findByTestId('footer-cost', {}, { timeout: 8000 })
    // Each slot's grams at its chosen spool: 6.6 g at the mock's 25 per kg.
    expect(asked).toEqual({
      uses: [
        { spool: 21, grams: '3.300' },
        { spool: 27, grams: '3.300' },
      ],
    })
    expect(cost).toHaveTextContent('$0.17')
    expect(screen.queryByTestId('footer-cost-unpriced')).toBeNull()
    server.events.removeAllListeners()
  })

  it('says how many slots have no price (#10757)', async () => {
    server.use(
      http.post('/api/v1/filament/use-costs', () =>
        HttpResponse.json({ currency: 'USD', minor_exponent: 2, total: '0.1000', unpriced: 1, uses: [] }),
      ),
    )
    renderPicker()
    await loaded()
    expect(await screen.findByTestId('footer-cost-unpriced', {}, { timeout: 8000 })).toHaveTextContent(
      '(1 slot has no price)',
    )
    expect(screen.getByTestId('footer-cost')).toHaveTextContent('$0.10')
  })

  it('shows no cost where core does not price uses (#10757)', async () => {
    setUseCostsServed(false)
    const answered = new Promise<void>((resolve) => {
      server.events.on('response:mocked', ({ request }) => {
        if (request.url.endsWith('/filament/use-costs')) resolve()
      })
    })
    renderPicker()
    await loaded()
    await answered
    await screen.findByTestId('footer-estimate', {}, { timeout: 8000 })
    expect(screen.queryByTestId('footer-cost')).toBeNull()
    server.events.removeAllListeners()
  })

  it('names the first check that holds Print', async () => {
    const refusal = 'Slot 1 has no spool this printer can feed.'
    server.use(http.post('/api/v1/print/outputs/:id/check', () => HttpResponse.json({ errors: [refusal], warnings: [] })))
    renderPicker()
    await loaded()
    expect(await screen.findByTestId('footer-blocking')).toHaveTextContent(refusal)
    expect(screen.getByTestId('run-print')).toBeDisabled()
  })
})

describe('PrintPicker · an empty slot (#6885)', () => {
  it.each([
    ['Print', false],
    ['Queue', true],
  ])('says a slot is empty only once %s is pressed, sends nothing, and stops once it is filled', async (_name, queue) => {
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', () =>
        HttpResponse.json({
          ...choicesView,
          filaments: { ...choicesView.filaments, suggested: [{ slot_id: 1, spool_id: 21 }] },
        }),
      ),
    )
    const run = vi.spyOn(api, 'runPrint').mockResolvedValue(queuedResult)
    const { user } = renderPicker(queue)
    await loaded()
    await screen.findByTestId('filament-slot-2')
    expect(screen.queryByText(/has no filament chosen/)).toBeNull()

    await waitFor(() => expect(screen.getByTestId('run-print')).toBeEnabled())
    await user.click(screen.getByTestId('run-print'))
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Slot 2 has no filament chosen.')
    expect(screen.getByTestId('footer-blocking')).toHaveTextContent('Slot 2 has no filament chosen.')
    expect(run).not.toHaveBeenCalled()

    await user.click(within(screen.getByTestId('filament-slot-2')).getAllByRole('radio')[0]!)
    await waitFor(() => expect(screen.queryByText(/has no filament chosen/)).toBeNull())
  })
})

describe('PrintPicker · a remembered held option (#6885)', () => {
  it('shows as a neutral chip with "Not this time" and "Stop remembering", not an error', async () => {
    server.use(
      http.get('/api/v1/settings/print-options', () =>
        HttpResponse.json({ ...fixtures.printOptions, global_options: { manual_start: true } }),
      ),
    )
    renderPicker()
    await loaded()
    const chip = await screen.findByTestId('holding-manual_start')
    expect(chip).toHaveTextContent('Waits for a manual start.')
    expect(chip).toHaveTextContent('Remembered for every print.')
    expect(chip.className).not.toMatch(/warn|destructive/)
    expect(chip).not.toHaveAttribute('role', 'alert')
    expect(within(chip).getByRole('button', { name: 'Not this time' })).toBeInTheDocument()
    expect(within(chip).getByRole('button', { name: 'Stop remembering' })).toBeInTheDocument()
  })
})
