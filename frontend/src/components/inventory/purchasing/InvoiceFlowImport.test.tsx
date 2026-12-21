import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { AssistantOpenerContext } from '../../../agent/chat/opener'
import { api } from '../../../api/client'
import { getInvoice } from '../../../api/purchasing'
import type { FlowPending, FlowRunView } from '../../../api/types'
import { flowRequests, INVOICE_IMPORT_FLOW_ID } from '../../../mocks/features/flows'
import { INVOICE } from '../../../mocks/features/purchasingSeed'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import { InvoiceFlowImport } from './InvoiceFlowImport'

const PDF = { name: 'bambu.pdf', media_type: 'application/pdf', size: 10 }
const PHOTO = { name: 'receipt.png', media_type: 'image/png', size: 10 }
const draft = { id: INVOICE.DRAFT_A, status: 'draft' as const, file: PDF as typeof PDF | null, import_run_id: null as string | null, lines: [] as { owed_units: string }[] }
const START = `/api/v1/workflows/${INVOICE_IMPORT_FLOW_ID}/runs`

function render(invoice: Parameters<typeof InvoiceFlowImport>[0]['invoice'] = draft, unsaved = false) {
  const onChanged = vi.fn()
  const opener = { openSession: vi.fn() }
  const page = (held: boolean) => (
    <AssistantOpenerContext.Provider value={opener}>
      <InvoiceFlowImport invoice={invoice} onChanged={onChanged} unsaved={held} />
    </AssistantOpenerContext.Provider>
  )
  const view = renderPage(page(unsaved))
  return { ...view, onChanged, opener, saved: () => view.rerender(page(false)) }
}

/**
 * A run's view as `GET /workflow-runs/{id}` answers it. Its `result` text is one the page must
 * not parse: only `result_value` says how the run ended (Ruling T8-1).
 */
function runView(id: string, status: FlowRunView['status'], value: unknown = null, pending: FlowPending[] = []): FlowRunView {
  return {
    id,
    status,
    definition_id: INVOICE_IMPORT_FLOW_ID,
    version: 1,
    name: 'invoice-import',
    run: {
      id,
      definition_id: INVOICE_IMPORT_FLOW_ID,
      version: 1,
      name: 'invoice-import',
      status,
      waiting_on: [],
      steps: [],
      result: value === null ? null : 'result: <not for the page>',
      result_value: value,
      result_truncated: false,
      approval_timeout_s: 0,
      workflow_id: `flow-${id}`,
      workflow_run_id: `wr-${id}`,
      started_by: { kind: 'browser' },
      created_at: '2026-12-04T10:00:00Z',
      updated_at: '2026-12-04T10:00:00Z',
    },
    pending,
    live: false,
    images: [],
    answers: [],
  }
}

/** A run's end as its `result_value` holds it (`invoice_import_flow.py` `result`). */
function ended(outcome: string, fields: Record<string, string> = {}): Record<string, unknown> {
  const text = (name: string) => fields[name] ?? null
  return {
    outcome,
    invoice_id: draft.id,
    reason: text('reason'),
    existing_invoice_id: text('existing_invoice_id'),
    run_id: text('run_id'),
    session_id: text('session_id'),
    lines: [{ position: 1, sku: 'A00-W1', variant_id: null, refill: false, quantity: 3, item_id: null }],
  }
}

/** The flow list answers `flow` as the newest `invoice-import` version. */
function newestImportFlow(createdBy: Record<string, unknown>) {
  server.use(
    http.get('/api/v1/workflows', () =>
      HttpResponse.json([{ id: 'def-edited', name: 'invoice-import', version: 2, created_by: createdBy, created_at: '2026-12-04T09:00:00Z' }]),
    ),
  )
}

/** The start answers `id`, and each run's read answers its view. */
function runs(started: string, views: Record<string, FlowRunView>) {
  server.use(
    http.post(START, () => HttpResponse.json({ id: started, status: 'starting', repeated: false }, { status: 202 })),
    http.get('/api/v1/workflow-runs/:id', ({ params }) => {
      const view = views[String(params['id'])]
      return view ? HttpResponse.json(view) : HttpResponse.json({ title: 'Not Found', status: 404, detail: 'No such flow run.' }, { status: 404 })
    }),
  )
}

const starts = () => flowRequests().filter((one) => one.path === START)
const importButton = () => screen.findByRole('button', { name: 'Import' })

describe('InvoiceFlowImport', () => {
  it('holds Import while the page has edits it has not saved, so the run reads the saved lines', async () => {
    // The e2e on the invoice page clicked Import inside the lines' save delay: the save went out
    // after the run started, and "Open the run" then met the page's leave guard.
    runs('run-new', { 'run-new': runView('run-new', 'running') })
    const { user, saved } = render(draft, true)
    expect(await importButton()).toBeDisabled()
    saved()
    expect(await importButton()).toBeEnabled()
    await user.click(await importButton())
    expect(await screen.findByText('Import running')).toBeInTheDocument()
  })

  it('shows Import for a draft with a PDF', async () => {
    const { rerender } = render()
    expect(await importButton()).toBeEnabled()
    // The assistant's import stays beside it: the fallback for a file the flow cannot read.
    expect(screen.getByRole('button', { name: 'Import with the assistant' })).toBeInTheDocument()
    const again = (invoice: typeof draft | (Omit<typeof draft, 'status'> & { status: 'confirmed' })) =>
      rerender(
        <AssistantOpenerContext.Provider value={null}>
          <InvoiceFlowImport invoice={invoice} onChanged={() => {}} />
        </AssistantOpenerContext.Provider>,
      )
    again({ ...draft, file: PHOTO })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument())
    again({ ...draft, status: 'confirmed' })
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    again({ ...draft, file: null })
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
  })

  it('starts the built-in flow with the invoice and the grant', async () => {
    const before = Date.now()
    const { user } = render()
    await user.dblClick(await importButton())
    await waitFor(() => expect(starts()).toHaveLength(1))
    const { body, key } = starts()[0]!
    expect(key).toBeTruthy()
    expect(body['inputs']).toEqual({ invoice_id: draft.id })
    const grant = body['grant'] as Record<string, unknown>
    expect(grant).toEqual({
      expires_at: expect.any(String),
      sessions: false,
      ask_starter_session: false,
      rules: [
        { fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: [draft.id] }], max_calls: 1 },
        { fn: 'tool', tool: 'invoice_receive_owed', args: [{ path: '/invoice_id', in: [draft.id] }] },
      ],
    })
    // A minute under the API's seven days, so a browser clock a little ahead still gets it (Ruling T8-2).
    const expires = Date.parse(grant['expires_at'] as string)
    expect(expires - before).toBeGreaterThanOrEqual(7 * 24 * 3_600_000 - 60_000)
    expect(expires - Date.now()).toBeLessThanOrEqual(7 * 24 * 3_600_000 - 60_000)
  })

  it("hides Import and says why when the newest invoice-import version is not the build's", async () => {
    newestImportFlow({ kind: 'browser' })
    render()
    expect(await screen.findByText(/^Import and Receive by RFID are off: someone changed the invoice-import flow/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import with the assistant' })).toBeInTheDocument()
  })

  it("starts the build's own version, pinned by its id", async () => {
    newestImportFlow({ kind: 'builtin', name: 'invoice-import' })
    const pinned = vi.fn()
    server.use(
      http.post('/api/v1/workflows/:id/runs', ({ params }) => {
        pinned(params['id'])
        return HttpResponse.json({ id: 'run-p', status: 'starting', repeated: false }, { status: 202 })
      }),
    )
    const { user } = render()
    await user.click(await importButton())
    await waitFor(() => expect(pinned).toHaveBeenCalledWith('def-edited'))
  })

  it('shows the running run with its waiting questions and a link to it', async () => {
    const { user } = render()
    await user.click(await importButton())
    expect(await screen.findByText('The import waits for you')).toBeInTheDocument()
    const questions = screen.getByRole('list', { name: "The import's questions" })
    expect(questions).toHaveTextContent('Confirm invoice US-452318')
    const id = (await api.listFlowRuns()).find((run) => run.name === 'invoice-import')!.id
    expect(screen.getByRole('link', { name: 'Open the run' })).toHaveAttribute('href', `/workflows/runs/${id}`)
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import with the assistant' })).not.toBeInTheDocument()
  })

  it('offers the assistant with the reason when the run ends for the assistant', async () => {
    runs('run-a', { 'run-a': runView('run-a', 'succeeded', ended('assistant', { reason: 'no_text' })) })
    const { user } = render()
    await user.click(await importButton())
    expect(await screen.findByText(/The import flow cannot read this invoice: the PDF has no text to read\./)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Import with the assistant' })).toBeInTheDocument()
  })

  it('names the other invoice when the run ends duplicate', async () => {
    runs('run-d', { 'run-d': runView('run-d', 'succeeded', ended('duplicate', { existing_invoice_id: 'inv-old' })) })
    const { user } = render()
    await user.click(await importButton())
    expect(await screen.findByRole('link', { name: 'Open that invoice' })).toHaveAttribute('href', '/inventory/invoices/inv-old')
    expect(screen.getByRole('alert')).toHaveTextContent('Another invoice from this supplier has this number.')
  })

  it('reloads the invoice when the run ends confirmed', async () => {
    const { user, onChanged } = render()
    await user.click(await importButton())
    expect(await screen.findByText('The import waits for you')).toBeInTheDocument()
    onChanged.mockClear()
    // The confirm task, answered where tasks are answered (the run page, the station, the phone).
    const task = (await api.listTasks({})).find((one) => one.title === 'Confirm invoice US-452318')!
    await api.answerTask(task.id, { confirm: true })
    // The run's state is read on focus (and on its realtime topic). One focus: each focus starts
    // a new read, and only the newest read's answer lands.
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect((await getInvoice(draft.id)).status).toBe('confirmed')
    expect(screen.queryByText('The import waits for you')).not.toBeInTheDocument()
  })

  it('shows neither button while the run import_run_id names is still being read', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let sessionReads = 0
    server.use(
      http.get('/api/v1/workflow-runs/run-slow', async () => {
        await held
        return HttpResponse.json(runView('run-slow', 'running'))
      }),
      http.get('/api/v1/ai/sessions/run-slow', () => {
        sessionReads += 1
        return HttpResponse.json({ title: 'Not Found', status: 404, detail: 'No such session.' }, { status: 404 })
      }),
    )
    render({ ...draft, import_run_id: 'run-slow' })
    // The assistant's import has read the id (no session has it) before the run answers.
    await waitFor(() => expect(sessionReads).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('button', { name: 'Import with the assistant' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    release()
    expect(await screen.findByText('Import running')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import with the assistant' })).not.toBeInTheDocument()
  })

  it('opens the live run that import_run_id names and starts none', async () => {
    const asks: FlowPending = { call_id: 'task-1', kind: 'answer', fn: 'prompt', prompt: 'Which item is line 2?', hops: [], proposed: false, people_only: true }
    runs('run-new', { 'run-live': runView('run-live', 'waiting', null, [asks]) })
    render({ ...draft, import_run_id: 'run-live' })
    expect(await screen.findByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-live')
    expect(screen.getByRole('list', { name: "The import's questions" })).toHaveTextContent('Waiting for your answer: Which item is line 2?')
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    // One run at a time (#8778): two runs on one invoice would share one scan.
    expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument()
    expect(starts()).toHaveLength(0)
  })

  it('says how a run that had ended before the page opened left the invoice, and does not reload it', async () => {
    // The person answered on the run page and came back: this mount never saw the run live.
    runs('run-new', { 'run-old': runView('run-old', 'succeeded', ended('left_as_draft', { reason: 'refused: not reconciled' })) })
    const { onChanged } = render({ ...draft, import_run_id: 'run-old' })
    expect(await screen.findByText(/The import left this invoice as a draft \(refused: not reconciled\)\./)).toBeInTheDocument()
    expect(await importButton()).toBeEnabled()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('reads the invoice again once when a run that had ended before the page opened confirmed it', async () => {
    // The run ended between the page's read of the invoice and its read of the run: the draft on
    // screen is older than the confirm.
    runs('run-new', { 'run-old': runView('run-old', 'succeeded', ended('confirmed')) })
    const { onChanged } = render({ ...draft, import_run_id: 'run-old' })
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })

  it('says how a run live at load ended once it ends, and reloads the invoice once', async () => {
    const views = { 'run-live': runView('run-live', 'running') }
    runs('run-new', views)
    const { onChanged } = render({ ...draft, import_run_id: 'run-live' })
    expect(await screen.findByText('Import running')).toBeInTheDocument()
    views['run-live'] = runView('run-live', 'succeeded', ended('left_as_draft'))
    await waitFor(() => {
      window.dispatchEvent(new Event('focus'))
      expect(screen.getByText(/The import left this invoice as a draft\./)).toBeInTheDocument()
    })
    // The reload runs in a passive effect after the render that shows the note.
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(starts()).toHaveLength(0)
  })

  it('says why a run it started left the invoice as a draft, what to do next, and reloads the invoice', async () => {
    runs('run-l', { 'run-l': runView('run-l', 'succeeded', ended('left_as_draft', { reason: 'zero_cost_line_needs_value: line 3' })) })
    const { user, onChanged } = render()
    await user.click(await importButton())
    expect(
      await screen.findByText(
        'The import left this invoice as a draft (zero_cost_line_needs_value: line 3). Check the lines, then confirm the invoice here, or press Import to run the import again.',
      ),
    ).toBeInTheDocument()
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    expect(await importButton()).toBeEnabled()
  })

  it("links the run when a succeeded run's result cannot be read", async () => {
    runs('run-n', { 'run-n': runView('run-n', 'succeeded', null) })
    const { user } = render()
    await user.click(await importButton())
    expect(await screen.findByText(/The import ended\. Its result shows on the run's page\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-n')
  })

  it("says the flow's own reasons for the assistant", async () => {
    runs('run-p', { 'run-p': runView('run-p', 'succeeded', ended('assistant', { reason: 'proposal_pending' })) })
    const { user } = render()
    await user.click(await importButton())
    expect(await screen.findByText(/cannot read this invoice: the PDF was not read in time\./)).toBeInTheDocument()
  })

  it.each([
    ['too_many_pages', 'the PDF has more pages than the reader takes'],
    ['too_much_text', 'the PDF has more text than the reader takes'],
    ['unreadable', 'the PDF could not be read'],
    ['file_changed', "the invoice's file changed while it was read"],
    ['store_not_s3', "this server's file store cannot hand the file to the reader"],
    ['invoice_files_unserved', 'this server does not hand invoice files to the reader yet'],
    ['temporal_timeout', 'reading the PDF took too long'],
    ['invoice_file_not_found', 'the invoice has no file to read'],
    ['proposal_not_configured', 'the import is not set up on this server'],
    ['proposal_unserved', 'the import is not set up on this server'],
    ['colour_table_missing', "this server has no Bambu colour table to name the colours"],
    ['invoice_confirmed', 'the invoice is confirmed already'],
  ])('after a reload, says why the run import_run_id names ended for the assistant (%s)', async (reason, sentence) => {
    // Ruling T10-1: the run claims before it reads, so import_run_id names a run that ended
    // `assistant` too, and a page opened afterwards explains it.
    runs('run-new', { 'run-old': runView('run-old', 'succeeded', ended('assistant', { reason })) })
    render({ ...draft, import_run_id: 'run-old' })
    expect(await screen.findByText(`The import flow cannot read this invoice: ${sentence}. Import it with the assistant instead.`)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Import with the assistant' })).toBeInTheDocument()
  })

  it('reads the run import_run_id names again before a start, and opens it when it is live', async () => {
    // The page's first read found the run ended; it is live again by the press (a Reset).
    const views = { 'run-old': runView('run-old', 'succeeded', ended('left_as_draft')) }
    runs('run-new', views)
    const { user } = render({ ...draft, import_run_id: 'run-old' })
    const press = await importButton()
    views['run-old'] = runView('run-old', 'running')
    await user.click(press)
    expect(await screen.findByText('Import running')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-old')
    expect(starts()).toHaveLength(0)
  })

  describe('opens the holder when the run ends import_running', () => {
    it('a run: a link to that run', async () => {
      runs('run-b', {
        'run-b': runView('run-b', 'succeeded', ended('import_running', { run_id: 'run-holder' })),
        'run-holder': runView('run-holder', 'running'),
      })
      const { user } = render()
      await user.click(await importButton())
      expect(await screen.findByText('Import running')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-holder')
    })

    it("a session: the assistant's session, until it ends", async () => {
      runs('run-c', { 'run-c': runView('run-c', 'succeeded', ended('import_running', { session_id: 'sess-holder' })) })
      let status = 'running'
      server.use(
        http.get('/api/v1/ai/sessions/sess-holder', () =>
          HttpResponse.json({ id: 'sess-holder', title: 'Import invoice', status, running: status === 'running', archived: false }),
        ),
      )
      const { user, opener, onChanged, rerender } = render()
      await user.click(await importButton())
      expect(await screen.findByText('The assistant is importing this invoice.')).toBeInTheDocument()
      expect(opener.openSession).toHaveBeenCalledWith('sess-holder')
      await user.click(screen.getByRole('button', { name: 'Open the session' }))
      expect(opener.openSession).toHaveBeenCalledTimes(2)
      // The invoice is read again, and now names the session; its import shows it.
      await waitFor(() => expect(onChanged).toHaveBeenCalled())
      rerender(
        <AssistantOpenerContext.Provider value={opener}>
          <InvoiceFlowImport invoice={{ ...draft, import_run_id: 'sess-holder' }} onChanged={onChanged} />
        </AssistantOpenerContext.Provider>,
      )
      expect(await screen.findByText('Import running')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
      // The session ends: Import comes back with no reload of the page.
      status = 'done'
      await waitFor(() => {
        window.dispatchEvent(new Event('focus'))
        expect(screen.getByRole('button', { name: 'Import' })).toBeInTheDocument()
      })
      expect(screen.queryByText('The assistant is importing this invoice.')).not.toBeInTheDocument()
    })

    it("hides Import while the invoice's session is live at load", async () => {
      server.use(
        http.get('/api/v1/ai/sessions/sess-live', () =>
          HttpResponse.json({ id: 'sess-live', title: 'Import invoice', status: 'running', running: true, archived: false }),
        ),
      )
      render({ ...draft, import_run_id: 'sess-live' })
      expect(await screen.findByText('Import running')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    })

    it('neither (a session the run cannot see, Ruling T6-1): a sentence and no link', async () => {
      runs('run-e', { 'run-e': runView('run-e', 'succeeded', ended('import_running')) })
      const { user, opener } = render()
      await user.click(await importButton())
      expect(await screen.findByText('Another import of this invoice is running.')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Open the run' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Open the session' })).not.toBeInTheDocument()
      expect(opener.openSession).not.toHaveBeenCalled()
    })
  })

  it('a photo still shows only Import with the assistant', async () => {
    let flowReads = 0
    server.use(
      http.get('/api/v1/workflows', () => {
        flowReads += 1
        return HttpResponse.json([])
      }),
    )
    render({ ...draft, file: PHOTO })
    expect(await screen.findByRole('button', { name: 'Import with the assistant' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument()
    expect(flowReads).toBe(0)
  })
})

/** A receive run's end (`invoice_import_flow.py` `result` with `received`). */
function receiveEnded(outcome: string, receive: Record<string, unknown> = {}, reason: string | null = null): Record<string, unknown> {
  return {
    ...ended(outcome, reason === null ? {} : { reason }),
    bound: [],
    unbound: [],
    label_spool_ids: [],
    owed: [],
    scan: null,
    counted: null,
    ...receive,
  }
}

const OWED = { ...draft, status: 'confirmed' as const, lines: [{ owed_units: '0' }, { owed_units: '2.000000' }] }
const receiveButton = () => screen.findByRole('button', { name: 'Receive by RFID' })

/** The runs list answers `listed` (read again at each call), and each run's read its view. */
function listedRuns(listed: () => FlowRunView[]) {
  server.use(
    http.get('/api/v1/workflow-runs', () => HttpResponse.json(listed().map((view) => ({ ...view.run, inputs: { invoice_id: draft.id, receive: true } })))),
    http.get('/api/v1/workflow-runs/:id', ({ params }) => {
      const view = listed().find((one) => one.id === params['id'])
      return view ? HttpResponse.json(view) : HttpResponse.json({ title: 'Not Found', status: 404, detail: 'No such flow run.' }, { status: 404 })
    }),
  )
}

describe('InvoiceFlowImport: Receive by RFID (#8778)', () => {
  it('shows Receive by RFID for a draft with lines', async () => {
    const { rerender } = render({ ...draft, file: PHOTO, lines: [{ owed_units: '0' }] })
    expect(await receiveButton()).toBeEnabled()
    // A photo: the assistant's import beside it, and no Import.
    expect(screen.getByRole('button', { name: 'Import with the assistant' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    rerender(
      <AssistantOpenerContext.Provider value={null}>
        <InvoiceFlowImport invoice={{ ...draft, file: null }} onChanged={() => {}} />
      </AssistantOpenerContext.Provider>,
    )
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument())
  })

  it('shows Receive by RFID for a draft with a PDF, beside Import', async () => {
    render()
    expect(await receiveButton()).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled()
  })

  it('holds Receive by RFID while the page has edits it has not saved', async () => {
    render({ ...draft, lines: [{ owed_units: '0' }] }, true)
    expect(await receiveButton()).toBeDisabled()
  })

  it('shows Receive by RFID for a confirmed invoice with owed units only', async () => {
    const { rerender } = render(OWED)
    expect(await receiveButton()).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Import with the assistant' })).not.toBeInTheDocument()
    rerender(
      <AssistantOpenerContext.Provider value={null}>
        <InvoiceFlowImport invoice={{ ...OWED, lines: [{ owed_units: '0' }, { owed_units: '0.000000' }] }} onChanged={() => {}} />
      </AssistantOpenerContext.Provider>,
    )
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument())
  })

  it('starts the built-in flow with receive true and the import grant', async () => {
    const { user } = render({ ...draft, lines: [{ owed_units: '0' }] })
    await user.dblClick(await receiveButton())
    await waitFor(() => expect(starts()).toHaveLength(1))
    const { body, key } = starts()[0]!
    expect(key).toBeTruthy()
    expect(body['inputs']).toEqual({ invoice_id: draft.id, receive: true })
    expect(body['grant']).toEqual({
      expires_at: expect.any(String),
      sessions: false,
      ask_starter_session: false,
      rules: [
        { fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: [draft.id] }], max_calls: 1 },
        { fn: 'tool', tool: 'invoice_receive_owed', args: [{ path: '/invoice_id', in: [draft.id] }] },
      ],
    })
    expect(await screen.findByText('Receive by RFID waits for you')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument()
  })

  it('hides Receive by RFID while a run of the flow is open on a confirmed invoice, and starts none', async () => {
    const open = { ...runView('run-open', 'running'), run: { ...runView('run-open', 'running').run!, inputs: { invoice_id: draft.id, receive: true } } }
    listedRuns(() => [open])
    render(OWED)
    expect(await screen.findByText('Receive by RFID running')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-open')
    expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument()
    expect(starts()).toHaveLength(0)
  })

  it('opens a run that opened on a confirmed invoice since the page read the runs, and starts none', async () => {
    let listed: FlowRunView[] = []
    listedRuns(() => listed)
    const { user } = render(OWED)
    const press = await receiveButton()
    listed = [runView('run-other-tab', 'running')]
    await user.click(press)
    expect(await screen.findByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-other-tab')
    expect(starts()).toHaveLength(0)
  })

  it('lists the tags that were not bound', async () => {
    runs('run-u', {
      'run-u': runView(
        'run-u',
        'succeeded',
        receiveEnded('confirmed', {
          bound: [{ spool_id: 'spool-b', tray_uuid: 'TRAY-B' }],
          unbound: [
            { tray_uuid: 'TRAY-1', spool_id: 'spool-1', reason: 'bind refused' },
            { tray_uuid: 'TRAY-2', spool_id: null, reason: 'no_spool' },
          ],
          scan: { matched: 3, expected: 3 },
        }),
      ),
    })
    const { user } = render({ ...draft, lines: [{ owed_units: '0' }] })
    await user.click(await receiveButton())
    const note = await screen.findByRole('status', { name: 'What Receive by RFID did' })
    expect(note).toHaveTextContent('The delivery is received, and the invoice is confirmed.')
    expect(note).toHaveTextContent('Tags matched: 3 of 3 spools.')
    expect(note).toHaveTextContent('1 tag is on its new spool.')
    const tags = screen.getByRole('list', { name: 'Tags not on a spool' })
    expect(tags).toHaveTextContent('TRAY-1: the bind failed (bind refused).')
    expect(within(tags).getByRole('link', { name: "Bind it on the spool's page" })).toHaveAttribute('href', '/filament/spools/spool-1')
    expect(tags).toHaveTextContent('TRAY-2: its line made no spool for it.')
  })

  it('links the spools to label to the Labels page', async () => {
    runs('run-l', { 'run-l': runView('run-l', 'succeeded', receiveEnded('confirmed', { label_spool_ids: ['spool-a', 'spool-c'] })) })
    const { user } = render({ ...draft, lines: [{ owed_units: '0' }] })
    await user.click(await receiveButton())
    expect(await screen.findByText(/2 new spools have no tag\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Print labels' })).toHaveAttribute('href', '/filament/labels?ids=spool-a,spool-c')
  })

  it('says what the received outcome received, by the run\'s own count', async () => {
    runs('run-o', {
      'run-o': runView(
        'run-o',
        'succeeded',
        receiveEnded('received', { owed: [{ position: 2, owed_units: '1.000000' }], scan: { matched: 5, expected: 6 }, counted: { matched: 1, expected: 2 } }),
      ),
    })
    const { user, onChanged } = render(OWED)
    await user.click(await receiveButton())
    const note = await screen.findByRole('status', { name: 'What Receive by RFID did' })
    expect(note).toHaveTextContent('The owed units that came are received.')
    // Ruling T5-19: core's tally (5 of 6) still counts an earlier delivery's reads.
    expect(note).toHaveTextContent('Tags matched: 1 of 2 spools.')
    expect(note).not.toHaveTextContent('5 of 6')
    expect(note).toHaveTextContent('Line 2 owes 1 more unit.')
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it.each([
    ['confirmed', 'nothing_came', 'No owed units came, so nothing is received. Press Receive by RFID to start again.'],
    ['confirmed', 'not_confirmed', 'You did not confirm the receive, so nothing is received. Press Receive by RFID to start again.'],
    ['received', 'line_not_received:2: more than owed', 'The owed units that came are received. Line 2 was not received: more than owed. Press Receive by RFID to start again.'],
    ['received', 'lines_unread: timeout', "The owed units that came are received. The invoice's lines could not be read again (timeout). Reload the page to see what is still owed."],
    [
      'confirmed',
      'lines_unread: timeout',
      "The invoice is confirmed, but its lines could not be read again (timeout), so no tag is on a spool. Bind each tag on its spool's page.",
    ],
    [
      'left_as_draft',
      'line_not_received:3',
      'Receive by RFID left this invoice as a draft. Nothing came of line 3, and none of it is owed. Check the lines, then confirm the invoice here, or press Receive by RFID to scan again.',
    ],
    [
      'left_as_draft',
      'no_device',
      'Receive by RFID left this invoice as a draft. No phone was ready to read the tags. Open the ScadBuddy app on your phone first. Check the lines, then confirm the invoice here, or press Receive by RFID to scan again.',
    ],
    // Ruling T7-7: core refused the start, as another run's scan is open.
    ['confirmed', 'scan_held', 'Another scan is open on this invoice, so this run received nothing.'],
    [
      'left_as_draft',
      'no_item_kind',
      'Receive by RFID left this invoice as a draft. No item kind takes the parts of a line, so nothing is received. Add an item kind for them first. Check the lines, then confirm the invoice here, or press Receive by RFID to scan again.',
    ],
  ])('says the %s end with the reason %s as plain text', async (outcome, reason, sentence) => {
    runs('run-x', { 'run-x': runView('run-x', 'succeeded', receiveEnded(outcome, { owed: null }, reason)) })
    const { user } = render(outcome === 'left_as_draft' ? { ...draft, lines: [{ owed_units: '0' }] } : OWED)
    await user.click(await receiveButton())
    expect(await screen.findByText(sentence)).toBeInTheDocument()
  })

  it("keeps a receive's end on screen once its confirm turned the draft into a confirmed invoice", async () => {
    runs('run-k', { 'run-k': runView('run-k', 'succeeded', receiveEnded('confirmed', { label_spool_ids: ['spool-a'] })) })
    const { user, rerender, onChanged } = render({ ...draft, lines: [{ owed_units: '0' }] })
    await user.click(await receiveButton())
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    rerender(
      <AssistantOpenerContext.Provider value={null}>
        <InvoiceFlowImport invoice={{ ...OWED, lines: [{ owed_units: '0' }] }} onChanged={onChanged} />
      </AssistantOpenerContext.Provider>,
    )
    expect(screen.getByRole('status', { name: 'What Receive by RFID did' })).toHaveTextContent('1 new spool has no tag.')
    expect(screen.queryByRole('button', { name: 'Receive by RFID' })).not.toBeInTheDocument()
  })

  it("keeps the end of a run the draft named, seen live here, once the invoice is confirmed", async () => {
    const views = { 'run-named': runView('run-named', 'running') }
    runs('run-new', views)
    const { rerender, onChanged } = render({ ...draft, import_run_id: 'run-named', lines: [{ owed_units: '0' }] })
    expect(await screen.findByText('Import running')).toBeInTheDocument()
    views['run-named'] = runView('run-named', 'succeeded', receiveEnded('confirmed', { label_spool_ids: ['spool-a'] }))
    await waitFor(() => {
      window.dispatchEvent(new Event('focus'))
      expect(screen.getByRole('status', { name: 'What Receive by RFID did' })).toBeInTheDocument()
    })
    rerender(
      <AssistantOpenerContext.Provider value={null}>
        <InvoiceFlowImport invoice={{ ...OWED, import_run_id: 'run-named', lines: [{ owed_units: '0' }] }} onChanged={onChanged} />
      </AssistantOpenerContext.Provider>,
    )
    expect(screen.getByRole('status', { name: 'What Receive by RFID did' })).toHaveTextContent('1 new spool has no tag.')
  })

  it("shows the end of the receive the confirmed invoice's import_run_id names after a reload, and reads the invoice no more", async () => {
    runs('run-new', { 'run-done': runView('run-done', 'succeeded', receiveEnded('confirmed', { label_spool_ids: ['spool-a'] })) })
    const { onChanged } = render({ ...OWED, import_run_id: 'run-done', lines: [{ owed_units: '0' }] })
    expect(await screen.findByRole('link', { name: 'Print labels' })).toHaveAttribute('href', '/filament/labels?ids=spool-a')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('links the workflow runs when another run held the scan (Ruling T7-7)', async () => {
    runs('run-h', { 'run-h': runView('run-h', 'succeeded', receiveEnded('confirmed', { owed: null }, 'scan_held')) })
    const { user } = render(OWED)
    await user.click(await receiveButton())
    expect(await screen.findByRole('link', { name: 'Open the workflow runs' })).toHaveAttribute('href', '/workflows')
  })

  it("dates a confirmed invoice's stored receive end, and leaves out its owed units (Ruling T7-8)", async () => {
    const done = runView('run-done', 'succeeded', receiveEnded('confirmed', { owed: [{ position: 2, owed_units: '2.000000' }], label_spool_ids: ['spool-a'] }))
    done.run!.updated_at = '2026-12-03T15:30:00Z'
    runs('run-new', { 'run-done': done })
    render({ ...OWED, import_run_id: 'run-done', lines: [{ owed_units: '0' }] })
    const note = await screen.findByRole('status', { name: 'What Receive by RFID did' })
    const day = new Date('2026-12-03T15:30:00Z').toLocaleDateString(undefined, { dateStyle: 'medium' })
    expect(note).toHaveTextContent(`Receive by RFID ended on ${day}. This is what it did then.`)
    expect(within(note).getByText(day)).toHaveAttribute('dateTime', '2026-12-03T15:30:00Z')
    expect(note).toHaveTextContent('1 new spool has no tag.')
    // The lines table says what is owed now: the stored end's list may be received since.
    expect(note).not.toHaveTextContent(/owes/)
  })

  it('does not show a stored receive end that left the invoice as a draft once the invoice is confirmed', async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/workflow-runs/run-left', () => {
        reads += 1
        return HttpResponse.json(runView('run-left', 'succeeded', receiveEnded('left_as_draft', { owed: null, label_spool_ids: ['spool-a'] }, 'scan_stopped')))
      }),
    )
    const { container } = render({ ...OWED, import_run_id: 'run-left', lines: [{ owed_units: '0' }] })
    await waitFor(() => expect(reads).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('status', { name: 'What Receive by RFID did' })).not.toBeInTheDocument()
    expect(container).not.toHaveTextContent('left this invoice as a draft')
  })

  it('keeps the owed units and gives no date for an end the page saw live (Ruling T7-8)', async () => {
    runs('run-o', { 'run-o': runView('run-o', 'succeeded', receiveEnded('received', { owed: [{ position: 2, owed_units: '2.000000' }] })) })
    const { user } = render(OWED)
    await user.click(await receiveButton())
    const note = await screen.findByRole('status', { name: 'What Receive by RFID did' })
    expect(note).toHaveTextContent('Line 2 owes 2 more units.')
    expect(note).not.toHaveTextContent('ended on')
  })

  it('names the receive when its end cannot be read, and when the PDF cannot be read', async () => {
    const asReceive = (view: FlowRunView): FlowRunView => ({ ...view, run: { ...view.run!, inputs: { invoice_id: draft.id, receive: true } } })
    runs('run-u', { 'run-u': asReceive(runView('run-u', 'succeeded', { outcome: 'something new' })) })
    const first = render()
    await first.user.click(await receiveButton())
    expect(await screen.findByText(/The receive ended\. Its result shows on the run's page\./)).toBeInTheDocument()
    first.unmount()
    runs('run-a', { 'run-a': asReceive(runView('run-a', 'succeeded', ended('assistant', { reason: 'no_text' }))) })
    const second = render()
    await second.user.click(await receiveButton())
    expect(await screen.findByText('Receive by RFID cannot read this invoice: the PDF has no text to read. Import it with the assistant instead.')).toBeInTheDocument()
  })

  it('names only Receive by RFID as off on a draft with lines and no PDF', async () => {
    newestImportFlow({ kind: 'browser' })
    render({ ...draft, file: null, lines: [{ owed_units: '0' }] })
    expect(await screen.findByText(/^Receive by RFID is off: someone changed the invoice-import flow/)).toBeInTheDocument()
  })

  it("does not show an import run's end on a confirmed invoice", async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/workflow-runs/run-import', () => {
        reads += 1
        return HttpResponse.json(runView('run-import', 'succeeded', ended('left_as_draft', { reason: 'not_confirmed' })))
      }),
    )
    const { container } = render({ ...OWED, import_run_id: 'run-import', lines: [{ owed_units: '0' }] })
    await waitFor(() => expect(reads).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(container).toBeEmptyDOMElement()
  })

  it('receives on the mock: the confirm task confirms the draft, then the end lists its tags and labels', async () => {
    const { user, onChanged } = render({ ...draft, lines: [{ owed_units: '0' }] })
    await user.click(await receiveButton())
    expect(await screen.findByText('Receive by RFID waits for you')).toBeInTheDocument()
    const task = (await api.listTasks({})).find((one) => one.title === 'Confirm invoice US-452318')!
    await api.answerTask(task.id, { confirm: true })
    // One focus: each focus starts a new read, and only the newest read's answer lands.
    window.dispatchEvent(new Event('focus'))
    expect(await screen.findByRole('status', { name: 'What Receive by RFID did' })).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Tags not on a spool' })).toHaveTextContent('its line made no spool for it')
    expect(screen.getByRole('link', { name: 'Print labels' })).toHaveAttribute('href', expect.stringMatching(/^\/filament\/labels\?ids=/))
    expect((await getInvoice(draft.id)).status).toBe('confirmed')
    expect(onChanged).toHaveBeenCalled()
  })
})
