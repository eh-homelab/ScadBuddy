import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Link } from 'react-router'
import { api } from '../../api/client'
import { reviewPath } from '../../lib/needsYou'
import { server } from '../../mocks/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { respondRequests, setPendingAnswers, setPendingApprovals } from '../../mocks/features/pendingInput'
import { setFlowRunGrant } from '../../mocks/features/flows'
import { changeFlowTrigger } from '../../mocks/features/flowTriggers'
import { resetMockState } from '../../mocks/handlers'
import { NeedsYouHarness } from '../../test/needsYou'
import { renderPage } from '../../test/utils'
import { getSpool } from '../../api/filament'
import { listUnknownTrays } from '../../api/unknownTrays'
import { seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { seedHomeReturn, setMockAwaitedTrays } from '../../mocks/features/filament'
import { seedBoxOffer } from '../../mocks/features/filament/spoolOffers'
import { spoolId } from '../../mocks/features/filament/seed'
import { NeedsYouRow, NeedsYouSection } from './NeedsYou'
import type { WaitingEntry } from '../../agent/attention'
import { announceNeedsYou, emitRealtime } from '../../mocks/realtime'
import { addTask, BLOCK_TASK, NOTIFY_TASK, setTask } from '../../mocks/features/tasks'
import { seedMeshCheck } from '../../mocks/features/renderChecks'
import { clearLabelConditions, seedLabelCondition } from '../../mocks/features/labelPrinting'
import { getToasts } from '../../lib/toast'

const items = () => screen.queryAllByTestId('needs-you-item')
const item = (label: string) => {
  const found = items().find((el) => within(el).queryByRole('heading', { name: label }))
  if (!found) throw new Error(`no "${label}" item`)
  return found
}

describe('NeedsYouSection (#6399)', () => {
  beforeEach(() => {
    resetMockState()
  })

  it('shows nothing, and no error, when the unknown-tray list route is a 404', async () => {
    server.use(http.get('/api/v1/filament/unknown-trays', () => HttpResponse.json({ title: 'Not Found', status: 404, detail: 'not found' }, { status: 404 })))
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    expect(screen.queryByRole('heading', { name: 'Unknown spool' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  // #9889 — a flow task opened with notify is a request; the others, and an ended one, are not.
  it('lists an open notify task with a link that opens it, and drops it when its block ends', async () => {
    addTask(NOTIFY_TASK)
    addTask(BLOCK_TASK)
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(4))
    // The mocks' default ended task (`ENDED_TASK_ID`, "Clear the plate of Prusa") is never listed.
    expect(screen.queryByText('Clear the plate of Prusa')).not.toBeInTheDocument()
    const row = items().find((el) => el.textContent?.includes('Clear the plate of H2C'))!
    expect(within(row).getByRole('heading', { name: 'Flow task' })).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'Open task' })).toHaveAttribute('href', '/workflows/runs/run-block')
    setTask(BLOCK_TASK.id, { state: 'ended', ended_reason: 'block_ended' })
    emitRealtime('task.changed', ['tasks'], { task_id: BLOCK_TASK.id })
    await waitFor(() => expect(items()).toHaveLength(3))
    expect(screen.queryByText('Clear the plate of H2C')).not.toBeInTheDocument()
  })

  it('shows an unknown spool and opens its dialog', async () => {
    seedUnknownTray()
    const listed = await listUnknownTrays()
    server.use(http.get('/api/v1/filament/unknown-trays', () => HttpResponse.json({ ...listed, trays: listed.trays.map((tray) => ({ ...tray, printer_name: 'H2C' })) })))
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    const row = await waitFor(() => item('Unknown spool'))
    expect(row).toHaveTextContent('H2C AMS-A slot 2')
    expect(row).toHaveTextContent('Prints to H2C wait until you link the spool in AMS-A slot 2.')
    await user.click(within(row).getByRole('button', { name: 'Tell ScadBuddy which spool…' }))
    expect(await screen.findByRole('dialog', { name: 'Unknown spool in H2C AMS-A slot 2' })).toBeInTheDocument()
  })

  // #11632 — a spool's notification opens its own window, once.
  it('opens the window of the spool a notification names, and leaves it closed once the person closed it', async () => {
    seedUnknownTray()
    const { trays } = await listUnknownTrays()
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
      { route: reviewPath(`unknown_spool:${trays[0]!.id}`) },
    )
    const dialog = await screen.findByRole('dialog', { name: /^Unknown spool in/ })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    announceNeedsYou('unknown_trays')
    await waitFor(() => expect(item('Unknown spool')).toBeInTheDocument())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each([
    ['a dry box that waits', 'Which spool goes into Dry box 2?', () => (seedHomeReturn(), `home-return:${spoolId(11)}`)],
    ['a spool offered for a box', 'Which spool goes into Dry box 9?', () => (seedHomeReturn({ empty: true }), `spool-offer:${seedBoxOffer(11, 7).id}`)],
  ])('opens the window of %s (#11632)', async (_, name, seed) => {
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
      { route: reviewPath(seed()) },
    )
    expect(await screen.findByRole('dialog', { name })).toBeInTheDocument()
  })

  // #8841 — the tray chosen for a print lost its planned colour: no SB spool is named.
  it('shows a tray colour a print waits for, with the material, colour, side and printer', async () => {
    setMockAwaitedTrays([
      { run_id: 'r1', printer_id: 'p1', printer_name: 'H2C', slot_id: 2, label: 'PLA red', side: 'R', since: new Date(Date.now() - 5 * 60_000).toISOString() },
    ])
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    const row = await waitFor(() => item('Spool to load'))
    expect(row).toHaveTextContent('H2C, filament 2 of the print')
    expect(row).toHaveTextContent(
      'The tray chosen for this print no longer holds PLA red. Load PLA red into a tray of the right AMS of H2C and the print starts.',
    )
    expect(row).toHaveTextContent('asked 5 min')
    expect(within(row).getByRole('link', { name: 'Show the print' })).toHaveAttribute('href', '/history')
  })

  it.each([
    ['one print', ['r1'], 'waits for S-11 to be loaded', 'Load it into a tray of the printer and the print starts.'],
    [
      'prints on several printers (#11836)',
      ['r1', 'r2'],
      'and 1 more print wait for S-11 to be loaded',
      'Load it into a tray of a printer that waits for it, and the prints there start.',
    ],
  ])('says where to load a spool that is awaited by %s', async (_, runs, title, load) => {
    const spool = await getSpool(spoolId(11))
    const awaited_by = runs.map((run_id) => ({ run_id, print_name: 'Name tag', printer_name: `Printer ${run_id}` }))
    renderPage(<NeedsYouRow item={{ kind: 'spool-wait', key: 'spool-wait:s', spool: { ...spool, awaited_by } }} now={Date.now()} />)
    const row = screen.getByTestId('needs-you-item')
    expect(row).toHaveTextContent(title)
    expect(row).toHaveTextContent(load)
  })

  it('lists the rest when the tray-wait route is a 404', async () => {
    server.use(http.get('/api/v1/filament/awaited-trays', () => HttpResponse.json({ title: 'Not Found', status: 404, detail: 'not found' }, { status: 404 })))
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    expect(screen.queryByRole('heading', { name: 'Spool to load' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the dialog open, on the tray as it was, when its row goes away', async () => {
    seedUnknownTray()
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    const row = await waitFor(() => item('Unknown spool'))
    await user.click(within(row).getByRole('button', { name: 'Tell ScadBuddy which spool…' }))
    const dialog = await screen.findByRole('dialog', { name: /^Unknown spool in/ })
    // Another client links the tray: the next read no longer lists it.
    server.use(http.get('/api/v1/filament/unknown-trays', () => HttpResponse.json({ trays: [], made_from_tags: [] })))
    // #9258: the list's own event (a database trigger's, on the server) reads it again.
    announceNeedsYou('unknown_trays')
    expect(await within(dialog).findByText(/This tray is not waiting any more./)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Unknown spool' })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('lists every kind that waits on the person, each with its source and how long it has waited', async () => {
    setPendingApprovals(1)
    setPendingAnswers(1, 1)
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    const section = await screen.findByRole('region', { name: /Needs you/ })
    await waitFor(() => expect(items()).toHaveLength(5))
    expect(within(section).getByRole('heading', { name: 'Needs you, 5' })).toBeInTheDocument()
    // An MCP client's prepared action: no session, decided here.
    const prepared = item('Prepared action')
    expect(prepared).toHaveTextContent('send_to_bambuddy, asked by You')
    expect(prepared).toHaveTextContent(/asked .* ago/)
    expect(within(prepared).getByRole('button', { name: 'Approve' })).toHaveAttribute('data-agent-user-only')
    expect(item('Question')).toHaveTextContent('Which colour?')
    expect(item('Assistant: lost its ScadBuddy tab')).toHaveTextContent('The ScadBuddy tab closed; reopen it?')
    // The flows' requests the badge never counted.
    const runGrant = item('Grant request')
    expect(runGrant).toHaveTextContent('Flow run swap, asked by')
    expect(item('Standing grant request')).toHaveTextContent('A trigger of swap')
  })

  it("lists the assistant's requests while the grant requests cannot be read, as the shell does", async () => {
    server.use(http.get('/api/v1/flow-grant-requests', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    setPendingApprovals(1)
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(1))
    expect(item('Prepared action')).toBeInTheDocument()
  })

  it("opens the review a link names: the bell's Review for a standing grant", async () => {
    const { triggers } = await api.flowGrantRequests()
    const grant = triggers[0]!.grant!
    // The key carries when it was asked for, as the agent's push does (an edit asks anew).
    const key = `trigger-grant:${grant.id}:${Math.floor(Date.parse(grant.requested_at) / 1000)}`
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
      { route: reviewPath(key) },
    )
    const standing = await waitFor(() => item('Standing grant request'))
    expect(within(standing).getByRole('button', { name: 'Hide trigger' })).toHaveAttribute('aria-expanded', 'true')
    expect(within(item('Grant request')).getByRole('button', { name: 'Review grant…' })).toHaveAttribute('aria-expanded', 'false')
  })

  it("opens a shown row's review when the link changes under it: the bell's Review on /activity", async () => {
    const { triggers } = await api.flowGrantRequests()
    const grant = triggers[0]!.grant!
    const key = `trigger-grant:${grant.id}:${Math.floor(Date.parse(grant.requested_at) / 1000)}`
    const { user } = renderPage(
      <NeedsYouHarness>
        <Link to={reviewPath(key)}>Review from the bell</Link>
        <NeedsYouSection />
      </NeedsYouHarness>,
      { route: '/activity' },
    )
    const standing = await waitFor(() => item('Standing grant request'))
    expect(within(standing).getByRole('button', { name: 'Review grant…' })).toHaveAttribute('aria-expanded', 'false')
    await user.click(screen.getByRole('link', { name: 'Review from the bell' }))
    expect(within(item('Standing grant request')).getByRole('button', { name: 'Hide trigger' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('says how many grant requests wait past the ones listed', async () => {
    const listed = await api.flowGrantRequests()
    server.use(http.get('/api/v1/flow-grant-requests', () => HttpResponse.json({ ...listed, runs_total: listed.runs.length + 2, triggers_total: listed.triggers.length + 1 })))
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    expect(await screen.findByText('and 3 more grant requests')).toBeInTheDocument()
  })

  it('approves through the respond route, and the answered request leaves', async () => {
    setPendingApprovals(1)
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(3))
    await user.click(within(item('Prepared action')).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(items()).toHaveLength(2))
    expect(respondRequests()).toEqual([
      { id: 'approval:00000000-0000-4000-8000-000000000000', body: { kind: 'approval', decision: 'approve', input_hash: '0'.repeat(64) } },
    ])
  })

  it("declines a run's grant through the flow route, and reviews it in full first", async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const runGrant = item('Grant request')
    await user.click(within(runGrant).getByRole('button', { name: 'Review grant…' }))
    const panel = await within(runGrant).findByRole('region', { name: 'Grant' })
    expect(within(panel).getByRole('table', { name: 'Grant rules' })).toBeInTheDocument()
    await user.click(within(runGrant).getByRole('button', { name: 'Decline' }))
    await waitFor(() => expect(items()).toHaveLength(1))
  })

  it('opens the session of a question in the panel', async () => {
    setPendingAnswers(1)
    setFlowRunGrant('run-ask', null)
    changeFlowTrigger('trig-render', { grant: null })
    const openSession = vi.fn()
    const { user } = renderPage(
      <NeedsYouHarness openSession={openSession}>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(1))
    await user.click(screen.getByRole('button', { name: 'Answer in the assistant' }))
    expect(openSession).toHaveBeenCalledWith('00000000-0000-4000-8000-000000002000')
  })

  it('lists a label printer condition with no button, and drops it when the condition clears (#9037)', async () => {
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    seedLabelCondition({ kind: 'media_empty' })
    await waitFor(() => expect(items()).toHaveLength(3))
    const row = item('Label printer')
    expect(row).toHaveAttribute('data-kind', 'label-printer')
    expect(row).toHaveTextContent('Label queue S-EDCDU03-2x1')
    expect(row).toHaveTextContent('Load a roll of labels.')
    expect(within(row).queryAllByRole('button')).toEqual([])
    clearLabelConditions()
    await waitFor(() => expect(items()).toHaveLength(2))
  })

  it('lists a mesh check, shows its findings in a dialog, and drops the row when the notice is dismissed (#10216)', async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    const row = item('Mesh check')
    expect(row).toHaveTextContent('found 1 warning, 1 suggestion')
    await user.click(within(row).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    // The print dialog's own panel, with the stored report: nothing is analysed again.
    expect(await within(dialog).findByTestId('diagnostic-SB1002:part-2')).toHaveTextContent('Open edges')
    expect(within(dialog).getByTestId('diagnostic-SB1005')).toHaveTextContent('start in mid-air')
    expect(within(dialog).getAllByTestId(/^diagnostic-/)).toHaveLength(2)
    await user.click(within(dialog).getByRole('button', { name: 'Dismiss notice' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Mesh check of/ })).not.toBeInTheDocument())
    await waitFor(() => expect(items()).toHaveLength(2))
  })

  it('remembers Repair the mesh for the model from the mesh check dialog (#10216)', async () => {
    const remember = vi.spyOn(api, 'putModelChoices')
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const check = seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    await user.click(await within(dialog).findByRole('button', { name: 'Turn on Repair the mesh' }))
    expect(await within(dialog).findByTestId('mesh-check-repair-on')).toBeInTheDocument()
    expect(remember).toHaveBeenCalledWith(check.slug, expect.objectContaining({ repair_mesh: true }))
    // The row stays: only Dismiss closes the notice.
    expect(items()).toHaveLength(3)
  })

  it('keeps a choice saved while the mesh check dialog was open (#10216)', async () => {
    const remember = vi.spyOn(api, 'putModelChoices')
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const check = seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    const button = await within(dialog).findByRole('button', { name: 'Turn on Repair the mesh' })
    // Saved elsewhere after the dialog read the choices.
    await api.putModelChoices(check.slug, { filament_process_values: false })
    remember.mockClear()
    await user.click(button)
    expect(await within(dialog).findByTestId('mesh-check-repair-on')).toBeInTheDocument()
    expect(remember).toHaveBeenCalledWith(check.slug, expect.objectContaining({ filament_process_values: false, repair_mesh: true }))
  })

  it('says so when the remembered choices cannot be read, and reads them again (#10216)', async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    const read = vi.spyOn(api, 'getChoices').mockRejectedValueOnce(new Error('down'))
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    const line = await within(dialog).findByTestId('mesh-check-choices-error')
    expect(within(dialog).queryByRole('button', { name: 'Turn on Repair the mesh' })).not.toBeInTheDocument()
    await user.click(within(line).getByRole('button', { name: 'Try again' }))
    expect(await within(dialog).findByRole('button', { name: 'Turn on Repair the mesh' })).toBeInTheDocument()
    expect(within(dialog).queryByTestId('mesh-check-choices-error')).not.toBeInTheDocument()
    read.mockRestore()
  })

  it('says a mesh check notice was already dismissed elsewhere (#10216)', async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const check = seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    const dismiss = await within(dialog).findByRole('button', { name: 'Dismiss notice' })
    await api.dismissRenderCheck(check.output_id)
    await user.click(dismiss)
    await waitFor(() => expect(getToasts().map((toast) => toast.title)).toContainEqual(expect.stringMatching(/was already dismissed/)))
  })

  it('says the mesh check still runs, with no findings panel (#10216)', async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const check = seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    server.use(
      http.get('/api/v1/render-checks/:id', () =>
        HttpResponse.json({ enabled: true, check: { ...check, state: 'pending' }, plate: 1, report: null }),
      ),
    )
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    expect(await within(dialog).findByRole('status')).toHaveTextContent('still checking this mesh')
    expect(within(dialog).queryByTestId('print-checks')).not.toBeInTheDocument()
  })

  it('says the mesh check did not finish, with no findings panel (#10216)', async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const check = seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    server.use(
      http.get('/api/v1/render-checks/:id', () =>
        HttpResponse.json({
          enabled: true,
          check: { ...check, state: 'failed', detail: 'TimeoutError' },
          plate: 1,
          report: null,
        }),
      ),
    )
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The check did not finish: TimeoutError')
    expect(within(dialog).queryByTestId('print-checks')).not.toBeInTheDocument()
  })

  it('says the counts are from an earlier mesh check, with no findings panel, and still dismisses (#10442)', async () => {
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
      </NeedsYouHarness>,
    )
    await waitFor(() => expect(items()).toHaveLength(2))
    const check = seedMeshCheck()
    await waitFor(() => expect(items()).toHaveLength(3))
    server.use(
      http.get('/api/v1/render-checks/:id', () =>
        HttpResponse.json({ enabled: true, check: { ...check, older_analysis: true }, plate: 1, report: null }),
      ),
    )
    await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
    const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
    expect(await within(dialog).findByTestId('mesh-check-older')).toHaveTextContent('earlier version of the mesh check')
    expect(within(dialog).queryByTestId('print-checks')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Dismiss notice' })).toBeInTheDocument()
  })

  it.each(['pending', 'failed'] as const)(
    'says one thing for a %s check, even one marked as an older analysis (#10442)',
    async (state) => {
      const { user } = renderPage(
        <NeedsYouHarness>
          <NeedsYouSection />
        </NeedsYouHarness>,
      )
      await waitFor(() => expect(items()).toHaveLength(2))
      const check = seedMeshCheck()
      await waitFor(() => expect(items()).toHaveLength(3))
      server.use(
        http.get('/api/v1/render-checks/:id', () =>
          HttpResponse.json({
            enabled: true,
            check: { ...check, state, older_analysis: true, errors: 0, warnings: 0, suggestions: 0 },
            plate: 1,
            report: null,
          }),
        ),
      )
      await user.click(within(item('Mesh check')).getByRole('button', { name: 'Show findings…' }))
      const dialog = await screen.findByRole('dialog', { name: /Mesh check of/ })
      const said = state === 'pending' ? 'ScadBuddy is still checking this mesh' : 'The check did not finish'
      expect(await within(dialog).findByText(new RegExp(said))).toBeInTheDocument()
      expect(within(dialog).queryByTestId('mesh-check-older')).not.toBeInTheDocument()
    },
  )

  it('shows nothing while nothing waits', async () => {
    setFlowRunGrant('run-ask', null)
    changeFlowTrigger('trig-render', { grant: null })
    renderPage(
      <NeedsYouHarness>
        <NeedsYouSection />
        <p>loaded</p>
      </NeedsYouHarness>,
    )
    await screen.findByText('loaded')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('region', { name: /Needs you/ })).not.toBeInTheDocument()
  })
})

describe("a flow run's row (#10706)", () => {
  const entry = (kind: WaitingEntry['kind'], reason?: string): WaitingEntry => ({
    id: 'p-1',
    kind,
    sessionId: null,
    tool: '',
    text: 'Waiting on you',
    ...(reason ? { reason } : {}),
    run: { id: 'run-1', name: 'station-demo' },
  })

  it.each([
    [entry('approval'), 'Flow run approval'],
    [entry('question'), 'Flow run question'],
    [entry('attention', 'blocked'), 'Flow run blocked'],
    [entry('attention', 'tab_disconnected'), 'Flow run lost its tab'],
  ])('names the reason as the run\'s toast does: %#', (waiting, label) => {
    renderPage(<NeedsYouRow item={{ kind: 'agent', key: 'agent:p-1', entry: waiting }} now={Date.now()} />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })
})
