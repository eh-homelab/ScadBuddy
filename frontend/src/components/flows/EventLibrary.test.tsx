import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import eventKinds from '../../api/eventKinds.json' with { type: 'json' }
import eventLibrary from '../../api/eventLibrary.json' with { type: 'json' }
import { setFlowDefinitions } from '../../mocks/features/flows'
import { FlowPage } from '../../pages/FlowPage'
import { WorkflowsPage } from '../../pages/WorkflowsPage'
import { renderPage } from '../../test/utils'

// #11614 — the Events tab over the generated library (`src/api/eventLibrary.json`).

function render(route = '/workflows/events') {
  return renderPage(
    <Routes>
      <Route path="/workflows/events" element={<WorkflowsPage tab="events" />} />
      <Route path="/workflows/flows/:id" element={<FlowPage />} />
    </Routes>,
    { route },
  )
}

const kinds = () => Array.from(document.querySelectorAll('[data-event]')).map((row) => row.getAttribute('data-event'))
const row = (kind: string) => document.querySelector<HTMLElement>(`[data-event="${kind}"]`)!

describe('EventLibrary', () => {
  it('reads a list of the shape it draws', () => {
    expect(eventLibrary.length).toBeGreaterThan(0)
    for (const entry of eventLibrary) {
      expect(entry).toEqual({
        kind: expect.any(String),
        area: expect.any(String),
        label: expect.any(String),
        about: expect.any(String),
        facts: expect.any(Array),
        flow: expect.any(Boolean),
        starts: expect.any(Array),
      })
    }
  })

  it('lists every event once under its area, with each one a flow can start on', () => {
    render()
    expect(kinds()).toEqual(eventLibrary.map((e) => e.kind))
    for (const { kind } of eventKinds) {
      expect(within(row(kind)).getByRole('button')).toHaveTextContent('Start a flow…')
    }
    const orders = screen.getByRole('list', { name: 'Orders and customers' })
    expect(orders).toContainElement(row('customer.changed'))
    expect(row('customer.changed')).toHaveTextContent('customer_id')
  })

  it('finds an event by its name, its meaning or a fact', async () => {
    const { user } = render()
    const search = screen.getByRole('searchbox', { name: 'Search events' })
    for (const text of ['customer.changed', 'CUSTOMER contact', 'customer_id']) {
      await user.clear(search)
      await user.type(search, text)
      await waitFor(() => expect(kinds().length).toBeLessThan(eventLibrary.length))
      expect(kinds()).toContain('customer.changed')
    }
    await user.clear(search)
    await user.type(search, 'no such event')
    expect(await screen.findByText('No event matches.')).toBeInTheDocument()
  })

  it('names the event to use instead of one no flow starts on', async () => {
    const { user } = render('/workflows/events?q=job.done')
    expect(within(row('job.done')).queryByRole('button')).not.toBeInTheDocument()
    await user.click(within(row('job.done')).getByRole('link'))
    await waitFor(() => expect(kinds()).toContain('render.finished'))
    expect(screen.getByRole('searchbox', { name: 'Search events' })).toHaveValue('render.finished')
  })

  it('leaves out the ones that start no flow', async () => {
    const { user } = render()
    await user.click(screen.getByRole('switch', { name: 'Only ones that can start a flow' }))
    expect([...kinds()].sort()).toEqual(eventKinds.map((e) => e.kind).sort())
  })

  it('opens a new trigger on the event for the flow chosen', async () => {
    const { user } = render('/workflows/events?q=customer.changed')
    await user.click(within(row('customer.changed')).getByRole('button'))
    const choose = await screen.findByRole('dialog', { name: 'Start a flow on this event' })
    await user.click(await within(choose).findByRole('link', { name: /^swap/ }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    expect(within(dialog).getByLabelText('On an event')).toBeChecked()
    expect(within(dialog).getByRole('combobox', { name: 'Event' })).toHaveTextContent(
      eventLibrary.find((e) => e.kind === 'customer.changed')!.label,
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('says how to get a flow when there is none', async () => {
    setFlowDefinitions([])
    const { user } = render('/workflows/events?q=customer.changed')
    await user.click(within(row('customer.changed')).getByRole('button'))
    expect(await screen.findByText('No flows yet. Ask the assistant to make one.')).toBeInTheDocument()
  })
})
