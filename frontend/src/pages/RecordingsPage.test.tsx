import { screen, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { RECORDED_PRINTER } from '../mocks/features/printRecordings'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { RecordingsPage } from './RecordingsPage'

function Page() {
  return (
    <Routes>
      <Route path="/recordings" element={<RecordingsPage />} />
    </Routes>
  )
}

describe('RecordingsPage (#10975)', () => {
  it("lists every printer's recordings, each naming its printer", async () => {
    renderPage(<Page />, { route: '/recordings' })
    expect(screen.getByRole('heading', { name: 'Recordings', level: 1 })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'History' })).toHaveAttribute('href', '/history')
    const list = await screen.findByRole('list')
    const links = within(list).getAllByRole('link')
    expect(links[0]).toHaveTextContent('Cable clips x12')
    expect(links[0]).toHaveTextContent('Spare')
  })

  it("asks for one printer's recordings when the address names it", async () => {
    const asked: Array<string | null> = []
    server.use(
      http.get('/api/v1/prints/recordings', ({ request }) => {
        asked.push(new URL(request.url).searchParams.get('printer_id'))
        return HttpResponse.json({ items: [], next_cursor: null })
      }),
    )
    renderPage(<Page />, { route: `/recordings?printer=${RECORDED_PRINTER}` })
    expect(await screen.findByText('No print has been recorded on this printer yet.')).toBeInTheDocument()
    expect(asked).toContain(RECORDED_PRINTER)
    expect(asked).not.toContain(null)
  })
})
