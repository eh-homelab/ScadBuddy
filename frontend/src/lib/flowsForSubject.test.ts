import { describe, expect, it } from 'vitest'
import { flowsForSubject, type StartableFlow } from './flowsForSubject'

const flow = (id: string, properties: Record<string, unknown>, extra: Partial<StartableFlow> = {}): StartableFlow => ({
  id,
  name: id,
  inputs_schema: { type: 'object', properties },
  ...extra,
})

const weigh = flow('weigh', {
  spool: { type: 'string', title: 'Spool', 'x-sb-widget': 'scan', expects: { kinds: ['spool'] } },
  grams: { type: 'number' },
})
const shelve = flow('shelve', { shelf: { type: 'string', 'x-sb-widget': 'entity', kind: 'location' } })
const dryBox = flow('dry-box', { box: { type: 'string', 'x-sb-widget': 'scan', expects: { codes: ['l03'] } } })
const plain = flow('plain', { slug: { type: 'string' } })
const none = { id: 'none', name: 'none', inputs_schema: null }

const names = (offers: ReturnType<typeof flowsForSubject>) => offers.map((offer) => [offer.flow.id, offer.field.name])

describe('flowsForSubject', () => {
  it('offers a spool to the flows whose scan or entity field takes a spool', () => {
    const entity = flow('entity', { s: { type: 'string', 'x-sb-widget': 'entity', kind: 'spool' } })
    expect(names(flowsForSubject([weigh, shelve, dryBox, plain, none, entity], { kind: 'spool', code: 'S-3' }))).toEqual([
      ['weigh', 'spool'],
      ['entity', 's'],
    ])
  })

  it('offers a place to the flows that take a place, by its kind or its code', () => {
    expect(names(flowsForSubject([weigh, shelve, dryBox], { kind: 'location', code: 'L-3' }))).toEqual([
      ['shelve', 'shelf'],
      ['dry-box', 'box'],
    ])
    expect(names(flowsForSubject([weigh, shelve, dryBox], { kind: 'location', code: 'L-4' }))).toEqual([['shelve', 'shelf']])
  })

  it('offers nothing when no flow takes the thing', () => {
    expect(flowsForSubject([weigh, shelve, dryBox, plain, none], { kind: 'spool_type', code: 'T-4' })).toEqual([])
    expect(flowsForSubject([], { kind: 'spool', code: 'S-3' })).toEqual([])
  })

  it('offers a flow with two fitting fields once, filling the first', () => {
    const move = flow('move', {
      note: { type: 'string' },
      from: { type: 'string', 'x-sb-widget': 'scan', expects: { kinds: ['location'] } },
      to: { type: 'string', 'x-sb-widget': 'entity', kind: 'location' },
    })
    expect(names(flowsForSubject([move], { kind: 'location', code: 'L-2' }))).toEqual([['move', 'from']])
  })

  it('offers any thing to a scan field that expects nothing, and an item to one that expects items', () => {
    const anyCode = flow('any', { code: { type: 'string', 'x-sb-widget': 'scan' } })
    const count = flow('count', { item: { type: 'string', 'x-sb-widget': 'scan', expects: { kinds: ['item', 'item_kind'] } } })
    expect(names(flowsForSubject([anyCode, count], { kind: 'item_kind', code: 'K-3' }))).toEqual([
      ['any', 'code'],
      ['count', 'item'],
    ])
  })

  it('offers an archived thing to no flow', () => {
    expect(flowsForSubject([weigh], { kind: 'spool', code: 'S-3', archived: true })).toEqual([])
  })

  it('leaves out an archived or deleted flow', () => {
    const archived = { ...weigh, id: 'old', archived_at: '2026-12-01T00:00:00Z' }
    const deleted = { ...weigh, id: 'gone', deleted_at: '2026-12-01T00:00:00Z' }
    expect(names(flowsForSubject([archived, deleted, weigh], { kind: 'spool', code: 'S-3' }))).toEqual([['weigh', 'spool']])
  })
})
