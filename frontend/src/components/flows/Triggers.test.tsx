import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, delay, http } from 'msw'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { bridge } from '../../agent/bridge'
import { listTypes, upsertType } from '../../api/filament'
import { isUserOnly } from '../../agent/dom'
import eventKinds from '../../api/eventKinds.json' with { type: 'json' }
import { useGlobalAgentTools } from '../../agent/global'
import {
  changeFlowTrigger,
  flowTriggerRequests,
  reset as resetFlowTriggers,
  standingGrant,
} from '../../mocks/features/flowTriggers'
import { server } from '../../mocks/server'
import { choose, optionsOf } from '../../test/select'
import { renderPage } from '../../test/utils'
import { FlowTriggers } from './Triggers'

// #2484 (spec 2026-10-11 §12) — a flow's triggers: next fire, last fires and their runs,
// pause and resume, and the standing grant attached, approved or declined by the person
// as the trigger was shown (`seen`).

function Agent({ children }: { children: ReactNode }) {
  useGlobalAgentTools()
  return <>{children}</>
}

const render = (wrap = false) => {
  const page = <FlowTriggers name="swap" definitionId="def-swap" schema={null} disabled={false} />
  return renderPage(wrap ? <Agent>{page}</Agent> : page)
}

const row = (name: RegExp) => screen.findByRole('listitem', { name })

type User = ReturnType<typeof render>['user']

/** Opens the render trigger's standing grant for review, as a person does. */
async function reviewRenderGrant(user: User) {
  await user.click(within(await row(/When a render finishes/)).getByRole('button', { name: 'Review…' }))
  return screen.findByRole('dialog', { name: 'Review the standing grant' })
}

/** Approves the render trigger's grant as shown, and waits for the dialog to close. */
async function approveRenderGrant(user: User) {
  const dialog = await reviewRenderGrant(user)
  await user.click(await within(dialog).findByRole('button', { name: 'Approve' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
}

describe('FlowTriggers', () => {
  it('lists each trigger with its next fire, its last fires and its grant', async () => {
    render()
    const hourly = await row(/Every hour/)
    expect(within(hourly).getByText(/^Next /)).toBeInTheDocument()
    expect(within(hourly).getByRole('link', { name: 'run, succeeded' })).toHaveAttribute('href', '/workflows/runs/run-done')
    expect(within(hourly).getByText('(overlap)')).toBeInTheDocument()
    expect(within(hourly).getByTestId('standing-grant-status')).toHaveTextContent('In force')
    const render_ = await row(/When a render finishes \(coaster\)/)
    expect(within(render_).getByTestId('standing-grant-status')).toHaveTextContent('Requested by an assistant')
    expect(within(render_).getByText(/outward calls wait for you/)).toBeInTheDocument()
  })

  // #11741: the event library links here with the event to start on.
  it.each([
    ['print.finished', true, 'An archived or deleted flow takes no new trigger.'],
    ['not.a.kind', false, 'No flow can start on "not.a.kind".'],
  ])('says why a link with ?on=%s opens no new trigger', async (kind, disabled, said) => {
    renderPage(<FlowTriggers name="swap" definitionId="def-swap" schema={null} disabled={disabled} />, {
      route: `/?on=${kind}`,
    })
    expect(await screen.findByText(said)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens a new trigger on the event of a link', async () => {
    renderPage(<FlowTriggers name="swap" definitionId="def-swap" schema={null} disabled={false} />, {
      route: '/?on=print.finished',
    })
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    expect(within(dialog).getByRole('combobox', { name: 'Event' })).toHaveTextContent('A print finishes')
    expect(screen.queryByText(/No flow can start on/)).not.toBeInTheDocument()
  })

  it('takes an empty ?on= as no link (#11745)', async () => {
    renderPage(<FlowTriggers name="swap" definitionId="def-swap" schema={null} disabled={false} />, { route: '/?on=' })
    await row(/Every hour/)
    expect(screen.queryByText(/No flow can start on/)).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens the new trigger of a link when its archived flow is unarchived, until it is closed (#11745)', async () => {
    const page = (disabled: boolean) => <FlowTriggers name="swap" definitionId="def-swap" schema={null} disabled={disabled} />
    const { user, rerender } = renderPage(page(true), { route: '/?on=print.finished' })
    expect(await screen.findByText('An archived or deleted flow takes no new trigger.')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    rerender(page(false))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    expect(within(dialog).getByRole('combobox', { name: 'Event' })).toHaveTextContent('A print finishes')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    rerender(page(true))
    expect(screen.queryByText('An archived or deleted flow takes no new trigger.')).not.toBeInTheDocument()
    rerender(page(false))
    await row(/Every hour/)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes the new trigger of a link when its flow is archived, and opens it again when the flow is unarchived', async () => {
    const page = (disabled: boolean) => <FlowTriggers name="swap" definitionId="def-swap" schema={null} disabled={disabled} />
    const { rerender } = renderPage(page(false), { route: '/?on=print.finished' })
    expect(await screen.findByRole('dialog', { name: 'New trigger' })).toBeInTheDocument()
    rerender(page(true))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByText('An archived or deleted flow takes no new trigger.')).toBeInTheDocument()
    rerender(page(false))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    expect(within(dialog).getByRole('combobox', { name: 'Event' })).toHaveTextContent('A print finishes')
  })

  // #8221: a standing grant has no chain above it, so out of force means expired, and
  // one whose expiry has passed still says Expired (#8188 changed grantStatus, #8220 made
  // `expired` the server's).
  it('says Expired for a standing grant whose expiry has passed', async () => {
    changeFlowTrigger('trig-hourly', { grant: standingGrant('sg-1', { in_force: false, expired: true }) })
    render()
    expect(within(await row(/Every hour/)).getByTestId('standing-grant-status')).toHaveTextContent(/^Expired$/)
  })

  // #4673: a trigger of an older built-in version the upgrade did not move says so.
  it("shows a trigger's notice", async () => {
    changeFlowTrigger('trig-hourly', { notice: 'A newer built-in flow exists: move this trigger to the newest version and approve its grant to use it.' })
    render()
    const hourly = await row(/Every hour/)
    expect(within(hourly).getByRole('note')).toHaveTextContent('A newer built-in flow exists: move this trigger to the newest version and approve its grant to use it.')
    expect(within(await row(/When a render finishes/)).queryByRole('note')).toBeNull()
  })

  it('approves a requested grant as it was shown', async () => {
    const { user } = render()
    await approveRenderGrant(user)
    const sent = flowTriggerRequests().filter((r) => r.path === '/flow-triggers/trig-render/grant/approve')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body?.['seen']).toBe('seen-trig-render-0')
    await waitFor(async () =>
      expect(within(await row(/When a render finishes/)).getByTestId('standing-grant-status')).toHaveTextContent(
        'In force',
      ),
    )
  })

  it('approves a requested grant whatever the date (#4447)', async () => {
    // Years ahead: a mock grant that expires on a fixed date fails here at once, not
    // only once that date has passed.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z'))
    try {
      resetFlowTriggers()
      const { user } = render()
      await approveRenderGrant(user)
      const sent = flowTriggerRequests().filter((r) => r.path === '/flow-triggers/trig-render/grant/approve')
      expect(sent).toHaveLength(1)
      expect(sent[0]!.body?.['seen']).toBe('seen-trig-render-0')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses an approval of a trigger changed since it was shown, and shows it again', async () => {
    const { user } = render()
    const dialog = await reviewRenderGrant(user)
    // An assistant widens the trigger between the person's look and their click.
    changeFlowTrigger('trig-render', { event: { kind: 'model.changed' } })
    await user.click(await within(dialog).findByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('changed since it was shown')
    expect(await row(/When a model changes/)).toBeInTheDocument()
    expect(within(await row(/When a model changes/)).getByTestId('standing-grant-status')).toHaveTextContent('Requested')
  })

  it('pauses and resumes', async () => {
    const { user } = render()
    await user.click(within(await row(/Every hour/)).getByRole('button', { name: 'Pause' }))
    await user.click(await within(await row(/Every hour/)).findByRole('button', { name: 'Resume' }))
    await within(await row(/Every hour/)).findByRole('button', { name: 'Pause' })
    expect(flowTriggerRequests().map((r) => r.path)).toEqual([
      '/flow-triggers/trig-hourly/pause',
      '/flow-triggers/trig-hourly/resume',
    ])
  })

  it('revokes after a confirmation, then attaches a new grant as shown', async () => {
    const { user } = render()
    await user.click(within(await row(/Every hour/)).getByRole('button', { name: 'Revoke' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Revoke its grant?' })
    expect(flowTriggerRequests()).toEqual([])
    await user.click(within(confirm).getByRole('button', { name: 'Revoke' }))
    const attach = await within(await row(/Every hour/)).findByRole('button', { name: 'Attach a grant…' })
    await user.click(attach)
    const dialog = await screen.findByRole('dialog', { name: 'Attach a standing grant' })
    // A standing grant asks no starting session: a triggered run has none.
    expect(within(dialog).queryByLabelText('Ask the starting session first')).not.toBeInTheDocument()
    await user.click(await within(dialog).findByRole('button', { name: 'Attach' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const sent = flowTriggerRequests().find((r) => r.path === '/flow-triggers/trig-hourly/grant')
    expect(sent?.body?.['seen']).toMatch(/^seen-trig-hourly-/)
    expect(sent?.body?.['spec']).toBeDefined()
  })

  it('makes a schedule trigger pinned to this version', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    await user.clear(within(dialog).getByLabelText('Minutes'))
    await user.type(within(dialog).getByLabelText('Minutes'), '30')
    await user.clear(within(dialog).getByLabelText('Time zone'))
    await user.type(within(dialog).getByLabelText('Time zone'), 'Europe/London')
    await user.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(flowTriggerRequests()).toEqual([
      {
        path: '/flow-triggers',
        body: {
          definition_id: 'def-swap',
          overlap: 'skip',
          schedule: { interval_s: 1800, time_zone: 'Europe/London', offset_s: 0, catchup_window_s: 300 },
        },
      },
    ])
    expect(await row(/Every 30 minutes, Europe\/London/)).toBeInTheDocument()
  })

  it('makes a trigger that fires when a print fails (#2665)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    await user.click(within(dialog).getByLabelText('On an event'))
    await choose(user, within(dialog).getByRole('combobox', { name: 'Event' }), 'A print fails')
    await user.type(within(dialog).getByLabelText('Only for model (optional)'), 'coaster')
    await user.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(flowTriggerRequests()).toEqual([
      {
        path: '/flow-triggers',
        body: { definition_id: 'def-swap', overlap: 'skip', event: { kind: 'print.failed', subject: { kind: 'template', id: 'coaster' } } },
      },
    ])
    expect(await row(/When a print fails \(coaster\)/)).toBeInTheDocument()
  })

  it('makes a trigger that fires when an item of one order prints or fails (#4252)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    await user.click(within(dialog).getByLabelText('On an event'))
    await choose(user, within(dialog).getByRole('combobox', { name: 'Event' }), "A line item's status changes")
    await user.type(within(dialog).getByLabelText('Only for order id (optional)'), 'o1')
    await user.click(within(dialog).getByLabelText('printed'))
    await user.click(within(dialog).getByLabelText('failed'))
    await user.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(flowTriggerRequests()).toEqual([
      {
        path: '/flow-triggers',
        body: {
          definition_id: 'def-swap',
          overlap: 'skip',
          event: {
            kind: 'order_item.changed',
            subject: { kind: 'order', id: 'o1' },
            match: { status: ['printed', 'failed'] },
          },
        },
      },
    ])
    expect(await row(/When a line item's status changes \(order o1\): printed, failed/)).toBeInTheDocument()
  })

  it('offers the blocked event with its reasons', async () => {
    // #9889: a print that waits, narrowed to one registry printer by name and matched on why.
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    await user.click(within(dialog).getByLabelText('On an event'))
    const events = within(dialog).getByRole('combobox', { name: 'Event' })
    await choose(user, events, 'A print is unblocked')
    await choose(user, events, 'A print is blocked')
    expect(within(dialog).queryByLabelText('Only for model (optional)')).not.toBeInTheDocument()
    await choose(user, within(dialog).getByRole('combobox', { name: 'Printer' }), 'Garage')
    await user.click(within(dialog).getByLabelText('The plate to be cleared'))
    await user.click(within(dialog).getByLabelText('Spools to be loaded'))
    for (const reason of ['The trays to be read', 'The printer to be free', 'Something else']) {
      expect(within(dialog).getByLabelText(reason)).not.toBeChecked()
    }
    await user.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(flowTriggerRequests()).toEqual([
      {
        path: '/flow-triggers',
        body: {
          definition_id: 'def-swap',
          overlap: 'skip',
          event: {
            kind: 'print.blocked',
            subject: { kind: 'printer', id: '00000000-0000-4000-8000-0000000000aa' },
            match: { reason: ['plate_clear', 'spools'] },
          },
        },
      },
    ])
    expect(await row(/When a print is blocked \(Garage\): plate to clear, spools to load/)).toBeInTheDocument()
  })

  it('saves a blocked trigger narrowed to a model', async () => {
    // #9889: a block event takes a template subject too, one subject at a time.
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    await user.click(within(dialog).getByLabelText('On an event'))
    await choose(user, within(dialog).getByRole('combobox', { name: 'Event' }), 'A print is blocked')
    await choose(user, within(dialog).getByRole('combobox', { name: 'Printer' }), 'Garage')
    await choose(user, within(dialog).getByRole('combobox', { name: 'Narrow by' }), 'A model')
    expect(within(dialog).queryByRole('combobox', { name: 'Printer' })).not.toBeInTheDocument()
    await user.type(within(dialog).getByLabelText('Only for model (optional)'), 'coaster')
    await user.click(within(dialog).getByLabelText('The plate to be cleared'))
    await user.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(flowTriggerRequests()).toEqual([
      {
        path: '/flow-triggers',
        body: {
          definition_id: 'def-swap',
          overlap: 'skip',
          event: { kind: 'print.blocked', subject: { kind: 'template', id: 'coaster' }, match: { reason: ['plate_clear'] } },
        },
      },
    ])
    expect(await row(/When a print is blocked \(coaster\): plate to clear/)).toBeInTheDocument()
  })

  it('forgets an item id once the subject is an order (review of #5644)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
    const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
    await user.click(within(dialog).getByLabelText('On an event'))
    await choose(user, within(dialog).getByRole('combobox', { name: 'Event' }), "A line item's status changes")
    await choose(user, within(dialog).getByRole('combobox', { name: 'Narrow by' }), 'The item itself')
    await user.type(within(dialog).getByLabelText('Only for item id (optional)'), 'i1')
    await choose(user, within(dialog).getByRole('combobox', { name: 'Event' }), "An order's status changes")
    expect(within(dialog).getByLabelText('Only for order id (optional)')).toHaveValue('')
    await choose(user, within(dialog).getByRole('combobox', { name: 'Event' }), "A line item's status changes")
    await user.type(within(dialog).getByLabelText('Only for item id (optional)'), 'i2')
    await choose(user, within(dialog).getByRole('combobox', { name: 'Narrow by' }), 'Its order')
    expect(within(dialog).getByLabelText('Only for order id (optional)')).toHaveValue('')
  })

  // Event kinds come from the registry's catalog (`src/api/eventKinds.json`).
  describe('a kind from the catalog', () => {
    async function openEvent() {
      const { user } = render()
      await user.click(await screen.findByRole('button', { name: 'New trigger…' }))
      const dialog = await screen.findByRole('dialog', { name: 'New trigger' })
      await user.click(within(dialog).getByLabelText('On an event'))
      return { user, dialog, events: within(dialog).getByRole('combobox', { name: 'Event' }) }
    }

    it('offers the spool event with its label, and each older kind still', async () => {
      const { user, events } = await openEvent()
      const names = await optionsOf(user, events)
      expect(names).toContain("A spool's record changes")
      expect(names).toContain('A spool type changes')
      expect(names).toContain('A print is unblocked')
    })

    it('shows the required event_kind fact, leaves out ams_reading, and refuses to save with none', async () => {
      const { user, dialog, events } = await openEvent()
      await choose(user, events, "A spool's record changes")
      const fact = within(dialog).getByRole('group', { name: /event kind.*required/i })
      expect(within(fact).getByLabelText('loaded')).toBeInTheDocument()
      expect(within(dialog).queryByLabelText('ams reading')).not.toBeInTheDocument()
      expect(within(dialog).queryByLabelText('ams_reading')).not.toBeInTheDocument()
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/event kind/i)
      expect(flowTriggerRequests()).toEqual([])
    })

    it('saves a spool trigger narrowed by the entity picker, and words it with its fact', async () => {
      let lookups = 0
      server.use(
        http.get('/api/v1/codes/:code', ({ params }) => {
          lookups++
          return HttpResponse.json({ kind: 'spool', id: 'a0000000-0000-4000-8000-000000000001', code: String(params['code']), name: 'Spool', archived: false })
        }),
      )
      const { user, dialog, events } = await openEvent()
      await choose(user, events, "A spool's record changes")
      await user.type(within(dialog).getByLabelText('Only for spool (optional)'), 'S-3{Enter}')
      // The field shows the code at once, and takes the spool's id once the spool's read names it.
      await within(dialog).findByText('Spool')
      await user.click(within(dialog).getByLabelText('loaded'))
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(flowTriggerRequests()).toEqual([
        {
          path: '/flow-triggers',
          body: {
            definition_id: 'def-swap',
            overlap: 'skip',
            event: {
              kind: 'spool.changed',
              subject: { kind: 'spool', id: 'a0000000-0000-4000-8000-000000000001' },
              match: { event_kind: ['loaded'] },
            },
          },
        },
      ])
      expect(await row(/When a spool's record changes \(spool a0000000.*\): event kind: loaded/)).toBeInTheDocument()
      // The form keeps the id the field's own lookup read: one request per code.
      expect(lookups).toBe(1)
    })

    it('sends nothing while a typed code is still being looked up', async () => {
      server.use(http.get('/api/v1/codes/:code', async () => delay('infinite')))
      const { user, dialog, events } = await openEvent()
      await choose(user, events, "A spool's record changes")
      // Typed, no Enter: Create's click leaves the field, which starts the lookup.
      await user.type(within(dialog).getByLabelText('Only for spool (optional)'), 'blue spool')
      await user.click(within(dialog).getByLabelText('loaded'))
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      expect(await within(dialog).findByText(/still being looked up/)).toBeInTheDocument()
      expect(flowTriggerRequests()).toEqual([])
    })

    it('drops a lookup that answers after the subject kind changed', async () => {
      const spoolId = 'a0000000-0000-4000-8000-000000000003'
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      let answered!: () => void
      const answer = new Promise<void>((resolve) => (answered = resolve))
      server.use(
        http.get('/api/v1/codes/:code', async ({ params }) => {
          await held
          answered()
          return HttpResponse.json({ kind: 'spool', id: spoolId, code: String(params['code']), name: 'Spool', archived: false })
        }),
        http.get('/api/v1/filament/spools/:id', () => HttpResponse.json({ detail: 'not found' }, { status: 404 })),
      )
      const { user, dialog, events } = await openEvent()
      await choose(user, events, "A spool's record changes")
      await user.type(within(dialog).getByLabelText('Only for spool (optional)'), 'S-3{Enter}')
      // The subject is a spool type now; the spool field is gone while its lookup is held.
      await choose(user, events, 'A spool type changes')
      release()
      await answer
      // Let the answer's handlers run: `name` reads the spool after the code.
      await new Promise((resolve) => setTimeout(resolve, 50))
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(flowTriggerRequests()).toEqual([
        { path: '/flow-triggers', body: { definition_id: 'def-swap', overlap: 'skip', event: { kind: 'spool_type.changed' } } },
      ])
      expect(JSON.stringify(flowTriggerRequests())).not.toContain(spoolId)
    })

    it('sends nothing when the lookup fails, and says why under the field', async () => {
      server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ detail: 'store down' }, { status: 503 })))
      const { user, dialog, events } = await openEvent()
      await choose(user, events, "A spool's record changes")
      await user.type(within(dialog).getByLabelText('Only for spool (optional)'), 'S-3{Enter}')
      expect(await within(dialog).findByText(/store down/)).toBeInTheDocument()
      await user.click(within(dialog).getByLabelText('loaded'))
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      expect(await within(dialog).findByText(/was not taken/)).toBeInTheDocument()
      expect(flowTriggerRequests()).toEqual([])
    })

    it('sends nothing while the field holds a code it refused', async () => {
      server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ detail: 'not found' }, { status: 404 })))
      const { user, dialog, events } = await openEvent()
      await choose(user, events, "A spool's record changes")
      await user.type(within(dialog).getByLabelText('Only for spool (optional)'), 'S-9{Enter}')
      expect(await within(dialog).findByText('No thing has this code')).toBeInTheDocument()
      await user.click(within(dialog).getByLabelText('loaded'))
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      expect(await within(dialog).findByText(/was not taken/)).toBeInTheDocument()
      expect(flowTriggerRequests()).toEqual([])
    })

    it('lists the older kinds first, in their order, then the others by label', async () => {
      const { user, events } = await openEvent()
      const names = await optionsOf(user, events)
      expect(names.slice(0, 8)).toEqual([
        'A render finishes',
        'A model changes',
        'A print finishes',
        'A print fails',
        "An order's status changes",
        "A line item's status changes",
        'A print is blocked',
        'A print is unblocked',
      ])
      const rest = names.slice(8)
      expect(rest).toContain("A spool's record changes")
      expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)))
    })

    // Triggers.tsx reads the catalog through an unchecked cast; this checks its shape.
    it("reads a catalog whose entries have the form's shape", () => {
      const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string')
      expect(eventKinds.length).toBeGreaterThan(0)
      for (const entry of eventKinds as unknown[]) {
        const e = entry as Record<string, unknown>
        expect(typeof e['kind'], JSON.stringify(entry)).toBe('string')
        expect(typeof e['label'], JSON.stringify(entry)).toBe('string')
        expect(strings(e['subjects']), JSON.stringify(entry)).toBe(true)
        expect(strings(e['requires_match']), JSON.stringify(entry)).toBe(true)
        const matchable = e['matchable']
        expect(typeof matchable === 'object' && matchable !== null && !Array.isArray(matchable), JSON.stringify(entry)).toBe(true)
        for (const values of Object.values(matchable as object)) expect(strings(values), JSON.stringify(entry)).toBe(true)
      }
    })

    it("narrows a spool type's trigger to the type chosen, or to any", async () => {
      const types = [...(await listTypes())].sort((a, b) => a.code.localeCompare(b.code))
      const label = (t: (typeof types)[number]) => (t.colour_name?.trim() ? `${t.code} (${t.colour_name.trim()})` : t.code)
      const { user, dialog, events } = await openEvent()
      await choose(user, events, 'A spool type changes')
      const subject = within(dialog).getByRole('combobox', { name: 'Spool type' })
      await waitFor(async () => expect(await optionsOf(user, subject)).toEqual(['Any spool type', ...types.map(label)]))
      await choose(user, subject, label(types[0]!))
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(flowTriggerRequests()).toEqual([
        {
          path: '/flow-triggers',
          body: {
            definition_id: 'def-swap',
            overlap: 'skip',
            event: { kind: 'spool_type.changed', subject: { kind: 'spool_type', id: types[0]!.id } },
          },
        },
      ])
    })

    it('leaves a spool type trigger on any type when Any is kept', async () => {
      const { user, dialog, events } = await openEvent()
      await choose(user, events, 'A spool type changes')
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(flowTriggerRequests()).toEqual([
        { path: '/flow-triggers', body: { definition_id: 'def-swap', overlap: 'skip', event: { kind: 'spool_type.changed' } } },
      ])
    })

    // #10533: the row names the spool type as the dialog lists it, never by its id.
    it("names a spool type's trigger by the type's code and colour", async () => {
      const type = (await listTypes()).find((t) => t.colour_name?.trim())!
      changeFlowTrigger('trig-render', { event: { kind: 'spool_type.changed', subject: { kind: 'spool_type', id: type.id } } })
      render()
      const escaped = `(${type.code} (${type.colour_name!.trim()}))`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const shown = await row(new RegExp(escaped))
      expect(shown).not.toHaveTextContent(type.id)
    })

    // #10545: a type archived after the trigger was made is still named.
    it("names a trigger's spool type after the type was archived", async () => {
      const type = (await listTypes()).find((t) => t.colour_name?.trim())!
      await upsertType({ archived: true }, type.id)
      changeFlowTrigger('trig-render', { event: { kind: 'spool_type.changed', subject: { kind: 'spool_type', id: type.id } } })
      render()
      const escaped = `(${type.code} (${type.colour_name!.trim()}))`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      expect(await row(new RegExp(escaped))).not.toHaveTextContent('one spool type')
    })

    it('words a trigger of a kind the catalog does not know by its kind', async () => {
      changeFlowTrigger('trig-render', { event: { kind: 'gone.changed', match: { thing: ['a', 'b'] } } })
      render()
      expect(await row(/gone\.changed: thing: a, b/)).toBeInTheDocument()
    })
  })

  // The browser bridge acts in the person's tab as the browser user: everything but
  // Pause is the person's own.
  it('refuses the person-only controls to the browser bridge', async () => {
    render(true)
    await row(/When a render finishes/)
    await waitFor(() => expect(bridge.liveNames()).toContain('click'))
    for (const name of ['New trigger…', 'Review…', 'Decline', 'Revoke']) {
      const outcome = await bridge.call('click', { role: 'button', name })
      expect(!outcome.ok && outcome.error.code, name).toBe('refused')
    }
    // One Delete per trigger: the bridge cannot tell them apart, so look at each.
    for (const button of screen.getAllByRole('button', { name: 'Delete' })) expect(isUserOnly(button)).toBe(true)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(flowTriggerRequests()).toEqual([])
  })
})
