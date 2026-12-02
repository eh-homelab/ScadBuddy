import { describe, expect, it } from 'vitest'
import { cents, groupCost, newestFirst, normalized, perKg, perUnit, round4, spoolCost, typesCost, costOfUse } from './costing'

describe("the mocks' copy of Go costing", () => {
  it('rounds once to 4 places, half to even, keeping the sign', () => {
    expect(round4('10.70005')).toBe('10.7000')
    expect(round4('10.70015')).toBe('10.7002')
    expect(round4('10.70016')).toBe('10.7002')
    expect(round4('1.23455')).toBe('1.2346')
    expect(round4('-1.23445')).toBe('-1.2344')
    expect(round4('-0.00005')).toBe('0.0000')
    expect(round4('21.4')).toBe('21.4000')
  })

  it("writes a cost as Python's import does: no trailing zeros", () => {
    expect(normalized('15.9100')).toBe('15.91')
    expect(normalized('14.0000')).toBe('14')
    expect(normalized('100.0000')).toBe('100')
    expect(normalized('0.0000')).toBe('0')
    expect(normalized('18.5')).toBe('18.5')
  })

  it('prices per unit and per kg as Go does', () => {
    expect(perUnit('21.4001', '2')).toBe('10.7000')
    expect(perUnit('21.4003', '2')).toBe('10.7002')
    expect(perUnit('2', '3')).toBe('0.6667')
    expect(perKg('21.4001', '2', 1000)).toBe('10.7000')
    expect(perKg('0.75', '1', 750)).toBe('1.0000')
    expect(costOfUse('19.99', 250.5)).toBe('5.0075')
    expect(cents('5.0075')).toBe('5.01')
    expect(cents('5.0050')).toBe('5.00')
  })

  it('prices a $0 spool from its type, then from the default', () => {
    expect(spoolCost('0', '19.99', '25')).toEqual({ cost: '19.99', source: 'type' })
    expect(spoolCost(null, '0', '25')).toEqual({ cost: '25', source: 'default' })
    expect(spoolCost('18', '19.99', '25')).toEqual({ cost: '18', source: 'spool' })
    expect(spoolCost('0', null, null)).toBeNull()
  })

  it('averages by grams left, the plain mean when every weight is 0, or takes the newest', () => {
    const spools = [
      { number: 1, cost: '20', grams: 750 },
      { number: 2, cost: '30', grams: 250 },
    ]
    expect(groupCost(spools, 'average')).toBe('22.5000')
    expect(groupCost(spools.map((spool) => ({ ...spool, grams: 0 })), 'average')).toBe('25.0000')
    expect(groupCost(spools, 'newest')).toBe('30.0000')
    expect(groupCost([], 'average')).toBeNull()
    expect(typesCost([{ number: 1, cost: '20' }, { number: 2, cost: '0' }], 'average', '25')).toBe('20.0000')
    expect(typesCost([{ number: 1, cost: null }], 'average', '25')).toBe('25.0000')
  })

  it('orders price points by date, then when written, then id descending', () => {
    const points = [
      { id: 'a', on_date: '2026-11-02', created_at: '2026-11-02T00:00:00Z' },
      { id: 'c', on_date: '2026-11-02', created_at: '2026-11-03T00:00:00Z' },
      { id: 'b', on_date: '2026-11-02', created_at: '2026-11-03T00:00:00Z' },
      { id: 'z', on_date: '2026-11-01', created_at: '2026-11-09T00:00:00Z' },
    ]
    expect([...points].sort(newestFirst).map((point) => point.id)).toEqual(['c', 'b', 'a', 'z'])
  })
})
