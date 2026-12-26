import { act, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { Route, Routes, useLocation, useNavigate, useParams } from 'react-router'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Output, PrinterNow, PrintPage, PrintProgress, PrintSummary, WaitingPrint } from '../api/types'
import { QUEUE_SHOWN } from '../components/prints/liveJobs'
import { NOW_POLL_MS } from '../components/printers/usePrintersNow'
import { REFRESH_AGAIN_MS } from '../components/prints/useRefreshOnJobChange'
import { PRINTERS_NOW, setPrintersNow } from '../mocks/features/printersNow'
import { PRINT_QUEUE, setPrintQueue } from '../mocks/features/printQueue'
import { outputs, prints, queuedSliceProgress } from '../mocks/fixtures'
import { emitRealtime } from '../mocks/realtime'
import { fakeRealtime } from '../lib/realtime.fake'
import { server } from '../mocks/server'
import { PRINTS_GROUP_KEY, PRINTS_VIEW_KEY, resetStoredPrintsGroup, resetStoredPrintsView } from '../lib/printsQuery'
import { setPrintGroupsServed } from '../mocks/features/printGroups'
import { intersect } from '../test/intersection'
import type { UserEvent } from '@testing-library/user-event'
import { addToQueryBox } from '../test/queryBox'
import { renderPage } from '../test/utils'
import { setHotPath } from '../mocks/features/hotPath'
import { setPrintsListServedByCore } from '../mocks/handlers'
import { RECORDS_ONLY_HEADER } from '../api/client'
import { LAN_PRINTER, addLanRecord } from '../mocks/features/printWatch'
import { resetBambuddyLinks, setBambuddyLinks } from '../lib/bambuddyLinks'
import { App } from '../App'
import { PrintsPage, TemplatePrintsPage } from './PrintsPage'

/** Where the router is, so a test can read the URL the filters wrote. */
function Location() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

/** Changes the URL from outside the filter bar, as Back/Forward does. */
function Elsewhere() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => void navigate('/history?status=failed')}>
      Navigate elsewhere
    </button>
  )
}

function PrintRoute() {
  return <div data-testid="print-route">{useParams()['archiveId']}</div>
}

/** The query box (#9487). */
function searchBox(): HTMLElement {
  return screen.getByRole('combobox', { name: 'Search prints' })
}

/** The values the box offers after `key:`, from an emptied box. */
async function offered(user: UserEvent, key: string): Promise<string[]> {
  await user.clear(searchBox())
  await addToQueryBox(user, 'Search prints', `${key}:`)
  // The options found, not looked up again: a render in between can take them away for a moment.
  return (await screen.findAllByRole('option')).map((option) => option.textContent ?? '')
}

function render(route = '/history') {
  return renderPage(
    <>
      <Routes>
        <Route path="/history" element={<PrintsPage />} />
        <Route path="/history/:archiveId" element={<PrintRoute />} />
        <Route path="/m/:slug/prints" element={<TemplatePrintsPage />} />
      </Routes>
      <Location />
      <Elsewhere />
    </>,
    { route },
  )
}

function location(): string {
  return screen.getByTestId('location').textContent ?? ''
}

/**
 * The list's region, both parts in order (Happening, then Happened), found by its label: a role query re-runs getComputedStyle over the whole
 * page on every change while it loads (~0.25 s each in jsdom), which held the list past
 * the 1 s wait under load (#1485).
 */
function list(): Promise<HTMLElement> {
  return screen.findByLabelText('Prints', { selector: '[role="region"]' })
}

/** The rendered prints, by archive id, in order. */
async function shown(): Promise<string[]> {
  return within(await list())
    .getAllByRole('listitem')
    .map((item) => item.getAttribute('data-print') ?? '')
    .filter(Boolean)
}

/**
 * #3745 — no printer working and nothing queued: the list is the history alone, so a
 * printing archive keeps its own state and progress read.
 */
function noLiveJobs() {
  setPrintersNow(PRINTERS_NOW.filter((printer) => printer.activity === 'idle'))
  setPrintQueue([])
}

/** A print's row, once the history has loaded it: the list shows the live jobs before (#3745). */
async function item(archiveId: number): Promise<HTMLElement> {
  await list()
  return waitFor(() => {
    const found = document.querySelector(`[data-print="${archiveId}"]`)
    if (!(found instanceof HTMLElement)) throw new Error(`no print ${archiveId}`)
    return found
  })
}

afterEach(() => {
  resetStoredPrintsView()
  resetStoredPrintsGroup()
  localStorage.clear()
})

describe('PrintsPage (#310): the global print history', () => {
  it('lists every print newest first, the deleted one included, after the one printing now (#3745)', async () => {
    render()
    await waitFor(async () => expect(await shown()).toEqual(['37', '38', '36', '35']))
    expect(await item(35)).toHaveTextContent('Succeeded')
    expect(await item(36)).toHaveTextContent('Failed')
    expect(await item(37)).toHaveTextContent('Printing')
    expect(await item(38)).toHaveTextContent('Deleted in Bambuddy')
  })

  it('shows the printer, duration, filament, params and timelapse of a print', async () => {
    render()
    const done = await item(35)
    expect(done).toHaveTextContent('1h 47m')
    expect(done).toHaveTextContent('16.4 g')
    expect(done).toHaveTextContent('3DP-31B-598')
    expect(done).not.toHaveTextContent('Printer 1')
    expect(within(done).getByLabelText('Has a timelapse')).toBeInTheDocument()
    expect(within(done).getByText('name')).toBeInTheDocument()
    expect(within(done).getByText('Reagan', { selector: 'dd' })).toBeInTheDocument()
    expect(within(await item(36)).queryByLabelText('Has a timelapse')).not.toBeInTheDocument()
  })

  it('names the printer, and falls back to its id where Bambuddy gave no name', async () => {
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({
          items: [{ ...summaryOf(35), printer_id: 3, printer_name: null }],
          next_cursor: null,
        } satisfies PrintPage),
      ),
    )
    const { user } = render('/history?printer=3')
    expect(await item(35)).toHaveTextContent('Printer 3')
    expect(searchBox()).toHaveValue('printer:3')
    expect(await offered(user, 'printer')).toEqual(['Printer 33'])
  })

  it('names a printing print’s printer once, even unnamed (#2363)', async () => {
    noLiveJobs()
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({
          items: [{ ...summaryOf(37), status: 'printing', printer_id: 3, printer_name: null }],
          next_cursor: null,
        } satisfies PrintPage),
      ),
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json({
          ...queuedSliceProgress,
          stage: 'running',
          copies_detail: [
            { ...queuedSliceProgress.copies_detail![0]!, stage: 'running', message: 'Layer 42 of 180', waiting_reason: null },
          ],
        } satisfies PrintProgress),
      ),
    )
    render()
    const printing = await item(37)
    expect(await within(printing).findByText('Layer 42 of 180')).toBeInTheDocument()
    expect(printing).toHaveTextContent('Printer 3')
    expect(printing).not.toHaveTextContent('3DP-31B-598')
  })

  it('names the attachments a print has', async () => {
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({
          items: [{ ...summaryOf(35), attachment_count: 3 }],
          next_cursor: null,
        } satisfies PrintPage),
      ),
    )
    render()
    expect(within(await item(35)).getByLabelText('3 attachments')).toHaveTextContent('3')
  })

  it('filters by status, and writes the filter into the URL', async () => {
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    await addToQueryBox(user, 'Search prints', 'status:')
    await user.click(await screen.findByRole('option', { name: /^Failed/ }))
    await waitFor(async () => expect(await shown()).toEqual(['36']))
    expect(location()).toBe('/history?status=failed')
  })

  it('arrives filtered from the URL, and filters by template and printer', async () => {
    const { user } = render('/history?printer=2')
    await waitFor(async () => expect(await shown()).toEqual(['37']))
    expect(searchBox()).toHaveValue('printer:2')

    await user.clear(searchBox())
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    // #3653 — the templates are searchable, by name or slug.
    await addToQueryBox(user, 'Search prints', 'template:keych')
    await user.click(await screen.findByRole('option', { name: /^Name Keychain/ }))
    expect(location()).toBe('/history?slug=name-keychain')
    expect(searchBox()).toHaveValue('template:name-keychain ')
  })

  it('offers a status it does not know, even one named "any", as its own choice (#3674 review)', async () => {
    const { user } = render('/history?status=any')
    expect(await screen.findByRole('combobox', { name: 'Search prints' })).toHaveValue('status:any')
    await addToQueryBox(user, 'Search prints', ' status:')
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(expect.arrayContaining(['any', 'Failed', 'Succeededcompleted']))
    await user.clear(searchBox())
    expect(location()).toBe('/history')
  })

  it('filters by date range', async () => {
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    await user.type(screen.getByLabelText('From'), '2026-09-27')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    await waitFor(async () => expect(await shown()).toEqual(['37', '35']))
    expect(location()).toBe('/history?from=2026-09-27')
    expect(screen.getByRole('button', { name: /^Since Sep 27/ })).toBeInTheDocument()
  })

  it("names a library print by its file, and filters to that file's prints (#1755)", async () => {
    const library = {
      ...summaryOf(35),
      id: 'archive:90',
      archive_id: 90,
      output_id: null,
      slug: null,
      params_diff: null,
      library_file_id: 89,
      library_file_name: 'bracket.3mf',
    }
    const asked: (string | null)[] = []
    server.use(
      http.get('/api/v1/prints', ({ request }) => {
        const file = new URL(request.url).searchParams.get('library_file_id')
        asked.push(file)
        const items = file === '89' ? [library] : [library, summaryOf(35)]
        return HttpResponse.json({ items, next_cursor: null } satisfies PrintPage)
      }),
    )
    const { user } = render()
    const row = await item(90)
    await user.click(within(row).getByRole('link', { name: 'bracket.3mf' }))

    expect(location()).toBe('/history?file=89')
    await waitFor(async () => expect(await shown()).toEqual(['90']))
    expect(asked.at(-1)).toBe('89')
    expect(searchBox()).toHaveValue('file:89')
    // The file key offers the file in force, by its name.
    await addToQueryBox(user, 'Search prints', ' file:')
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['bracket.3mf89'])
    await user.clear(searchBox())
    expect(location()).toBe('/history')
    await waitFor(async () => expect(await shown()).toEqual(['90', '35']))
  })

  it('searches by text after a pause, and clears every filter', async () => {
    const { user } = render('/history?status=printing')
    await waitFor(async () => expect(await shown()).toEqual(['37']))
    await user.clear(searchBox())
    await addToQueryBox(user, 'Search prints', 'nova')
    await waitFor(async () => expect(await shown()).toEqual(['37']))
    expect(location()).toBe('/history?q=nova')

    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    expect(location()).toBe('/history')
    expect(searchBox()).toHaveValue('')
  })

  it('shows the URL when it changes from outside, as back/forward does', async () => {
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    await addToQueryBox(user, 'Search prints', 'nov')
    expect(location()).toBe('/history?q=nov')
    await user.click(screen.getByRole('button', { name: 'Navigate elsewhere' }))
    await waitFor(async () => expect(await shown()).toEqual(['36']))
    expect(location()).toBe('/history?status=failed')
    expect(searchBox()).toHaveValue('status:failed')
  })

  it('keeps offering every printer seen after the list is filtered to one', async () => {
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    // The printers are gathered from the items after they render.
    await waitFor(async () => expect(await offered(user, 'printer')).toContain('3DP-H2C-0422'))
    await user.click(screen.getByRole('option', { name: /^3DP-H2C-042/ }))
    await waitFor(async () => expect(await shown()).toEqual(['37']))
    expect(location()).toBe('/history?printer=2')
    expect(await offered(user, 'printer')).toEqual(['3DP-31B-5981', '3DP-H2C-0422'])
  })

  it('says when nothing matches, and offers to clear the filters', async () => {
    const { user } = render('/history?q=nothing-like-this')
    expect(await screen.findByText('No prints match')).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!)
    await waitFor(async () => expect(await shown()).toHaveLength(4))
  })

  // #10126 — core lists a LAN start no archive records: keyed by its id, no print page.
  it('shows a print with no archive by its id, with no link and no media to open', async () => {
    noLiveJobs()
    const lan = {
      ...summaryOf(35),
      id: 'lan:r9:1',
      archive_id: null,
      run_id: 'r9',
      output_name: 'Keychain over the LAN',
      status: 'failed',
      has_timelapse: false,
    } satisfies PrintPage['items'][number]
    const again = { ...lan, id: 'lan:r9:2', output_name: 'Keychain again' }
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({ items: [again, lan, summaryOf(35)], next_cursor: null } satisfies PrintPage),
      ),
    )
    render()
    await waitFor(async () => expect(await shown()).toEqual(['35']))
    const row = document.querySelector('[data-print-id="lan:r9:1"]')
    if (!(row instanceof HTMLElement)) throw new Error('no row for lan:r9:1')
    expect(document.querySelectorAll('[data-print-id^="lan:r9:"]')).toHaveLength(2)
    expect(row).toHaveTextContent('Keychain over the LAN')
    expect(row).toHaveTextContent('Failed')
    expect(row).toHaveTextContent('3DP-31B-598')
    expect(row).toHaveTextContent('16.4 g')
    expect(within(row).queryByRole('link')).toBeNull()
    expect(within(row).queryByRole('button', { name: /Open media/ })).toBeNull()
    // The cover still shows; it only opens nothing.
    expect(row.querySelector('img')).not.toBeNull()
    expect(within(await item(35)).getAllByRole('link').length).toBeGreaterThan(0)
  })

  it('says when nothing has been printed yet', async () => {
    noLiveJobs()
    server.use(
      http.get('/api/v1/prints', () => HttpResponse.json({ items: [], next_cursor: null } satisfies PrintPage)),
    )
    render()
    expect(await screen.findByText('No prints yet')).toBeInTheDocument()
  })

  it('shows a failed load and tries again', async () => {
    let calls = 0
    server.use(
      http.get('/api/v1/prints', () => {
        calls += 1
        if (calls === 1) return HttpResponse.json({ title: 'Bad Gateway', status: 502, detail: 'Bambuddy is down' }, { status: 502 })
        return HttpResponse.json({ items: [summaryOf(35)], next_cursor: null } satisfies PrintPage)
      }),
    )
    const { user } = render()
    expect(await screen.findByRole('alert')).toHaveTextContent('Bambuddy is down')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(async () => expect(await shown()).toEqual(['35']))
  })

  it('switches to the list and back, remembering the choice', async () => {
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    const view = screen.getByRole('radiogroup', { name: 'View' })
    await user.click(within(view).getByRole('radio', { name: 'List' }))
    expect(location()).toBe('/history?view=list')
    expect(screen.getByRole('region', { name: 'Prints' })).toHaveAttribute('data-view', 'list')
    expect(localStorage.getItem(PRINTS_VIEW_KEY)).toBe('list')
    await user.click(within(view).getByRole('radio', { name: 'Cards' }))
    expect(screen.getByRole('region', { name: 'Prints' })).toHaveAttribute('data-view', 'cards')
  })

  it('opens in the view this browser last chose when the URL names none', async () => {
    localStorage.setItem(PRINTS_VIEW_KEY, 'list')
    render()
    expect(await screen.findByRole('region', { name: 'Prints' })).toHaveAttribute('data-view', 'list')
  })

  it('pages with Load more', async () => {
    server.use(
      http.get('/api/v1/prints', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        return HttpResponse.json(
          cursor === null
            ? { items: [summaryOf(38), summaryOf(37)], next_cursor: '37' }
            : { items: [summaryOf(36), summaryOf(35)], next_cursor: null },
        )
      }),
    )
    const { user } = render()
    await waitFor(async () => expect(await shown()).toEqual(['37', '38']))
    await user.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(async () => expect(await shown()).toEqual(['37', '38', '36', '35']))
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('reads past an empty page that still has a cursor, on the first load', async () => {
    const asked: (string | null)[] = []
    server.use(
      http.get('/api/v1/prints', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        asked.push(cursor)
        if (cursor === null) return HttpResponse.json({ items: [], next_cursor: '90' } satisfies PrintPage)
        return HttpResponse.json({ items: [summaryOf(35)], next_cursor: null } satisfies PrintPage)
      }),
    )
    render()
    await waitFor(async () => expect(await shown()).toEqual(['35']))
    expect(asked).toEqual([null, '90'])
    expect(screen.queryByText('No prints yet')).not.toBeInTheDocument()
  })

  it('reads past an empty page that still has a cursor, on Load more', async () => {
    server.use(
      http.get('/api/v1/prints', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        const pages: Record<string, PrintPage> = {
          first: { items: [summaryOf(38)], next_cursor: '38' },
          '38': { items: [], next_cursor: '20' },
          '20': { items: [summaryOf(35)], next_cursor: null },
        }
        return HttpResponse.json(pages[cursor ?? 'first'])
      }),
    )
    const { user } = render()
    await waitFor(async () => expect(await shown()).toEqual(['38']))
    await user.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(async () => expect(await shown()).toEqual(['38', '35']))
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('offers Load more, not "No prints", while empty pages still have a cursor', async () => {
    server.use(
      http.get('/api/v1/prints', () => HttpResponse.json({ items: [], next_cursor: '90' } satisfies PrintPage)),
    )
    render()
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeInTheDocument()
    expect(screen.queryByText('No prints yet')).not.toBeInTheDocument()
  })

  it('opens the print when the row is clicked', async () => {
    const { user } = render()
    const done = await item(35)
    await user.click(within(done).getByRole('link'))
    expect(await screen.findByTestId('print-route')).toHaveTextContent('35')
  })

  it('covers a card with the photo shrunk for it (#2355)', async () => {
    render()
    const done = await item(35)
    expect(within(done).getByRole('button', { name: /^Open media of/ }).querySelector('img')).toHaveAttribute(
      'src',
      '/api/v1/prints/35/photos/finish_20260927_015703_93372185.jpg?size=card&v=1',
    )
  })

  it('opens the lightbox on the image, with the photos and the timelapse', async () => {
    const { user } = render()
    const done = await item(35)
    await user.click(within(done).getByRole('button', { name: /^Open media of/ }))
    const dialog = await screen.findByRole('dialog', {}, { timeout: 3000 })
    await waitFor(() =>
      expect(document.querySelector('.yarl__slide_current img')).toHaveAttribute(
        'src',
        '/api/v1/prints/35/photos/finish_20260927_015703_93372185.jpg',
      ),
    )
    expect(location()).toBe('/history')
    // The timelapse is a slide of its own.
    await waitFor(() => expect(dialog.querySelectorAll('.yarl__slide').length).toBeGreaterThan(1))
  })

  it('offers no lightbox for a print whose archive was deleted', async () => {
    render()
    const gone = await item(38)
    expect(within(gone).queryByRole('button', { name: /^Open media of/ })).not.toBeInTheDocument()
    expect(within(gone).getByTestId('print-cover')).toHaveTextContent('Archive deleted in Bambuddy')
  })

  it('says "No image" for a print Bambuddy still has but has no image of', async () => {
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({ items: [{ ...summaryOf(36), cover: null }], next_cursor: null } satisfies PrintPage),
      ),
    )
    render()
    const bare = await item(36)
    expect(within(bare).getByTestId('print-cover')).toHaveTextContent('No image')
    expect(within(bare).queryByRole('button', { name: /^Open media of/ })).not.toBeInTheDocument()
  })

  it('shows where a print in progress is, from the progress read', async () => {
    noLiveJobs()
    server.use(
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json({
          ...queuedSliceProgress,
          stage: 'running',
          copies_detail: [
            { ...queuedSliceProgress.copies_detail![0]!, stage: 'running', message: 'Layer 42 of 180', waiting_reason: null },
          ],
        } satisfies PrintProgress),
      ),
    )
    render()
    const printing = await item(37)
    expect(await within(printing).findByText('Layer 42 of 180')).toBeInTheDocument()
    // The archive's printer, named once: the progress read's is only a fallback.
    expect(printing).toHaveTextContent('3DP-H2C-042')
    expect(printing).not.toHaveTextContent('3DP-31B-598')
  })
})

describe('a sent output Bambuddy has forgotten (#898)', () => {
  const sent = (id: string, name: string, queueItemId: number): Output => ({
    ...(outputs[0] as Output),
    id: id.repeat(32),
    name,
    created_at: '2026-09-28T10:00:00Z',
    queue_item_id: queueItemId,
  })

  it('says a print that finished, but whose queue entry is gone, completed', async () => {
    const done = sent('3', 'Bang', 106)
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([done, ...outputs])),
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json({
          ...queuedSliceProgress,
          stage: 'done',
          settled: true,
          queue_item_id: 106,
          copies_completed: 1,
        } satisfies PrintProgress),
      ),
    )
    render('/m/name-keychain/prints')
    const list = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(list)
    expect(await within(list).findByText('Completed in Bambuddy')).toBeInTheDocument()
    expect(list).not.toHaveTextContent('No longer in Bambuddy')
  })

  it('stops waiting once its progress has settled, and says why', async () => {
    const expired = sent('1', 'Acceptance', 104)
    const pending = sent('2', 'Luna', 4500)
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([expired, pending, ...outputs])),
      http.get('/api/v1/print/outputs/:id/progress', ({ params }) =>
        HttpResponse.json(
          params['id'] === expired.id
            ? ({
                ...queuedSliceProgress,
                stage: 'unknown',
                settled: true,
                queue_item_id: null,
                slice_job_id: 1,
                error_message: 'Slice job not found or expired',
              } satisfies PrintProgress)
            : ({ ...queuedSliceProgress, queue_item_id: 4500 } satisfies PrintProgress),
        ),
      ),
    )
    render('/m/name-keychain/prints')
    const list = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(list)
    const [first, second] = within(list).getAllByRole('listitem')
    expect(first).toHaveTextContent('Acceptance')
    expect(await within(first as HTMLElement).findByText('No longer in Bambuddy')).toBeInTheDocument()
    expect(first).not.toHaveTextContent('Waiting for Bambuddy')
    expect(second).toHaveTextContent('Luna')
    expect(second).toHaveTextContent('Waiting for Bambuddy')
  })

  it('reads a waiting row\'s progress only once the row comes into view (#1014)', async () => {
    const acceptance = sent('1', 'Acceptance', 104)
    const luna = sent('2', 'Luna', 4500)
    const read: string[] = []
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([acceptance, luna, ...outputs])),
      http.get('/api/v1/print/outputs/:id/progress', ({ params }) => {
        read.push(String(params['id']))
        return HttpResponse.json({ ...queuedSliceProgress, queue_item_id: 4500 } satisfies PrintProgress)
      }),
    )
    render('/m/name-keychain/prints')
    const list = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    const [first, second] = within(list).getAllByRole('listitem')
    expect(second).toHaveTextContent('Waiting for Bambuddy')
    const waited = () => read.filter((id) => id === acceptance.id || id === luna.id)
    expect(waited()).toEqual([])

    intersect(first as HTMLElement)
    await waitFor(() => expect(waited()).toContain(acceptance.id))
    // The row still out of view is not read. Both rows mounted in one pass, so a read on
    // mount would have gone out before the one the intersection started: no timed wait.
    expect(waited()).not.toContain(luna.id)
    intersect(second as HTMLElement)
    await waitFor(() => expect(waited()).toContain(luna.id))
  })

  it('follows a waiting row live, without a reload (#954)', async () => {
    // Real time still passes, so the page's own waits run; `signal` advances the fakes.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })
    const realtime = fakeRealtime({ confirm: false })
    const luna = sent('2', 'Luna', 4500)
    let settled = false
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([luna, ...outputs])),
      http.get('/api/v1/print/outputs/:id/progress', () =>
        HttpResponse.json(
          settled
            ? ({ ...queuedSliceProgress, stage: 'failed', settled: true, queue_item_id: 4500 } satisfies PrintProgress)
            : ({ ...queuedSliceProgress, queue_item_id: 4500 } satisfies PrintProgress),
        ),
      ),
    )
    render('/m/name-keychain/prints')
    const list = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(list)
    await waitFor(() => expect(realtime.following()).toContain(`print:${luna.id}`))
    expect(list).toHaveTextContent('Waiting for Bambuddy')

    settled = true
    await realtime.signal(`print:${luna.id}`, 'print.settled')
    expect(await within(list).findByText('Failed in Bambuddy')).toBeInTheDocument()
    expect(list).not.toHaveTextContent('Waiting for Bambuddy')
  })
})

describe("a library file's print, as an output's (#1751)", () => {
  const libraryPrint = (fields: Partial<PrintPage['items'][number]> = {}) => ({
    ...summaryOf(35),
    id: 'archive:90',
    archive_id: 90,
    output_id: null,
    slug: null,
    params_diff: null,
    library_file_id: 89,
    library_file_name: 'bracket.3mf',
    queue_item_id: 51,
    ...fields,
  })
  const only = (items: PrintPage['items']) =>
    http.get('/api/v1/prints', () => HttpResponse.json({ items, next_cursor: null } satisfies PrintPage))
  const queued = (item: number, fields: Partial<PrintProgress> = {}): PrintProgress => ({
    ...queuedSliceProgress,
    queue_item_id: item,
    copies_detail: [{ ...queuedSliceProgress.copies_detail![0]!, queue_entry_id: item }],
    ...fields,
  })

  it('shows where it is while it prints, from its own progress read (F7)', async () => {
    noLiveJobs()
    const read: string[] = []
    server.use(
      only([libraryPrint({ status: 'printing', printer_name: null })]),
      http.get('/api/v1/print/library/:id/progress', ({ params }) => {
        read.push(String(params['id']))
        return HttpResponse.json(
          queued(51, {
            stage: 'running',
            copies_detail: [
              { ...queuedSliceProgress.copies_detail![0]!, stage: 'running', message: 'Layer 7 of 90', waiting_reason: null },
            ],
          }),
        )
      }),
    )
    render()
    const printing = await item(90)
    expect(await within(printing).findByText('Layer 7 of 90')).toBeInTheDocument()
    expect(read).toContain('89')
  })

  it("waits on the file's newest print until a listed print came from it, and follows it live (F9)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })
    const realtime = fakeRealtime({ confirm: false })
    let settled = false
    server.use(
      only([libraryPrint()]),
      http.get('/api/v1/print/library/:id/progress', () =>
        HttpResponse.json(settled ? queued(52, { stage: 'done', settled: true }) : queued(52)),
      ),
    )
    render('/history?file=89')
    const waiting = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(waiting)
    expect(waiting).toHaveTextContent('bracket.3mf')
    expect(waiting).toHaveTextContent('Waiting for Bambuddy')
    await waitFor(() => expect(realtime.following()).toContain('print:library:89'))

    settled = true
    await realtime.signal('print:library:89', 'print.settled')
    expect(await within(waiting).findByText('Completed in Bambuddy')).toBeInTheDocument()
  })

  it('shows no Waiting row once the newest print is listed, nor on every print', async () => {
    server.use(
      only([libraryPrint()]),
      http.get('/api/v1/print/library/:id/progress', () => HttpResponse.json(queued(51))),
    )
    render('/history?file=89')
    await waitFor(async () => expect(await shown()).toEqual(['90']))
    expect(screen.queryByRole('list', { name: 'Waiting for Bambuddy' })).not.toBeInTheDocument()
  })

  it('takes a print found by its hash as the done run’s, so no Waiting row stays beside it', async () => {
    const read = vi.fn()
    server.use(
      only([libraryPrint({ queue_item_id: null })]),
      http.get('/api/v1/print/library/:id/progress', () => {
        read()
        return HttpResponse.json(queued(52, { stage: 'done', settled: true }))
      }),
    )
    render('/history?file=89')
    await waitFor(() => expect(read).toHaveBeenCalled())
    await waitFor(async () => expect(await shown()).toEqual(['90']))
    expect(screen.queryByRole('list', { name: 'Waiting for Bambuddy' })).not.toBeInTheDocument()
  })
})

describe('an output whose newest run failed before queueing (#1831)', () => {
  it('has a row that says the print failed, and why', async () => {
    const refused: Output = {
      ...(outputs[0] as Output),
      id: '4'.repeat(32),
      name: 'Refused',
      created_at: '2026-09-28T10:00:00Z',
      queue_item_id: null,
      slice_job_id: null,
      print_route: null,
      plates: [],
      failed_before_queueing: true,
    }
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([refused, ...outputs])),
      http.get('/api/v1/print/outputs/:id/progress', ({ params }) =>
        HttpResponse.json(
          params['id'] === refused.id
            ? ({
                route: 'run',
                stage: 'failed',
                settled: true,
                copies: 1,
                copies_completed: 0,
                copies_failed: 0,
                copies_cancelled: 0,
                copies_in_progress: 0,
                error_message: 'Slot 2 has no spool chosen.',
                bambuddy_url: 'https://bambuddy.example/queue',
              } satisfies PrintProgress)
            : null,
        ),
      ),
    )
    render('/m/name-keychain/prints')
    const list = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(list)
    expect(list).toHaveTextContent('Refused')
    expect(await within(list).findByText('Print failed: Slot 2 has no spool chosen.')).toBeInTheDocument()
    expect(list).not.toHaveTextContent('Waiting for Bambuddy')
  })
})

describe('waiting for Bambuddy, with more pages to load (#310)', () => {
  const luna: Output = {
    ...(outputs[0] as Output),
    id: '1'.repeat(32),
    name: 'Luna',
    // A day after print 37 in any time zone: its time carries none, so it reads as local.
    created_at: '2026-09-29T12:00:00Z',
    queue_item_id: 4500,
  }

  function firstPage(items: PrintPage['items']) {
    server.use(
      http.get('/api/v1/prints', () => HttpResponse.json({ items, next_cursor: '1' } satisfies PrintPage)),
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([luna, ...outputs])),
    )
  }

  it('judges by the oldest print that has a time, past a deleted one without', async () => {
    firstPage([summaryOf(37), summaryOf(38)])
    render('/m/name-keychain/prints')
    const waiting = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(waiting)
    expect(waiting).toHaveTextContent('Luna')
    // Reagan was sent before the oldest print loaded: its print may be on a later page.
    expect(waiting).not.toHaveTextContent('Reagan')
  })

  it('still shows them when no loaded print has a time', async () => {
    firstPage([summaryOf(38)])
    render('/m/name-keychain/prints')
    const waiting = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(waiting)
    expect(waiting).toHaveTextContent('Luna')
  })
})

describe('the print route in the app (#310, #311)', () => {
  it('a row click lands on the print, not back on the catalogue', async () => {
    const { user } = renderPage(
      <>
        <App />
        <Location />
      </>,
      { route: '/history' },
    )
    const failed = await item(36)
    await user.click(within(failed).getByRole('link'))
    expect(await screen.findByRole('heading', { name: 'Reagan' })).toBeInTheDocument()
    expect(location()).toBe('/history/36')
    // The detail page's (#311) own way back, not the app's nav link of the same name.
    expect(within(screen.getByRole('main')).getByRole('link', { name: 'History' })).toHaveAttribute('href', '/history')
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0)
  })

  it('says so for a print ScadBuddy does not know', async () => {
    renderPage(<App />, { route: '/history/99' })
    expect(await screen.findByRole('alert')).toHaveTextContent('not a print of any ScadBuddy output')
  })

  it('says the same for an archive id that is not a number, without asking the API', async () => {
    let asked = false
    server.use(
      http.get('/api/v1/prints/:archiveId', () => {
        asked = true
        return HttpResponse.json({ title: 'Unprocessable Content', status: 422 }, { status: 422 })
      }),
    )
    renderPage(<App />, { route: '/history/abc' })
    expect(await screen.findByRole('alert')).toHaveTextContent('not a print of any ScadBuddy output')
    expect(asked).toBe(false)
  })
})

describe('TemplatePrintsPage (#310): a template’s Prints tab', () => {
  it("shows this template's printing job under Happening", async () => {
    // Printer 2 prints archive 37, a print of name-keychain; printer 1's job is no
    // ScadBuddy job, so it is not this template's.
    setPrintersNow([
      PRINTERS_NOW[0]!,
      { ...PRINTERS_NOW[1]!, scadbuddy: { ...PRINTERS_NOW[1]!.scadbuddy!, slug: 'name-keychain' } },
      PRINTERS_NOW[2]!,
    ])
    render('/m/name-keychain/prints')
    const happening = await screen.findByRole('list', { name: 'Happening' })
    await waitFor(() => expect(within(happening).getAllByRole('listitem').map((row) => row.getAttribute('data-print'))).toEqual(['37']))
    expect(within(happening).getByText('Printing 66% · 54m left')).toBeInTheDocument()
    expect(screen.queryByTestId('printer-job-1')).toBeNull()
    expect(within(screen.getByRole('list', { name: 'Happened' })).queryByText('Printing 66% · 54m left')).toBeNull()
  })

  // #10013 — a job started from Bambuddy or on the printer carries no `scadbuddy.slug`.
  it("lifts a job ScadBuddy did not start into Happening when the template's history lists its print", async () => {
    setPrintersNow([PRINTERS_NOW[0]!, { ...PRINTERS_NOW[1]!, scadbuddy: null }, PRINTERS_NOW[2]!])
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({ items: [{ ...summaryOf(37), status: 'printing' }, summaryOf(35)], next_cursor: null } satisfies PrintPage),
      ),
    )
    render('/m/name-keychain/prints')
    const happening = await screen.findByRole('list', { name: 'Happening' })
    await waitFor(() => expect(within(happening).getAllByRole('listitem').map((row) => row.getAttribute('data-print'))).toEqual(['37']))
    expect(within(happening).getByText('Printing 66% · 54m left')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Happened' })).queryByText('Printing 66% · 54m left')).toBeNull()
  })

  it("leaves out of Happening a job with no tie to the template", async () => {
    setPrintersNow([PRINTERS_NOW[0]!, { ...PRINTERS_NOW[1]!, scadbuddy: null }, PRINTERS_NOW[2]!])
    server.use(
      http.get('/api/v1/prints', () => HttpResponse.json({ items: [summaryOf(35)], next_cursor: null } satisfies PrintPage)),
    )
    render('/m/name-keychain/prints')
    await waitFor(async () => expect(await shown()).toEqual(['35']))
    expect(screen.queryByRole('list', { name: 'Happening' })).toBeNull()
    expect(screen.queryByText('Printing 66% · 54m left')).toBeNull()
  })

  it("leaves another template's job out of Happening when its printer still lists this template's stale print", async () => {
    // Printer 2 prints the gear template, with no archive yet; the history still marks
    // this template's archive 37 printing on printer 2, whose end Bambuddy missed.
    setPrintersNow([
      PRINTERS_NOW[0]!,
      { ...PRINTERS_NOW[1]!, archive_id: null, scadbuddy: { ...PRINTERS_NOW[1]!.scadbuddy!, slug: 'gear', archive_id: null } },
      PRINTERS_NOW[2]!,
    ])
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({ items: [{ ...summaryOf(37), status: 'printing' }], next_cursor: null } satisfies PrintPage),
      ),
    )
    render('/m/name-keychain/prints')
    await waitFor(async () => expect(await shown()).toEqual(['37']))
    expect(screen.queryByRole('list', { name: 'Happening' })).toBeNull()
    expect(screen.queryByText('Printing 66% · 54m left')).toBeNull()
  })

  it('lists only this template’s prints, with no template filter', async () => {
    let asked: string | null = null
    server.use(
      http.get('/api/v1/prints', ({ request }) => {
        asked = new URL(request.url).searchParams.get('slug')
        return HttpResponse.json({ items: [summaryOf(35)], next_cursor: null } satisfies PrintPage)
      }),
    )
    render('/m/name-keychain/prints?slug=other')
    await waitFor(async () => expect(await shown()).toEqual(['35']))
    expect(asked).toBe('name-keychain')
    expect(screen.queryByLabelText('Template')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Prints' })).toBeInTheDocument()
  })

  it('shows a sent output with no print yet as waiting for Bambuddy', async () => {
    const sent: Output = {
      ...(outputs[0] as Output),
      id: '1'.repeat(32),
      name: 'Luna',
      created_at: '2026-09-28T10:00:00Z',
      queue_item_id: 4500,
    }
    const unsent: Output = {
      ...(outputs[0] as Output),
      id: '2'.repeat(32),
      name: 'Draft',
      created_at: '2026-09-28T11:00:00Z',
      queue_item_id: null,
      plates: [],
    }
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => HttpResponse.json([unsent, sent, ...outputs])),
    )
    render('/m/name-keychain/prints')
    const waiting = await screen.findByRole('list', { name: 'Waiting for Bambuddy' })
    intersect(waiting)
    expect(within(waiting).getAllByRole('listitem')).toHaveLength(1)
    expect(waiting).toHaveTextContent('Luna')
    expect(waiting).toHaveTextContent('Waiting for Bambuddy')
    // Every other sent output already has its print.
    expect(waiting).not.toHaveTextContent('Reagan')
    expect(waiting).not.toHaveTextContent('Draft')
  })

  it('says that its prints from LAN-only printers are in Activity (#6041)', async () => {
    addLanRecord({
      id: 9,
      printer_id: LAN_PRINTER.id,
      printer_name: LAN_PRINTER.name,
      subtask_name: 'name-keychain',
      started_at: '2026-11-11T13:00:00Z',
      state: 'linked',
      slug: 'name-keychain',
      matched_by: 'job_name',
      source: 'printer',
      suggested: [],
    })
    render('/m/name-keychain/prints')
    const note = await screen.findByTestId('lan-prints-note')
    expect(within(note).getByRole('link', { name: 'See them in Activity' })).toHaveAttribute(
      'href',
      '/activity?kind=print_auto_import&subject=model%3Aname-keychain&from=now-5y',
    )
  })

  it('says it of a library file’s prints too (#11567)', async () => {
    addLanRecord({
      id: 9,
      printer_id: LAN_PRINTER.id,
      printer_name: LAN_PRINTER.name,
      subtask_name: 'cube',
      started_at: '2026-11-11T13:00:00Z',
      state: 'linked',
      linked_library_file_id: 1_000_000_503,
      matched_by: 'import',
      source: 'printer',
      suggested: [],
    })
    render('/history?file=1000000503')
    const note = await screen.findByTestId('lan-prints-note')
    expect(within(note).getByRole('link', { name: 'See them in Activity' })).toHaveAttribute(
      'href',
      '/activity?kind=print_auto_import&subject=library%3A1000000503&from=now-5y',
    )
  })

  it('says nothing of LAN-only printers when none of its prints is from one (#6041)', async () => {
    const asked: (string | null)[] = []
    server.use(
      http.get('/api/v1/print-imports/auto/lan', ({ request }) => {
        asked.push(new URL(request.url).searchParams.get('slug'))
        return HttpResponse.json([])
      }),
    )
    render('/m/name-keychain/prints')
    await waitFor(() => expect(asked).toEqual(['name-keychain']))
    expect(screen.queryByTestId('lan-prints-note')).toBeNull()
  })
})

describe('changed parameters markup (#2457)', () => {
  it('keeps "+N more" out of the definition list, which holds only term groups', async () => {
    const params = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }
    server.use(
      http.get('/api/v1/prints', () =>
        HttpResponse.json({
          items: [{ ...summaryOf(prints[0]!.archive_id), params_diff: params }],
          next_cursor: null,
        } satisfies PrintPage),
      ),
    )
    render()
    const dl = await within(await list()).findByLabelText('Changed parameters')
    expect(dl.tagName).toBe('DL')
    for (const child of Array.from(dl.children)) {
      expect(child.tagName).toBe('DIV')
      expect(Array.from(child.children).map((node) => node.tagName)).toEqual(['DT', 'DD'])
    }
    expect(dl).not.toHaveTextContent('more')
    // Found as a user sees it, beside the list and outside the <dl> (#2457, #2878).
    const more = within(dl.parentElement!).getByText('+2 more')
    expect(dl).not.toContainElement(more)
  })
})

function summaryOf(archiveId: number): PrintPage['items'][number] {
  const print = prints.find((p) => p.archive_id === archiveId)
  if (!print) throw new Error(`no fixture print ${archiveId}`)
  const { provenance: _p, files: _f, media: _m, outcome: _o, printer_media: _pm, links: _l, ...summary } = print
  return summary
}

/** Every row of the list in order: a print's archive id, or a live job's key. */
async function rows(): Promise<string[]> {
  return within(await list())
    .getAllByRole('listitem')
    .map((row) => row.getAttribute('data-print') ?? row.getAttribute('data-job') ?? '')
    .filter(Boolean)
}

describe('one list (#3745): the printers above, each print once below', () => {
  it('lists the working jobs, then the queue, then the history, each print once', async () => {
    render()
    // Printer 1's job Bambuddy started (archive 90, no ScadBuddy print), printer 2's job
    // the history's printing print 37, Bambuddy's three pending items, then the history.
    await waitFor(async () =>
      expect(await rows()).toEqual(['archive:90', '37', 'queue:259', 'queue:260', 'queue:263', '38', '36', '35']),
    )
    expect(document.querySelectorAll('[data-print="37"]')).toHaveLength(1)
  })

  // #9561 — the list's two parts.
  it('shows Happening above Happened, each under its heading', async () => {
    render()
    const region = await list()
    const happening = await within(region).findByRole('list', { name: 'Happening' })
    const happened = await within(region).findByRole('list', { name: 'Happened' })
    const [first, second] = [
      within(region).getByRole('heading', { name: 'Happening' }),
      within(region).getByRole('heading', { name: 'Happened' }),
    ]
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(happening.compareDocumentPosition(happened) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const keys = (part: HTMLElement) =>
      within(part)
        .getAllByRole('listitem')
        .map((row) => row.getAttribute('data-print') ?? row.getAttribute('data-job') ?? '')
        .filter(Boolean)
    await waitFor(() => expect(keys(happening)).toEqual(['archive:90', '37', 'queue:259', 'queue:260', 'queue:263']))
    expect(keys(happened)).toEqual(['38', '36', '35'])
  })

  it('shows no Happening part when nothing prints or waits', async () => {
    noLiveJobs()
    render()
    const region = await list()
    await waitFor(() => expect(within(region).getByRole('heading', { name: 'Happened' })).toBeInTheDocument())
    expect(within(region).queryByRole('heading', { name: 'Happening' })).toBeNull()
    expect(within(region).queryByRole('list', { name: 'Happening' })).toBeNull()
  })

  it('says each live state in words: queued with its place, printing with its progress, paused with why', async () => {
    render()
    expect(await item(37)).toHaveTextContent('Printing 66% · 54m left')
    // The archive's own "Printing" badge gives way to the job's live state.
    expect(within(await item(37)).queryByText('Printing', { exact: true })).toBeNull()
    expect(within(await item(37)).getByRole('progressbar', { name: '3DP-77A-114 progress' })).toBeInTheDocument()
    expect(within(await item(37)).getByText('Queued from ScadBuddy')).toBeInTheDocument()
    expect(screen.getByTestId('printer-job-1')).toHaveTextContent('Paused: Spaghetti detected: check the print.')
    expect(screen.getByTestId('queue-item-259')).toHaveTextContent('Queued · position 1')
    expect(screen.getByTestId('queue-item-263')).toHaveTextContent('Queued · position 3')
  })

  it("gives a job Bambuddy queued from elsewhere #3741-#3743's label, picture and link", async () => {
    render()
    const bambuddy = await screen.findByTestId('printer-job-1')
    expect(within(bambuddy).queryByText('Queued from ScadBuddy')).toBeNull()
    expect(within(bambuddy).getByTestId('job-picture').querySelector('img')).toHaveAttribute(
      'src',
      '/api/v1/farm/printers/1/cover?archive=90',
    )
    expect(within(bambuddy).getByRole('link', { name: 'Bracket, in Bambuddy' })).toHaveAttribute(
      'href',
      'http://bambuddy.local/archives/90',
    )
    const queued = await screen.findByTestId('queue-item-260')
    expect(within(queued).getByRole('link', { name: 'Bracket.gcode.3mf' })).toHaveAttribute('href', '/history/queue/260')
  })

  it('shows no printers strip: the printers are on /printers', async () => {
    render()
    await list()
    expect(screen.queryByTestId('now-printing')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Printers' })).toBeNull()
  })

  it('links a printing row to its printer on /printers', async () => {
    render()
    const row = await screen.findByTestId('printer-job-1')
    expect(within(row).getByRole('link', { name: 'On 3DP-31B-598' })).toHaveAttribute(
      'href',
      `/printers/${PRINTERS_NOW[0]!.id}`,
    )
  })

  // #9561 — Camera | Model on a printing row.
  it('a printing row switches between its model and its camera', async () => {
    const { user } = render()
    const row = await item(37)
    const show = within(row).getByRole('radiogroup', { name: /^Show for / })
    expect(within(show).getByRole('radio', { name: 'Model' })).toHaveAttribute('aria-checked', 'true')
    expect(within(row).getByRole('button', { name: /^Open the 3D view of / })).toBeInTheDocument()
    intersect(row)
    await user.click(within(show).getByRole('radio', { name: 'Camera' }))
    expect(within(row).getByAltText('Live camera of 3DP-77A-114')).toBeInTheDocument()
    expect(within(row).queryByTestId('job-picture')).toBeNull()
    await user.click(within(show).getByRole('radio', { name: 'Model' }))
    expect(within(row).queryByAltText('Live camera of 3DP-77A-114')).toBeNull()
    expect(within(row).getByTestId('job-picture')).toBeInTheDocument()
    // A job the history does not list switches too, with no 3D view to offer.
    const bambuddy = await screen.findByTestId('printer-job-1')
    expect(within(bambuddy).getByRole('radiogroup', { name: /^Show for / })).toBeInTheDocument()
    expect(within(bambuddy).queryByRole('button', { name: /3D view/ })).toBeNull()
  })

  it('a queued row and a finished row have no switch', async () => {
    render()
    const queued = await screen.findByTestId('queue-item-259')
    const finished = await item(35)
    for (const row of [queued, finished]) {
      expect(within(row).queryByRole('radiogroup', { name: /^Show for / })).toBeNull()
      expect(within(row).queryByRole('radio', { name: 'Camera' })).toBeNull()
    }
    expect(within(finished).getByRole('button', { name: /^Open media of / })).toBeInTheDocument()
  })

  it('moves a row from queued to printing to finished in place, never two rows at once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const keychain = PRINT_QUEUE.find((entry) => entry.id === 259)!
    // Only ScadBuddy's item waits, and only printer 1 is working.
    setPrintQueue([keychain])
    setPrintersNow(PRINTERS_NOW.filter((printer) => printer.printer_id !== 2))
    const history = (items: PrintSummary[]) =>
      server.use(http.get('/api/v1/prints', () => HttpResponse.json({ items, next_cursor: null } satisfies PrintPage)))
    history([summaryOf(35)])
    render()
    await waitFor(async () => expect(await rows()).toEqual(['archive:90', 'queue:259', '35']))

    // It starts on printer 2 as archive 41, and Bambuddy no longer lists it as pending.
    const printing: PrinterNow = {
      ...PRINTERS_NOW[1]!,
      job_name: 'Luna keychain',
      archive_id: 41,
      linked: false,
      scadbuddy: { ...keychain.scadbuddy!, archive_id: null },
    }
    setPrintersNow([PRINTERS_NOW[0]!, printing, PRINTERS_NOW[2]!])
    setPrintQueue([])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    await waitFor(async () => expect(await rows()).toEqual(['archive:90', 'archive:41', '35']))
    expect(screen.getByTestId('printer-job-2')).toHaveTextContent('Printing 66% · 54m left')

    // ScadBuddy links its archive: the history is read again, and row 41 is that print,
    // still with its live state.
    history([{ ...summaryOf(37), id: 'archive:41', archive_id: 41, status: 'printing' }, summaryOf(35)])
    setPrintersNow([PRINTERS_NOW[0]!, { ...printing, linked: true }, PRINTERS_NOW[2]!])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    await waitFor(async () => expect(await rows()).toEqual(['archive:90', '41', '35']))
    expect(await item(41)).toHaveTextContent('Printing 66% · 54m left')

    // Finished: the history is read again, and the same row has the archive's outcome.
    history([{ ...summaryOf(37), id: 'archive:41', archive_id: 41, status: 'completed' }, summaryOf(35)])
    setPrintersNow([PRINTERS_NOW[0]!, { ...printing, linked: true, activity: 'finished' }, PRINTERS_NOW[2]!])
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    await waitFor(async () => expect(await item(41)).toHaveTextContent('Succeeded'))
    expect(await rows()).toEqual(['archive:90', '41', '35'])
  })

  it("names the queue's tail only on the unfiltered list, which shows the queued rows", async () => {
    const keychain = PRINT_QUEUE.find((entry) => entry.id === 259)!
    setPrintQueue(Array.from({ length: QUEUE_SHOWN + 3 }, (_, i) => ({ ...keychain, id: 1000 + i, position: i })))
    const { unmount } = render()
    expect(await screen.findByTestId('print-queue-more')).toHaveTextContent("3 more waiting in Bambuddy's queue.")
    unmount()

    render('/history?status=failed')
    await waitFor(async () => expect(await rows()).toEqual(['36']))
    expect(await screen.findByTestId('farm-totals')).toBeInTheDocument()
    expect(screen.queryByTestId('print-queue-more')).toBeNull()
  })

  it("says nothing of the queue on a filtered list, and keeps the farm's totals (#5940)", async () => {
    setBambuddyLinks({ bambuddy_url: 'http://bambuddy.local', bambuddy_web_urls: null })
    onTestFinished(resetBambuddyLinks)
    setPrintQueue([])
    const { unmount } = render()
    expect(await screen.findByText('Nothing is waiting to print.')).toBeInTheDocument()
    unmount()

    render('/history?status=failed')
    // The totals are the farm's, whatever the list shows.
    expect(await screen.findByTestId('farm-totals')).toBeInTheDocument()
    await waitFor(async () => expect(await rows()).toEqual(['36']))
    expect(screen.queryByText('Nothing is waiting to print.')).toBeNull()
    expect(screen.queryByRole('link', { name: "Bambuddy's queue" })).toBeNull()
  })

  it('reads the history once more a little later, when Bambuddy had not yet recorded the outcome', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    setPrintQueue([])
    let outcome = 'printing'
    let reads = 0
    server.use(
      http.get('/api/v1/prints', () => {
        reads += 1
        return HttpResponse.json({
          items: [{ ...summaryOf(37), status: outcome }, summaryOf(35)],
          next_cursor: null,
        } satisfies PrintPage)
      }),
    )
    render()
    expect(await item(37)).toHaveTextContent('Printing 66% · 54m left')
    const first = reads

    // The printer has ended the job, but Bambuddy still says the archive prints.
    setPrintersNow(PRINTERS_NOW.map((printer) => (printer.printer_id === 2 ? { ...printer, activity: 'idle' } : printer)))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    await waitFor(() => expect(reads).toBe(first + 1))
    expect(await item(37)).toHaveTextContent('Printing')

    outcome = 'completed'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_AGAIN_MS)
    })
    await waitFor(async () => expect(await item(37)).toHaveTextContent('Succeeded'))
    expect(reads).toBe(first + 2)
    // One more read only.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_AGAIN_MS * 3)
    })
    expect(reads).toBe(first + 2)
  })

  it('narrows only the archived prints when filtered, with a working one\'s live state in place', async () => {
    render('/history?status=printing')
    await waitFor(async () => expect(await rows()).toEqual(['37']))
    expect(await item(37)).toHaveTextContent('Printing 66% · 54m left')
  })
})

describe("Bambuddy's lists on the hot path (#4629)", () => {
  /** Each `/farm/*` and `/prints` read the page makes, the list's with its records-only header. */
  function watchReads(): { asked: string[]; printersRead: () => boolean } {
    const asked: string[] = []
    let printersRead = false
    const listener = ({ request }: { request: Request }) => {
      const path = new URL(request.url).pathname
      if (path === '/api/v1/prints' && request.headers.get(RECORDS_ONLY_HEADER) === '1') asked.push(`${path} records-only`)
      else if (path.startsWith('/api/v1/farm/') || path === '/api/v1/prints') asked.push(path)
    }
    const answered = ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname === '/api/v1/print/printers/now') printersRead = true
    }
    server.events.on('request:start', listener)
    server.events.on('response:mocked', answered)
    onTestFinished(() => {
      server.events.removeListener('request:start', listener)
      server.events.removeListener('response:mocked', answered)
    })
    return { asked, printersRead: () => printersRead }
  }

  // #10142 — core serves the list from ScadBuddy's own records: only Bambuddy's queue waits.
  it("lists the prints at once where core serves them, and reads Bambuddy's queue only once asked", async () => {
    setHotPath(true)
    const reads = watchReads()
    const { user } = render()
    const show = await screen.findByRole('button', { name: "Show Bambuddy's queue" })
    await waitFor(async () => expect(await shown()).toContain('35'))
    await waitFor(() => expect(reads.printersRead()).toBe(true))
    expect(reads.asked.every((read) => read === '/api/v1/prints records-only')).toBe(true)
    expect(reads.asked.length).toBeGreaterThan(0)
    expect(screen.queryByTestId('import-print')).toBeNull()

    await user.click(show)
    await waitFor(() => expect(reads.asked).toEqual(expect.arrayContaining(['/api/v1/farm/queue', '/api/v1/farm/stats'])))
    expect(reads.asked).not.toContain('/api/v1/prints')
    expect(screen.queryByRole('button', { name: "Show Bambuddy's queue" })).toBeNull()
    expect(screen.getByTestId('import-print')).toBeInTheDocument()
  })

  // #10142 — Python's route reads Bambuddy for the list, so it refuses the records-only read.
  it('shows the working jobs at once, and reads the queue and the history only once asked, where Python answers the list', async () => {
    setHotPath(true)
    setPrintsListServedByCore(false)
    const reads = watchReads()
    const { user } = render()
    const show = await screen.findByRole('button', { name: "Show Bambuddy's queue and print history" })
    // The printers' read answers, and the page asks Bambuddy nothing.
    await waitFor(() => expect(reads.printersRead()).toBe(true))
    expect(reads.asked.every((read) => read === '/api/v1/prints records-only')).toBe(true)
    expect(screen.queryByText(/Could not load the prints/)).toBeNull()

    await user.click(show)
    await waitFor(() =>
      expect(reads.asked).toEqual(expect.arrayContaining(['/api/v1/prints', '/api/v1/farm/queue', '/api/v1/farm/stats'])),
    )
    expect(screen.queryByRole('button', { name: "Show Bambuddy's queue and print history" })).toBeNull()
    await waitFor(async () => expect(await shown()).toContain('35'))
  })

  it('sends no records-only read where Bambuddy is configured', async () => {
    const reads = watchReads()
    render()
    await waitFor(async () => expect(await shown()).toContain('35'))
    expect(reads.asked).toContain('/api/v1/prints')
    expect(reads.asked).not.toContain('/api/v1/prints records-only')
    expect(screen.queryByTestId('print-bambuddy-lists')).toBeNull()
  })

  // #10005 — a failed printers read leaves Happening without the working jobs: the page says why.
  it('says when the printers read failed', async () => {
    server.use(
      http.get('/api/v1/print/printers/now', () => HttpResponse.json({ detail: 'could not reach the printers' }, { status: 502 })),
    )
    render()
    expect(await screen.findByTestId('now-printing-error')).toHaveTextContent('Could not read the printers')
  })

  it('lists a working job before Bambuddy is asked, from the printers read (#3745)', async () => {
    setHotPath(true)
    setPrintsListServedByCore(false)
    server.use(
      http.get('/api/v1/print/printers/now', () =>
        HttpResponse.json({ printers: [{ ...PRINTERS_NOW[1]!, path: 'native' as const }] }),
      ),
    )
    render()
    await screen.findByRole('button', { name: "Show Bambuddy's queue and print history" })
    await waitFor(async () => expect(await rows()).toEqual(['archive:37']))
    expect(screen.getByTestId('printer-job-2')).toHaveTextContent('Printing 66% · 54m left')
  })
})

describe('Unsorted imports on History (#4699)', () => {
  it("shows the print watcher's inbox, read from ScadBuddy only, before Bambuddy's lists are asked for", async () => {
    setHotPath(true)
    render()
    await screen.findByRole('button', { name: "Show Bambuddy's queue" })
    const inbox = await screen.findByRole('list', { name: 'Unsorted imports' })
    expect(within(inbox).getByTestId('unsorted-9104')).toHaveTextContent('Benchy')
    expect(within(inbox).getByTestId('unsorted-9105')).toHaveTextContent('Vase')
  })
})

describe('stacks (#9561)', () => {
  const [reagan, nova, workshop] = outputs as [Output, Output, Output]

  /** The stacks under Happened, by key, in order. */
  async function stacks(): Promise<string[]> {
    const happened = await screen.findByRole('list', { name: 'Happened' })
    return [...happened.querySelectorAll('li[data-group]')].map((item) => item.getAttribute('data-group') ?? '')
  }

  it('groups by same file from the URL, one stack per file', async () => {
    noLiveJobs()
    render('/history?group=file')
    await waitFor(async () =>
      expect(await stacks()).toEqual([`file:output:${nova.id}`, `file:output:${reagan.id}`, `file:output:${workshop.id}`]),
    )
    const happened = screen.getByRole('list', { name: 'Happened' })
    expect(happened.querySelector('[data-print]')).toBeNull()
    expect(within(happened).getByRole('img', { name: '1 done, 1 failed, 0 printing, 0 queued' })).toBeInTheDocument()
    const groupBy = screen.getByRole('radiogroup', { name: 'Group by' })
    expect(within(groupBy).getByRole('radio', { name: 'Same file' })).toHaveAttribute('aria-checked', 'true')
  })

  it('writes the group into the URL and remembers it', async () => {
    noLiveJobs()
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    const groupBy = screen.getByRole('radiogroup', { name: 'Group by' })
    await user.click(within(groupBy).getByRole('radio', { name: 'Family' }))
    expect(location()).toBe('/history?group=family')
    expect(localStorage.getItem(PRINTS_GROUP_KEY)).toBe('family')
    await waitFor(async () => expect(await stacks()).toEqual(['family:name-keychain']))
    await user.click(within(groupBy).getByRole('radio', { name: 'None' }))
    expect(location()).toBe('/history')
    expect(localStorage.getItem(PRINTS_GROUP_KEY)).toBe('none')
    await waitFor(async () => expect(await shown()).toHaveLength(4))
  })

  it('stays flat on a filter change when the URL says group=none over a stored group (#10120)', async () => {
    noLiveJobs()
    localStorage.setItem(PRINTS_GROUP_KEY, 'file')
    const { user } = render('/history?group=none')
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    await addToQueryBox(user, 'Search prints', 'status:')
    await user.click(await screen.findByRole('option', { name: /^Failed/ }))
    await waitFor(async () => expect(await shown()).toEqual(['36']))
    expect(location()).toBe('/history?status=failed&group=none')
    expect(document.querySelector('[data-group]')).toBeNull()
  })

  it('opens in the group this browser last chose when the URL names none', async () => {
    noLiveJobs()
    localStorage.setItem(PRINTS_GROUP_KEY, 'file')
    render()
    await waitFor(async () => expect(await stacks()).toHaveLength(3))
  })

  it('filters before grouping', async () => {
    noLiveJobs()
    render('/history?group=file&status=failed')
    await waitFor(async () => expect(await stacks()).toEqual([`file:output:${reagan.id}`]))
    expect(screen.getByRole('img', { name: '0 done, 1 failed, 0 printing, 0 queued' })).toBeInTheDocument()
  })

  it('keeps Happening flat while Happened is grouped', async () => {
    render('/history?group=file')
    const happening = await screen.findByRole('list', { name: 'Happening' })
    // Print 37 is listed once the read that holds it has answered.
    await waitFor(() => expect(happening.querySelector('[data-print="37"]')).not.toBeNull())
    expect(happening.querySelector('[data-group]')).toBeNull()
    await waitFor(async () => expect(await stacks()).toHaveLength(3))
  })

  it("groups a template's prints by family on its Prints tab", async () => {
    noLiveJobs()
    let asked: string | null = null
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/print-groups') asked = url.searchParams.get('slug')
    })
    onTestFinished(() => server.events.removeAllListeners('request:start'))
    render('/m/name-keychain/prints?group=family')
    await waitFor(async () => expect(await stacks()).toEqual(['family:name-keychain']))
    expect(asked).toBe('name-keychain')
  })

  it('hides Group by and lists the prints flat where core serves no stacks', async () => {
    noLiveJobs()
    setPrintGroupsServed(false)
    render('/history?group=file')
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    await waitFor(() => expect(screen.queryByRole('radiogroup', { name: 'Group by' })).toBeNull())
    expect(document.querySelector('[data-group]')).toBeNull()
  })
})

describe("ScadBuddy's waiting prints (#11777)", () => {
  const control: WaitingPrint['control'] = {
    run_id: 'r-spool',
    waiting: 1,
    awaiting_clear: false,
    queued: false,
    queued_for_print: false,
    printer_idle: false,
    waiting_for_trays: false,
    clear_said: false,
    awaiting_supports: false,
  }
  const spoolWait: WaitingPrint = {
    control: {
      ...control,
      awaiting_spools: [{ slot_id: 1, sb_number: 29, label: 'S-29 PLA Red', storage_location: 'Shelf 2', unread: false }],
    },
    name: 'Name tag',
    output_id: 'o1',
    library_file_id: null,
    slug: 'demo',
    picture: null,
    printer: '00000000-0000-4000-8000-000000000001',
    printer_name: 'Garage',
    created_at: '2026-12-25T10:00:00Z',
  }
  const queued: WaitingPrint = {
    ...spoolWait,
    control: { ...control, run_id: 'r-queued', waiting: 2, queued: true, queued_for_print: true, queue_place: 2 },
    name: null,
    output_id: null,
    library_file_id: 41,
    slug: null,
  }

  /** Serves `prints`, which a test can change, and returns the runs that were stopped. */
  function serve(prints: { now: WaitingPrint[] }) {
    const stopped: string[] = []
    server.use(
      http.get('/api/v1/print/runs/waiting', () => HttpResponse.json(prints.now)),
      http.post('/api/v1/print/runs/:id/stop', ({ params }) => {
        stopped.push(String(params['id']))
        prints.now = prints.now.filter((print) => print.control.run_id !== params['id'])
        return HttpResponse.json({}, { status: 202 })
      }),
    )
    return stopped
  }

  it("lists each with its print, its printer and what it needs, with no press for Bambuddy's queue", async () => {
    setHotPath(true)
    noLiveJobs()
    serve({ now: [spoolWait, queued] })
    render()
    const first = await screen.findByTestId('waiting-print-r-spool')
    expect(screen.getByRole('list', { name: 'Happening' })).toContainElement(first)
    expect(within(first).getByRole('link', { name: 'Name tag' })).toBeInTheDocument()
    expect(first).toHaveTextContent('Waiting for a spool')
    expect(first).toHaveTextContent('S-29 PLA Red, stored in Shelf 2')
    expect(within(first).getByRole('link', { name: 'On Garage' })).toBeInTheDocument()
    const second = screen.getByTestId('waiting-print-r-queued')
    expect(second).toHaveTextContent('Library file 41')
    expect(second).toHaveTextContent('Queued · position 2')
  })

  it('starts a print earlier than another on its printer (#11779), and says when that failed', async () => {
    noLiveJobs()
    const elsewhere: WaitingPrint = {
      ...queued,
      control: { ...queued.control, run_id: 'r-else' },
      library_file_id: 42,
      printer: '00000000-0000-4000-8000-000000000002',
    }
    const prints = { now: [spoolWait, queued, elsewhere] }
    serve(prints)
    const sent: unknown[] = []
    server.use(
      http.put('/api/v1/print/runs/waiting/order', async ({ request }) => {
        sent.push(await request.json())
        if (sent.length > 1) return HttpResponse.json({ title: 'Conflict', status: 409, detail: 'Not now.' }, { status: 409 })
        prints.now = [queued, spoolWait, elsewhere]
        return HttpResponse.json(prints.now)
      }),
    )
    const { user } = render()
    const rows = () => screen.getAllByTestId(/^waiting-print-r-/).map((row) => row.dataset['testid'])
    await screen.findByTestId('waiting-print-r-spool')
    expect(screen.getByRole('button', { name: 'Start Name tag earlier' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Start Library file 41 later' })).toBeDisabled()
    // The only one that waits on its printer has no other place.
    expect(screen.queryByRole('button', { name: 'Start Library file 42 earlier' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Start Library file 41 earlier' }))
    await waitFor(() => expect(rows()).toEqual(['waiting-print-r-queued', 'waiting-print-r-spool', 'waiting-print-r-else']))
    expect(sent).toEqual([{ printer: spoolWait.printer, run_ids: ['r-queued', 'r-spool'] }])

    await user.click(screen.getByRole('button', { name: 'Start Library file 41 later' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change the order: Not now.')
  })

  it('offers no second move until the first is answered, so neither undoes the other (#11924)', async () => {
    noLiveJobs()
    const third: WaitingPrint = { ...queued, control: { ...queued.control, run_id: 'r-third' }, library_file_id: 43 }
    const prints = { now: [spoolWait, queued, third] }
    serve(prints)
    const sent: string[][] = []
    let answer!: () => void
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    server.use(
      http.put('/api/v1/print/runs/waiting/order', async ({ request }) => {
        const { run_ids } = (await request.json()) as { run_ids: string[] }
        sent.push(run_ids)
        if (sent.length === 1) await answered
        prints.now = run_ids.map((id) => [spoolWait, queued, third].find((print) => print.control.run_id === id)!)
        return HttpResponse.json(prints.now)
      }),
    )
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Start Library file 41 earlier' }))
    await user.click(screen.getByRole('button', { name: 'Start Library file 43 earlier' }))
    await waitFor(() => expect(sent).toEqual([['r-queued', 'r-spool', 'r-third']]))
    expect(screen.getByRole('button', { name: 'Start Library file 43 earlier' })).toBeDisabled()

    answer()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Library file 43 earlier' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Start Library file 43 earlier' }))
    await waitFor(() => expect(sent[1]).toEqual(['r-queued', 'r-third', 'r-spool']))
  })

  it('stops a waiting print, and takes its row away once the run says so', async () => {
    noLiveJobs()
    const stopped = serve({ now: [spoolWait] })
    const { user } = render()
    const row = await screen.findByTestId('waiting-print-r-spool')
    await user.click(within(row).getByRole('button', { name: 'Stop the rest' }))
    await user.click(await screen.findByRole('button', { name: 'Stop them' }))
    await waitFor(() => expect(stopped).toEqual(['r-spool']))
    act(() => emitRealtime('print.run', ['print-runs'], { output_id: 'o1', slug: 'demo', run_id: 'r-spool' }))
    await waitFor(() => expect(screen.queryByTestId('waiting-print-r-spool')).not.toBeInTheDocument(), { timeout: 3000 })
  })

  it('says when the read fails, and leaves the rows out of a filtered list', async () => {
    noLiveJobs()
    serve({ now: [spoolWait] })
    const { unmount } = render('/history?status=failed')
    await item(36)
    expect(screen.queryByTestId('waiting-print-r-spool')).not.toBeInTheDocument()
    unmount()
    server.use(http.get('/api/v1/print/runs/waiting', () => HttpResponse.json({ detail: 'no database' }, { status: 503 })))
    render()
    expect(await screen.findByTestId('waiting-prints-error')).toHaveTextContent('no database')
  })
})
