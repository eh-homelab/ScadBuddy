import { beforeEach, describe, expect, it } from 'vitest'
import { api, type ApiError } from '../../../api/client'
import { mockSettings, resetMockState, setMockSettings } from '../../handlers'
import { PAST_PRINTS } from './pastPrints'
import { FILAMENT_PLA, ORDER_DRAFT, OUTPUT_REAGAN, PROBLEMS, state } from './state'

// #4777, order operations spec 2026-11-07 §3.2: the mock answers a past print's item and
// its `archive` quote as `api/orders.py` `_archive_item` and `orders/past_prints.py` do.

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (e: unknown) => e as ApiError)

describe('past prints mock (#4777)', () => {
  beforeEach(() => resetMockState())

  it('lists the archives with the route filters', async () => {
    const all = await api.listFarmArchives({}, { limit: 50 })
    expect(all.map((a) => a.id)).toEqual([9105, 9104, 9107, 9103, 9106, 9102, 9101])
    expect((await api.listFarmArchives({ printer_id: 2 })).map((a) => a.id)).toEqual([9105])
    expect((await api.listFarmArchives({ project_id: 7 })).map((a) => a.id)).toEqual([9104])
    expect((await api.listFarmArchives({}, { limit: 2, offset: 1 })).map((a) => a.id)).toEqual([9104, 9107])
  })

  it('makes an archive the item of what printed it, else of its native copy', async () => {
    const model = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9102, quantity: 1 })
    expect([model.kind, model.output_id, model.origin_archive_ids]).toEqual(['model', OUTPUT_REAGAN, [9101, 9102]])
    const file = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9103, quantity: 1 })
    expect([file.kind, file.library_file?.id, file.origin_archive_ids]).toEqual(['library_file', 120, [9103]])
    const refused = await failure(api.addOrderItem(ORDER_DRAFT, { archive_id: 9104, quantity: 1 }))
    expect(refused?.problem.type).toBe(PROBLEMS + 'archive_copy_not_native')
    setMockSettings({ ...mockSettings(), library_backend: 'native' })
    const copy = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9104, quantity: 1 })
    const again = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9104, quantity: 1 })
    expect([copy.library_file?.library, copy.library_file?.filename]).toEqual(['native', 'benchy.gcode.3mf'])
    expect(again.library_file?.id).toBe(copy.library_file?.id)
    const gone = await failure(api.addOrderItem(ORDER_DRAFT, { archive_id: 1, quantity: 1 }))
    expect(gone?.problem.type).toBe(PROBLEMS + 'archive_gone')
    const mixed = await failure(api.addOrderItem(ORDER_DRAFT, { archive_id: 9104, output_id: OUTPUT_REAGAN, quantity: 1 }))
    expect(mixed?.status).toBe(422)
  })

  it('prices an item from its print, every plate of the run, and refuses a failed print', async () => {
    const item = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9101, quantity: 2 })
    const filaments = Object.fromEntries(item.colours.map((c) => [String(c.slot), FILAMENT_PLA]))
    const quote = await api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filaments })
    expect(quote.source).toBe('archive')
    expect(quote.plates.map((p) => [p.index, p.print_seconds])).toEqual([
      [1, 3300],
      [2, 3300],
    ])
    expect(quote.total_minor).toBe(quote.unit_price_minor * 2)
    // A print that is not the item's is refused before anything is read.
    const stranger = await failure(api.quoteItemFromArchive(ORDER_DRAFT, item.id, { archive_id: 9105, filaments }))
    expect(stranger?.status).toBe(422)
  })

  it('prices one unit when the run made several, and refuses a unit that rounds to no grams (#6500)', async () => {
    const item = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9101, quantity: 1 })
    const filaments = Object.fromEntries(item.colours.map((c) => [String(c.slot), FILAMENT_PLA]))
    // `past_prints.py` `_per_unit`: each plate's grams to the hundredth and its seconds to
    // the whole second, divided by the units the run made.
    const quote = await api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filaments, units: 8 })
    expect(quote.plates.map((p) => [p.print_seconds, (p.filaments as { used_g: string }[]).map((f) => f.used_g)])).toEqual([
      [413, ['1.5']],
      [413, ['0.5']],
    ])
    // Plate 2's 4 g over 1000 units is 0.004 g a unit: it rounds to 0.00 g.
    const light = await failure(api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filaments, units: 1000 }))
    expect([light?.status, light?.problem?.type]).toEqual([422, PROBLEMS + 'archive_plate'])
    const none = await failure(api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filaments, units: 0 }))
    expect(none?.status).toBe(422)
  })

  it('rounds a unit\'s grams half up exactly, as the backend\'s Decimal does (#6508)', async () => {
    const item = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9101, quantity: 1 })
    const filaments = Object.fromEntries(item.colours.map((c) => [String(c.slot), FILAMENT_PLA]))
    // 0.29 g over 2 units is 0.145 g: half up gives 0.15, where a float rounds to 0.14.
    const slot = PAST_PRINTS.find((p) => p.id === 9102)!.slots[0]!
    const before = slot.used_g
    slot.used_g = 0.29
    try {
      const quote = await api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filaments, units: 2 })
      expect((quote.plates[1]!.filaments as { used_g: string }[]).map((f) => f.used_g)).toEqual(['0.15'])
    } finally {
      slot.used_g = before
    }
  })

  it('measures an attempt from an accepted archive quote, as from a slice quote', async () => {
    const item = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9103, quantity: 1 })
    const quote = await api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filament_id: FILAMENT_PLA })
    state.quotes.find((q) => q.id === quote.id)!.accepted = true
    state.fulfilments.push({
      id: 'f-archive',
      order_item_id: item.id,
      attempt: 1,
      quantity: 1,
      outcome: 'succeeded',
      failure_reason: null,
      started_at: null,
      finished_at: null,
      notes: '',
      accepted_at: null,
      created_by: { kind: 'browser' },
      created_at: '2026-11-07T10:00:00Z',
      purpose: 'production',
      archive_ids: [],
    })
    const costs = await api.orderCosts(ORDER_DRAFT)
    const attempt = costs.items.find((i) => i.item_id === item.id)?.attempts[0]
    expect(attempt?.grams).not.toBeNull()
    expect(attempt?.estimated).toContain('grams')
  })

  it('gives a library file item with no slots the slots its print used', async () => {
    const item = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9103, quantity: 1 })
    expect(item.colours).toEqual([])
    await api.quoteItemFromArchive(ORDER_DRAFT, item.id, { filament_id: FILAMENT_PLA })
    const after = state.items.find((i) => i.id === item.id)
    expect(after?.colours).toEqual([{ slot: 0, colour: '#D62828', filament_id: FILAMENT_PLA }])
    expect(after?.status).toBe('quoted')
  })
})
