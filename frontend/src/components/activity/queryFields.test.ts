import { describe, expect, it } from 'vitest'
import type { ActivityFacets } from '../../api/types'
import { activityFields } from './queryFields'

const facets: ActivityFacets = {
  kinds: [
    {
      key: 'print',
      label: 'Print',
      facets: [
        { name: 'printer', label: 'Printer', type: 'keyword', filterable: true, options: [{ value: '1', label: 'H2C' }] },
        { name: 'slug', label: 'Template', type: 'keyword', filterable: true, options: null },
        { name: 'grams', label: 'Grams', type: 'number', filterable: false },
      ],
    },
    { key: 'render', label: 'Render', facets: [] },
  ],
  statuses: ['succeeded', 'failed'],
  principals: [
    { value: 'browser', count: 3 },
    { value: 'system', count: 1 },
  ],
  tools: [{ value: 'mcp', label: 'MCP', count: 2 }],
  subjects: [{ value: 'project:7', count: 4 }],
  subject_name_chars: 40,
}

function field(fields: ReturnType<typeof activityFields>, key: string) {
  const found = fields.find((f) => f.key === key)
  if (!found) throw new Error(`no field ${key}`)
  return found
}

describe('activityFields', () => {
  it('declares the fixed keys with their labels', () => {
    expect(activityFields(facets, []).map((f) => [f.key, f.label])).toEqual([
      ['kind', 'Kind'],
      ['status', 'Status'],
      ['by', 'Started by'],
      ['tool', 'Tool'],
      ['subject', 'Subject'],
    ])
  })

  it('serves each key its values from the facets, with labels and counts', async () => {
    const fields = activityFields(facets, [])
    expect(await field(fields, 'kind').values('')).toEqual([
      { value: 'print', label: 'Print' },
      { value: 'render', label: 'Render' },
    ])
    expect(await field(fields, 'status').values('')).toEqual([
      { value: 'succeeded', label: 'Succeeded' },
      { value: 'failed', label: 'Failed' },
    ])
    expect(await field(fields, 'by').values('')).toEqual([
      { value: 'browser', label: 'You', detail: '3' },
      { value: 'system', label: 'System', detail: '1' },
    ])
    expect(await field(fields, 'tool').values('')).toEqual([{ value: 'mcp', label: 'MCP', detail: '2' }])
    expect(await field(fields, 'subject').values('')).toEqual([{ value: 'project:7', label: 'Project 7', detail: '4' }])
  })

  it('serves no values before the facets load', async () => {
    expect(await field(activityFields(undefined, []), 'status').values('')).toEqual([])
  })

  it("adds one selected kind's filterable facets", async () => {
    const fields = activityFields(facets, ['print'])
    expect(fields.map((f) => f.key)).toEqual(['kind', 'status', 'by', 'tool', 'subject', 'printer', 'slug'])
    expect(field(fields, 'slug').label).toBe('Template')
    expect(await field(fields, 'printer').values('')).toEqual([{ value: '1', label: 'H2C' }])
    expect(await field(fields, 'slug').values('')).toEqual([])
  })

  it('adds no facets with two kinds selected', () => {
    expect(activityFields(facets, ['print', 'render']).map((f) => f.key)).toEqual(['kind', 'status', 'by', 'tool', 'subject'])
  })
})
