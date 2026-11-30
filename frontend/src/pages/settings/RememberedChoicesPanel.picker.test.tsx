import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import { mockSettings } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { useSpoolPickerChoice } from '../../lib/spoolPickerChoice'
import { renderPage } from '../../test/utils'
import { RememberedChoicesPanel } from './RememberedChoicesPanel'

function Probe() {
  return <output aria-label="Picker style now">{useSpoolPickerChoice().style}</output>
}

describe('RememberedChoicesPanel · spool picker (#8704)', () => {
  it('lists the picker choice, offers Forget all, and forgets it through the settings', async () => {
    const puts: unknown[] = []
    server.use(
      http.get('/api/v1/settings/remembered', () =>
        HttpResponse.json({ spool_picker: { style: 'tiles', way: 'scan', remember: true } }),
      ),
      http.put('/api/v1/settings', async ({ request }) => {
        puts.push(await request.json())
        return HttpResponse.json({})
      }),
    )
    const user = userEvent.setup()
    renderPage(<RememberedChoicesPanel targets={null} />)
    expect(await screen.findByText('Spool picker')).toBeInTheDocument()
    expect(screen.getByText('Every spool picker')).toBeInTheDocument()
    expect(screen.getByText('Tiles, scan')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Forget all' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Forget spool picker for Every spool picker' }))
    await waitFor(() => expect(puts).toEqual([{ spool_picker: null }]))
  })

  it('names the pick way as pick by hand', async () => {
    server.use(
      http.get('/api/v1/settings/remembered', () =>
        HttpResponse.json({ spool_picker: { style: 'tiles', way: 'pick', remember: true } }),
      ),
    )
    renderPage(<RememberedChoicesPanel targets={null} />)
    expect(await screen.findByText('Tiles, pick by hand')).toBeInTheDocument()
  })

  it('names a picker that does not remember', async () => {
    server.use(
      http.get('/api/v1/settings/remembered', () =>
        HttpResponse.json({ spool_picker: { style: 'list', way: null, remember: false } }),
      ),
    )
    renderPage(<RememberedChoicesPanel targets={null} />)
    expect(await screen.findByText('Not remembered')).toBeInTheDocument()
  })

  it('puts a loaded picker back on List when the row is forgotten', async () => {
    server.use(
      http.get('/api/v1/settings/remembered', () =>
        HttpResponse.json({ spool_picker: { style: 'tiles', way: null, remember: true } }),
      ),
      http.get('/api/v1/settings', () => HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'tiles', way: null, remember: true } })),
      http.put('/api/v1/settings', () => HttpResponse.json({})),
    )
    const user = userEvent.setup()
    renderPage(
      <>
        <Probe />
        <RememberedChoicesPanel targets={null} />
      </>,
    )
    await waitFor(() => expect(screen.getByLabelText('Picker style now')).toHaveTextContent('tiles'))
    await user.click(await screen.findByRole('button', { name: 'Forget spool picker for Every spool picker' }))
    await waitFor(() => expect(screen.getByLabelText('Picker style now')).toHaveTextContent('list'))
  })
})
