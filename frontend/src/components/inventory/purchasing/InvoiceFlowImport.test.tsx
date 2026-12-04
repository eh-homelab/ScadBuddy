import { screen, waitFor } from '@testing-library/react'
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
const draft = { id: INVOICE.DRAFT_A, status: 'draft' as const, file: PDF as typeof PDF | null, import_run_id: null as string | null }
const START = `/api/v1/workflows/${INVOICE_IMPORT_FLOW_ID}/runs`

function render(invoice: Parameters<typeof InvoiceFlowImport>[0]['invoice'] = draft) {
  const onChanged = vi.fn()
  const opener = { openSession: vi.fn() }
  const view = renderPage(
    <AssistantOpenerContext.Provider value={opener}>
      <InvoiceFlowImport invoice={invoice} onChanged={onChanged} />
    </AssistantOpenerContext.Provider>,
  )
  return { ...view, onChanged, opener }
}

/** A run's view as `GET /workflow-runs/{id}` answers it. */
function runView(id: string, status: FlowRunView['status'], result: string | null = null, pending: FlowPending[] = []): FlowRunView {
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
      result,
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

/** The harness's line for a run's end (`result: ` and the script value's Python `repr`). */
function ended(outcome: string, fields: Record<string, string> = {}): string {
  const text = (name: string) => (fields[name] === undefined ? 'None' : `'${fields[name]}'`)
  return `result: {'outcome': '${outcome}', 'invoice_id': '${draft.id}', 'reason': ${text('reason')}, 'existing_invoice_id': ${text('existing_invoice_id')}, 'run_id': ${text('run_id')}, 'session_id': ${text('session_id')}, 'lines': [{'position': 1, 'sku': 'A00-W1', 'variant_id': None, 'refill': False, 'quantity': 3, 'item_id': None}]}`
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
      rules: [{ fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: [draft.id] }], max_calls: 1 }],
    })
    const expires = Date.parse(grant['expires_at'] as string)
    expect(expires - before).toBeGreaterThanOrEqual(7 * 24 * 3_600_000)
    expect(expires - Date.now()).toBeLessThanOrEqual(7 * 24 * 3_600_000)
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
    // The run's state is read on focus (and on its realtime topic).
    await waitFor(() => {
      window.dispatchEvent(new Event('focus'))
      expect(onChanged).toHaveBeenCalled()
    })
    expect((await getInvoice(draft.id)).status).toBe('confirmed')
    expect(screen.queryByText('The import waits for you')).not.toBeInTheDocument()
  })

  it('opens the live run that import_run_id names and starts none', async () => {
    const asks: FlowPending = { call_id: 'task-1', kind: 'answer', fn: 'prompt', prompt: 'Which item is line 2?', hops: [], proposed: false, people_only: true }
    runs('run-new', { 'run-live': runView('run-live', 'waiting', null, [asks]) })
    render({ ...draft, import_run_id: 'run-live' })
    expect(await screen.findByRole('link', { name: 'Open the run' })).toHaveAttribute('href', '/workflows/runs/run-live')
    expect(screen.getByRole('list', { name: "The import's questions" })).toHaveTextContent('Waiting for your answer: Which item is line 2?')
    expect(screen.queryByRole('button', { name: 'Import' })).not.toBeInTheDocument()
    expect(starts()).toHaveLength(0)
  })

  it('neither reloads the invoice nor says anything for a run that had ended before the page opened', async () => {
    runs('run-new', { 'run-old': runView('run-old', 'succeeded', ended('left_as_draft', { reason: 'refused' })) })
    const { onChanged } = render({ ...draft, import_run_id: 'run-old' })
    expect(await importButton()).toBeEnabled()
    expect(screen.queryByText(/left this invoice as a draft/)).not.toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('says why a run it started left the invoice as a draft, and reloads the invoice', async () => {
    runs('run-l', { 'run-l': runView('run-l', 'succeeded', ended('left_as_draft', { reason: 'zero_cost_line_needs_value: line 3' })) })
    const { user, onChanged } = render()
    await user.click(await importButton())
    expect(await screen.findByText('The import left this invoice as a draft: zero_cost_line_needs_value: line 3')).toBeInTheDocument()
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(await importButton()).toBeEnabled()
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

    it("a session: the assistant's session", async () => {
      runs('run-c', { 'run-c': runView('run-c', 'succeeded', ended('import_running', { session_id: 'sess-holder' })) })
      const { user, opener } = render()
      await user.click(await importButton())
      expect(await screen.findByText('The assistant is importing this invoice.')).toBeInTheDocument()
      expect(opener.openSession).toHaveBeenCalledWith('sess-holder')
      await user.click(screen.getByRole('button', { name: 'Open the session' }))
      expect(opener.openSession).toHaveBeenCalledTimes(2)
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
    expect(flowReads).toBe(0)
  })
})
