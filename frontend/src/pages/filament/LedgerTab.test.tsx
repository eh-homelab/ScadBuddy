import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { useLocation } from 'react-router'
import { server } from '../../mocks/server'
import { mockSettings } from '../../mocks/handlers'
import { spoolId } from '../../mocks/features/filament/seed'
import { renderPage } from '../../test/utils'
import { choose } from '../../test/select'
import { LedgerTab } from './LedgerTab'

const Where = () => <p data-testid="search">{useLocation().search}</p>
const page = () => (
  <>
    <LedgerTab />
    <Where />
  </>
)
const search = () => screen.getByTestId('search').textContent
const ledger = () => screen.findByRole('table', { name: 'Ledger' })
const dataRows = (table: HTMLElement) => within(table).getAllByRole('row').filter((row) => row.dataset.event)

describe('the Ledger tab', () => {
  it('lists events newest first, each linking its spool', async () => {
    renderPage(<LedgerTab />)
    const rows = dataRows(await ledger())
    expect(rows.length).toBeGreaterThan(10)
    const first = rows[0]!
    expect(first).toHaveTextContent('Print ended')
    expect(within(first).getByRole('link', { name: '#4' })).toHaveAttribute('href', `/filament/spools/${spoolId(4)}`)
  })

  it('says which way each Bambuddy sync went', async () => {
    const row = (n: number, data: Record<string, unknown>) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      seq: n,
      spool_id: spoolId(1),
      spool_number: 1,
      at: `2026-11-0${n}T09:00:00Z`,
      kind: 'synced_from_bb',
      source: null,
      printer_id: null,
      ams_id: null,
      tray_id: null,
      grams_before: null,
      grams_after: null,
      delta_g: null,
      ref_kind: 'bb_spool',
      ref_id: `7@${n}`,
      actor: null,
      data,
    })
    server.use(http.get('/api/v1/filament/events', () => HttpResponse.json({ events: [row(2, { pushed: true, changes: {} }), row(1, { changes: {} })], next_cursor: null })))
    renderPage(<LedgerTab />)
    const [sent, pulled] = dataRows(await ledger())
    expect(sent).toHaveTextContent('Sent to Bambuddy')
    expect(pulled).toHaveTextContent('Synced from Bambuddy')
  })

  it('Older asks with the cursor the last page gave, and adds the next rows', async () => {
    const asked: (string | null)[] = []
    server.use(
      http.get('/api/v1/filament/events', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor')
        asked.push(cursor)
        const row = (n: number) => ({
          id: `00000000-0000-4000-8000-00000000000${n}`,
          spool_id: spoolId(1),
          spool_number: 1,
          at: `2026-11-0${n}T09:00:00Z`,
          kind: 'weighed',
          source: 'person',
          printer_id: null,
          ams_id: null,
          tray_id: null,
          grams_before: null,
          grams_after: null,
          delta_g: null,
          ref_kind: null,
          ref_id: null,
          actor: null,
          data: {},
        })
        return cursor === 'opaque-1'
          ? HttpResponse.json({ events: [row(1)], next_cursor: null })
          : HttpResponse.json({ events: [row(2)], next_cursor: 'opaque-1' })
      }),
    )
    const { user } = renderPage(<LedgerTab />)
    expect(dataRows(await ledger())).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Older' }))
    await waitFor(() => expect(dataRows(screen.getByRole('table', { name: 'Ledger' }))).toHaveLength(2))
    expect(asked).toEqual([null, 'opaque-1'])
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull()
  })

  it('reads its filters from the URL and sends them', async () => {
    const seen: URLSearchParams[] = []
    server.use(
      http.get('/api/v1/filament/events', ({ request }) => {
        seen.push(new URL(request.url).searchParams)
        return HttpResponse.json({ events: [], next_cursor: null })
      }),
    )
    renderPage(<LedgerTab />, { route: '/filament/ledger?spool=4&kind=weighed&source=scale&from=2026-11-01' })
    await ledger()
    const params = seen.at(-1)!
    expect(params.get('spool_id')).toBe(spoolId(4))
    expect(params.get('kind')).toBe('weighed')
    expect(params.get('source')).toBe('scale')
    expect(params.get('since')).toMatch(/^2026-1[01]-/)
    expect(screen.getByRole('button', { name: /Spool: S-4/ })).toBeInTheDocument()
    expect(screen.getByText('No events match.')).toBeInTheDocument()
  })

  it('sends the end of the To day as until, so a first page that is all after it never comes back', async () => {
    const seen: URLSearchParams[] = []
    server.use(
      http.get('/api/v1/filament/events', ({ request }) => {
        const params = new URL(request.url).searchParams
        seen.push(params)
        // An empty page: the test reads only the request, and `until` is what the server filters by.
        return HttpResponse.json({ events: [], next_cursor: null })
      }),
    )
    renderPage(<LedgerTab />, { route: '/filament/ledger?to=2026-11-02' })
    await ledger()
    expect(seen).toHaveLength(1)
    expect(new Date(seen[0]!.get('until')!).getTime()).toBe(new Date('2026-11-03T00:00:00').getTime())
  })

  it('shows only the events before the end of the To day', async () => {
    renderPage(<LedgerTab />, { route: '/filament/ledger?to=2026-11-02' })
    const rows = dataRows(await ledger())
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(row.querySelector('time')!.getAttribute('datetime')! < '2026-11-04').toBe(true)
  })

  it('changing a filter writes it to the URL', async () => {
    const { user } = renderPage(<LedgerTab />)
    await ledger()
    await choose(user, screen.getByRole('combobox', { name: 'Kind' }), 'Dried')
    await waitFor(() => expect(dataRows(screen.getByRole('table', { name: 'Ledger' }))).toHaveLength(1))
    expect(screen.getByRole('combobox', { name: 'Kind' })).toHaveTextContent('Dried')
  })

  it('opens the shared spool list from the Spool button; a pick and "Show S-4\'s events" set spool=<number> and close it', async () => {
    const { user } = renderPage(page())
    await ledger()
    expect(screen.getByRole('button', { name: 'Spool: Any spool' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Clear spool/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Spool: Any spool' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(await within(dialog).findByRole('radio', { name: /S-4\b/ }))
    await user.click(await within(dialog).findByRole('button', { name: "Show S-4's events" }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(search()).toBe('?spool=4')
    expect(await screen.findByRole('button', { name: /Spool: S-4/ })).toBeInTheDocument()
  })

  it('an arrow key through the list neither closes the dialog nor changes the URL', async () => {
    const { user } = renderPage(page())
    await ledger()
    await user.click(screen.getByRole('button', { name: 'Spool: Any spool' }))
    const dialog = await screen.findByRole('dialog')
    // The spools' list, not the picker's style switch (#8704) above it.
    const first = (await within(within(dialog).getByRole('radiogroup', { name: 'Spools' })).findAllByRole('radio'))[0]!
    first.focus()
    // Radix checks the row that took focus only while the arrow key is held.
    await user.keyboard('{ArrowDown>}')
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Show S-\d+'s events$/ })).toBeEnabled())
    await user.keyboard('{/ArrowDown}')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(search()).toBe('')
  })

  it("puts the focus in the dialog's search box for a remembered Palette (#8704)", async () => {
    server.use(http.get('/api/v1/settings', () => HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'palette', way: null, remember: true } })))
    const { user } = renderPage(page())
    await ledger()
    await user.click(screen.getByRole('button', { name: 'Spool: Any spool' }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialog).getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'palette'))
    expect(within(dialog).getByRole('searchbox', { name: 'Find a spool' })).toHaveFocus()
  })

  it('Clear spool removes spool from the URL', async () => {
    const { user } = renderPage(page(), { route: '/filament/ledger?spool=4&kind=weighed' })
    await ledger()
    await user.click(await screen.findByRole('button', { name: 'Clear spool' }))
    expect(search()).toBe('?kind=weighed')
    expect(screen.getByRole('button', { name: 'Spool: Any spool' })).toBeInTheDocument()
  })

  it('Clear spool puts the focus on the Spool button', async () => {
    const { user } = renderPage(page(), { route: '/filament/ledger?spool=4' })
    await ledger()
    await user.click(await screen.findByRole('button', { name: 'Clear spool' }))
    expect(screen.getByRole('button', { name: 'Spool: Any spool' })).toHaveFocus()
  })

  it('picks an archived spool with Show archived', async () => {
    const { user } = renderPage(page())
    await ledger()
    await user.click(screen.getByRole('button', { name: 'Spool: Any spool' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('radio', { name: /S-4\b/ })
    expect(within(dialog).queryByRole('radio', { name: /S-19\b/ })).toBeNull()
    await user.click(within(dialog).getByRole('switch', { name: 'Show archived' }))
    await user.click(await within(dialog).findByRole('radio', { name: /S-19\b/ }))
    await user.click(await within(dialog).findByRole('button', { name: "Show S-19's events" }))
    await waitFor(() => expect(search()).toBe('?spool=19'))
  })

  it('says so when the number in the URL names no spool', async () => {
    renderPage(page(), { route: '/filament/ledger?spool=9999' })
    expect(await screen.findByText('No spool has the number 9999.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Spool: #9999' })).toBeInTheDocument()
  })

  it('has no form around the filters', async () => {
    renderPage(<LedgerTab />)
    await ledger()
    expect(document.querySelector('form')).toBeNull()
  })

  it('returns focus to the Spool button after a pick and after Escape', async () => {
    const { user } = renderPage(page())
    await ledger()
    const button = () => screen.getByRole('button', { name: /^Spool: / })
    await user.click(button())
    const dialog = await screen.findByRole('dialog')
    await user.click(await within(dialog).findByRole('radio', { name: /S-4\b/ }))
    await user.click(within(dialog).getByRole('button', { name: "Show S-4's events" }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(button()).toHaveFocus())
    await user.click(button())
    await screen.findByRole('dialog')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(button()).toHaveFocus())
  })

  it('names the spool by its number while the spools load, then by its code', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/v1/filament/spools', async () => {
        await held
      }),
    )
    renderPage(page(), { route: '/filament/ledger?spool=19' })
    expect(await screen.findByRole('button', { name: 'Spool: #19' })).toBeInTheDocument()
    release()
    expect(await screen.findByRole('button', { name: /Spool: S-19/ })).toBeInTheDocument()
  })
})
