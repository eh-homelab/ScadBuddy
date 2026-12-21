import { act, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { server } from '../mocks/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeRealtime } from '../lib/realtime.fake'
import { CHECK_MS } from '../lib/realtime'
import { L } from '../mocks/features/filament/seed'
import { api } from '../api/client'
import { addTask, setTask } from '../mocks/features/tasks'
import { upsertLocation } from '../api/filament'
import { installCamera } from '../test/cameraStub'
import { installNdefStub } from '../test/ndefStub'
import { markPhotosMissing } from '../lib/devicesMissing'
import { renderPage } from '../test/utils'
import { StationPage } from './StationPage'

// #8062 — the shop-floor screen for one place's open tasks.

const scanSchema = (expects: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  type: 'object',
  properties: { spool: { type: 'string', title: 'Spool', 'x-sb-widget': 'scan', expects, ...more } },
  required: ['spool'],
})

function seed() {
  addTask({ id: 'st-2', title: 'Second job', place: 'L-2', created_at: '2026-10-10T09:05:00Z' })
  addTask({
    id: 'st-1',
    title: 'First job',
    place: 'L-2',
    created_at: '2026-10-10T09:01:00Z',
    schema: scanSchema({ kinds: ['spool'] }),
  })
  addTask({
    id: 'st-3',
    title: 'Check the shelf',
    place: 'L-2',
    created_at: '2026-10-10T09:09:00Z',
    schema: scanSchema({ kinds: ['location'] }),
  })
  addTask({ id: 'other', title: 'Elsewhere job', place: 'L-3' })
}

/** The scan's answer: its alert is always on the page, empty until a scan is looked up. */
const says = (text: string) => waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(text))

const station = () => renderPage(<StationPage />, { route: `/station/${L.SHELF_A}`, path: '/station/:place?' })

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => vi.useRealTimers())

describe('the station page', () => {
  it('lists the place open tasks, oldest first', async () => {
    seed()
    station()
    const regions = await screen.findAllByRole('region')
    expect(regions.map((region) => region.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining(['First job', 'Second job', 'Check the shelf']),
    )
    const names = regions.map((region) => region.getAttribute('aria-label'))
    expect(names.indexOf('First job')).toBeLessThan(names.indexOf('Second job'))
    expect(names.indexOf('Second job')).toBeLessThan(names.indexOf('Check the shelf'))
    expect(screen.queryByText('Elsewhere job')).toBeNull()
  })

  it('drops a task answered elsewhere on task.changed and keeps the scan field focused', async () => {
    seed()
    const realtime = fakeRealtime()
    station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await waitFor(() => expect(scan).toHaveFocus())
    expect(realtime.following()).toContain('tasks:L-2')
    await screen.findByRole('region', { name: 'Second job' })
    setTask('st-2', { state: 'answered' })
    await realtime.signal('tasks:L-2', 'task.changed')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Second job' })).toBeNull())
    expect(screen.getByRole('region', { name: 'First job' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Scan a code' })).toHaveFocus()
  })

  it('takes the focus back when it is lost', async () => {
    seed()
    const { user } = station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await user.click(document.body)
    await waitFor(() => expect(scan).toHaveFocus())
  })

  it('moves a scan that matches one task to that task scan field and fills it', async () => {
    seed()
    const { user } = station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await user.type(scan, 'S-1{Enter}')
    const mine = within(await screen.findByRole('region', { name: 'First job' }))
    const field = mine.getByRole('textbox', { name: /Spool/ })
    await waitFor(() => expect(field).toHaveValue('S-1'))
    await waitFor(() => expect(field).toHaveFocus())
    expect(scan).toHaveValue('')
  })

  it('says so when a scan matches no task', async () => {
    seed()
    const { user } = station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await user.type(scan, 'NOPE-1{Enter}')
    await says('No code NOPE-1')
  })

  it("names a label's code, not its whole text, when no thing has it (#8550)", async () => {
    seed()
    const { user } = station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await user.type(scan, 'https://sb.example.com/x/s-099{Enter}')
    await says('No code S-99 is known.')
    await user.clear(scan)
    await user.type(scan, 'scadbuddy:spool:00000000-0000-4000-8000-00000000ffff{Enter}')
    await says('This label names no spool or place.')
    await user.clear(scan)
    await user.type(scan, 'https://sb.example.com/datasheet{Enter}')
    await says('This label names no spool or place.')
  })

  it('matches a code the schema wrote in lower case', async () => {
    addTask({ id: 'lc', title: 'Lower case', place: 'L-2', schema: scanSchema({ codes: ['l-2'] }) })
    const { user } = station()
    await user.type(await screen.findByRole('textbox', { name: 'Scan a code' }), 'L-2{Enter}')
    const field = within(await screen.findByRole('region', { name: 'Lower case' })).getByRole('textbox', { name: /Spool/ })
    await waitFor(() => expect(field).toHaveValue('L-2'))
  })

  it('takes a field that names both a kind and a code by either', async () => {
    // Waits for Send (#8787), so the second scan finds the task still open.
    addTask({ id: 'both', title: 'Either', place: 'L-2', schema: scanSchema({ kinds: ['spool'], codes: ['L-2'] }, { 'x-sb-autosubmit': false }) })
    const { user } = station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await user.type(scan, 'L-2{Enter}')
    const field = within(await screen.findByRole('region', { name: 'Either' })).getByRole('textbox', { name: /Spool/ })
    await waitFor(() => expect(field).toHaveValue('L-2'))
    await user.type(scan, 'S-1{Enter}')
    await waitFor(() => expect(field).toHaveValue('S-1'))
  })

  it('fills the first scan field when the server lists a task that no field fits', async () => {
    const field = (title: string) => ({ type: 'string', title, 'x-sb-widget': 'scan', expects: { kinds: ['spool'] } })
    addTask({ id: 'nofit', title: 'No fit', place: 'L-2', schema: { type: 'object', properties: { first: field('First'), second: field('Second') } } })
    const listTasks = api.listTasks.bind(api)
    // The server's rule lists the task; the page's own rule finds no field that fits L-2.
    vi.spyOn(api, 'listTasks').mockImplementation(async (query) => listTasks({ ...query, code: undefined }))
    const { user } = station()
    await user.type(await screen.findByRole('textbox', { name: 'Scan a code' }), 'L-2{Enter}')
    const mine = within(await screen.findByRole('region', { name: 'No fit' }))
    await waitFor(() => expect(mine.getByRole('textbox', { name: /First/ })).toHaveValue('L-2'))
    expect(mine.getByRole('textbox', { name: /Second/ })).toHaveValue('')
    expect(await mine.findByText('L-2 is a place; this field wants a spool')).toBeInTheDocument()
  })

  it('routes a camera read of a label address to the task that waits for it (#8550)', async () => {
    addTask({ id: 'cam', title: 'Load spool seven', place: 'L-2', schema: scanSchema({ codes: ['S-7'] }) })
    const camera = installCamera('https://sb.example.com/x/s-07')
    try {
      const { user } = station()
      await screen.findByRole('region', { name: 'Load spool seven' })
      // The scan box's own Scan button, not the one of the task's field.
      const box = screen.getByRole('textbox', { name: 'Scan a code' }).closest('form')!
      await user.click(within(box).getByRole('button', { name: 'Scan' }))
      const field = within(screen.getByRole('region', { name: 'Load spool seven' })).getByRole('textbox', { name: /Spool/ })
      await waitFor(() => expect(field).toHaveValue('S-7'))
      expect(screen.getByRole('textbox', { name: 'Scan a code' })).toHaveValue('')
    } finally {
      camera.restore()
    }
  })

  it('routes the spool a tag is on to the task that waits for it (#9030)', async () => {
    addTask({ id: 'tag', title: 'Load spool three', place: 'L-2', schema: scanSchema({ codes: ['S-3'] }) })
    const nfc = installNdefStub()
    try {
      const { user } = station()
      await screen.findByRole('region', { name: 'Load spool three' })
      const box = screen.getByRole('textbox', { name: 'Scan a code' }).closest('form')!
      await user.click(within(box).getByRole('button', { name: 'Scan' }))
      await waitFor(() => expect(nfc.scanning).toBe(true))
      nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      const field = within(screen.getByRole('region', { name: 'Load spool three' })).getByRole('textbox', { name: /Spool/ })
      await waitFor(() => expect(field).toHaveValue('S-3'))
    } finally {
      nfc.restore()
    }
  })

  it('offers a new spool for an unknown tag, then routes it (#9030)', async () => {
    addTask({ id: 'new', title: 'Load a spool', place: 'L-2', schema: scanSchema({ kinds: ['spool'] }, { 'x-sb-autosubmit': false }) })
    const nfc = installNdefStub()
    const openspool = new TextEncoder().encode('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":"240"}')
    try {
      const { user } = station()
      await screen.findByRole('region', { name: 'Load a spool' })
      const box = screen.getByRole('textbox', { name: 'Scan a code' }).closest('form')!
      await user.click(within(box).getByRole('button', { name: 'Scan' }))
      await waitFor(() => expect(nfc.scanning).toBe(true))
      nfc.tap({ serialNumber: '04:77:66:55:44:33:34', records: [{ recordType: 'mime', mediaType: 'application/json', data: openspool }] })
      expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Make a spool from this tag' }))
      const field = within(screen.getByRole('region', { name: 'Load a spool' })).getByRole('textbox', { name: /Spool/ })
      await waitFor(() => expect((field as HTMLInputElement).value).toMatch(/^S-\d+$/))
      expect(field).not.toHaveValue('S-3')
    } finally {
      nfc.restore()
    }
  })

  it("sends a tag's text that is no ScadBuddy code to the scan box, as before (#9030)", async () => {
    seed()
    const nfc = installNdefStub()
    try {
      const { user } = station()
      const box = (await screen.findByRole('textbox', { name: 'Scan a code' })).closest('form')!
      await user.click(within(box).getByRole('button', { name: 'Scan' }))
      await waitFor(() => expect(nfc.scanning).toBe(true))
      nfc.tap({ serialNumber: '04:cc', records: [{ recordType: 'url', data: new TextEncoder().encode('https://sb.example.com/datasheet') }] })
      expect(await screen.findByText('This label names no spool or place.')).toBeInTheDocument()
    } finally {
      nfc.restore()
    }
  })

  it('keeps a typed code over a tag read that answers after it (#9030)', async () => {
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
    const nfc = installNdefStub()
    try {
      const { user } = station()
      const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
      await user.click(within(scan.closest('form')!).getByRole('button', { name: 'Scan' }))
      await waitFor(() => expect(nfc.scanning).toBe(true))
      nfc.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await waitFor(() => expect(held).toBe(true))
      await user.type(scan, 'gold')
      release()
      await waitFor(() => expect(answered).toBe(true))
      await act(async () => {})
      expect(screen.getByRole('textbox', { name: 'Scan a code' })).toHaveValue('gold')
    } finally {
      nfc.restore()
    }
  })

  it('keeps the scan field, and its focus, when the Scan button goes (#9030)', async () => {
    seed()
    // #9041: the button goes only once the server reads no photos either.
    markPhotosMissing()
    // The devices check is held while the person goes back to the scan field.
    let release = () => {}
    let held = false
    server.use(
      http.get('/api/v1/devices', async () => {
        held = true
        await new Promise<void>((resolve) => (release = resolve))
        return HttpResponse.json({ title: 'Not Found', status: 404, detail: 'not found' }, { status: 404 })
      }),
    )
    const { user } = station()
    const scan = await screen.findByRole('textbox', { name: 'Scan a code' })
    await user.click(within(scan.closest('form')!).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(held).toBe(true))
    await user.click(scan)
    expect(scan).toHaveFocus()
    release()
    await waitFor(() => expect(within(scan.closest('form')!).queryByRole('button', { name: 'Scan' })).toBeNull())
    expect(screen.getByRole('textbox', { name: 'Scan a code' })).toBe(scan)
    expect(scan).toHaveFocus()
    expect(screen.getByText('This device reads no codes or tags, and this server pairs no phones and reads no photos. Type the code.')).toBeInTheDocument()
  })

  it('never offers a scan to an entity field', async () => {
    addTask({
      id: 'ent',
      title: 'Pick a spool',
      place: 'L-2',
      schema: { type: 'object', properties: { spool: { type: 'string', title: 'Spool', 'x-sb-widget': 'entity', kind: 'spool' } } },
    })
    const { user } = station()
    await user.type(await screen.findByRole('textbox', { name: 'Scan a code' }), 'S-1{Enter}')
    await says('No task here waits for S-1')
  })

  it('lets the person pick when several tasks wait for a code', async () => {
    addTask({ id: 'a', title: 'Job A', place: 'L-2', schema: scanSchema({ kinds: ['spool'] }) })
    addTask({ id: 'b', title: 'Job B', place: 'L-2', schema: scanSchema({ kinds: ['spool'] }) })
    const { user } = station()
    await user.type(await screen.findByRole('textbox', { name: 'Scan a code' }), 'S-1{Enter}')
    await user.click(await screen.findByRole('button', { name: 'Job B' }))
    const field = within(screen.getByRole('region', { name: 'Job B' })).getByRole('textbox', { name: /Spool/ })
    await waitFor(() => expect(field).toHaveValue('S-1'))
    expect(within(screen.getByRole('region', { name: 'Job A' })).getByRole('textbox', { name: /Spool/ })).toHaveValue('')
  })

  it('lists the tasks whose place is the location code, not its id', async () => {
    addTask({ id: 'by-code', title: 'By code', place: 'L-2' })
    addTask({ id: 'by-id', title: 'By id', place: L.SHELF_A })
    station()
    expect(await screen.findByRole('region', { name: 'By code' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'By id' })).toBeNull()
  })

  it('names who a task is for', async () => {
    addTask({ id: 'for-jo', title: 'For Jo', place: 'L-2', assignee: 'browser:jo' })
    station()
    expect(within(await screen.findByRole('region', { name: 'For Jo' })).getByText('For browser:jo')).toBeInTheDocument()
  })

  it('closes the form of a task once its answer is sent, before the list is read again', async () => {
    seed()
    const { user } = station()
    const task = within(await screen.findByRole('region', { name: 'Second job' }))
    const held = vi.spyOn(api, 'listTasks').mockImplementation(() => new Promise(() => undefined))
    await user.click(task.getByRole('button', { name: 'Answer' }))
    expect(await task.findByRole('status')).toHaveTextContent('Answer sent.')
    expect(task.queryByRole('button', { name: 'Answer' })).toBeNull()
    held.mockRestore()
  })

  it('says what to do when the place has no tasks', async () => {
    station()
    expect(await screen.findByText(/No open tasks/)).toBeInTheDocument()
  })

  it('says the place has no tasks when the list answers after a re-read started (#8525)', async () => {
    // The subscription's confirmation re-reads once the first read takes longer than the
    // check waits; the re-read hangs. The first answer still shows.
    fakeRealtime({ confirmation: { last: 'e5' } })
    const original = api.listTasks
    let reads = 0
    vi.spyOn(api, 'listTasks').mockImplementation((filter) =>
      ++reads === 1
        ? new Promise((resolve) => setTimeout(() => resolve(original(filter)), CHECK_MS + 1_000))
        : new Promise(() => undefined),
    )
    station()
    await screen.findByRole('status', { name: 'Loading tasks' })
    await act(async () => vi.advanceTimersByTimeAsync(CHECK_MS + 2_000))
    expect(reads).toBe(2)
    expect(await screen.findByText(/No open tasks/)).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading tasks' })).toBeNull()
  })

  it('lists the stations at /station', async () => {
    await upsertLocation({ station: true }, L.SHELF_A)
    renderPage(<StationPage />, { route: '/station', path: '/station/:place?' })
    expect(await screen.findByRole('link', { name: /Shelf A/ })).toHaveAttribute('href', `/station/${L.SHELF_A}`)
  })

  it('says what to do when there is no station', async () => {
    renderPage(<StationPage />, { route: '/station', path: '/station/:place?' })
    expect(await screen.findByText(/turn on “Station for flow tasks”/)).toBeInTheDocument()
  })
})
