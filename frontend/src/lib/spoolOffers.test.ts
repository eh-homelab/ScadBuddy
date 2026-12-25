import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { BoxOffer, SlotOffer } from '../api/spoolOffers'
import type { Spool } from '../api/filament'
import type { UnknownSpoolTray } from '../api/unknownTrays'
import { seedHomeReturn } from '../mocks/features/filament'
import { seedBoxOffer, seedSlotOffer } from '../mocks/features/filament/spoolOffers'
import { seedUnknownTray } from '../mocks/features/filament/unknownTrays'
import { resetMockState } from '../mocks/handlers'
import { needsYouItems, needsYouNotices, sourceOf } from './needsYou'
import { useSpoolOffers } from './spoolOffers'

const base = { came_from: { printer_name: '3DP', slot: 'AMS-C slot 2' }, came_out_at: '2026-12-21T10:32:21Z' }
const box: BoxOffer = {
  ...base,
  id: 'o1',
  kind: 'box',
  spool: { id: 's57', code: 'S-57' },
  box: { id: 'b9', name: 'Dry box 9', code: 'L-9', left_by: { id: 's62', code: 'S-62' } },
  tray: null,
}
const slot: SlotOffer = { ...base, id: 'o2', kind: 'slot', spool: { id: 's57', code: 'S-57' }, box: null, tray: { id: 't1', printer_name: '3DP', slot: 'AMS-C slot 4' } }
const tray = { id: 't1', printer_name: '3DP', slot: 'AMS-C slot 4', first_seen_at: '2026-12-21T10:33:00Z' } as UnknownSpoolTray
const home = (id: string) => ({ id, number: 57, home_asked_at: '2026-12-21T10:32:21Z' }) as unknown as Spool
const items = (unknown: UnknownSpoolTray[], homes: Spool[], offers: (BoxOffer | SlotOffer)[]) => needsYouItems([], null, [], unknown, homes, [], [], [], [], [], offers)

describe('needsYouItems: the offers after a swap (#11554)', () => {
  it('lists a box offer in place of the spool’s own dry box question, and leaves the others', () => {
    const got = items([], [home('s57'), home('s12')], [box])
    expect(got.map((item) => item.key).sort()).toEqual(['home-return:s12', 'spool-offer:o1'])
    const offered = got.find((item) => item.kind === 'spool-offer')!
    expect(sourceOf(offered)).toBe('spool-offers')
    expect(needsYouNotices([offered])).toEqual([
      { id: 'spool-offer:o1', sessionId: null, reason: 'spool_offer', message: 'Does S-57 go into Dry box 9?', href: '/activity?review=spool-offer%3Ao1#needs-you' },
    ])
  })

  it('puts a slot offer on its unknown tray, with no item of its own', () => {
    expect(items([tray], [home('s57')], [slot])).toEqual([{ kind: 'unknown_spool', key: 'unknown_spool:t1', since: tray.first_seen_at, tray, offer: slot }])
  })

  it('keeps the dry box question while the offer’s tray is not listed', () => {
    expect(items([], [home('s57')], [slot]).map((item) => item.key)).toEqual(['home-return:s57'])
  })
})

describe('useSpoolOffers', () => {
  beforeEach(() => resetMockState())

  it('reads the list, and again on each needs_you.changed of spool_offers', async () => {
    seedHomeReturn({ empty: true })
    const { result } = renderHook(() => useSpoolOffers())
    await waitFor(() => expect(result.current.offers).toEqual([]))
    act(() => void seedBoxOffer(11, 7))
    await waitFor(() => expect(result.current.offers?.map((one) => one.kind)).toEqual(['box']))
    act(() => void seedSlotOffer(11, seedUnknownTray()))
    await waitFor(() => expect(result.current.offers).toHaveLength(2))
  })
})
