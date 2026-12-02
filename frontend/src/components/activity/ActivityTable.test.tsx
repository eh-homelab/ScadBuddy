import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Activity } from '../../api/types'
import { renderPage } from '../../test/utils'
import { ActivityTable } from './ActivityTable'

const item = (id: string, kind: string): Activity => ({
  id,
  kind,
  status: 'succeeded',
  title: id,
  principal: 'browser',
  session: null,
  via_tool: null,
  subject: '',
  parent_id: null,
  detail: {},
  created_at: '2026-10-09T10:00:00Z',
  updated_at: '2026-10-09T10:00:00Z',
  finished_at: null,
})

describe('ActivityTable', () => {
  it('shows a thumbnail for a row whose renderer has one, and the kind’s icon otherwise', () => {
    const job = 'b'.repeat(32)
    const render = { ...item(`render:${job}`, 'render'), subject: 'name-keychain' }
    renderPage(<ActivityTable items={[render, item('agent:a1', 'agent.plugin_package_install')]} facets={undefined} />)
    const img = screen.getByTestId(`activity-row-render:${job}`).querySelector('img')
    expect(img).toHaveAttribute('src', '/api/v1/models/name-keychain/thumbnail')
    expect(img?.getAttribute('src')).not.toContain('/views/')
    const agent = screen.getByTestId('activity-row-agent:a1')
    expect(agent.querySelector('img')).toBeNull()
    expect(within(agent).getByTestId('kind-icon')).toBeInTheDocument()
  })

  it('shows the kind’s icon where the thumbnail fails to load', () => {
    const job = 'b'.repeat(32)
    renderPage(<ActivityTable items={[{ ...item(`render:${job}`, 'render'), subject: 'name-keychain' }]} facets={undefined} />)
    const row = screen.getByTestId(`activity-row-render:${job}`)
    fireEvent.error(row.querySelector('img')!)
    expect(row.querySelector('img')).toBeNull()
    expect(within(row).getByTestId('kind-icon')).toBeInTheDocument()
  })
})
