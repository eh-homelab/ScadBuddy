import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Activity } from '../../../api/types'
import { renderedJob, versionIds } from '../../../mocks/fixtures'
import { seedActivity } from '../../../mocks/features/activity'
import { resetMockState } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import { ActivityDrawer } from '../ActivityDrawer'

/** The mocks' finished render of name-keychain, which output `a…a` was saved from. */
const JOB = 'b'.repeat(32)

function renderRow(job: string, extra: Partial<Activity> = {}): Activity {
  return {
    id: `render:${job}`,
    kind: 'render',
    status: 'succeeded',
    title: 'Render name-keychain',
    principal: 'browser',
    session: null,
    via_tool: null,
    subject: 'name-keychain',
    parent_id: null,
    detail: {},
    source: 'render_jobs',
    source_id: job,
    facets: { slug: 'name-keychain', model_version: versionIds.raised },
    created_at: '2026-10-09T10:00:00Z',
    updated_at: '2026-10-09T10:00:12Z',
    finished_at: '2026-10-09T10:00:12Z',
    ...extra,
  }
}

describe('the render renderer', () => {
  beforeEach(() => {
    resetMockState()
    window.localStorage.clear()
  })

  it('shows the view image, the facts and how it was made, in Simple mode too', async () => {
    seedActivity([renderRow(JOB)])
    renderPage(<ActivityDrawer id={`render:${JOB}`} onClose={() => {}} />)
    const hero = await screen.findByRole('img', { name: 'The render of name-keychain' })
    expect(hero).toHaveAttribute('src', `/api/v1/jobs/${JOB}/views/iso.png`)
    expect(screen.getByText('95.7 × 34.6 × 6.8 mm')).toBeInTheDocument()
    // A one-plate render states no plates (`PlateInfo` is a multi-plate render's).
    expect(screen.queryByText(/plates?$/)).toBeNull()
    expect(hero.closest('a')).toHaveAttribute('target', '_blank')
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).getByRole('link', { name: /^Model/ })).toHaveAttribute(
      'href',
      `/m/name-keychain?version=${versionIds.raised}`,
    )
    const step = within(lineage).getByRole('link', { name: /^Render/ })
    expect(step).toHaveAttribute('aria-current', 'step')
    expect(step).toHaveAttribute('target', '_blank')
    expect(step).toHaveAttribute('rel', 'noreferrer')
    expect(await within(lineage).findByRole('link', { name: /^Output Reagan/ })).toHaveAttribute(
      'href',
      `/edit/${'a'.repeat(32)}`,
    )
  })

  it('says why when the job cannot be read, and keeps the generic sections', async () => {
    const missing = 'c'.repeat(32)
    seedActivity([renderRow(missing, { detail: { stages: [{ name: 'Compile', status: 'succeeded' }] } })])
    renderPage(<ActivityDrawer id={`render:${missing}`} onClose={() => {}} />)
    expect(await screen.findByText(/^Could not load the render: /)).toBeInTheDocument()
    expect(screen.getByText('Compile')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'How it was made' })).toBeNull()
  })

  it('shows an arrange with no model step, labelled Arrange', async () => {
    seedActivity([renderRow(JOB, { kind: 'arrange', title: 'Arrange name-keychain' })])
    renderPage(<ActivityDrawer id={`render:${JOB}`} onClose={() => {}} />)
    expect(await screen.findByRole('img', { name: 'The arrange of name-keychain' })).toBeInTheDocument()
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).queryByRole('link', { name: /^Model/ })).toBeNull()
    expect(within(lineage).getByRole('link', { name: /^Arrange/ })).toHaveAttribute('aria-current', 'step')
  })

  it('keeps the render when the outputs cannot be read', async () => {
    let refused = false
    server.use(
      http.get('/api/v1/models/:slug/outputs', () => {
        refused = true
        return HttpResponse.json({ detail: 'down' }, { status: 503 })
      }),
    )
    seedActivity([renderRow(JOB)])
    renderPage(<ActivityDrawer id={`render:${JOB}`} onClose={() => {}} />)
    expect(await screen.findByRole('img', { name: 'The render of name-keychain' })).toBeInTheDocument()
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).getByRole('link', { name: /^Model/ })).toBeInTheDocument()
    expect(within(lineage).getByRole('link', { name: /^Render/ })).toBeInTheDocument()
    await waitFor(() => expect(refused).toBe(true))
    expect(within(lineage).queryByRole('link', { name: /^Output/ })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says there is no preview for a job that is not done, and links no image', async () => {
    server.use(
      http.get('/api/v1/jobs/:id', () => HttpResponse.json({ ...renderedJob, status: 'failed', bbox_mm: null, colors: null })),
    )
    seedActivity([renderRow(JOB, { status: 'failed' })])
    renderPage(<ActivityDrawer id={`render:${JOB}`} onClose={() => {}} />)
    expect(await screen.findByText('No preview: the render failed.')).toBeInTheDocument()
    expect(document.querySelector('a[href*="/views/"]')).toBeNull()
    expect(document.querySelector('img[src*="/views/"]')).toBeNull()
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).getByText('Render').closest('[aria-current="step"]')).not.toBeNull()
  })
})
