import { screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Activity } from '../../../api/types'
import { versionIds } from '../../../mocks/fixtures'
import { seedActivity } from '../../../mocks/features/activity'
import { resetMockState } from '../../../mocks/handlers'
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
    expect(screen.getByText('1 plate')).toBeInTheDocument()
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).getByRole('link', { name: /^Model/ })).toHaveAttribute(
      'href',
      `/m/name-keychain?version=${versionIds.raised}`,
    )
    expect(within(lineage).getByRole('link', { name: /^Render/ })).toHaveAttribute('aria-current', 'step')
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
})
