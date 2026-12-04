import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { FlowDefinition, FlowSummary } from '../api/types'
import { FLOWS_TOPIC } from './flows'
import { FLOW_READS_AT_ONCE, FLOWS_FRESH_MS, flowsForSubject, readStartableFlows, type StartableFlow } from './flowsForSubject'
import { RealtimeClient, type RealtimeListener, type RealtimeStatus } from './realtime'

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

// #9846 — the read behind every scan's offer.
describe('readStartableFlows', () => {
  /** The `flows` topic's listeners, and the socket's status, with no socket. */
  let listeners: RealtimeListener[]
  let statusListeners: (() => void)[]
  let status: RealtimeStatus
  beforeEach(() => {
    listeners = []
    statusListeners = []
    status = 'live'
    vi.spyOn(RealtimeClient.prototype, 'onStatus').mockImplementation((listener) => {
      statusListeners.push(listener)
      return () => undefined
    })
    vi.spyOn(RealtimeClient.prototype, 'status', 'get').mockImplementation(() => status)
    vi.spyOn(RealtimeClient.prototype, 'subscribe').mockImplementation((topic, listener) => {
      if (topic === FLOWS_TOPIC) listeners.push(listener)
      return () => undefined
    })
  })
  afterEach(() => vi.restoreAllMocks())
  const signal = (...args: Parameters<RealtimeListener>) => listeners.forEach((listener) => listener(...args))
  const setStatus = (next: RealtimeStatus) => {
    status = next
    statusListeners.forEach((listener) => listener())
  }
  const listed = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `f${i}`, name: `f${i}` }) as FlowSummary)
  const read = (id: string) => ({ id, name: id, inputs_schema: null }) as FlowDefinition

  it('reads the flows once for scans close together', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(2))
    const get = vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const [first, second] = await Promise.all([readStartableFlows(), readStartableFlows()])
    const third = await readStartableFlows()
    expect(first.map((flow) => flow.id)).toEqual(['f0', 'f1'])
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(list).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('reads them again once they are no longer fresh', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    await readStartableFlows()
    now.mockReturnValue(1_000 + FLOWS_FRESH_MS)
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('reads them again after a failed list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const list = vi.spyOn(api, 'listFlows').mockRejectedValueOnce(new Error('down')).mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    expect(await readStartableFlows()).toEqual([])
    expect((await readStartableFlows()).map((flow) => flow.id)).toEqual(['f0'])
    expect(list).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  // #9850 — a flow registered, changed or archived shows on the next scan.
  it('reads them again once the flows topic says a flow changed', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValueOnce(listed(2)).mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    expect((await readStartableFlows()).map((flow) => flow.id)).toEqual(['f0', 'f1'])
    signal({ id: 'e1', kind: 'flow.changed', topics: [FLOWS_TOPIC], data: {} })
    expect((await readStartableFlows()).map((flow) => flow.id)).toEqual(['f0'])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('reads them again after a resync, which may follow lost events', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    await readStartableFlows()
    signal('resync')
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  // #9854 — the first subscribe's confirmation misses nothing.
  it('keeps the first read through the first subscribe\'s confirming resync, and drops it on a later one', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    signal('resync', { last: 'e0' } as never)
    const second = readStartableFlows()
    expect(await second).toBe(await first)
    expect(list).toHaveBeenCalledTimes(1)
    signal('resync', { last: 'e0' } as never)
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('drops the read on the confirming resync after an outage', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    await readStartableFlows()
    setStatus('unavailable')
    setStatus('live')
    signal('resync', { last: 'e0' } as never)
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  // #9854 — a read from before an outage is never served after it.
  it('reads again when the socket is live again but no resync has come yet', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    await readStartableFlows()
    setStatus('unavailable')
    setStatus('live')
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('a reader after a change does not get the read that started before it', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    signal({ id: 'e1', kind: 'flow.changed', topics: [FLOWS_TOPIC], data: {} })
    await Promise.all([first, readStartableFlows()])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('keeps the first read through a confirmation with no cursor', async () => {
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    signal('resync', {} as never)
    expect(await readStartableFlows()).toBe(await first)
    expect(list).toHaveBeenCalledTimes(1)
  })

  // #9861 — a cold tab starts `connecting`: the first confirmation may have missed events.
  it('drops the read on the first confirming resync when follow ran before the socket was live', async () => {
    status = 'connecting'
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    await readStartableFlows()
    setStatus('live')
    signal('resync', { last: 'e0' } as never)
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('shares a read in flight across a move between two states that are not live', async () => {
    status = 'connecting'
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    setStatus('unavailable')
    const second = readStartableFlows()
    expect(second).toBe(first)
    await second
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('drops a read in flight when the socket moves to live from a state that is not live', async () => {
    status = 'unavailable'
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    setStatus('connecting')
    setStatus('live')
    const second = readStartableFlows()
    expect(second).not.toBe(first)
    await Promise.all([first, second])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('drops a read in flight when the socket moves straight from connecting to live', async () => {
    status = 'connecting'
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    setStatus('live')
    const second = readStartableFlows()
    expect(second).not.toBe(first)
    await Promise.all([first, second])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('shares one read in flight when the status listeners fire with no change of status', async () => {
    status = 'connecting'
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    const first = readStartableFlows()
    statusListeners.forEach((listener) => listener())
    const second = readStartableFlows()
    expect(second).toBe(first)
    await second
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('keeps no finished read while the socket is not live, but shares one in flight', async () => {
    status = 'unavailable'
    const list = vi.spyOn(api, 'listFlows').mockResolvedValue(listed(1))
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    await Promise.all([readStartableFlows(), readStartableFlows()])
    expect(list).toHaveBeenCalledTimes(1)
    await readStartableFlows()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('reads a flow whose read failed again on the next call, and offers it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(api, 'listFlows').mockResolvedValue(listed(2))
    const get = vi.spyOn(api, 'getFlow').mockImplementation(async (id) => read(id))
    get.mockRejectedValueOnce(new Error('blip'))
    expect((await readStartableFlows()).map((flow) => flow.id)).toEqual(['f1'])
    expect((await readStartableFlows()).map((flow) => flow.id)).toEqual(['f0', 'f1'])
    warn.mockRestore()
  })

  it(`reads at most ${FLOW_READS_AT_ONCE} flows at once, and every one`, async () => {
    vi.spyOn(api, 'listFlows').mockResolvedValue(listed(FLOW_READS_AT_ONCE * 3 + 1))
    let open = 0
    let most = 0
    vi.spyOn(api, 'getFlow').mockImplementation(async (id) => {
      open++
      most = Math.max(most, open)
      await new Promise((resolve) => setTimeout(resolve, 1))
      open--
      return read(id)
    })
    const flows = await readStartableFlows()
    expect(flows).toHaveLength(FLOW_READS_AT_ONCE * 3 + 1)
    expect(flows.map((flow) => flow.id)).toEqual(listed(FLOW_READS_AT_ONCE * 3 + 1).map((flow) => flow.id))
    expect(most).toBe(FLOW_READS_AT_ONCE)
  })
})
