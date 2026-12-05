import { screen, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { Route, Routes } from 'react-router'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { LocationPage } from '../../pages/filament/LocationPage'
import { SpoolPage } from '../../pages/filament/SpoolPage'
import { renderPage } from '../../test/utils'
import { ContextBlocks } from './ContextBlocks'

// #8062 — a task's context blocks (R8): one key each, drawn as text and never as markup.

const draw = (items: Record<string, unknown>[]) => renderPage(<ContextBlocks items={items} />)

describe('context blocks', () => {
  it('draws text as Markdown and never as raw HTML', () => {
    const { container } = draw([{ text: '**Check** the loop <b>now</b> <script>alert(1)</script>' }])
    expect(screen.getByText('Check').tagName).toBe('STRONG')
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
    expect(container).toHaveTextContent('<b>now</b>')
  })

  it('draws a table as a table', () => {
    draw([{ table: { columns: ['Part', 'Qty'], rows: [['Clip', 4], ['Key ring', 2]] } }])
    const table = screen.getByRole('table')
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Part', 'Qty'])
    expect(within(table).getAllByRole('row')).toHaveLength(3)
    expect(within(table).getByRole('cell', { name: 'Key ring' })).toBeInTheDocument()
  })

  it('draws a checklist whose ticks stay on the screen', async () => {
    const { user } = draw([{ checklist: ['Wipe the bed', 'Load the pink spool'] }])
    const tick = screen.getByRole('checkbox', { name: 'Wipe the bed' })
    expect(tick).not.toBeChecked()
    await user.click(tick)
    expect(tick).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Load the pink spool' })).not.toBeChecked()
  })

  it('draws what a weight should be', () => {
    draw([{ expect: { weight_g: 640, tolerance_g: 96 } }])
    expect(screen.getByText('Expect 640 g ± 96 g')).toBeInTheDocument()
  })

  it('draws an entity as a link to its page', () => {
    draw([{ entity: 'order:abc-1' }, { entity: 'spool:s-9' }])
    expect(screen.getByRole('link', { name: /order/i })).toHaveAttribute('href', '/orders/abc-1')
    expect(screen.getByRole('link', { name: /spool/i })).toHaveAttribute('href', '/filament/spools/s-9')
  })

  it('links a spool or place code to a page that opens that row (#8530)', async () => {
    const { user } = renderPage(
      <Routes>
        <Route path="/" element={<ContextBlocks items={[{ entity: 'spool:S-4' }, { entity: 'location:l04' }]} />} />
        <Route path="/filament/spools/:id" element={<SpoolPage />} />
        <Route path="/filament/locations/:id" element={<LocationPage />} />
      </Routes>,
    )
    expect(screen.getByRole('link', { name: 'spool S-4' })).toHaveAttribute('href', '/filament/spools/S-4')
    expect(screen.getByRole('link', { name: 'location l04' })).toHaveAttribute('href', '/filament/locations/l04')
    await user.click(screen.getByRole('link', { name: 'spool S-4' }))
    expect(await screen.findByRole('heading', { level: 1, name: /Spool #4\b/ })).toBeInTheDocument()
  })

  it('reads a coded entity image by the row id (#8530)', async () => {
    draw([{ image: { entity: 'spool:S-4', attachment_id: 'a-7' } }, { image: { entity: 'location:L-999', attachment_id: 'a-8' } }])
    expect(await screen.findByRole('img')).toHaveAttribute('src', `/api/v1/entities/spool%3A${spoolId(4)}/attachments/a-7/content`)
    expect(await screen.findByText('No location has the code L-999.')).toBeInTheDocument()
  })

  it('says what a code of the other kind names, and links it (#9692)', async () => {
    draw([{ image: { entity: 'spool:L-4', attachment_id: 'a-7' } }])
    expect(await screen.findByText('L-4 is not a spool.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Place L-4' })).toHaveAttribute('href', `/filament/locations/${L.AMS_A1}`)
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('says the code could not be looked up when the lookup fails (#9692)', async () => {
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ detail: 'boom' }, { status: 500 })))
    draw([{ image: { entity: 'spool:S-4', attachment_id: 'a-7' } }])
    expect(await screen.findByText(/^ScadBuddy could not look up S-4: .+\. Try again\.$/)).toBeInTheDocument()
    expect(screen.queryByText(/has the code/)).toBeNull()
  })

  it('keeps one full stop when the lookup failure is already a sentence (#9776)', async () => {
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ detail: 'Database unavailable.' }, { status: 503 })))
    draw([{ image: { entity: 'spool:S-4', attachment_id: 'a-7' } }])
    expect(await screen.findByText('ScadBuddy could not look up S-4: Database unavailable. Try again.')).toBeInTheDocument()
  })

  it('draws an image from the attachment content route', () => {
    draw([{ image: { entity: 'task:t-1', attachment_id: 'a-7' } }])
    expect(screen.getByRole('img')).toHaveAttribute('src', '/api/v1/entities/task%3At-1/attachments/a-7/content')
  })

  it('draws any other dict as a definition list', () => {
    const { container } = draw([{ order: 'SB-1042', note: 'Ring the bell', items: ['a', 'b'] }, { text: 'x', extra: 1 }])
    const terms = [...container.querySelectorAll('dt')].map((term) => term.textContent)
    expect(terms).toEqual(['order', 'note', 'items', 'text', 'extra'])
    expect(container.querySelector('dd')).toHaveTextContent('SB-1042')
  })

  it('draws a block of a wrong shape as a definition list', () => {
    const { container } = draw([{ table: 'nope' }, { checklist: [1] }])
    expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).toEqual(['table', 'checklist'])
  })

  it('draws nothing for no context', () => {
    const { container } = draw([{}])
    expect(container).toBeEmptyDOMElement()
  })
})
