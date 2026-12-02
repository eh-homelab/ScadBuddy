import { screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Activity } from '../../api/types'
import { fakeRealtime } from '../../lib/realtime.fake'
import { server } from '../../mocks/server'
import { seedActivity } from '../../mocks/features/activity'
import { mockSettings, resetMockState, setMockSettings } from '../../mocks/handlers'
import { renderPage } from '../../test/utils'
import { ActivityDrawer } from './ActivityDrawer'

function failedImport(extra: Partial<Activity> = {}): Activity {
  return {
    id: 'operation:o1',
    kind: 'operation.model_import',
    status: 'failed',
    title: 'Import a model',
    principal: 'token:t1',
    session: null,
    via_tool: 'import_model',
    subject: '',
    parent_id: null,
    detail: { summary: 'could not fetch', error: { detail: 'could not fetch' }, request: { url: 'https://x' }, stages: [{ name: 'Fetch', status: 'succeeded' }] },
    workflow_id: 'op-model_import-1',
    run_id: 'run-1',
    created_at: '2026-10-09T10:01:00Z',
    updated_at: '2026-10-09T10:01:30Z',
    finished_at: '2026-10-09T10:01:30Z',
    ...extra,
  }
}

describe('ActivityDrawer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    resetMockState()
    window.localStorage.clear()
    seedActivity([failedImport()])
    const settings = mockSettings()
    setMockSettings({
      ...settings,
      temporal_ui_url: 'https://temporal.example',
      bootstrap: [...(settings.bootstrap ?? []), { name: 'temporal_namespace', value: 'default' }],
    } as typeof settings)
  })

  it('says the status, who started it and when in one line under the title', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-09T12:00:00Z') })
    renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    const meta = await screen.findByTestId('activity-meta')
    expect(within(meta).getByText('Failed')).toBeInTheDocument()
    expect(meta).toHaveTextContent('token:t1')
    expect(meta).toHaveTextContent(/Started .*, took 30s/)
  })

  it('Simple shows status, stages and the error in words; Advanced adds ids and raw JSON', async () => {
    const { user } = renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    expect(await screen.findByText('Failed')).toBeInTheDocument()
    expect(screen.getByText('could not fetch')).toBeInTheDocument()
    expect(screen.getByText('Fetch')).toBeInTheDocument()
    expect(screen.queryByText(/op-model_import/)).toBeNull()
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(await screen.findByText(/op-model_import/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'op-model_import-1' })).toHaveAttribute(
      'href',
      expect.stringContaining('/workflows/op-model_import-1'),
    )
    expect(screen.queryByText(/Temporal UI/)).toBeNull()
    // ScadBuddy's own tools' tier and disable tables are in the Remote MCP plugins section (#2171).
    expect(screen.getByRole('link', { name: 'import_model' })).toHaveAttribute('href', '/settings/tools/remote#remote')
    expect(screen.getByText('"https://x"')).toBeInTheDocument()
  })

  it('links the trace through the template, and shows a malformed traceparent as text', async () => {
    const id = '4bf92f3577b34da6a3ce929d0e0e4736'
    setMockSettings({ ...mockSettings(), trace_url_template: 'https://g/explore?q={trace_id}' } as ReturnType<typeof mockSettings>)
    seedActivity([failedImport({ traceparent: `00-${id}-00f067aa0ba902b7-01` })])
    const { user, unmount } = renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    await screen.findByText('Failed')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(await screen.findByRole('link', { name: id })).toHaveAttribute('href', `https://g/explore?q=${id}`)
    unmount()

    seedActivity([failedImport({ id: 'operation:o2', traceparent: 'nonsense' })])
    renderPage(<ActivityDrawer id="operation:o2" onClose={() => {}} />)
    await screen.findByText('Failed')
    expect(screen.getByRole('switch', { name: 'Advanced' })).toBeChecked()
    expect(await screen.findByText('nonsense')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'nonsense' })).toBeNull()
  })

  it('highlights JSON keys', async () => {
    const { user } = renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    await screen.findByText('Failed')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    await screen.findByText('"https://x"')
    expect(document.body.querySelector('[data-token="key"]')).not.toBeNull()
  })

  it('shows the facets as highlighted JSON in Advanced', async () => {
    seedActivity([failedImport({ facets: { slug: 'box' } })])
    const { user } = renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    await screen.findByText('Failed')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    const facets = await screen.findByRole('button', { name: 'Copy facets' })
    const block = facets.parentElement!
    expect(block.querySelector('[data-token="key"]')?.textContent).toBe('"slug"')
  })

  it('links a remote plugin tool to Remote MCP plugins', async () => {
    seedActivity([failedImport({ via_tool: 'hindsight__recall' })])
    const { user } = renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    await screen.findByText('Failed')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    expect(await screen.findByRole('link', { name: 'hindsight__recall' })).toHaveAttribute('href', '/settings/tools/remote#remote')
  })

  it('closes on Escape and returns focus', async () => {
    const onClose = vi.fn()
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    function Host() {
      const [open, setOpen] = useState(true)
      return open ? (
        <ActivityDrawer
          id="operation:o1"
          onClose={() => {
            onClose()
            setOpen(false)
          }}
        />
      ) : null
    }
    const { user } = renderPage(<Host />)
    await screen.findByText('Failed')
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
    await waitFor(() => expect(opener).toHaveFocus())
    opener.remove()
  })

  it('reads with advanced=1 only once Advanced is on', async () => {
    const seen: (string | null)[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/v1/activity/')) seen.push(url.searchParams.get('advanced'))
    })
    const { user } = renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    await screen.findByText('Failed')
    expect(seen).not.toContain('1')
    await user.click(screen.getByRole('switch', { name: 'Advanced' }))
    await screen.findByText(/op-model_import/)
    expect(seen.at(-1)).toBe('1')
    server.events.removeAllListeners()
  })

  it('re-reads on its activity topic', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const live = fakeRealtime()
    renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    await screen.findByText('Failed')
    expect(live.following()).toContain('activity:operation:o1')
    seedActivity([failedImport({ status: 'succeeded', detail: {} })])
    await live.signal('activity:operation:o1')
    expect(await screen.findByText('Succeeded')).toBeInTheDocument()
  })

  it('shows only the generic view for a kind with no renderer', async () => {
    seedActivity([failedImport({ id: 'agent:a1', kind: 'agent.plugin_package_install' })])
    renderPage(<ActivityDrawer id="agent:a1" onClose={() => {}} />)
    expect(await screen.findByText('Fetch')).toBeInTheDocument()
    expect(screen.getByText('could not fetch')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'How it was made' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('treats an /api path as a same-origin anchor and drops an unsafe link', async () => {
    server.use(
      http.get('/api/v1/activity/:id', () =>
        HttpResponse.json({
          row: failedImport(),
          children: [],
          detail: {},
          links: [
            { rel: 'job', label: 'Render', href: '/api/v1/jobs/j1' },
            { rel: 'x', label: 'Elsewhere', href: 'https://example.com/a' },
            { rel: 'x', label: 'Evil', href: 'javascript:alert(1)' },
          ],
        }),
      ),
    )
    renderPage(<ActivityDrawer id="operation:o1" onClose={() => {}} />)
    expect(await screen.findByRole('link', { name: 'Render' })).toHaveAttribute('href', '/api/v1/jobs/j1')
    expect(screen.getByRole('link', { name: 'Elsewhere' })).toHaveAttribute('rel', 'noreferrer')
    expect(screen.queryByRole('link', { name: 'Evil' })).toBeNull()
  })

  it('opens a child in the same drawer', async () => {
    seedActivity([
      failedImport({ id: 'render:p', kind: 'render', title: 'Parent', status: 'running', detail: {} }),
      failedImport({ id: 'render:c', kind: 'render', title: 'Child piece', parent_id: 'render:p', status: 'succeeded', detail: {} }),
    ])
    const { user } = renderPage(<ActivityDrawer id="render:p" onClose={() => {}} />)
    await user.click(await screen.findByRole('button', { name: 'Child piece' }))
    expect(await screen.findByRole('dialog', { name: 'Child piece' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('dialog', { name: 'Parent' })).toBeInTheDocument()
  })

  it('keeps a JSON block collapsed for its own row only', async () => {
    seedActivity([
      failedImport({ id: 'render:p', kind: 'render', title: 'Parent', status: 'running', detail: { request: { a: 1 } } }),
      failedImport({
        id: 'render:c',
        kind: 'render',
        title: 'Child piece',
        parent_id: 'render:p',
        status: 'succeeded',
        detail: { request: { b: 2 } },
      }),
    ])
    const { user } = renderPage(<ActivityDrawer id="render:p" onClose={() => {}} />)
    await user.click(await screen.findByRole('switch', { name: 'Advanced' }))
    const request = async () => screen.findByRole('button', { name: 'Request' })
    expect(await request()).toHaveAttribute('aria-expanded', 'true')
    await user.click(await request())
    expect(await request()).toHaveAttribute('aria-expanded', 'false')

    await user.click(await screen.findByRole('button', { name: 'Child piece' }))
    expect(await screen.findByRole('dialog', { name: 'Child piece' })).toBeInTheDocument()
    await waitFor(async () => expect(await request()).toHaveAttribute('aria-expanded', 'true'))

    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('dialog', { name: 'Parent' })).toBeInTheDocument()
    await waitFor(async () => expect(await request()).toHaveAttribute('aria-expanded', 'false'))
  })
})
