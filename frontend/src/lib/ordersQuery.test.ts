import { describe, expect, it } from 'vitest'
import { DEFAULT_ORDERS_QUERY, isOrdersFiltered, isReportFiltered, ordersApiParams, parseOrdersQuery, toOrdersParams } from './ordersQuery'

describe('ordersQuery (#4249)', () => {
  it('round-trips through the URL, defaults left out', () => {
    const q = parseOrdersQuery(new URLSearchParams('status=quoted&customer=c1&from=2026-10-01'))
    expect(q).toEqual({ ...DEFAULT_ORDERS_QUERY, status: 'quoted', customer: 'c1', from: '2026-10-01' })
    expect(toOrdersParams(q).toString()).toBe('status=quoted&customer=c1&from=2026-10-01')
    expect(isOrdersFiltered(q)).toBe(true)
    expect(isOrdersFiltered(parseOrdersQuery(new URLSearchParams('')))).toBe(false)
  })
  it('maps to the API names and trims q', () => {
    const q = parseOrdersQuery(new URLSearchParams('customer=c1&q=%20ada%20'))
    expect(ordersApiParams(q).toString()).toBe('customer_id=c1&q=ada')
    expect(toOrdersParams(q).get('q')).toBe('ada')
  })
  it('asks for loss and thin margins for "Loss or thin" (#5327)', () => {
    const q = parseOrdersQuery(new URLSearchParams('margin=loss_thin'))
    expect(isOrdersFiltered(q)).toBe(true)
    expect(ordersApiParams(q).toString()).toBe('margin_state=loss&margin_state=thin')
    expect(ordersApiParams({ ...q, margin: 'nope' }).toString()).toBe('')
  })
  it('passes a profit report row\'s filters as they are (#5329)', () => {
    const q = parseOrdersQuery(new URLSearchParams('product=model%3Ademo&accepted_from=2026-10-01T00%3A00%3A00Z&accepted_to=2026-11-01T00%3A00%3A00Z&currency=USD'))
    expect(isReportFiltered(q)).toBe(true)
    expect(isReportFiltered(DEFAULT_ORDERS_QUERY)).toBe(false)
    const api = ordersApiParams(q)
    expect([api.get('product'), api.get('accepted_from'), api.get('accepted_to'), api.get('currency')]).toEqual(['model:demo', '2026-10-01T00:00:00Z', '2026-11-01T00:00:00Z', 'USD'])
  })
  it('keeps source and unsubmitted in the URL (#5282)', () => {
    const q = parseOrdersQuery(new URLSearchParams('?source=storefront&unsubmitted=1'))
    expect(q).toMatchObject({ source: 'storefront', unsubmitted: true })
    expect(toOrdersParams(q).toString()).toBe('source=storefront&unsubmitted=1')
    expect(ordersApiParams(q).toString()).toBe('source=storefront&unsubmitted=true')
    expect(toOrdersParams({ ...DEFAULT_ORDERS_QUERY, source: 'back_office', unsubmitted: false }).toString()).toBe('source=back_office')
    expect(isOrdersFiltered({ ...DEFAULT_ORDERS_QUERY, unsubmitted: true })).toBe(true)
    expect(parseOrdersQuery(new URLSearchParams('unsubmitted=0')).unsubmitted).toBe(false)
  })
  it('keeps the customer models filters in the URL and sends them as true (#6133)', () => {
    const q = parseOrdersQuery(new URLSearchParams('?own_model=1&purchase_pending=1&import_stuck=1'))
    expect(q).toMatchObject({ own_model: true, purchase_pending: true, import_stuck: true })
    expect(toOrdersParams(q).toString()).toBe('own_model=1&purchase_pending=1&import_stuck=1')
    expect(ordersApiParams(q).toString()).toBe('own_model=true&purchase_pending=true&import_stuck=true')
    expect(isOrdersFiltered({ ...DEFAULT_ORDERS_QUERY, import_stuck: true })).toBe(true)
    expect(toOrdersParams(DEFAULT_ORDERS_QUERY).toString()).toBe('')
  })
  it('takes several statuses, owing and old, and sends old to no one (#6334)', () => {
    const q = parseOrdersQuery(new URLSearchParams('status=draft,ready,draft&owing=1&old=1'))
    expect(q).toMatchObject({ status: 'draft,ready,draft', owing: true, old: true })
    expect(toOrdersParams(q).toString()).toBe('status=draft%2Cready%2Cdraft&owing=1&old=1')
    expect(ordersApiParams(q).toString()).toBe('status=draft&status=ready&owing=true')
  })
  it('sends the time range resolved, and an old link\'s UTC bound as it was (#9487)', () => {
    const now = new Date('2026-12-02T12:00:00Z')
    const relative = ordersApiParams({ ...DEFAULT_ORDERS_QUERY, from: 'now-7d', to: 'now' }, now)
    expect(relative.get('from')).toBe(new Date('2026-11-25T12:00:00Z').toISOString())
    expect(relative.get('to')).toBe(now.toISOString())
    const old = ordersApiParams(parseOrdersQuery(new URLSearchParams('from=2026-10-01T00:00:00Z&to=2026-10-31T23:59:59Z')), now)
    expect([old.get('from'), old.get('to')]).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-31T23:59:59.000Z'])
    expect(ordersApiParams({ ...DEFAULT_ORDERS_QUERY, from: 'soon' }, now).has('from')).toBe(false)
  })
})
