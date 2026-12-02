import { screen } from '@testing-library/react'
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
  it('shows a thumbnail for a row whose renderer has one, and an empty cell otherwise', () => {
    const job = 'b'.repeat(32)
    renderPage(<ActivityTable items={[item(`render:${job}`, 'render'), item('agent:a1', 'agent.plugin_package_install')]} facets={undefined} />)
    expect(screen.getByTestId(`activity-row-render:${job}`).querySelector('img')).toHaveAttribute(
      'src',
      `/api/v1/jobs/${job}/views/iso.png?size=64`,
    )
    expect(screen.getByTestId('activity-row-agent:a1').querySelector('img')).toBeNull()
  })
})
