import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { AwaitedTray, Spool } from '../api/filament'
import type { TaskQuestion } from '../api/types'
import type { UnknownSpoolTray } from '../api/unknownTrays'
import { needsYouItems, needsYouNotices, sourceOf, useNeedsYouToasts, type NeedsYouItem, type NeedsYouSource } from './needsYou'
import { dismissToast, getToasts } from './toast'

const tray = (first_seen_at: string): UnknownSpoolTray => ({
  id: 't1',
  printer_id: 'p1',
  printer_name: 'H2C',
  ams_id: 0,
  tray_id: 1,
  slot: 'AMS-A slot 2',
  place_id: null,
  place_name: null,
  place_code: null,
  material: 'PLA',
  colour_rgba: null,
  remain_pct: null,
  first_seen_at,
  seen_at: first_seen_at,
  candidates: [],
})

const waiting = (id: string, number: number, home_asked_at: string) =>
  ({ id, number, home_location_id: 'box-1', home_asked_at, location_id: null }) as unknown as Spool

describe('needsYouItems: the home return (#7167)', () => {
  it('lists a spool asked about its dry box by home_asked_at, among the others', () => {
    const early = waiting('s12', 12, '2026-11-26T08:00:00Z')
    const late = waiting('s13', 13, '2026-11-26T10:00:00Z')
    const items = needsYouItems([], null, [], [tray('2026-11-26T09:00:00Z')], [late, early])
    expect(items.map((item) => item.key)).toEqual(['home-return:s12', 'unknown_spool:t1', 'home-return:s13'])
    expect(items[0]).toEqual({ kind: 'home-return', key: 'home-return:s12', since: '2026-11-26T08:00:00Z', spool: early })
    expect(sourceOf(items[0]!)).toBe('homes')
  })

  it('raises one notice per spool, opening Needs you', () => {
    const items = needsYouItems([], null, [], [], [waiting('s12', 12, '2026-11-26T08:00:00Z')])
    expect(needsYouNotices(items)).toEqual([
      { id: 'home-return:s12', sessionId: null, reason: 'home_return', message: 'S-12 came out of its tray. Which spool goes into its dry box?', href: '/activity#needs-you' },
    ])
  })
})

describe('needsYouItems: a spool a print waits for (#8683)', () => {
  it('lists it after the dated items, from its own source, with one notice', () => {
    const awaited = { id: 's7', number: 7 } as unknown as Spool
    const items = needsYouItems([], null, [], [tray('2026-11-26T09:00:00Z')], [], [awaited])
    expect(items.map((item) => item.key)).toEqual(['unknown_spool:t1', 'spool-wait:s7'])
    expect(sourceOf(items[1]!)).toBe('awaited')
    expect(needsYouNotices([items[1]!])).toEqual([
      { id: 'spool-wait:s7', sessionId: null, reason: 'spool_wait', message: 'A print waits for S-7 to be loaded', href: '/activity#needs-you' },
    ])
  })

  it('orders it by when the run first waited for it (awaited_since)', () => {
    const awaited = { id: 's8', number: 8, awaited_since: '2026-11-26T08:00:00Z' } as unknown as Spool
    const items = needsYouItems([], null, [], [tray('2026-11-26T09:00:00Z')], [], [awaited])
    expect(items.map((item) => item.key)).toEqual(['spool-wait:s8', 'unknown_spool:t1'])
    expect(items[0]!.since).toBe('2026-11-26T08:00:00Z')
  })
})

describe('needsYouItems: a tray colour a print waits for (#8841)', () => {
  const red: AwaitedTray = {
    run_id: 'r1',
    printer_id: 'p1',
    printer_name: 'H2C',
    slot_id: 2,
    label: 'PLA red',
    side: 'L',
    since: '2026-11-26T08:00:00Z',
  }

  it('lists each slot by its since, from the awaited-trays source, naming the material, colour and side', () => {
    const blue: AwaitedTray = { ...red, slot_id: 1, label: 'PETG blue', side: null, since: '2026-11-26T10:00:00Z' }
    const items = needsYouItems([], null, [], [tray('2026-11-26T09:00:00Z')], [], [], [blue, red])
    expect(items.map((item) => item.key)).toEqual(['spool-wait:r1:2', 'unknown_spool:t1', 'spool-wait:r1:1'])
    expect(items[0]).toEqual({ kind: 'spool-wait', key: 'spool-wait:r1:2', since: '2026-11-26T08:00:00Z', tray: red })
    expect(sourceOf(items[0]!)).toBe('awaited-trays')
    expect(needsYouNotices([items[0]!, items[2]!])).toEqual([
      { id: 'spool-wait:r1:2', sessionId: null, reason: 'spool_wait', message: 'A print waits for PLA red in the left AMS of H2C', href: '/activity#needs-you' },
      { id: 'spool-wait:r1:1', sessionId: null, reason: 'spool_wait', message: 'A print waits for PETG blue in H2C', href: '/activity#needs-you' },
    ])
  })

  it('lists a wait with no since after the dated items', () => {
    const items = needsYouItems([], null, [], [tray('2026-11-26T09:00:00Z')], [], [], [{ ...red, since: null }])
    expect(items.map((item) => item.key)).toEqual(['unknown_spool:t1', 'spool-wait:r1:2'])
    expect(items[1]!.since).toBeUndefined()
  })
})

describe('needsYouItems: a flow task that notifies (#9889)', () => {
  const task = (id: string, fields: Partial<TaskQuestion> = {}): TaskQuestion => ({
    id,
    run_id: 'run-1',
    source: 'flow',
    notify: true,
    title: 'Clear the plate of H2C',
    schema: { type: 'object', properties: {} },
    context: [],
    state: 'open',
    created_at: '2026-11-26T08:00:00Z',
    updated_at: '2026-11-26T08:00:00Z',
    ...fields,
  })

  it('lists an open notify task and drops it once ended', () => {
    const open = task('t1')
    const items = needsYouItems([], null, [], [tray('2026-11-26T09:00:00Z')], [], [], [], [open])
    expect(items.map((item) => item.key)).toEqual(['task:t1', 'unknown_spool:t1'])
    expect(items[0]).toEqual({ kind: 'task', key: 'task:t1', since: '2026-11-26T08:00:00Z', task: open })
    expect(sourceOf(items[0]!)).toBe('tasks')
    expect(needsYouNotices([items[0]!])).toEqual([
      { id: 'task:t1', sessionId: null, reason: 'task', message: 'Clear the plate of H2C', href: '/workflows/runs/run-1' },
    ])
    expect(needsYouItems([], null, [], [], [], [], [], [{ ...open, state: 'ended', ended_reason: 'block_ended' }])).toEqual([])
  })

  it('toasts a task that starts to wait once the tasks have answered, and drops the toast when it ends', () => {
    for (const one of getToasts()) dismissToast(one.id)
    const known = new Set<NeedsYouSource>(['tasks'])
    const { rerender } = renderHook(({ items }) => useNeedsYouToasts(items, known), {
      initialProps: { items: [] as readonly NeedsYouItem[] },
    })
    rerender({ items: needsYouItems([], null, [], [], [], [], [], [task('t1')]) })
    expect(getToasts()).toHaveLength(1)
    expect(getToasts()[0]).toMatchObject({
      title: 'A flow asks you',
      detail: 'Clear the plate of H2C',
      actions: [{ label: 'Review', href: '/activity#needs-you' }],
    })
    rerender({ items: needsYouItems([], null, [], [], [], [], [], [task('t1', { state: 'ended', ended_reason: 'block_ended' })]) })
    expect(getToasts()).toHaveLength(0)
  })

  it('a task without notify is not listed', () => {
    expect(needsYouItems([], null, [], [], [], [], [], [task('t2', { notify: false })])).toEqual([])
  })
})

// #8527 — a request a flow run's call parked names the flow, not the assistant.
describe('useNeedsYouToasts: a flow run\'s request (#8527)', () => {
  const entry = (id: string, kind: 'question' | 'approval', run?: { id: string; name: string }) => ({
    id,
    kind,
    sessionId: null,
    tool: 'prompt',
    text: 'Which shelf?',
    since: '2026-11-28T08:00:00Z',
    ...(run ? { run } : {}),
  })

  it('titles a flow\'s question and approval by the flow, and the assistant\'s by the assistant', () => {
    for (const one of getToasts()) dismissToast(one.id)
    const known = new Set<NeedsYouSource>(['agent'])
    const { rerender } = renderHook(({ items }) => useNeedsYouToasts(items, known), {
      initialProps: { items: [] as readonly NeedsYouItem[] },
    })
    const run = { id: 'run-1', name: 'station-demo' }
    rerender({ items: needsYouItems([entry('q1', 'question', run), entry('a1', 'approval', run), entry('q2', 'question')], null, []) })
    expect(getToasts().map((one) => [one.title, one.detail])).toEqual([
      ['Flow station-demo has a question', 'Flow run station-demo'],
      ['Flow station-demo needs your approval', 'Flow run station-demo'],
      ['The assistant has a question', 'prompt'],
    ])
    for (const one of getToasts()) dismissToast(one.id)
  })
})
