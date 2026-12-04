import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Route, Routes, useLocation, useNavigationType } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import { flowRequests, setFlowDefinitions } from '../mocks/features/flows'
import { addTask, setTask } from '../mocks/features/tasks'
import { L, spoolId } from '../mocks/features/filament/seed'
import { installCamera } from '../test/cameraStub'
import { installNdefStub, type NdefStub } from '../test/ndefStub'
import { renderPage } from '../test/utils'
import { server } from '../mocks/server'
import { CodePage } from './CodePage'

function Where() {
  const where = useLocation()
  return (
    <>
      <p data-testid="where">{where.pathname}</p>
      <p data-testid="query">{where.search}</p>
      <p data-testid="how">{useNavigationType()}</p>
    </>
  )
}

function render(route: string) {
  return renderPage(
    <Routes>
      <Route path="/x/:code" element={<CodePage />} />
      <Route path="*" element={<Where />} />
    </Routes>,
    { route },
  )
}

// The mocks' flows take spools and places (#9833); these cases are of a code no flow takes.
const noFlows = () => setFlowDefinitions([])

describe('the code page', () => {
  beforeEach(noFlows)

  it('opens a location code at its page', async () => {
    render('/x/L-3')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.DRY_BOX}`))
  })

  it('opens a spool code at its page, with any case and no dash', async () => {
    render('/x/s1')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/spools/${spoolId(1)}`))
  })

  it('names an unknown code and takes another', async () => {
    const { user } = render('/x/Q-9')
    expect(await screen.findByRole('heading', { name: 'No such code: Q-9' })).toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Code' }), 'L-2')
    await user.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.SHELF_A}`))
  })

  // #8062 (spec §6.3) — a scanned code first asks whether an open task waits for it.
  const scanSchema = { type: 'object', properties: { spool: { type: 'string', title: 'Spool', 'x-sb-widget': 'scan', expects: { kinds: ['location'] } } }, required: ['spool'] }

  it('offers the one task that waits for the code, with the code in its scan field', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', schema: scanSchema })
    render('/x/L-3')
    expect(await screen.findByRole('heading', { name: 'Check the box' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('textbox', { name: /Spool/ })).toHaveValue('L-3'))
    expect(screen.getByRole('link', { name: 'Open L-3 instead' })).toHaveAttribute('href', `/filament/locations/${L.DRY_BOX}`)
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('waits for the task list before it opens the entity', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', schema: scanSchema })
    const listTasks = api.listTasks.bind(api)
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(api, 'listTasks').mockImplementationOnce(async (...args) => {
      await held
      return listTasks(...args)
    })
    render('/x/L-3')
    expect(await screen.findByRole('status', { name: 'Looking up the code' })).toBeInTheDocument()
    // The code's own lookup answers first; the page stays.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId('where')).toBeNull()
    release()
    expect(await screen.findByRole('heading', { name: 'Check the box' })).toBeInTheDocument()
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('lists several tasks with a link to each run', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', run_id: 'run-a', schema: scanSchema })
    addTask({ id: 'scan-2', title: 'Dry the box', run_id: 'run-b', schema: scanSchema })
    render('/x/L-3')
    expect(await screen.findByRole('link', { name: 'Check the box' })).toHaveAttribute('href', '/workflows/runs/run-a')
    expect(screen.getByRole('link', { name: 'Dry the box' })).toHaveAttribute('href', '/workflows/runs/run-b')
    expect(screen.getByRole('link', { name: 'Open L-3 instead' })).toBeInTheDocument()
  })

  it('names a task with no run without a run link (#9275)', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', run_id: 'run-a', schema: scanSchema })
    addTask({ id: 'scan-2', title: 'Approve the print', run_id: null, source: 'pending_input', schema: scanSchema })
    render('/x/L-3')
    expect(await screen.findByRole('link', { name: 'Check the box' })).toBeInTheDocument()
    expect(screen.getByText('Approve the print')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Approve the print' })).toBeNull()
  })

  it('opens the entity when no task waits', async () => {
    addTask({ id: 'scan-1', title: 'Check a spool', schema: { ...scanSchema, properties: { spool: { ...scanSchema.properties.spool, expects: { kinds: ['spool'] } } } } })
    render('/x/L-3')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.DRY_BOX}`))
  })

  it('opens the entity and logs when the task read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(api, 'listTasks').mockRejectedValueOnce(new Error('down'))
    render('/x/L-3')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.DRY_BOX}`))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tasks'), expect.anything())
    warn.mockRestore()
  })

  it('fills the scan field the code fits', async () => {
    const field = (title: string, kinds: string[]) => ({ type: 'string', title, 'x-sb-widget': 'scan', expects: { kinds } })
    addTask({
      id: 'two',
      title: 'Two scans',
      schema: { type: 'object', properties: { spool: field('Spool', ['spool']), box: field('Box', ['location']) } },
    })
    render('/x/L-3')
    await waitFor(() => expect(screen.getByRole('textbox', { name: /Box/ })).toHaveValue('L-3'))
    expect(screen.getByRole('textbox', { name: /Spool/ })).toHaveValue('')
  })

  it('fills the code from the address but waits for Answer (#8787), then shows the result and links to the entity', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', schema: scanSchema })
    const { user } = render('/x/L-3')
    await waitFor(() => expect(screen.getByRole('textbox', { name: /Spool/ })).toHaveValue('L-3'))
    await waitFor(() => expect(screen.getAllByRole('status')[0]).toBeInTheDocument())
    // Any link can open the address, so it never answers the task by itself.
    expect(screen.queryByText('Answered.')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(await screen.findByText('Answered.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open L-3' })).toHaveAttribute('href', `/filament/locations/${L.DRY_BOX}`)
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('says so when the task was answered elsewhere', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', schema: scanSchema })
    const { user } = render('/x/L-3')
    await waitFor(() => expect(screen.getByRole('textbox', { name: /Spool/ })).toHaveValue('L-3'))
    await waitFor(() => expect(screen.getAllByRole('status')[0]).toBeInTheDocument())
    setTask('scan-1', { state: 'answered' })
    await user.click(screen.getByRole('button', { name: 'Answer' }))
    expect(await screen.findByText('This task was answered elsewhere.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open L-3' })).toBeInTheDocument()
  })

  it('searches the spools for a code that is not a ScadBuddy code, in its place in the history (#8372)', async () => {
    render('/x/6975373321234')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/filament/spools'))
    const query = new URLSearchParams(screen.getByTestId('query').textContent ?? '')
    expect(query.get('q')).toBe('gtin:6975373321234')
    expect(query.get('from')).toBe('scan')
    expect(screen.getByTestId('how')).toHaveTextContent('REPLACE')
  })

  it('keeps the sentence for a ScadBuddy code that is not found (#8372)', async () => {
    render('/x/S-999')
    expect(await screen.findByRole('heading', { name: 'No such code: S-999' })).toBeInTheDocument()
  })
})

// #9833 — a thing no task waits for offers the flows that take it, beside Open
// (src/mocks/features/flows.ts: `count-shelf` takes a place, `weigh-spool` a spool).
describe('the flows a code offers', () => {
  it('offers the flows that take the place, with Open, and opens nothing by itself', async () => {
    render('/x/L-3')
    const card = await screen.findByRole('region', { name: 'Place L-3' })
    // The page's own heading names its tab (e2e/page-titles.spec.ts).
    expect(within(card).getByRole('heading', { level: 1, name: 'Place L-3' })).toBeInTheDocument()
    const offer = await within(card).findByRole('region', { name: 'Start a flow' })
    expect(within(offer).getByRole('button', { name: 'Start count-shelf' })).toBeInTheDocument()
    expect(within(offer).queryByRole('button', { name: 'Start weigh-spool' })).toBeNull()
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/filament/locations/${L.DRY_BOX}`)
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('starts a flow whose only input takes the place with the place in it', async () => {
    const { user } = renderPage(
      <Routes>
        <Route path="/x/:code" element={<CodePage />} />
        <Route path="/workflows/runs/:id" element={<p>Run page</p>} />
      </Routes>,
      { route: '/x/L-3' },
    )
    await user.click(await screen.findByRole('button', { name: 'Start count-shelf' }))
    expect(await screen.findByText('Run page')).toBeInTheDocument()
    expect(flowRequests().filter((r) => r.path.endsWith('/runs')).map((r) => r.body)).toEqual([{ inputs: { shelf: 'L-3' } }])
  })

  it('shows a waiting task first, and no flow', async () => {
    addTask({ id: 'scan-1', title: 'Check the box', schema: { type: 'object', properties: { box: { type: 'string', 'x-sb-widget': 'scan', expects: { kinds: ['location'] } } } } })
    render('/x/L-3')
    expect(await screen.findByRole('heading', { name: 'Check the box' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Start a flow' })).toBeNull()
  })

  // #9846 — the flow reads hold only the choice between the offer and opening the thing.
  function holdFlows() {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/workflows', async () => {
        await held
        return undefined
      }),
    )
    return release
  }

  it('shows a waiting task while the flows are still read', async () => {
    const release = holdFlows()
    addTask({ id: 'scan-1', title: 'Check the box', schema: { type: 'object', properties: { box: { type: 'string', 'x-sb-widget': 'scan', expects: { kinds: ['location'] } } } } })
    render('/x/L-3')
    expect(await screen.findByRole('heading', { name: 'Check the box' })).toBeInTheDocument()
    release()
  })

  it('searches the spools for a barcode while the flows are still read', async () => {
    const release = holdFlows()
    render('/x/6975373321234')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/filament/spools'))
    release()
  })

  it('shows the thing with Open while the flows are still read, then the flows that take it', async () => {
    const release = holdFlows()
    render('/x/L-3')
    const card = await screen.findByRole('region', { name: 'Place L-3' })
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/filament/locations/${L.DRY_BOX}`)
    expect(within(card).queryByRole('region', { name: 'Start a flow' })).toBeNull()
    release()
    expect(await within(card).findByRole('button', { name: 'Start count-shelf' })).toBeInTheDocument()
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('opens an archived thing while the flows are still read', async () => {
    const release = holdFlows()
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ kind: 'location', id: L.DRY_BOX, code: 'L-3', name: null, archived: true })))
    render('/x/L-3')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.DRY_BOX}`))
    release()
  })

  it('opens the thing once the flows are read and none takes it', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/workflows', async () => {
        await held
        return undefined
      }),
    )
    render('/x/T-1')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId('where')).toBeNull()
    release()
    await waitFor(() => expect(screen.getByTestId('where').textContent).toMatch(/^\/filament\/types\//))
  })
})

// #9030 — the code box's scan button.
describe('the scan button on the code box', () => {
  beforeEach(noFlows)

  const OPENSPOOL_PLA = new TextEncoder().encode('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":"240"}')
  let camera: ReturnType<typeof installCamera> | null = null
  let nfc: NdefStub | null = null
  afterEach(() => {
    camera?.restore()
    nfc?.restore()
    camera = null
    nfc = null
  })

  async function shown() {
    const view = render('/x/Q-9')
    expect(await screen.findByRole('heading', { name: 'No such code: Q-9' })).toBeInTheDocument()
    return view
  }

  it('opens what a read label names, as a typed code does', async () => {
    camera = installCamera('https://sb.example.com/x/L-02')
    const { user } = await shown()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.SHELF_A}`))
  })

  it('fills the box with a read, and searches the spools for a code that is not a ScadBuddy code', async () => {
    camera = installCamera('6975373321234')
    const { user } = await shown()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/filament/spools'))
    expect(new URLSearchParams(screen.getByTestId('query').textContent ?? '').get('q')).toBe('gtin:6975373321234')
  })

  it('keeps Enter in the new-tag card from submitting the code box', async () => {
    nfc = installNdefStub()
    const { user } = await shown()
    await user.type(screen.getByRole('textbox', { name: 'Code' }), 'L-2')
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:77:66:55:44:33:36', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
    const card = await screen.findByRole('group', { name: 'New tag' })
    await user.type(await within(card).findByRole('textbox'), 'L-77{Enter}')
    expect(screen.getByRole('heading', { name: 'No such code: Q-9' })).toBeInTheDocument()
    expect(screen.queryByTestId('where')).toBeNull()
  })

  it('drops a tag answer that lands after another code opened', async () => {
    let release = () => {}
    let held = false
    let answered = false
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        held = true
        await new Promise<void>((resolve) => (release = resolve))
        answered = true
        return undefined
      }),
    )
    nfc = installNdefStub()
    const { user } = await shown()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(held).toBe(true))
    await user.type(screen.getByRole('textbox', { name: 'Code' }), 'L-2')
    await user.click(screen.getByRole('button', { name: 'Open' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.SHELF_A}`))
    release()
    await waitFor(() => expect(answered).toBe(true))
    await act(async () => {})
    expect(screen.getByTestId('where')).toHaveTextContent(`/filament/locations/${L.SHELF_A}`)
  })

  it('keeps a typed code over a tag read that answers after it', async () => {
    let release = () => {}
    let held = false
    let answered = false
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        held = true
        await new Promise<void>((resolve) => (release = resolve))
        answered = true
        return undefined
      }),
    )
    nfc = installNdefStub()
    const { user } = await shown()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(held).toBe(true))
    await user.type(screen.getByRole('textbox', { name: 'Code' }), 'L-2')
    release()
    await waitFor(() => expect(answered).toBe(true))
    await act(async () => {})
    expect(screen.queryByTestId('where')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Code' })).toHaveValue('L-2')
  })

  it('opens the spool a tag is on', async () => {
    nfc = installNdefStub()
    const { user } = await shown()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/filament/spools/${spoolId(3)}`))
  })

  it('offers a new spool for an unknown tag, then opens it', async () => {
    nfc = installNdefStub()
    const { user } = await shown()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:77:66:55:44:33:33', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
    expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Make a spool from this tag' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toMatch(/^\/filament\/spools\/[0-9a-f-]{36}$/))
    expect(screen.getByTestId('where')).not.toHaveTextContent(spoolId(3))
  })
})
