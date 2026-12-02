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

  it("gives a finished render's view image as its thumbnail, from the row's id when source_id is not shown", () => {
    const render = rendererFor('render')!
    const job = 'b'.repeat(32)
    expect(render.thumbnail?.(row({ id: `render:${job}` }))).toBe(`/api/v1/jobs/${job}/views/iso.png?size=64`)
    expect(render.thumbnail?.(row({ id: 'render:other', source_id: job }))).toBe(`/api/v1/jobs/${job}/views/iso.png?size=64`)
    expect(render.thumbnail?.(row({ id: `render:${job}`, status: 'running' }))).toBeNull()
  })
})
