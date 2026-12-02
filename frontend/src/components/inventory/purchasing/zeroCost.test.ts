import { renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import type { InvoiceLine } from '../../../api/purchasing'
import type { ItemNewestPrice, Offer } from '../../../pages/inventory/api'
import { server } from '../../../mocks/server'
import { perKgShown, useNewestItemPrices, useOfferPerKg, zeroCostBody, zeroCostHints, zeroLines, type ZeroCostText, type ZeroLine } from './zeroCost'

const TYPE = '00000000-0000-4000-8000-0000000000a1'
const OFFER = '00000000-0000-4000-8000-0000000000b1'

const line = (position: number, total: string, more: Partial<InvoiceLine> = {}) =>
  ({ position, description: `Line ${position}`, line_total: total, item_id: TYPE, proposed_item: null, offer_id: OFFER, pack_size: '1', ...more }) as InvoiceLine

const offer = (price: string | null, packSize = '1') => ({ id: OFFER, item_id: TYPE, pack_size: packSize, latest_price: price === null ? null : { price } }) as unknown as Offer

const newest = (price: string, offerId = OFFER) => ({ [TYPE]: { item_id: TYPE, offer_id: offerId, price, currency: 'USD' } as ItemNewestPrice })

const free = (more: Partial<ZeroLine> = {}): ZeroLine => ({ position: 2, description: 'Gift', filament: true, typeId: null, labelG: 1000, packSize: '1', offerPrice: null, ...more })

describe('zeroLines (#9301)', () => {
  it("rounds the offer's newest price to the currency's minor unit", () => {
    const [found] = zeroLines([line(1, '0')], [], [offer('13.3333')], null, 2)
    expect(found!.offerPrice).toBe('13.33')
  })

  it('carries the pack size of the offer, else the line', () => {
    expect(zeroLines([line(1, '0')], [], [offer('10', '4')], null, 2)[0]!.packSize).toBe('4')
    expect(zeroLines([line(1, '0', { offer_id: null, pack_size: '3' })], [], [], null, 2)[0]!.packSize).toBe('3')
  })

  it("prefills a line with no offer from Go's newest price of its item, at that offer's pack", () => {
    const other = '00000000-0000-4000-8000-0000000000b2'
    // The first offer with a price is not the one Go chose.
    const offers = [offer('99'), { ...offer('7', '3'), id: other }] as Offer[]
    const [found] = zeroLines([line(1, '0', { offer_id: null, pack_size: '1' })], [], offers, null, 2, newest('7.125', other))
    expect(found).toMatchObject({ offerPrice: '7.13', packSize: '3' })
    // No newest price from Go: no prefill.
    expect(zeroLines([line(1, '0', { offer_id: null })], [], offers, null, 2, {})[0]!.offerPrice).toBeNull()
  })

  it("does not prefill from Go's newest price of an offer the invoice's supplier does not have", () => {
    // Go chose another supplier's offer: its pack price would be paired with the line's pack.
    const elsewhere = '00000000-0000-4000-8000-0000000000b3'
    const [found] = zeroLines([line(1, '0', { offer_id: null, pack_size: '2' })], [], [offer('99')], null, 2, newest('7.125', elsewhere))
    expect(found).toMatchObject({ offerPrice: null, packSize: '2' })
  })

  it('keeps a line a refused confirm named only while its saved total is still 0', () => {
    const asked = { positions: [1, 2], typeCost: [1, 2] }
    const lines = [line(1, '5.0000'), line(2, '0', { item_id: null })]
    expect(zeroLines(lines, [], [], asked, 2).map((one) => one.position)).toEqual([2])
  })
})

describe('the values of a $0 line (#9301)', () => {
  it("prefills the price per kg with Go's answer for the worth, the pack and the label weight", () => {
    // Go's answer, which the worth over the pack's grams (25) would not give: the field shows Go's.
    const answers = { '100|4|1000': { perKg: '24.9999' } }
    expect(perKgShown(free({ packSize: '4', labelG: 1000 }), { offer: '100' }, undefined, answers)).toBe('24.9999')
    expect(perKgShown(free({ packSize: '2', labelG: 500 }), { offer: '15' }, undefined, answers)).toBe('')
    expect(perKgShown(free({ packSize: '4', labelG: 1000 }), { offer: '100' }, { cost: '15.91', labelG: 1000 }, answers)).toBe('15.91')
  })

  it('sends a 4-place offer price as its prefill, rounded to the currency', () => {
    const [found] = zeroLines([line(2, '0')], [], [offer('13.3333')], null, 2)
    expect(zeroCostHints([found!], {}, {}, 2)).toEqual({})
    expect(zeroCostBody([found!], {}, {}, 2)).toEqual([{ position: 2, offer_value_minor: 1333 }])
  })

  it('says why each field cannot be sent yet', () => {
    const lines = [free({ position: 2 }), free({ position: 3, filament: false })]
    expect(zeroCostHints(lines, { 2: { offer: '1.234', perKg: '' }, 3: { offer: '0' } }, {}, 2)).toEqual({
      2: { offer: 'A worth above 0, with at most 2 decimals.', perKg: 'A price above 0, with at most 4 decimals.' },
      3: { offer: 'A worth above 0, with at most 2 decimals.' },
    })
    expect(zeroCostBody(lines, { 2: { offer: '1.234' } }, {}, 2)).toBeNull()
    // Until Go answers the price per kg of the worth, that field is empty and being worked out.
    expect(zeroCostHints([free()], { 2: { offer: '1.5' } }, {}, 0)).toEqual({ 2: { offer: 'A worth above 0, in whole units.', perKg: 'Working out…', perKgPending: true } })
    expect(zeroCostHints([free()], { 2: { offer: '1.5' } }, {}, 0, { '1.5|1|1000': { perKg: '1.5000' } })).toEqual({ 2: { offer: 'A worth above 0, in whole units.' } })
    expect(zeroCostHints([free()], { 2: { offer: '1.5' } }, {}, 0, { '1.5|1|1000': { failed: true } })).toEqual({
      2: { offer: 'A worth above 0, in whole units.', perKg: 'The cost per kg could not be worked out; type it.' },
    })
  })
})

describe("asking Go for a $0 line's prices (#9301)", () => {
  it('asks Go for the newest price of each item whose line names no offer, in the currency', async () => {
    const asked: string[] = []
    server.use(
      http.get('/api/v1/inventory/newest-prices', ({ request }) => {
        asked.push(new URL(request.url).search)
        return HttpResponse.json({ prices: [{ id: 'p1', item_id: TYPE, offer_id: OFFER, price: '4.5', currency: 'EUR', on_date: '2026-11-01', price_per_unit: '4.5000', price_per_kg: null, source: 'manual' }] })
      }),
    )
    const lines = [line(1, '0', { offer_id: null }), line(2, '0')]
    const { result } = renderHook(() => useNewestItemPrices(lines, 'EUR'))
    await waitFor(() => expect(result.current[TYPE]?.price).toBe('4.5'))
    expect(asked).toEqual([`?item_id=${TYPE}&currency=EUR`])
  })

  it('waits for the typing to stop before it asks, and asks only the last value', async () => {
    const asked: string[] = []
    server.use(
      http.get('/api/v1/filament/cost-per-kg', ({ request }) => {
        const price = new URL(request.url).searchParams.get('price')!
        asked.push(price)
        return HttpResponse.json({ price_per_kg: `${price}.0000` })
      }),
    )
    const lines = [free()]
    const { result, rerender } = renderHook(({ texts }: { texts: Record<number, ZeroCostText> }) => useOfferPerKg(lines, texts, {}), { initialProps: { texts: { 2: { offer: '1' } } } })
    rerender({ texts: { 2: { offer: '12' } } })
    rerender({ texts: { 2: { offer: '120' } } })
    await waitFor(() => expect(result.current['120|1|1000']).toEqual({ perKg: '120.0000' }))
    expect(asked).toEqual(['120'])
  })

  it('marks an ask that failed', async () => {
    server.use(http.get('/api/v1/filament/cost-per-kg', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    const lines = [free()]
    const { result } = renderHook(() => useOfferPerKg(lines, { 2: { offer: '9' } }, {}))
    await waitFor(() => expect(result.current['9|1|1000']).toEqual({ failed: true }))
  })

  it('forgets a failed answer once it asks again, until Go answers', async () => {
    server.use(http.get('/api/v1/filament/cost-per-kg', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    const { result, rerender } = renderHook(({ lines }: { lines: ZeroLine[] }) => useOfferPerKg(lines, { 2: { offer: '9' }, 3: { offer: '9' } }, {}), { initialProps: { lines: [free()] } })
    await waitFor(() => expect(result.current['9|1|1000']).toEqual({ failed: true }))
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let sent = false
    server.use(
      http.get('/api/v1/filament/cost-per-kg', async () => {
        sent = true
        await held
        return HttpResponse.json({ price_per_kg: '9.0000' })
      }),
    )
    // Another line's ask changes the asks: the failed one is asked again.
    rerender({ lines: [free(), free({ position: 3, packSize: '2' })] })
    await waitFor(() => expect(sent).toBe(true))
    expect(result.current['9|1|1000']).toBeUndefined()
    release()
    await waitFor(() => expect(result.current['9|1|1000']).toEqual({ perKg: '9.0000' }))
  })

  it("keeps another line's answer and asks only the line whose value changed", async () => {
    const asked: string[] = []
    server.use(
      http.get('/api/v1/filament/cost-per-kg', ({ request }) => {
        const price = new URL(request.url).searchParams.get('price')!
        asked.push(price)
        return HttpResponse.json({ price_per_kg: `${price}.0000` })
      }),
    )
    const lines = [free(), free({ position: 3 })]
    const { result, rerender } = renderHook(({ b }: { b: string }) => useOfferPerKg(lines, { 2: { offer: '5' }, 3: { offer: b } }, {}), { initialProps: { b: '7' } })
    await waitFor(() => expect(result.current['7|1|1000']).toEqual({ perKg: '7.0000' }))
    expect(result.current['5|1|1000']).toEqual({ perKg: '5.0000' })
    asked.length = 0
    const seen: boolean[] = []
    rerender({ b: '8' })
    await waitFor(() => {
      seen.push('5|1|1000' in result.current)
      expect(result.current['8|1|1000']).toEqual({ perKg: '8.0000' })
    })
    expect(asked).toEqual(['8'])
    expect(seen.every(Boolean)).toBe(true)
  })
})
