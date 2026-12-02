import { describe, expect, it } from 'vitest'
import type { Activity } from '../../../api/types'
import { rendererFor } from '.'

const row = (fields: Partial<Activity>): Activity => ({
  id: 'x',
  kind: 'render',
  status: 'succeeded',
  title: 't',
  principal: null,
  session: null,
  via_tool: null,
  subject: '',
  parent_id: null,
  detail: {},
  created_at: null,
  updated_at: null,
  finished_at: null,
  ...fields,
})

describe('rendererFor', () => {
  it('has a renderer for render and arrange, none for other kinds', () => {
    expect(rendererFor('render')).not.toBeNull()
    expect(rendererFor('arrange')).toBe(rendererFor('render'))
    expect(rendererFor('agent.plugin_package_install')).toBeNull()
    expect(rendererFor('renders')).toBeNull()
  })

  it("gives the model's stored thumbnail by the row's subject, never the job's drawn view", () => {
    const render = rendererFor('render')!
    expect(render.thumbnail?.(row({ id: `render:${'b'.repeat(32)}`, subject: 'box', status: 'running' }))).toBe(
      '/api/v1/models/box/thumbnail',
    )
    expect(render.thumbnail?.(row({ subject: '' }))).toBeNull()
  })
})
