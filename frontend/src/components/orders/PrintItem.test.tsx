import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, OPERATION_UNFINISHED } from '../../api/client'
import type { Problem } from '../../api/types'
import { REQUOTE_HINT } from './PrintItem'
import { quotedSeed } from './quotedSeed'
import { resetMockState } from '../../mocks/handlers'
import { verifiedFixDiagnostic } from '../../mocks/analyzers'
import { setMockAnalyzerDiagnostics, storedDecisions } from '../../mocks/features/analyzers'
import { acceptTimelapseFix } from '../../test/analyzerFix'
import { FILAMENT_PLA, ITEM_APPROVED, ITEM_DRAFT, ORDER_ACCEPTED, ORDER_DRAFT, OUTPUT_REAGAN, state } from '../../mocks/features/orders/state'
import { OrderPage } from '../../pages/OrderPage'
import { renderPage } from '../../test/utils'
import { choose } from '../../test/select'
import { HttpResponse, http } from 'msw'
import { choicesView } from '../../mocks/choices'
import * as fixtures from '../../mocks/fixtures'
import { HOT_PRINTER, setHotPath } from '../../mocks/features/hotPath'
import { server } from '../../mocks/server'

vi.mock('../print/PlateScene', () => ({ PlateScene: () => <div data-testid="plate-scene" /> }))

function render(route: string) {
  return renderPage(
    <Routes>
      <Route path="/orders/:id" element={<OrderPage />} />
    </Routes>,
    { route },
  )
}

/** The accepted quote of `ITEM_APPROVED`, its print setup recorded with these fixes. */
function setQuotedFixes(fixes: string[] | null) {
  for (const quote of state.quotes) {
    if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
      Object.assign(quote, {
        choices: {
          printer_id: null,
          printer: null,
          path: null,
          choices: { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null },
          prime_tower: null,
          supports: null,
          print_sequence: null,
          accepted_fixes: fixes,
        },
      })
    }
  }
}

/** The accepted quote of `ITEM_APPROVED`, its print setup recorded with `by object`. */
function setQuotedSequence() {
  for (const quote of state.quotes) {
    if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
      Object.assign(quote, {
        choices: {
          printer_id: null,
          printer: null,
          path: null,
          choices: { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null },
          prime_tower: null,
          supports: null,
          print_sequence: 'by object',
        },
      })
    }
  }
}

// #4719 — an approved item of an accepted order prints from its accepted quote: the print
// dialog in its item mode posts the item's print, and the item is queued.
describe('PrintItem', () => {
  beforeEach(() => resetMockState())
  afterEach(() => vi.restoreAllMocks())

  it("prints an approved item with the dialog's choices, and the item is queued", async () => {
    const printed = vi.spyOn(api, 'printItem')
    const plate = vi.spyOn(api, 'putPrinterBedType')
    const remembered = vi.spyOn(api, 'putModelChoices')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print the line item' })).toBeNull())
    expect(printed).toHaveBeenCalledTimes(1)
    const [orderId, itemId, body] = printed.mock.calls[0]!
    expect([orderId, itemId]).toEqual([ORDER_ACCEPTED, ITEM_APPROVED])
    expect(body.filament_plan.slots?.length).toBeGreaterThan(0)
    // Copies, plates and the project are the item's, never the dialog's.
    expect(body).not.toHaveProperty('copies')
    expect(body).not.toHaveProperty('project_id')
    // #9476: the printer's plate is remembered; the model's choices are not (the customer's).
    await waitFor(() => expect(plate).toHaveBeenCalledTimes(1))
    expect(remembered).not.toHaveBeenCalled()
    await waitFor(() => expect(state.items.find((i) => i.id === ITEM_APPROVED)!.status).toBe('queued'))
    const [attempt] = state.fulfilments.filter((f) => f.order_item_id === ITEM_APPROVED)
    expect(attempt).toMatchObject({ outcome: 'unknown', quantity: 0, copies: 2 })
    expect(attempt?.print_run_id).toBeTruthy()
    // §8.4: the attempt names the printer its run used.
    expect(attempt?.printer_name).toBeTruthy()
    const attempts = await screen.findByRole('list', { name: 'Attempts' })
    expect(await within(attempts).findByText(`on ${attempt!.printer_name}`, { exact: false })).toBeInTheDocument()
    expect(state.orders.find((o) => o.id === ORDER_ACCEPTED)!.status).toBe('in_production')
    // Printing already: no second print is offered.
    await waitFor(() => expect(screen.queryByTestId('print-item')).toBeNull())
  })

  // #4673 — the dialog opens on the accepted quote's print setup, so Print sends what was
  // quoted (the backend refuses another setup with `requote_needed`).
  it("opens on the accepted quote's print setup and sends it", async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: {
            printer_id: null,
            printer: null,
            path: null,
            choices: quoted,
            prime_tower: null,
            supports: null,
            print_sequence: 'by object',
            process_overrides: { skirt_loops: '2' },
          },
          // Not the dialog's own picks (21 then 27): the quote's spools, swapped.
          filament_plan: { slots: [{ slot_id: 1, spool_id: 27 }, { slot_id: 2, spool_id: 21 }], force_colour_match: false },
        })
      }
    }
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    const body = printed.mock.calls[0]![2]
    expect(body.choices).toMatchObject({ tier: 'draft' })
    expect(body.filament_plan?.slots).toEqual([
      { slot_id: 1, spool_id: 27 },
      { slot_id: 2, spool_id: 21 },
    ])
    // #9476: the tower, supports and sequence as shown, which are the quote's.
    expect(body).toMatchObject({ print_sequence: 'by object', prime_tower: null, supports: null })
    // #2998: the slicer settings are sent as the dialog shows them, seeded from the quote's.
    expect(body.process_overrides).toEqual({ skirt_loops: '2' })
    // #9476: the rack choice goes as the run's does; no profile the quote did not slice with.
    expect(body).toMatchObject({ rack_position: null, rack_algorithm: null })
    expect(body).not.toHaveProperty('filament_profiles')
  })

  // #9492 — an item's print applies accepted analyzer fixes: fixes other than the quote's
  // are said before Print (the server refuses them).
  it("names fixes that are not the quote's, and sends Checks' own", async () => {
    setMockAnalyzerDiagnostics([verifiedFixDiagnostic])
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: {
            printer_id: null,
            printer: null,
            path: null,
            choices: { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null },
            prime_tower: null,
            supports: null,
            print_sequence: null,
            accepted_fixes: ['a'.repeat(32)],
          },
        })
      }
    }
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())

    const decision = await acceptTimelapseFix(user, dialog)
    expect(await within(dialog).findByTestId('fixes-unquoted')).toHaveTextContent(
      "The accepted changes in Checks are not the accepted quote’s, so the print would be refused.",
    )
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2].accepted_fixes).toEqual([decision])
  })

  it("seeds the dialog with the quote's accepted fixes, and none for a quote without them", () => {
    const quote = state.quotes.find((row) => row.order_item_id === ITEM_APPROVED && row.accepted)!
    const choices = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    const fixed = 'b'.repeat(32)
    expect(quotedSeed({ ...quote, choices: { choices, accepted_fixes: [fixed] } })?.accepted_fixes).toEqual([fixed])
    expect(quotedSeed({ ...quote, choices: { choices, accepted_fixes: null } })).not.toHaveProperty('accepted_fixes')
  })

  // #9545 — Print sends Checks' fixes only once the person changes them in the dialog and
  // they are not the quote's; a list Checks loads and nobody changes prints as quoted.
  it("prints as quoted, and says so, when Checks lacks a quote's fix the person did not change", async () => {
    setQuotedFixes(['a'.repeat(32)])
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await within(dialog).findByTestId('checks-headline')
    expect(within(dialog).queryByTestId('fixes-unquoted')).toBeNull()
    expect(await within(dialog).findByTestId('accepted-changes')).toHaveTextContent(
      'This print goes as quoted, with its quote’s 1 accepted change, not these.',
    )
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2]).not.toHaveProperty('accepted_fixes')
  })

  it('sends no fixes when Checks holds none and the person changed nothing', async () => {
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await within(dialog).findByTestId('checks-headline')
    expect(within(dialog).queryByTestId('fixes-unquoted')).toBeNull()
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2]).not.toHaveProperty('accepted_fixes')
  })

  for (const [label, quoted] of [
    ['null', null],
    ['[]', []],
  ] as const) {
    it(`prints as quoted when a quote with accepted_fixes ${label} meets a stored fix the person did not change`, async () => {
      setMockAnalyzerDiagnostics([verifiedFixDiagnostic])
      setQuotedFixes(quoted === null ? null : [...quoted])
      const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
      // An earlier dialog stored the fix; this one loads it in Checks unchanged.
      await user.click(await screen.findByTestId('print-item'))
      const first = await screen.findByRole('dialog', { name: 'Print the line item' })
      await waitFor(() => expect(within(first).getByTestId('run-item-print')).toBeEnabled())
      await acceptTimelapseFix(user, first)
      await user.click(within(first).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print the line item' })).toBeNull())

      const printed = vi.spyOn(api, 'printItem')
      await user.click(await screen.findByTestId('print-item'))
      const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
      const run = within(dialog).getByTestId('run-item-print')
      await waitFor(() => expect(run).toBeEnabled())
      await waitFor(() =>
        expect(within(dialog).getByTestId('accepted-changes')).toHaveTextContent(
          'This print goes as quoted, without these accepted changes.',
        ),
      )
      expect(within(dialog).queryByTestId('fixes-unquoted')).toBeNull()
      await user.click(run)
      await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
      expect(printed.mock.calls[0]![2]).not.toHaveProperty('accepted_fixes')
      await waitFor(() => expect(state.items.find((i) => i.id === ITEM_APPROVED)!.status).toBe('queued'))
    })
  }

  // #9718 — Checks' list depends on the analysis request: a stored fix scoped to another
  // printer applies once the person picks it. That is a change the person made, so Print
  // sends Checks' new list and says the quote lacks it, as for a fix accepted by hand.
  it("sends Checks' list when a printer change applies a stored fix, and says the quote lacks it", async () => {
    setMockAnalyzerDiagnostics([verifiedFixDiagnostic])
    setQuotedFixes(null)
    const other = choicesView.printers![1]!
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    // An earlier dialog stored the fix; it is scoped to the other printer, so it does not
    // apply on the printer this dialog opens on.
    await user.click(await screen.findByTestId('print-item'))
    const first = await screen.findByRole('dialog', { name: 'Print the line item' })
    await waitFor(() => expect(within(first).getByTestId('run-item-print')).toBeEnabled())
    const decision = await acceptTimelapseFix(user, first)
    await user.click(within(first).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print the line item' })).toBeNull())
    storedDecisions().find((row) => row.id === decision)!.scope = { kind: 'printer', key: `id:${other.id}` }

    const printed = vi.spyOn(api, 'printItem')
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    await waitFor(() => expect(within(dialog).getByTestId('run-item-print')).toBeEnabled())
    // The finding is open on this printer: Checks holds no accepted fix.
    const row = await within(dialog).findByTestId('diagnostic-SB9901')
    expect(within(row).getByRole('button', { name: 'Preview fix: Record a timelapse' })).toBeInTheDocument()
    expect(within(dialog).queryByTestId('fixes-unquoted')).toBeNull()

    await choose(user, within(dialog).getByRole('combobox', { name: 'Printer' }), new RegExp(`^${other.name}`))
    expect(await within(dialog).findByTestId('fixes-unquoted')).toHaveTextContent(
      "The accepted changes in Checks are not the accepted quote’s, so the print would be refused.",
    )
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalled())
    expect(printed.mock.calls[0]![2].accepted_fixes).toEqual([decision])
  })

  it('sends the fixes the person accepts in a quote without fixes, and says the quote lacks them', async () => {
    setMockAnalyzerDiagnostics([verifiedFixDiagnostic])
    setQuotedFixes(null)
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    const decision = await acceptTimelapseFix(user, dialog)
    expect(await within(dialog).findByTestId('fixes-unquoted')).toBeInTheDocument()
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2].accepted_fixes).toEqual([decision])
  })

  // #9476 — a setup other than the quote's is said before Print, with a way back to it.
  it("names the setup that is not the quote's, and puts the quote's back", async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: { printer_id: null, printer: null, path: null, choices: quoted, prime_tower: null, supports: null, print_sequence: null },
        })
      }
    }
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    expect(within(dialog).queryByTestId('setup-unquoted')).toBeNull()

    await user.click(within(dialog).getByTestId('print-summary-quality-open'))
    await choose(user, within(dialog).getByLabelText('Process'), '0.20mm Standard @BBL H2C')
    const notice = await within(dialog).findByTestId('setup-unquoted')
    expect(notice).toHaveTextContent("This print's quality is not the accepted quote's, so the print would be refused.")

    await user.click(within(notice).getByTestId('setup-use-quoted'))
    await waitFor(() => expect(within(dialog).queryByTestId('setup-unquoted')).toBeNull())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2].choices).toMatchObject({ tier: 'draft', process_name: null })
  })

  // #9091 — a setup that is not the quote's is quoted again from the dialog, with the
  // dialog's own setup and the item's filaments; the new quote then waits for Accept.
  it('quotes the item again with the setup the dialog shows', async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: { printer_id: null, printer: null, path: null, choices: quoted, prime_tower: null, supports: null, print_sequence: null },
        })
      }
    }
    // The item's own filaments price the quote: an accepted item's are pinned.
    for (const colour of state.items.find((row) => row.id === ITEM_APPROVED)!.colours) colour.filament_id = FILAMENT_PLA
    const quoting = vi.spyOn(api, 'quoteItem')
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    await waitFor(() => expect(within(dialog).getByTestId('run-item-print')).toBeEnabled())
    expect(within(dialog).queryByTestId('requote-item')).toBeNull()

    await user.click(within(dialog).getByTestId('print-summary-quality-open'))
    await choose(user, within(dialog).getByLabelText('Process'), '0.20mm Standard @BBL H2C')
    const requote = await within(dialog).findByTestId('requote-item')
    expect(requote).toHaveTextContent('Quote again with these settings')
    await waitFor(() => expect(requote).toBeEnabled())
    await user.click(requote)
    await waitFor(() => expect(quoting).toHaveBeenCalledTimes(1))
    const [orderId, itemId, body] = quoting.mock.calls[0]!
    expect([orderId, itemId]).toEqual([ORDER_ACCEPTED, ITEM_APPROVED])
    expect(body.choices).toMatchObject({ process_name: '0.20mm Standard @BBL H2C' })
    expect(body.filaments).toEqual({})
    expect(body).not.toHaveProperty('inputs')
    expect(printed).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print the line item' })).toBeNull())
  })

  // #9090 — in one step: Print becomes "Print and update the quote…", which quotes the
  // dialog's setup once, shows the new quote beside the accepted one with the price policy,
  // and then prints from that quote, whose run accepts it with the policy shown.
  it('prints and updates the quote in one step', async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: { printer_id: null, printer: null, path: null, choices: quoted, prime_tower: null, supports: null, print_sequence: null },
        })
      }
    }
    for (const colour of state.items.find((row) => row.id === ITEM_APPROVED)!.colours) colour.filament_id = FILAMENT_PLA
    const agreed = state.quotes.find((q) => q.order_item_id === ITEM_APPROVED && q.accepted)!
    const quoting = vi.spyOn(api, 'quoteItem')
    const printed = vi.spyOn(api, 'printItem')
    const oneStep = vi.spyOn(api, 'printRequotedItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    await waitFor(() => expect(within(dialog).getByTestId('run-item-print')).toBeEnabled())
    expect(within(dialog).queryByTestId('requote-and-print')).toBeNull()

    await user.click(within(dialog).getByTestId('print-summary-quality-open'))
    await choose(user, within(dialog).getByLabelText('Process'), '0.20mm Standard @BBL H2C')
    const start = await within(dialog).findByTestId('requote-and-print')
    expect(start).toHaveTextContent('Print and update the quote…')
    expect(within(dialog).queryByTestId('run-item-print')).toBeNull()
    await waitFor(() => expect(start).toBeEnabled())
    await user.click(start)

    const confirm = await within(dialog).findByTestId('requote-confirm', {}, { timeout: 5000 })
    expect(quoting).toHaveBeenCalledTimes(1)
    const [, , body] = quoting.mock.calls[0]!
    expect(body.choices).toMatchObject({ process_name: '0.20mm Standard @BBL H2C' })
    const made = state.quotes.find((q) => q.order_item_id === ITEM_APPROVED && q.requotes_quote_id === agreed.id)!
    expect(within(confirm).getByTestId('requote-row-Price')).toHaveTextContent(/\$/)
    expect(within(confirm).getByTestId('requote-policy-absorb')).toHaveTextContent('(your setting)')
    expect(within(confirm).getByRole('radio', { name: 'Keep the agreed price' })).toBeChecked()
    expect(within(confirm).queryByTestId('requote-customer-untold')).toBeNull()

    await user.click(within(confirm).getByRole('radio', { name: 'Charge the new price' }))
    expect(within(confirm).getByTestId('requote-customer-untold')).toHaveTextContent('The customer is not told of the new price.')
    expect(within(confirm).getByRole('link', { name: 'Tell the customer' })).toHaveAttribute('href', '#customer-contact')
    await user.click(within(confirm).getByRole('radio', { name: 'Keep the agreed price' }))

    await user.click(within(dialog).getByTestId('run-requote-print'))
    await waitFor(() => expect(oneStep).toHaveBeenCalledTimes(1))
    const [orderId, itemId, quoteId, sent] = oneStep.mock.calls[0]!
    expect([orderId, itemId, quoteId]).toEqual([ORDER_ACCEPTED, ITEM_APPROVED, made.id])
    expect(sent.price_policy).toBe('absorb')
    expect(sent.choices).toMatchObject({ process_name: '0.20mm Standard @BBL H2C' })
    // One slice quote, and no plain print.
    expect(quoting).toHaveBeenCalledTimes(1)
    expect(printed).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print the line item' })).toBeNull())
    expect(made.accepted).toBe(true)
    expect(made.total_minor).toBe(agreed.total_minor)
    expect(made.price_policy).toBe('absorb')
  })

  // #9520 — the notice compares what `setup_differences` compares: a quote that recorded no
  // bed type was sliced on the default plate, so another plate is named.
  it("names a bed plate the quote did not record, and puts the quote's back", async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: { printer_id: null, printer: null, path: null, choices: quoted, prime_tower: null, supports: null, print_sequence: null },
        })
      }
    }
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    expect(within(dialog).queryByTestId('setup-unquoted')).toBeNull()

    await user.click(within(dialog).getByTestId('print-summary-plate-open'))
    await choose(user, within(dialog).getByLabelText('Plate'), 'Engineering Plate')
    const notice = await within(dialog).findByTestId('setup-unquoted')
    expect(notice).toHaveTextContent("This print's bed plate is not the accepted quote's, so the print would be refused.")

    await user.click(within(notice).getByTestId('setup-use-quoted'))
    await waitFor(() => expect(within(dialog).queryByTestId('setup-unquoted')).toBeNull())
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2].choices).toMatchObject({ bed_type: 'Textured PEI Plate' })
  })

  // #9520 — Print waits for the quote's setup: before it seeds the dialog, Print would send
  // the dialog's own choices, which the server refuses `requote_needed`.
  it("holds Print until the quote's setup has seeded the dialog", async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: {
            printer_id: null,
            printer: null,
            path: null,
            choices: quoted,
            prime_tower: { enabled: true },
            supports: null,
            print_sequence: 'by object',
          },
        })
      }
    }
    // The project list holds the seed back until it answers.
    let answer!: () => void
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    const projects = api.getProjects
    vi.spyOn(api, 'getProjects').mockImplementation(async (...args) => {
      await held
      return projects(...args)
    })
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await within(dialog).findByTestId('filament-slot-1')
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(run).toBeDisabled()
    // #9762: and says why.
    expect(within(dialog).getByTestId('print-footer-status')).toHaveTextContent("Loading the accepted quote's setup…")

    answer()
    await waitFor(() => expect(run).toBeEnabled())
    expect(within(dialog).queryByText("Loading the accepted quote's setup…")).toBeNull()
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2]).toMatchObject({ print_sequence: 'by object', prime_tower: { enabled: true } })
  })

  // #9762 — a failed read the seed waits for never leaves Print held with no reason.
  it("seeds the quote's setup when the project list cannot be read", async () => {
    setQuotedSequence()
    vi.spyOn(api, 'getProjects').mockRejectedValue(new ApiError(503, 'Projects are down.'))
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2]).toMatchObject({ print_sequence: 'by object' })
  })

  it("says the dialog's read failed, not that the quote's setup is loading", async () => {
    setQuotedSequence()
    vi.spyOn(api, 'getChoices').mockRejectedValue(new ApiError(503, 'Bambuddy is down.'))
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Bambuddy is down.')
    expect(within(dialog).getByTestId('run-item-print')).toBeDisabled()
    expect(within(dialog).queryByText("Loading the accepted quote's setup…")).toBeNull()
  })

  // #5761 review — a quote with a setup but no spools seeds no plan: the dialog's own picks
  // (21 then 27) are what Print sends.
  it('keeps the dialog spools for a quote with choices and no filament plan', async () => {
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: { printer_id: null, printer: null, path: null, choices: quoted, prime_tower: null, supports: null, print_sequence: null },
          filament_plan: null,
        })
      }
    }
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    const body = printed.mock.calls[0]![2]
    expect(body.choices).toMatchObject({ tier: 'draft' })
    expect(body.filament_plan?.slots).toEqual([
      { slot_id: 1, spool_id: 21 },
      { slot_id: 2, spool_id: 27 },
    ])
  })

  // #5761 review — a quote on a LAN-only printer names it by its registry row alone; the
  // dialog opens on that row and Print sends it.
  it("opens on the quote's LAN-only printer", async () => {
    setHotPath(true)
    const lanOnly = { ...HOT_PRINTER, bambuddy_printer_id: null, bambuddy_active: false }
    server.use(
      http.get('/api/v1/printers', () => HttpResponse.json([lanOnly])),
      // Opens on Bambuddy's printer; a read for the row is the row's, with no Bambuddy id.
      http.get('/api/v1/print/outputs/:id/choices', ({ request }) => {
        const row = new URL(request.url).searchParams.get('printer') === lanOnly.id
        return HttpResponse.json({
          ...choicesView,
          ...(row
            ? {
                printer_id: null,
                filaments: { ...fixtures.filamentOptions, printer_id: null },
                model_choices: { printer_id: null, filament_plan: [] },
              }
            : {}),
          lan_printers: [lanOnly.id],
        })
      }),
    )
    const quoted = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null }
    for (const quote of state.quotes) {
      if (quote.order_item_id === ITEM_APPROVED && quote.accepted) {
        Object.assign(quote, {
          choices: { printer_id: null, printer: lanOnly.id, path: 'native', choices: quoted, prime_tower: null, supports: null, print_sequence: null },
          filament_plan: null,
        })
      }
    }
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: 'Printer' })).toHaveTextContent(lanOnly.name))
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]![2]).toMatchObject({ printer: lanOnly.id })
  })

  // #5544 — a library file item prints its file: the dialog opens on the file, not an output.
  it('prints an approved library file item on its file', async () => {
    Object.assign(state.items.find((i) => i.id === ITEM_APPROVED)!, {
      kind: 'library_file',
      reference: null,
      output_id: null,
      colours: [],
      library_file: { id: 120, filename: 'drawer-label.3mf', library: 'bambuddy' },
    })
    const printed = vi.spyOn(api, 'printItem')
    const plates = vi.spyOn(api, 'getLibraryPlates')
    const outputPlates = vi.spyOn(api, 'getOutputPlates')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    await waitFor(() => expect(plates).toHaveBeenCalledWith(120))
    expect(outputPlates).not.toHaveBeenCalled()
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print the line item' })).toBeNull())
    expect(printed).toHaveBeenCalledTimes(1)
    expect(printed.mock.calls[0]!.slice(0, 2)).toEqual([ORDER_ACCEPTED, ITEM_APPROVED])
    await waitFor(() => expect(state.items.find((i) => i.id === ITEM_APPROVED)!.status).toBe('queued'))
    expect(state.fulfilments.filter((f) => f.order_item_id === ITEM_APPROVED)).toHaveLength(1)
  })

  it("keeps the dialog open with the server's refusal", async () => {
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    // The accepted quote is gone meanwhile: the item wants a new one. It goes as the print is sent,
    // so no read of the page still out shows the item with no accepted quote.
    server.use(
      http.post('/api/v1/orders/:id/items/:item/print', () => {
        for (const quote of state.quotes) if (quote.order_item_id === ITEM_APPROVED) quote.accepted = false
        return undefined
      }),
    )
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    const error = await within(dialog).findByTestId('quote-error')
    expect(error).toHaveTextContent('needs a new quote')
    // Not a setup that differs: no hint (#5732 review).
    expect(error).not.toHaveTextContent(REQUOTE_HINT)
    expect(state.items.find((i) => i.id === ITEM_APPROVED)!.status).toBe('approved')
  })

  // #9476 — the check's refusal holds the item's Print, as it holds Print, and is said.
  it("holds Print while the check refuses these choices", async () => {
    server.use(
      http.post(`/api/v1/print/outputs/:id/check`, () =>
        HttpResponse.json({ errors: ['No spool loaded for slot 2.'], warnings: [], rack: null }),
      ),
    )
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    expect(await within(dialog).findByTestId('footer-blocking')).toHaveTextContent('No spool loaded for slot 2.')
    expect(within(dialog).getByTestId('run-item-print')).toBeDisabled()
  })

  // #9476 — a lost answer may have started the print: no second Print is offered.
  it('says a print whose answer never came may have started, and offers no Print', async () => {
    vi.spyOn(api, 'printItem').mockRejectedValue(
      new ApiError({ type: OPERATION_UNFINISHED, title: 'Unfinished', status: 503, detail: 'No answer came.' }),
    )
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    const lost = await within(dialog).findByTestId('run-unanswered')
    expect(lost).toHaveTextContent("No answer came. The print may still have started. Check the item's attempts")
    expect(within(dialog).queryByTestId('run-item-print')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeEnabled()
  })

  // #9476 — a 422 is for these choices: Print is held, and the problem's warnings listed.
  it('holds Print after a 422 and lists the warnings it carries', async () => {
    vi.spyOn(api, 'printItem').mockRejectedValue(
      new ApiError({
        title: 'Unprocessable',
        status: 422,
        detail: 'The objects overlap.',
        warnings: [{ kind: 'object-conflict', message: 'Plate 1: two objects overlap.' }],
      } as Problem),
    )
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    const error = await within(dialog).findByTestId('quote-error')
    expect(within(error).getByTestId('quote-warnings')).toHaveTextContent('Plate 1: two objects overlap.')
    expect(error).toHaveTextContent('The objects overlap.')
    expect(run).toBeDisabled()
  })

  // #4673: a print whose setup differs from the quote's says what to do on this page.
  it('adds the hint to a refusal whose setup differs from the quote', async () => {
    vi.spyOn(api, 'printItem').mockRejectedValue(
      new ApiError({
        type: 'https://scadbuddy.dev/problems/orders/requote_needed',
        title: 'Conflict',
        status: 409,
        detail: "item i needs a new quote before it prints: its print sends choices the quote was not sliced with",
        reason: 'setup_differs',
        differs: ['choices'],
      } as Problem),
    )
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await user.click(await screen.findByTestId('print-item'))
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    const error = await within(dialog).findByTestId('quote-error')
    expect(error).toHaveTextContent('not sliced with.')
    expect(error).toHaveTextContent("Quote the item again, or ask the assistant to print it with the quote's setup.")
  })

  // #5701 PR 5: an item whose render made several outputs prints each one on its own; the
  // item's own print would print the first alone, so it is not offered.
  it('prints each output of a kit on its own', async () => {
    const kit = [OUTPUT_REAGAN, 'b'.repeat(32)]
    const item = state.items.find((i) => i.id === ITEM_APPROVED)!
    Object.assign(item, { output_id: OUTPUT_REAGAN, kit_outputs: kit, kit_count: 2 })
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    const parts = await screen.findByRole('list', { name: 'Outputs to print' })
    expect(screen.queryByTestId('print-item')).toBeNull()
    expect(within(parts).getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByTestId('item-section-print')).toHaveTextContent('record the attempt')
    await user.click(within(parts).getByRole('button', { name: 'Print output 2 of 2' }))
    expect(await screen.findByRole('dialog', { name: 'Print' })).toBeInTheDocument()
    expect(printed).not.toHaveBeenCalled()
  })

  // Review of #7876: the effect's key keeps each id whole, whatever characters it holds.
  it('reads each kit output by its whole id', async () => {
    const odd = 'x,y'
    const item = state.items.find((i) => i.id === ITEM_APPROVED)!
    Object.assign(item, { output_id: OUTPUT_REAGAN, kit_outputs: [OUTPUT_REAGAN, odd], kit_count: 2 })
    const read = vi.spyOn(api, 'getOutput')
    render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    await screen.findByRole('list', { name: 'Outputs to print' })
    await waitFor(() => expect(read).toHaveBeenCalledWith(odd))
    expect(read).not.toHaveBeenCalledWith('x')
  })

  // Review of #7790: a kit known only by its render job (another path set the output) is a
  // kit here too, as the backend refuses its own print; the page says to save the others.
  it('names the outputs a kit has not saved', async () => {
    const item = state.items.find((i) => i.id === ITEM_APPROVED)!
    Object.assign(item, { output_id: OUTPUT_REAGAN, kit_outputs: [OUTPUT_REAGAN], kit_count: 3 })
    render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    const parts = await screen.findByRole('list', { name: 'Outputs to print' })
    expect(screen.queryByTestId('print-item')).toBeNull()
    expect(within(parts).getByRole('button', { name: 'Print output 1 of 3' })).toBeInTheDocument()
    expect(screen.getByRole('note')).toHaveTextContent('The order holds 1 of them. Save the others')
  })

  // #8481: an accepted storefront item has a design and no output. Print… renders the design
  // first (once), keeps that output on the item, then opens the dialog in item mode; the
  // customer's accepted price stays.
  it('renders an accepted item with no output first, then prints it in item mode', async () => {
    const item = state.items.find((i) => i.id === ITEM_APPROVED)!
    item.output_id = null
    const accepted = state.quotes.filter((q) => q.order_item_id === ITEM_APPROVED && q.accepted).map((q) => q.id)
    expect(accepted).toHaveLength(1)
    const renderItem = vi.spyOn(api, 'renderItem')
    const printed = vi.spyOn(api, 'printItem')
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    const button = await screen.findByTestId('print-item')
    expect(button).toHaveTextContent('Print…')
    await user.click(button)
    const dialog = await screen.findByRole('dialog', { name: 'Print the line item' })
    expect(renderItem).toHaveBeenCalledTimes(1)
    expect(renderItem.mock.calls[0]!.slice(0, 2)).toEqual([ORDER_ACCEPTED, ITEM_APPROVED])
    expect(state.items.find((i) => i.id === ITEM_APPROVED)!.output_id).toBe(OUTPUT_REAGAN)
    const run = within(dialog).getByTestId('run-item-print')
    await waitFor(() => expect(run).toBeEnabled())
    await user.click(run)
    await waitFor(() => expect(printed).toHaveBeenCalledTimes(1))
    expect(printed.mock.calls[0]!.slice(0, 2)).toEqual([ORDER_ACCEPTED, ITEM_APPROVED])
    expect(state.quotes.filter((q) => q.order_item_id === ITEM_APPROVED && q.accepted).map((q) => q.id)).toEqual(accepted)
  })

  it('starts one render while the first is still running', async () => {
    state.items.find((i) => i.id === ITEM_APPROVED)!.output_id = null
    const renderItem = vi.spyOn(api, 'renderItem').mockImplementation(() => new Promise(() => undefined))
    const { user } = render(`/orders/${ORDER_ACCEPTED}?item=${ITEM_APPROVED}`)
    const button = await screen.findByTestId('print-item')
    await user.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    expect(await screen.findByTestId('quote-running')).toHaveTextContent('Rendering the design')
    expect(renderItem).toHaveBeenCalledTimes(1)
  })

  it('is not offered before the order is accepted', async () => {
    render(`/orders/${ORDER_DRAFT}?item=${ITEM_DRAFT}`)
    await screen.findByRole('region', { name: 'Fulfilment' })
    expect(screen.queryByTestId('print-item')).toBeNull()
  })
})
