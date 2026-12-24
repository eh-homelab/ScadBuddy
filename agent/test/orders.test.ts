import { readFileSync } from 'node:fs'
import { MockActivityEnvironment } from '@temporalio/testing'
import { http, HttpResponse } from 'msw'
import { z } from 'zod'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { NOT_A_TOOL } from '../src/tools/coverage.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { composeNotice } from '../src/tools/orders.js'
import type { Tool, ToolContext } from '../src/tools/registry.js'
import { effectiveTool, ToolError } from '../src/tools/registry.js'
import { toolActivities, toolCallActivities } from '../src/temporal/toolActivities.js'
import { toolCallActivity } from '../src/temporal/toolCall.js'
import { TOOL_TIER_ACTIVITY } from '../src/temporal/toolTier.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'
import { memoryWorkspace } from './helpers/workspace.js'

// Orders phase 1 (#4249, spec 2026-10-18 §7.3, plan Ruling 14): one tool per route group,
// tiered as the spec reads: a record the shop keeps is `write`, a step that commits the shop
// to the customer (accepting, a price, a made quantity, a shipment, closing, cancelling) is
// `outward`. No body ever names an author or a status.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const ORDER = '0e5a3c1e-1111-4222-8333-944455556666'
const ITEM = '7b1c2d3e-4f50-4617-8829-aabbccddeeff'
const CUSTOMER = 'c0ffee00-1111-4222-8333-944455556666'

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal: new AbortController().signal,
    pollIntervalMs: 1,
  }
}

describe('order tools (#4249)', () => {
  it('tiers each as plan Ruling 14 does', () => {
    const names = [
      'customer_list',
      'customer_get',
      'customer_upsert',
      'order_list',
      'orders_profit_report',
      'order_get',
      'order_create',
      'order_update',
      'order_item_add',
      'order_item_add_after_acceptance',
      'order_charges_update_after_acceptance',
      'order_item_revision_add_after_acceptance',
      'order_item_update',
      'order_item_quote',
      'order_item_accept_quote',
      'order_accept',
      'order_item_print',
      'order_item_fulfil',
      'order_item_unfulfil',
      'order_item_duplicate',
      'order_fulfil',
      'order_ship',
      'order_close',
      'order_cancel',
      'order_reopen',
      'order_request_payment',
      'order_payment_requests',
      'order_deposit_set',
      'order_deposit_waive',
      'order_balance_waive',
      'order_shipping_option_set',
      'order_customer_link_get',
      'order_mail_list',
      'order_customer_link_send',
      'order_customer_link_revoke',
      'order_notify_customer',
      'order_notify_customer_send',
      'order_messages_list',
    ]
    expect(Object.fromEntries(names.map((n) => [n, tool(n).risk]))).toEqual({
      customer_list: 'read',
      customer_get: 'read',
      customer_upsert: 'write',
      order_list: 'read',
      orders_profit_report: 'read',
      order_get: 'read',
      order_create: 'write',
      order_update: 'write',
      order_item_add: 'write',
      order_item_add_after_acceptance: 'outward',
      order_charges_update_after_acceptance: 'outward',
      order_item_revision_add_after_acceptance: 'outward',
      order_item_update: 'write',
      order_item_quote: 'write',
      order_item_accept_quote: 'outward',
      order_accept: 'outward',
      order_item_print: 'outward',
      order_item_fulfil: 'outward',
      order_item_unfulfil: 'outward',
      order_item_duplicate: 'outward',
      order_fulfil: 'outward',
      order_ship: 'outward',
      order_close: 'outward',
      order_cancel: 'outward',
      order_reopen: 'outward',
      order_request_payment: 'outward',
      order_payment_requests: 'read',
      order_deposit_set: 'outward',
      order_deposit_waive: 'write',
      order_balance_waive: 'outward',
      order_shipping_option_set: 'write',
      order_customer_link_get: 'read',
      order_mail_list: 'read',
      order_customer_link_send: 'outward',
      order_customer_link_revoke: 'write',
      order_notify_customer: 'read',
      order_notify_customer_send: 'outward',
      order_messages_list: 'read',
    })
  })

  it('leaves the audit line to the page', () => {
    const operation = 'GET /api/v1/orders/{order_id}/events'
    expect(ALL_TOOLS.flatMap((t) => t.routes)).not.toContain(operation)
    expect(NOT_A_TOOL.map((n) => n.operation)).toContain(operation)
  })

  it('creates a customer with no author of its own, and edits one by id', async () => {
    const sent: { method: string; body: unknown }[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/customers`, async ({ request }) => {
        sent.push({ method: 'POST', body: await request.json() })
        return HttpResponse.json({ id: CUSTOMER, display_name: 'Ada' }, { status: 201 })
      }),
      http.patch(`${BACKEND}/api/v1/customers/${CUSTOMER}`, async ({ request }) => {
        sent.push({ method: 'PATCH', body: await request.json() })
        return HttpResponse.json({ id: CUSTOMER, display_name: 'Ada King' })
      }),
      http.post(`${BACKEND}/api/v1/customers/${CUSTOMER}/archive`, () => {
        sent.push({ method: 'ARCHIVE', body: null })
        return HttpResponse.json({ id: CUSTOMER, archived_at: '2026-10-20T00:00:00Z' })
      }),
    )
    const made = await tool('customer_upsert').execute(
      { display_name: 'Ada', contacts: [{ kind: 'email', value: 'ada@example.test', primary: true }] },
      ctx(),
    )
    expect(firstText(made)).toEqual({ id: CUSTOMER, display_name: 'Ada' })
    await tool('customer_upsert').execute({ customer_id: CUSTOMER, display_name: 'Ada King', archive: true }, ctx())
    expect(sent).toEqual([
      { method: 'POST', body: { display_name: 'Ada', contacts: [{ kind: 'email', value: 'ada@example.test', primary: true }] } },
      { method: 'PATCH', body: { display_name: 'Ada King' } },
      { method: 'ARCHIVE', body: null },
    ])
    await expect(tool('customer_upsert').execute({ archive: true }, ctx())).rejects.toThrow('customer_id')
  })

  it('composes a message to the customer and sends nothing (#4252 §7.3)', async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/orders/${ORDER}`, () =>
        HttpResponse.json({
          order: { number: 'ORD-2026-7', currency: 'USD', minor_exponent: 2, customer_id: CUSTOMER },
          totals: { total_minor: 4250 },
        }),
      ),
      http.get(`${BACKEND}/api/v1/settings`, () => HttpResponse.json({ orders_customer_messaging: null })),
      http.get(`${BACKEND}/api/v1/customers/${CUSTOMER}`, () =>
        HttpResponse.json({
          display_name: 'Ada',
          contacts: [
            { kind: 'email', value: 'ada@example.com', primary: true },
            { kind: 'phone', value: '555-0100', primary: false },
          ],
        }),
      ),
    )
    expect(tool('order_notify_customer').risk).toBe('read')
    const result = await tool('order_notify_customer').execute(
      { order_id: ORDER, template: 'accepted', note: 'Thanks!' },
      ctx(),
    )
    expect(firstText(result)).toEqual({
      template: 'accepted',
      to: [{ kind: 'email', value: 'ada@example.com' }],
      subject: 'Order ORD-2026-7 accepted',
      text: 'Hello Ada,\n\nWe have accepted order ORD-2026-7 (42.50 USD) and will start on it.\n\nThanks!',
      sent: false,
      // No messaging plugin is bound (#5660): a person sends it.
      channel: null,
      send_ready: false,
    })
  })

  it('writes the total from its integer, never through a float (review of #5682)', () => {
    const order = (minor_exponent: number) => ({ number: 'ORD-1', currency: 'X', minor_exponent })
    const text = (total_minor: number, exponent: number) =>
      composeNotice('accepted', { order: order(exponent), totals: { total_minor } }, { display_name: 'Ada', contacts: [] })
        .text
    // 9007199254740001 / 100 is 90071992547400.02 as a float.
    expect(text(9007199254740001, 2)).toContain('(90071992547400.01 X)')
    expect(text(5, 3)).toContain('(0.005 X)')
    expect(text(-250, 2)).toContain('(-2.50 X)')
    expect(text(1200, 0)).toContain('(1200 X)')
  })

  it('says when a customer has no contacts to send a notice to (review of #5682)', () => {
    const detail = { order: { number: 'ORD-1', currency: 'USD', minor_exponent: 2 }, totals: { total_minor: 100 } }
    const notice = composeNotice('ready', detail, { display_name: 'Ada', contacts: [] })
    expect(notice.to).toEqual([])
    expect(notice.warning).toBe('Ada has no contacts to send it to.')
  })

  it('reads an order’s real cost (#4251 §6.4)', async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/orders/${ORDER}/costs`, () =>
        HttpResponse.json({ order_id: ORDER, currency: 'USD', items: [], bambuddy_unavailable: false }),
      ),
    )
    expect(tool('order_costs').risk).toBe('read')
    const result = await tool('order_costs').execute({ order_id: ORDER }, ctx())
    expect(firstText(result)).toEqual({ order_id: ORDER, currency: 'USD', items: [], bambuddy_unavailable: false })
  })

  it('logs time and adds costs as writes, leaving their removal to the page (#5326)', async () => {
    const sent: { path: string; body: unknown }[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/time-entries`, async ({ request }) => {
        sent.push({ path: 'time', body: await request.json() })
        return HttpResponse.json({ id: 't1', minutes: 25 }, { status: 201 })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/cost-entries`, async ({ request }) => {
        sent.push({ path: 'cost', body: await request.json() })
        return HttpResponse.json({ id: 'c1', amount_minor: 120 }, { status: 201 })
      }),
    )
    expect([tool('order_time_add').risk, tool('order_cost_add').risk]).toEqual(['write', 'write'])

    const time = await tool('order_time_add').execute({ order_id: ORDER, order_item_id: ITEM, kind: 'post_processing', minutes: 25 }, ctx())
    const cost = await tool('order_cost_add').execute({ order_id: ORDER, kind: 'assistant', amount_minor: 120, source: 'ai_session:s1' }, ctx())

    expect(firstText(time)).toEqual({ id: 't1', minutes: 25 })
    expect(firstText(cost)).toEqual({ id: 'c1', amount_minor: 120 })
    expect(sent).toEqual([
      { path: 'time', body: { order_item_id: ITEM, kind: 'post_processing', minutes: 25, note: '' } },
      { path: 'cost', body: { kind: 'assistant', amount_minor: 120, note: '', source: 'ai_session:s1' } },
    ])
    expect(() => tool('order_cost_add').execute({ order_id: ORDER, kind: 'material', amount_minor: 0 }, ctx())).toThrow('amount_minor')
    const removals = NOT_A_TOOL.map((n) => n.operation)
    expect(removals).toContain('DELETE /api/v1/orders/{order_id}/time-entries/{entry_id}')
    expect(removals).toContain('DELETE /api/v1/orders/{order_id}/cost-entries/{entry_id}')
  })

  it('lists, records, changes and declines purchases through their routes (#6133)', async () => {
    const SOURCE = '5d6e7f80-1111-4222-8333-944455556666'
    const sent: { method: string; path: string; body?: unknown }[] = []
    const base = `${BACKEND}/api/v1/orders/${ORDER}/purchases`
    const view = { id: SOURCE, order_id: ORDER, item_id: ITEM, url: 'https://parts.example.com/x', note: '', status: 'recorded' }
    server.use(
      http.get(base, () => HttpResponse.json([view])),
      http.post(`${base}/${SOURCE}/record`, async ({ request }) => {
        sent.push({ method: 'POST', path: 'record', body: await request.json() })
        return HttpResponse.json({ ...view, amount_minor: 899 }, { status: 201 })
      }),
      http.patch(`${base}/${SOURCE}`, async ({ request }) => {
        sent.push({ method: 'PATCH', path: 'update', body: await request.json() })
        return HttpResponse.json({ ...view, amount_minor: 950 })
      }),
      http.post(`${base}/${SOURCE}/decline`, async ({ request }) => {
        sent.push({ method: 'POST', path: 'decline', body: await request.json() })
        return HttpResponse.json({ ...view, status: 'not_needed' })
      }),
    )
    expect(
      ['order_purchases', 'order_purchase_record', 'order_purchase_update', 'order_purchase_decline'].map((n) => tool(n).risk),
    ).toEqual(['read', 'write', 'write', 'write'])

    const listed = await tool('order_purchases').execute({ order_id: ORDER }, ctx())
    const recorded = await tool('order_purchase_record').execute({ order_id: ORDER, source_id: SOURCE, amount_minor: 899 }, ctx())
    const updated = await tool('order_purchase_update').execute({ order_id: ORDER, source_id: SOURCE, amount_minor: 950 }, ctx())
    const declined = await tool('order_purchase_decline').execute(
      { order_id: ORDER, source_id: SOURCE, shop_note: 'We had them in stock.' },
      ctx(),
    )

    expect(firstText(listed)).toEqual([view])
    expect(firstText(recorded)).toEqual({ ...view, amount_minor: 899 })
    expect(firstText(updated)).toEqual({ ...view, amount_minor: 950 })
    expect(firstText(declined)).toEqual({ ...view, status: 'not_needed' })
    expect(sent).toEqual([
      { method: 'POST', path: 'record', body: { amount_minor: 899, cost_kind: 'material', note: '' } },
      { method: 'PATCH', path: 'update', body: { amount_minor: 950 } },
      { method: 'POST', path: 'decline', body: { shop_note: 'We had them in stock.' } },
    ])
    expect(() => tool('order_purchase_record').execute({ order_id: ORDER, source_id: SOURCE, amount_minor: 0 }, ctx())).toThrow(
      'amount_minor',
    )
    expect(() =>
      tool('order_purchase_decline').execute({ order_id: ORDER, source_id: SOURCE, shop_note: 'x'.repeat(501) }, ctx()),
    ).toThrow('shop_note')
  })

  it("declines, checks again and retries the import of a customer's model through their routes (#6133)", async () => {
    const SOURCE = '6e7f8091-1111-4222-8333-944455556666'
    const sent: { path: string; body?: unknown }[] = []
    const base = `${BACKEND}/api/v1/orders/${ORDER}/sources/${SOURCE}`
    const view = { id: SOURCE, order_id: ORDER, item_id: ITEM, kind: 'file', purpose: 'print', status: 'open' }
    server.use(
      http.post(`${base}/decline`, async ({ request }) => {
        sent.push({ path: 'decline', body: await request.json() })
        return HttpResponse.json({ ...view, status: 'declined' })
      }),
      http.post(`${base}/check`, () => {
        sent.push({ path: 'check' })
        return HttpResponse.json({ ...view, check_status: 'checking' })
      }),
      http.post(`${base}/retry-import`, () => {
        sent.push({ path: 'retry-import' })
        return HttpResponse.json(view)
      }),
    )
    expect(
      ['order_item_source_decline', 'order_item_source_check_again', 'order_item_source_retry_import'].map((n) => tool(n).risk),
    ).toEqual(['write', 'write', 'write'])
    const declined = await tool('order_item_source_decline').execute({ order_id: ORDER, source_id: SOURCE, reason: 'Too big.' }, ctx())
    const checked = await tool('order_item_source_check_again').execute({ order_id: ORDER, source_id: SOURCE }, ctx())
    const retried = await tool('order_item_source_retry_import').execute({ order_id: ORDER, source_id: SOURCE }, ctx())
    expect(firstText(declined)).toEqual({ ...view, status: 'declined' })
    expect(firstText(checked)).toEqual({ ...view, check_status: 'checking' })
    expect(firstText(retried)).toEqual(view)
    expect(sent).toEqual([{ path: 'decline', body: { reason: 'Too big.' } }, { path: 'check' }, { path: 'retry-import' }])
    expect(() =>
      tool('order_item_source_decline').execute({ order_id: ORDER, source_id: SOURCE, reason: 'x'.repeat(501) }, ctx()),
    ).toThrow('reason')
  })

  it('tells the charges tools to leave the purchase and handling rows out (review of #6200)', () => {
    for (const name of ['order_update', 'order_charges_update_after_acceptance']) {
      expect(tool(name).description).toMatch(/`purchase` and `handling` rows/)
    }
    expect(tool('order_purchase_record').description).toContain('purchase_recorded')
  })

  it("lists an order's parts and sets an item's parts through their routes (#5543)", async () => {
    const sent: { path: string; body?: unknown }[] = []
    server.use(
      http.get(`${BACKEND}/api/v1/orders/${ORDER}/parts`, () => {
        sent.push({ path: 'order' })
        return HttpResponse.json({ order_id: ORDER, items: [], needs: [], short: [] })
      }),
      http.put(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/parts`, async ({ request }) => {
        sent.push({ path: 'item', body: await request.json() })
        return HttpResponse.json([{ part_id: 'p1', per_unit: 2, used: 0 }])
      }),
    )
    expect([tool('part_list').risk, tool('order_item_parts_set').risk]).toEqual(['read', 'write'])

    await tool('part_list').execute({ order_id: ORDER }, ctx())
    await tool('order_item_parts_set').execute({ order_id: ORDER, item_id: ITEM, parts: [{ part_id: 'p1', per_unit: 2 }] }, ctx())
    await tool('order_item_parts_set').execute({ order_id: ORDER, item_id: ITEM, parts: [{ item_id: 'p2', per_unit: 1 }] }, ctx())

    expect(sent).toEqual([
      { path: 'order' },
      { path: 'item', body: { parts: [{ item_id: 'p1', per_unit: 2 }] } },
      { path: 'item', body: { parts: [{ item_id: 'p2', per_unit: 1 }] } },
    ])
    const both = { order_id: ORDER, item_id: ITEM, parts: [{ item_id: 'p1', part_id: 'p1', per_unit: 1 }] }
    expect(() => tool('order_item_parts_set').parse(both)).toThrow('item_id')
    expect(() => tool('order_item_parts_set').parse({ order_id: ORDER, item_id: ITEM, parts: [{ per_unit: 1 }] })).toThrow('item_id')
  })

  it('has no part_stock_add tool, and part_list needs an order_id (R-K1-17)', () => {
    expect(ALL_TOOLS.map((t) => t.name)).not.toContain('part_stock_add')
    expect(() => tool('part_list').parse({})).toThrow('order_id')
    expect(() => tool('part_list').parse({ low: true })).toThrow('order_id')
    expect(tool('part_list').routes).toEqual(['GET /api/v1/orders/{order_id}/parts'])
    expect(tool('part_list').description).not.toContain('Alias of inventory_item_list')
    expect(tool('part_list').description).toContain('inventory_item_list')
    expect(tool('part_list').description).toContain('ams_part')
  })

  it("answers an order's parts as the backend sends them", async () => {
    const orderParts = { order_id: ORDER, items: [{ item_id: ITEM, parts: [{ item_id: 'p1', per_unit: 2 }] }], needs: [], short: [] }
    server.use(http.get(`${BACKEND}/api/v1/orders/${ORDER}/parts`, () => HttpResponse.json(orderParts)))
    expect(firstText(await tool('part_list').execute({ order_id: ORDER }, ctx()))).toEqual(orderParts)
    expect(tool('order_item_parts_set').description).toContain('inventory_item_list')
  })

  it('passes the list filters and the cursor through to the backend', async () => {
    let url = ''
    server.use(
      http.get(`${BACKEND}/api/v1/orders`, ({ request }) => {
        url = request.url
        return HttpResponse.json({ items: [{ id: ORDER, number: 'ORD-2026-1' }], next_cursor: 'abc' })
      }),
    )
    const result = await tool('order_list').execute({ status: 'quoted', customer_id: CUSTOMER, cursor: 'xyz', limit: 5 }, ctx())
    expect(firstText(result)).toEqual({ items: [{ id: ORDER, number: 'ORD-2026-1' }], next_cursor: 'abc' })
    const query = new URL(url).searchParams
    expect(Object.fromEntries(query)).toEqual({ status: 'quoted', customer_id: CUSTOMER, cursor: 'xyz', limit: '5' })

    // #5327: "Loss or thin" is `margin_state` repeated.
    await tool('order_list').execute({ margin_state: ['loss', 'thin'] }, ctx())
    expect(new URL(url).searchParams.getAll('margin_state')).toEqual(['loss', 'thin'])

    // #5329: a profit report row's orders.
    const row = { product: 'sku:DES-1', accepted_from: '2026-08-08T00:00:00Z', accepted_to: '2026-11-06T00:00:00Z', currency: 'USD' }
    await tool('order_list').execute(row, ctx())
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual(row)
    expect(() => tool('order_list').execute({ product: 'nope' }, ctx())).toThrow()

    // #5282: the storefront's unsubmitted carts, which the list leaves out unless asked.
    await tool('order_list').execute({ source: 'storefront', unsubmitted: true }, ctx())
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ source: 'storefront', unsubmitted: 'true' })
    expect(() => tool('order_list').execute({ source: 'shop' }, ctx())).toThrow()
  })

  it('reads the profit report for a period (#5329)', async () => {
    let url = ''
    const report = { group: 'model', rows: [{ group: 'model', key: 'demo', product: 'model:demo', currency: 'USD' }], complete: true }
    server.use(
      http.get(`${BACKEND}/api/v1/orders/reports/profit`, ({ request }) => {
        url = request.url
        return HttpResponse.json(report)
      }),
    )
    const period = { from: '2026-10-01T00:00:00Z', to: '2026-11-01T00:00:00Z' }
    expect(firstText(await tool('orders_profit_report').execute(period, ctx()))).toEqual(report)
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual(period)
    await tool('orders_profit_report').execute({}, ctx())
    expect(new URL(url).search).toBe('')
  })

  it('shows a Venmo-funded PayPal payment as venmo, and names the manual methods (#4960)', async () => {
    const order = { id: ORDER, payments: [{ id: 'p1', amount_minor: 700, method: 'venmo', provider: 'paypal' }] }
    server.use(http.get(`${BACKEND}/api/v1/orders/${ORDER}`, () => HttpResponse.json(order)))
    const read = firstText(await tool('order_get').execute({ order_id: ORDER }, ctx())) as typeof order
    expect(read.payments[0]!.method).toBe('venmo')
    expect(tool('order_get').description).toContain('venmo')
    expect(JSON.stringify(z.toJSONSchema(z.object(tool('order_update').shape)))).toContain('bank_transfer')
  })

  it('edits, holds and records a payment through their own routes', async () => {
    const calls: string[] = []
    server.use(
      http.patch(`${BACKEND}/api/v1/orders/${ORDER}`, async ({ request }) => {
        calls.push(`PATCH ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: ORDER, status: 'draft' })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/hold`, () => {
        calls.push('HOLD')
        return HttpResponse.json({ id: ORDER, on_hold: true })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/payments`, async ({ request }) => {
        calls.push(`PAY ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: 'p1', amount_minor: 500 }, { status: 201 })
      }),
    )
    const result = await tool('order_update').execute(
      { order_id: ORDER, notes: 'rush', hold: true, payment: { amount_minor: 500, method: 'cash' } },
      ctx(),
    )
    expect(calls).toEqual(['PATCH {"notes":"rush"}', 'HOLD', 'PAY {"amount_minor":500,"method":"cash","notes":""}'])
    expect(firstText(result)).toEqual({ order: { id: ORDER, on_hold: true }, payment: { id: 'p1', amount_minor: 500 } })
    await expect(tool('order_update').execute({ order_id: ORDER }, ctx())).rejects.toThrow('nothing to change')
  })

  it('requests a payment as an outward step, and reads the requests (#4957)', async () => {
    const REQUEST = { id: 'r1', kind: 'deposit', amount_minor: 500, hosted_url: 'https://pay.test/r1', link_error: null }
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/payment-requests`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json(REQUEST, { status: 201 })
      }),
      http.get(`${BACKEND}/api/v1/orders/${ORDER}/payment-requests`, () => HttpResponse.json([REQUEST])),
    )
    expect(tool('order_request_payment').risk).toBe('outward')
    expect(tool('order_payment_requests').risk).toBe('read')
    const made = await tool('order_request_payment').execute({ order_id: ORDER, kind: 'deposit', amount_minor: 500 }, ctx())
    expect(sent).toEqual({ kind: 'deposit', amount_minor: 500 })
    expect(firstText(made)).toEqual(REQUEST)
    expect(firstText(await tool('order_payment_requests').execute({ order_id: ORDER }, ctx()))).toEqual([REQUEST])
    await tool('order_request_payment').execute({ order_id: ORDER, provider: null }, ctx())
    expect(sent).toEqual({ provider: null })
  })

  it("lists an order's customer mail with no lock and no approval (#5283)", async () => {
    const MAIL = [
      {
        event: 'order_link',
        to: 'ada@example.com',
        created_at: '2026-11-10T00:00:00Z',
        sent_at: null,
        failed_at: null,
        attempts: 1,
        last_error: 'try later',
        next_attempt_at: '2026-11-10T01:00:00Z',
      },
    ]
    server.use(http.get(`${BACKEND}/api/v1/orders/${ORDER}/mail`, () => HttpResponse.json(MAIL)))
    expect(tool('order_mail_list').gated).toBe(false)
    expect(firstText(await tool('order_mail_list').execute({ order_id: ORDER }, ctx()))).toEqual(MAIL)
  })

  it('reads, sends and revokes the customer link; only the send waits for a person (#5283)', async () => {
    const STATE = { live: true, created_at: '2026-11-10T00:00:00Z', sent_to: 'ada@example.com', opened_at: null, revoked_at: null }
    const calls: string[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/customer-link`, async ({ request }) => {
        calls.push(`SEND ${await request.text()}`)
        return HttpResponse.json(STATE)
      }),
      http.get(`${BACKEND}/api/v1/orders/${ORDER}/customer-link`, () => {
        calls.push('READ')
        return HttpResponse.json(STATE)
      }),
      http.delete(`${BACKEND}/api/v1/orders/${ORDER}/customer-link`, () => {
        calls.push('REVOKE')
        return HttpResponse.json({ ...STATE, live: false, revoked_at: '2026-11-10T01:00:00Z' })
      }),
    )
    // The send mails the customer: the harness parks it as a pending action for a person.
    expect(tool('order_customer_link_send').gated).toBe(true)
    expect(tool('order_customer_link_revoke').gated).toBe(false)
    expect(tool('order_customer_link_get').gated).toBe(false)
    expect(firstText(await tool('order_customer_link_get').execute({ order_id: ORDER }, ctx()))).toEqual(STATE)
    expect(firstText(await tool('order_customer_link_send').execute({ order_id: ORDER }, ctx()))).toEqual(STATE)
    await tool('order_customer_link_send').execute({ order_id: ORDER, to: 'grace@example.org' }, ctx())
    const revoked = firstText(await tool('order_customer_link_revoke').execute({ order_id: ORDER }, ctx()))
    expect(revoked).toMatchObject({ live: false })
    expect(calls).toEqual(['READ', 'SEND {"replace":true}', 'SEND {"to":"grace@example.org","replace":true}', 'REVOKE'])
    expect(tool('order_customer_link_send').summarize({ order_id: ORDER, to: 'grace@example.org' })).toContain('grace@example.org')
    expect(() => tool('order_customer_link_send').execute({ order_id: ORDER, to: '' }, ctx())).toThrow('to')
  })

  it('sets a deposit or applies the policy as an outward step, waives with a reason (#5281)', async () => {
    const ORDER_ROW = { id: ORDER, deposit_minor: 2000 }
    const calls: string[] = []
    server.use(
      http.put(`${BACKEND}/api/v1/orders/${ORDER}/deposit`, async ({ request }) => {
        calls.push(`DEPOSIT ${JSON.stringify(await request.json())}`)
        return HttpResponse.json(ORDER_ROW)
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/deposit/policy`, async ({ request }) => {
        calls.push(`POLICY ${await request.text()}`)
        return HttpResponse.json(ORDER_ROW)
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/deposit/waive`, async ({ request }) => {
        calls.push(`WAIVE DEPOSIT ${JSON.stringify(await request.json())}`)
        return HttpResponse.json(ORDER_ROW)
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/balance/waive`, async ({ request }) => {
        calls.push(`WAIVE BALANCE ${JSON.stringify(await request.json())}`)
        return HttpResponse.json(ORDER_ROW)
      }),
    )
    expect(tool('order_deposit_set').risk).toBe('outward')
    expect(tool('order_balance_waive').risk).toBe('outward')
    expect(tool('order_deposit_waive').risk).toBe('write')
    expect(tool('order_shipping_option_set').risk).toBe('write')
    expect(firstText(await tool('order_deposit_set').execute({ order_id: ORDER, amount_minor: 2000 }, ctx()))).toEqual(ORDER_ROW)
    await tool('order_deposit_set').execute({ order_id: ORDER, amount_minor: null }, ctx())
    await tool('order_deposit_set').execute({ order_id: ORDER, policy: true }, ctx())
    await tool('order_deposit_waive').execute({ order_id: ORDER, reason: 'trusted' }, ctx())
    await tool('order_balance_waive').execute({ order_id: ORDER, reason: 'pays on pickup' }, ctx())
    expect(calls).toEqual([
      'DEPOSIT {"amount_minor":2000}',
      'DEPOSIT {"amount_minor":null}',
      'POLICY ',
      'WAIVE DEPOSIT {"reason":"trusted"}',
      'WAIVE BALANCE {"reason":"pays on pickup"}',
    ])
    await expect(tool('order_deposit_set').execute({ order_id: ORDER }, ctx())).rejects.toThrow(ToolError)
    await expect(tool('order_deposit_set').execute({ order_id: ORDER, amount_minor: 5, policy: true }, ctx())).rejects.toThrow(ToolError)
    // The input schema refuses these before any call (a parse error, thrown at once).
    expect(() => tool('order_deposit_set').execute({ order_id: ORDER, amount_minor: 0 }, ctx())).toThrow('amount_minor')
    expect(() => tool('order_deposit_waive').execute({ order_id: ORDER, reason: '' }, ctx())).toThrow('reason')
    expect(() => tool('order_balance_waive').execute({ order_id: ORDER, reason: 'x'.repeat(501) }, ctx())).toThrow('reason')
    expect(calls).toHaveLength(5)
  })

  it('keeps the shipping option of a charge and says the auto tax row is left out (#5281)', async () => {
    const sent: unknown[] = []
    server.use(
      http.patch(`${BACKEND}/api/v1/orders/${ORDER}`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ORDER })
      }),
      http.put(`${BACKEND}/api/v1/orders/${ORDER}/charges/after-acceptance`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ORDER })
      }),
    )
    const charges = [{ kind: 'shipping', label: 'Pick up', amount_minor: 0, shipping_option_id: 'pickup' }]
    await tool('order_update').execute({ order_id: ORDER, charges }, ctx())
    await tool('order_charges_update_after_acceptance').execute({ order_id: ORDER, charges }, ctx())
    expect(sent).toEqual([{ charges }, { charges }])
    for (const name of ['order_update', 'order_charges_update_after_acceptance']) {
      expect(tool(name).description).toContain('auto tax row')
      expect(tool(name).description).not.toContain('replaced whole')
    }
  })

  it('sends a charge read back with its id and auto mark (#5281)', async () => {
    let sent: unknown
    server.use(
      http.patch(`${BACKEND}/api/v1/orders/${ORDER}`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: ORDER })
      }),
    )
    const charges = [{ id: 'c1', kind: 'tax', label: 'Tax 10%', amount_minor: 100, auto: true, shipping_option_id: null }]
    await tool('order_update').execute({ order_id: ORDER, charges }, ctx())
    expect(sent).toEqual({ charges })
    expect(tool('order_update').description).toContain('whatever its label, is a typed tax')
  })

  it('names the deposit and balance refusals and side effects (#5281)', () => {
    expect(tool('order_accept').description).toMatch(/balance.*request/)
    expect(tool('order_accept').description).toContain('payment_in_flight')
    expect(tool('order_accept').description).toContain('order_not_submitted')
    expect(tool('order_ship').description).toContain('balance_unpaid')
    expect(tool('order_item_revision_send').description).toContain('deposit_unpaid')
    expect(tool('order_item_print').description).toContain('deposit_unpaid')
  })

  it('sets or clears the shipping option, naming Settings › Shop › Orders (#5281)', async () => {
    const sent: unknown[] = []
    server.use(
      http.put(`${BACKEND}/api/v1/orders/${ORDER}/shipping-option`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ORDER })
      }),
    )
    expect(tool('order_shipping_option_set').description).toContain('Settings › Shop › Orders')
    await tool('order_shipping_option_set').execute({ order_id: ORDER, option_id: 'pickup' }, ctx())
    await tool('order_shipping_option_set').execute({ order_id: ORDER, option_id: null }, ctx())
    expect(sent).toEqual([{ option_id: 'pickup' }, { option_id: null }])
  })

  it('records a payment that closes a request (#4957)', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/payments`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: 'p1' }, { status: 201 })
      }),
    )
    await tool('order_update').execute({ order_id: ORDER, payment: { amount_minor: 500, payment_request_id: 'r1' } }, ctx())
    expect(sent).toMatchObject({ amount_minor: 500, payment_request_id: 'r1' })
  })

  it('adds an item from an output or by hand, edits one and deletes a draft', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ITEM, status: 'draft' }, { status: 201 })
      }),
      http.patch(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ITEM, status: 'draft', quantity: 3 })
      }),
      http.delete(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}`, () => new HttpResponse(null, { status: 204 })),
    )
    await tool('order_item_add').execute({ order_id: ORDER, output_id: 'out1', quantity: 2 }, ctx())
    await tool('order_item_add').execute(
      { order_id: ORDER, slug: 'demo', commit: 'a'.repeat(40), inputs: { params: { width: 7 } } },
      ctx(),
    )
    await tool('order_item_add').execute(
      { order_id: ORDER, kind: 'custom', title: 'Rush fee', unit_price_minor: 750, sku: 'RUSH' },
      ctx(),
    )
    await tool('order_item_update').execute({ order_id: ORDER, item_id: ITEM, quantity: 3 }, ctx())
    await tool('order_item_update').execute(
      { order_id: ORDER, item_id: ITEM, unit_price_minor: 500, requires_printing: true, sku: null },
      ctx(),
    )
    const gone = await tool('order_item_update').execute({ order_id: ORDER, item_id: ITEM, delete: true }, ctx())
    expect(sent).toEqual([
      { output_id: 'out1', quantity: 2, notes: '' },
      { slug: 'demo', commit: 'a'.repeat(40), inputs: { params: { width: 7 } }, quantity: 1, notes: '' },
      // An accept is outward (order_item_accept_quote): the write tools record a custom price, never accept it.
      { kind: 'custom', title: 'Rush fee', unit_price_minor: 750, sku: 'RUSH', quantity: 1, notes: '', accept: false },
      { quantity: 3, accept: false },
      { unit_price_minor: 500, requires_printing: true, sku: null, accept: false },
    ])
    expect(tool('order_item_add').summarize({ order_id: ORDER, kind: 'custom', title: 'Rush fee' })).toContain(
      'Rush fee',
    )
    expect(firstText(gone)).toEqual({ deleted: ITEM })
  })

  it('adds a library file as an item, its tier unchanged (#5544)', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ITEM, kind: 'library_file', status: 'draft' }, { status: 201 })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/after-acceptance`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ITEM, kind: 'library_file', status: 'draft' }, { status: 201 })
      }),
    )
    const add = tool('order_item_add')
    expect(add.risk).toBe('write')
    await add.execute({ order_id: ORDER, library_file_id: 89, quantity: 2 }, ctx())
    await tool('order_item_add_after_acceptance').execute(
      { order_id: ORDER, kind: 'library_file', library_file_id: 89, title: 'Bracket' },
      ctx(),
    )
    // The body is sent as given: no `accept`, which only a custom item takes.
    expect(sent).toEqual([
      { library_file_id: 89, quantity: 2, notes: '' },
      { kind: 'library_file', library_file_id: 89, title: 'Bracket', quantity: 1, notes: '' },
    ])
    expect(add.summarize({ order_id: ORDER, library_file_id: 89 })).toContain('"library_file_id":89')
    expect(() => z.object(add.shape).parse({ order_id: ORDER, library_file_id: 0 })).toThrow()
  })

  it('adds a past print by its archive (#4777)', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ITEM, kind: 'model', origin_archive_ids: [81] }, { status: 201 })
      }),
    )
    const add = tool('order_item_add')
    await add.execute({ order_id: ORDER, archive_id: 81 }, ctx())
    expect(sent).toEqual([{ archive_id: 81, quantity: 1, notes: '' }])
    expect(add.title({ order_id: ORDER, archive_id: 81 })).toBe(`Add past print 81 to order ${ORDER}`)
    expect(() => z.object(add.shape).parse({ order_id: ORDER, archive_id: 0 })).toThrow()
  })

  it('adds several items in one request, all or none (#4777)', async () => {
    const sent: [string, unknown][] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/batch`, async ({ request }) => {
        sent.push(['batch', await request.json()])
        return HttpResponse.json([{ id: ITEM }, { id: 'second' }], { status: 201 })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/after-acceptance/batch`, async ({ request }) => {
        sent.push(['after', await request.json()])
        return HttpResponse.json([{ id: ITEM }], { status: 201 })
      }),
    )
    const add = tool('order_item_add')
    expect(add.routes).toEqual(['POST /api/v1/orders/{order_id}/items', 'POST /api/v1/orders/{order_id}/items/batch'])
    const added = await add.execute(
      {
        order_id: ORDER,
        items: [
          { output_id: 'out1', quantity: 2 },
          { kind: 'custom', title: 'Box', unit_price_minor: 200 },
        ],
      },
      ctx(),
    )
    expect(firstText(added)).toEqual([{ id: ITEM }, { id: 'second' }])
    await tool('order_item_add_after_acceptance').execute({ order_id: ORDER, items: [{ output_id: 'out1' }] }, ctx())
    expect(sent).toEqual([
      [
        'batch',
        {
          items: [
            { output_id: 'out1', quantity: 2, notes: '' },
            // As a single add: the write tool records a custom price, never accepts it.
            { kind: 'custom', title: 'Box', unit_price_minor: 200, quantity: 1, notes: '', accept: false },
          ],
        },
      ],
      ['after', { items: [{ output_id: 'out1', quantity: 1, notes: '' }] }],
    ])
    expect(add.title({ order_id: ORDER, items: [{ output_id: 'a' }, { output_id: 'b' }] })).toContain('2 items')
    const shape = z.object(add.shape)
    // A batch names its items only, and at most 50.
    expect(() =>
      add.execute({ order_id: ORDER, output_id: 'out1', items: [{ output_id: 'out2' }] }, ctx()),
    ).toThrow(/items/)
    // A top-level quantity or notes would be dropped: each item carries its own.
    expect(() => add.execute({ order_id: ORDER, quantity: 3, items: [{ output_id: 'out2' }] }, ctx())).toThrow(/items/)
    expect(() => add.execute({ order_id: ORDER, notes: 'rush', items: [{ output_id: 'out2' }] }, ctx())).toThrow(/items/)
    expect(sent).toHaveLength(2)
    expect(() => shape.parse({ order_id: ORDER, items: [] })).toThrow()
    expect(() => shape.parse({ order_id: ORDER, items: Array(51).fill({ output_id: 'a' }) })).toThrow()
  })

  it('adds an item after acceptance on its own route, as an outward step (#5349)', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/after-acceptance`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ITEM, status: 'quoted' }, { status: 201 })
      }),
    )
    const added = tool('order_item_add_after_acceptance')
    expect(added.risk).toBe('outward')
    expect(added.routes).toEqual([
      'POST /api/v1/orders/{order_id}/items/after-acceptance',
      'POST /api/v1/orders/{order_id}/items/after-acceptance/batch',
    ])
    // The plain add keeps its own routes and stays `write`.
    expect(tool('order_item_add').routes).toEqual([
      'POST /api/v1/orders/{order_id}/items',
      'POST /api/v1/orders/{order_id}/items/batch',
    ])
    const result = await added.execute(
      { order_id: ORDER, kind: 'custom', title: 'Tag 49', unit_price_minor: 300, quantity: 2 },
      ctx(),
    )
    // No accept: the route leaves the price for order_item_accept_quote.
    expect(sent).toEqual([{ kind: 'custom', title: 'Tag 49', unit_price_minor: 300, quantity: 2, notes: '' }])
    expect(firstText(result)).toEqual({ id: ITEM, status: 'quoted' })
    expect(added.summarize({ order_id: ORDER, kind: 'custom', title: 'Tag 49' })).toBe(
      `Add Tag 49 to order ${ORDER}, after its acceptance`,
    )
  })

  it('changes the charges after acceptance on its own route, as an outward step (#5351)', async () => {
    const sent: unknown[] = []
    server.use(
      http.put(`${BACKEND}/api/v1/orders/${ORDER}/charges/after-acceptance`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: ORDER, status: 'accepted' })
      }),
    )
    const changed = tool('order_charges_update_after_acceptance')
    expect(changed.risk).toBe('outward')
    expect(changed.routes).toEqual(['PUT /api/v1/orders/{order_id}/charges/after-acceptance'])
    // order_update keeps the plain PATCH and stays `write`.
    expect(tool('order_update').risk).toBe('write')
    expect(tool('order_update').routes).not.toContain('PUT /api/v1/orders/{order_id}/charges/after-acceptance')
    const charges = [
      { kind: 'shipping', label: 'Post', amount_minor: 500 },
      { kind: 'discount', label: 'Agreed cap', amount_minor: -300 },
    ]
    const result = await changed.execute({ order_id: ORDER, charges }, ctx())
    expect(sent).toEqual([{ charges }])
    expect(firstText(result)).toEqual({ id: ORDER, status: 'accepted' })
    expect(changed.summarize({ order_id: ORDER, charges })).toBe(`Set 2 charges on accepted order ${ORDER}`)
  })

  it('cancels the order or one item, each through its own route', async () => {
    const calls: string[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/cancel`, async ({ request }) => {
        calls.push(`ORDER ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: ORDER, status: 'cancelled' })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/cancel`, () => {
        calls.push('ITEM')
        return HttpResponse.json({ id: ITEM, status: 'cancelled' })
      }),
    )
    await tool('order_cancel').execute({ order_id: ORDER, reason: 'changed mind' }, ctx())
    await tool('order_cancel').execute({ order_id: ORDER, item_id: ITEM }, ctx())
    expect(calls).toEqual(['ORDER {"reason":"changed mind"}', 'ITEM'])
    expect(tool('order_cancel').summarize({ order_id: ORDER, item_id: ITEM })).toContain(`item ${ITEM}`)
  })

  it('reopens the order or one item, and unarchives a customer', async () => {
    const calls: string[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/reopen`, () => {
        calls.push('ORDER')
        return HttpResponse.json({ id: ORDER, status: 'shipped' })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/reopen`, () => {
        calls.push('ITEM')
        return HttpResponse.json({ id: ITEM, status: 'approved' })
      }),
      http.post(`${BACKEND}/api/v1/customers/${CUSTOMER}/unarchive`, () => {
        calls.push('CUSTOMER')
        return HttpResponse.json({ id: CUSTOMER, archived_at: null })
      }),
    )
    await tool('order_reopen').execute({ order_id: ORDER }, ctx())
    await tool('order_reopen').execute({ order_id: ORDER, item_id: ITEM }, ctx())
    await tool('customer_upsert').execute({ customer_id: CUSTOMER, unarchive: true }, ctx())
    expect(calls).toEqual(['ORDER', 'ITEM', 'CUSTOMER'])
    expect(tool('order_reopen').summarize({ order_id: ORDER, item_id: ITEM })).toContain(`item ${ITEM}`)
    await expect(tool('customer_upsert').execute({ unarchive: true }, ctx())).rejects.toThrow('customer_id')
    await expect(
      tool('customer_upsert').execute({ customer_id: CUSTOMER, archive: true, unarchive: true }, ctx()),
    ).rejects.toThrow('both')
  })

  it('records, edits and accepts an attempt, and ships', async () => {
    const calls: string[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments`, async ({ request }) => {
        calls.push(`RECORD ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: 'f1', attempt: 1 }, { status: 201 })
      }),
      http.patch(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments/f1`, async ({ request }) => {
        calls.push(`EDIT ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: 'f1', attempt: 1 })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments/f1/accept`, () => {
        calls.push('ACCEPT')
        return HttpResponse.json({ id: 'f1', accepted_at: 'now' })
      }),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/shipments`, async ({ request }) => {
        calls.push(`SHIP ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: 's1' }, { status: 201 })
      }),
    )
    const fulfil = tool('order_item_fulfil')
    await fulfil.execute({ order_id: ORDER, item_id: ITEM, attempt: { quantity: 2, outcome: 'succeeded' } }, ctx())
    await fulfil.execute({ order_id: ORDER, item_id: ITEM, fulfilment_id: 'f1', attempt: { quantity: 1, outcome: 'partial' } }, ctx())
    await fulfil.execute({ order_id: ORDER, item_id: ITEM, fulfilment_id: 'f1', accept: true }, ctx())
    await expect(fulfil.execute({ order_id: ORDER, item_id: ITEM }, ctx())).rejects.toThrow(ToolError)
    await tool('order_ship').execute({ order_id: ORDER, carrier: 'Post', items: [{ order_item_id: ITEM, quantity: 2 }] }, ctx())
    expect(calls).toEqual([
      'RECORD {"quantity":2,"outcome":"succeeded","notes":""}',
      'EDIT {"quantity":1,"outcome":"partial","notes":""}',
      'ACCEPT',
      `SHIP {"carrier":"Post","items":[{"order_item_id":"${ITEM}","quantity":2}]}`,
    ])
  })

  it('unfulfils an item, and passes a shipped refusal on (#4952)', async () => {
    const calls: string[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/unfulfil`, () => {
        calls.push('UNFULFIL')
        if (calls.length > 1) {
          return HttpResponse.json(
            {
              type: 'https://scadbuddy.dev/problems/orders/order_item_shipped',
              title: 'Conflict',
              status: 409,
              detail: 'on a shipment',
              items: [ITEM],
              shipments: ['s1'],
            },
            { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
          )
        }
        return HttpResponse.json({ id: ITEM, status: 'approved' })
      }),
    )
    const unfulfil = tool('order_item_unfulfil')
    const done = await unfulfil.execute({ order_id: ORDER, item_id: ITEM }, ctx())
    expect(firstText(done)).toEqual({ id: ITEM, status: 'approved' })
    await expect(unfulfil.execute({ order_id: ORDER, item_id: ITEM }, ctx())).rejects.toMatchObject({ status: 409 })
    expect(calls).toEqual(['UNFULFIL', 'UNFULFIL'])
    expect(unfulfil.summarize({ order_id: ORDER, item_id: ITEM })).toContain(`item ${ITEM}`)
  })

  it('duplicates an item, after acceptance when asked (#4955)', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/duplicate`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json({ id: 'copy', status: 'draft' }, { status: 201 })
      }),
    )
    const duplicate = tool('order_item_duplicate')
    expect(firstText(await duplicate.execute({ order_id: ORDER, item_id: ITEM }, ctx()))).toEqual({ id: 'copy', status: 'draft' })
    await duplicate.execute({ order_id: ORDER, item_id: ITEM, after_acceptance: true }, ctx())
    expect(sent).toEqual([{ after_acceptance: false }, { after_acceptance: true }])
    expect(duplicate.summarize({ order_id: ORDER, item_id: ITEM })).toContain(`item ${ITEM}`)
  })

  it('fulfils several items in one call (#4955)', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/fulfil`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json([{ id: 'f1', order_item_id: ITEM, quantity: 2 }], { status: 201 })
      }),
    )
    const fulfil = tool('order_fulfil')
    const items = [{ item_id: ITEM, quantity: 2 }]
    expect(firstText(await fulfil.execute({ order_id: ORDER, items }, ctx()))).toEqual([{ id: 'f1', order_item_id: ITEM, quantity: 2 }])
    expect(sent).toEqual([{ items }])
    expect(fulfil.summarize({ order_id: ORDER, items })).toContain('1 item')
    expect(z.object(fulfil.shape).safeParse({ order_id: ORDER, items: [] }).success).toBe(false)
  })

  // #6949 K1 Task 16: a stock change still running after the route's wait answers 202.
  it('says a 202 stock change is accepted and finishes by itself', async () => {
    const running = (id: string) => HttpResponse.json({ workflow_id: id, kind: 'FulfilOrderItem', started_at: '2026-11-27T00:00:00Z', repeated: false }, { status: 202 })
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/fulfil`, () => running(`order:${ORDER}:fulfil:k`)),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/unfulfil`, () => running(`order_item:${ITEM}:parts:1:return`)),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments/f1/accept`, () => running(`order_item:${ITEM}:parts:1`)),
    )
    const fulfil = await tool('order_fulfil').execute({ order_id: ORDER, items: [{ item_id: ITEM, quantity: 1 }] }, ctx())
    expect(JSON.stringify(firstText(fulfil))).toContain(`accepted; it finishes by itself (workflow order:${ORDER}:fulfil:k)`)
    const unfulfil = await tool('order_item_unfulfil').execute({ order_id: ORDER, item_id: ITEM }, ctx())
    expect(JSON.stringify(firstText(unfulfil))).toContain(`accepted; it finishes by itself (workflow order_item:${ITEM}:parts:1:return)`)
    const accept = await tool('order_item_fulfil').execute({ order_id: ORDER, item_id: ITEM, fulfilment_id: 'f1', accept: true }, ctx())
    expect(JSON.stringify(firstText(accept))).toContain(`accepted; it finishes by itself (workflow order_item:${ITEM}:parts:1)`)

    server.use(http.put(`${BACKEND}/api/v1/printers/${CUSTOMER}/bambuddy`, () => running(`entity_merge:printer:p2:${CUSTOMER}`)))
    const link = await tool('link_printer_bambuddy').execute({ printer: CUSTOMER, bambuddy_printer_id: 4 }, ctx())
    expect(JSON.stringify(firstText(link))).toContain(`accepted; it finishes by itself (workflow entity_merge:printer:p2:${CUSTOMER})`)
  })

  it('passes the setting refusal on (#4953)', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/unfulfil`, () =>
        HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/orders/unfulfil_disabled',
            title: 'Conflict',
            status: 409,
            detail: 'unfulfilling a line item is turned off in Settings (orders_allow_unfulfil)',
          },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const refused = tool('order_item_unfulfil').execute({ order_id: ORDER, item_id: ITEM }, ctx())
    await expect(refused).rejects.toMatchObject({ status: 409 })
    await expect(refused).rejects.toThrow('orders_allow_unfulfil')
  })

  it("passes a lifecycle refusal on with the backend's problem", async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/close`, () =>
        HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/orders/order_not_closable',
            title: 'Conflict',
            status: 409,
            detail: 'order ORD-2026-1 cannot close: 1 item(s) still open, 0 fulfilled item(s) not shipped',
            items: [ITEM],
          },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const refused = tool('order_close').execute({ order_id: ORDER }, ctx())
    await expect(refused).rejects.toMatchObject({ status: 409 })
    await expect(refused).rejects.toThrow('close order')
  })
})

// Orders phase 2 (#4250, spec 2026-10-18 §7.3, plan Ruling 11): the price book, the quote in
// both modes and the rough estimate.
describe('pricing tools (#4250)', () => {
  const OPERATION = '5d4c3b2a-1111-4222-8333-944455556666'
  const FILAMENT = 'f11a0000-1111-4222-8333-944455556666'
  const QUOTE = { id: 'q1', source: 'slice', unit_price_minor: 234, lines: [{ kind: 'filament' }, { kind: 'filament' }] }
  const SLICE = {
    printer_id: 1,
    filament_plan: { slots: [{ slot_id: 1, spool_id: 9 }, { slot_id: 2, spool_id: 5 }] },
    choices: { nozzles: [{ size: '0.4' }] },
    filaments: { '0': FILAMENT, '1': FILAMENT },
  }

  it('tiers the book, the quote and the estimate as Ruling 11 does', () => {
    expect(
      [
        'price_book_get',
        'price_book_set',
        'price_book_import_spools',
        'price_book_fill_densities',
        'order_estimate',
        'order_item_quote',
      ].map((n) => tool(n).risk),
    ).toEqual(['read', 'write', 'write', 'write', 'read', 'write'])
  })

  // #4253 §8.3; #6262 Task 9: ScadBuddy's own spools, by number, kept apart by alpha
  it("imports the filaments from ScadBuddy's spools, with no Bambuddy needed", async () => {
    const described = tool('price_book_import_spools').description
    expect(described).toContain("ScadBuddy's own spools")
    expect(described).toContain('#RRGGBBAA')
    expect(described).not.toContain('not_linked')
    const rows = [{ action: 'created', material: 'PLA', spool_ids: [3] }]
    let posted = 0
    server.use(
      http.post(`${BACKEND}/api/v1/orders/price-book/import-spools`, () => {
        posted += 1
        return HttpResponse.json({ rows })
      }),
    )
    expect(firstText(await tool('price_book_import_spools').execute({}, ctx()))).toEqual({ rows })
    expect(posted).toBe(1)
  })

  // #6136
  it("fills the empty densities from ScadBuddy's spools", async () => {
    expect(tool('price_book_fill_densities').description).not.toContain('not_linked')
    const rows = [
      {
        filament_id: FILAMENT,
        material: 'PLA',
        subtype: 'Basic',
        colour: '#FF0000',
        density_g_cm3: '1.26',
        density_profile: 'Bambu PLA Basic @base (spool preset GFA00)',
      },
      { filament_id: 'f22a0000-1111-4222-8333-944455556666', material: 'PLA', subtype: 'Dual Color', colour: '#00FF00', density_g_cm3: null, density_profile: null },
    ]
    let posted = 0
    server.use(
      http.post(`${BACKEND}/api/v1/orders/price-book/fill-densities`, () => {
        posted += 1
        return HttpResponse.json({ rows })
      }),
    )
    expect(firstText(await tool('price_book_fill_densities').execute({}, ctx()))).toEqual({ rows })
    expect(posted).toBe(1)
  })

  it("sends the quote's filament process values switch from the durable call activity, as in classic mode (#9992)", async () => {
    let body: Record<string, unknown> | undefined
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quote`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () =>
        HttpResponse.json({ id: OPERATION, status: 'succeeded', result: QUOTE }),
      ),
    )
    const name = 'order_item_quote'
    const svc = services()
    const calls = toolCallActivities(ALL_TOOLS, {
      services: svc,
      sessions: { ownerOf: async () => ({ kind: 'browser', id: 'browser', label: 'You' }) },
      approvals: { approved: async () => true },
    })
    const env = new MockActivityEnvironment({
      activityId: 'call',
      workflowExecution: { workflowId: 'session-0b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f60-call-toolu_1', runId: 'call-run' },
      activityType: toolCallActivity(name),
      taskQueue: 'agent-tools',
    })
    const input = { order_id: ORDER, item_id: ITEM, slice: { ...SLICE, filament_process_values: false } }
    const result = (await env.run(calls[toolCallActivity(name)]!, { tool: name, input })) as { ok: boolean }
    expect(result.ok).toBe(true)
    expect(body).toMatchObject({ filament_process_values: false })
    // The durable session asks the same tier as a classic call has.
    const tiers = toolActivities(ALL_TOOLS, { services: svc, sessions: { ownerOf: async () => undefined } })
    const tierEnv = new MockActivityEnvironment({
      activityId: 'tier-1',
      workflowExecution: { workflowId: 'session-0b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f60', runId: 'run-1' },
      activityType: TOOL_TIER_ACTIVITY,
      taskQueue: 'agent-tools',
    })
    expect(await tierEnv.run(tiers[TOOL_TIER_ACTIVITY]!, { tool: name })).toEqual({
      tier: (await effectiveTool(tool(name), svc)).risk,
      disabled: false,
    })
  })

  it('quotes from a slice: sends a key, follows the 202 to the quote', async () => {
    const keys: (string | null)[] = []
    let body: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quote`, async ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        body = await request.json()
        return HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () =>
        HttpResponse.json({ id: OPERATION, status: 'succeeded', result: QUOTE }),
      ),
    )
    // #4551: a registry printer goes out beside the dialog's choices.
    const printer = '3f2c7c1e-8a4b-4d7e-9f00-0123456789ab'
    const answer = await tool('order_item_quote').execute({ order_id: ORDER, item_id: ITEM, slice: { ...SLICE, printer } }, ctx())
    expect(firstText(answer)).toEqual(QUOTE)
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/)
    expect(body).toEqual({
      ...SLICE,
      printer,
      filament_plan: { ...SLICE.filament_plan, force_colour_match: true, ids: 'sb' },
      choices: { nozzles: [{ size: '0.4', flow: 'standard' }] },
    })
    // #5352: the quote slices on the route its print will take.
    await tool('order_item_quote').execute({ order_id: ORDER, item_id: ITEM, slice: { ...SLICE, path: 'bambuddy' } }, ctx())
    expect(body).toMatchObject({ path: 'bambuddy' })
    // #5571: the quote slices with the settings per slot its print will send.
    const part_settings = { '2': { top_shell_layers: 8 } }
    await tool('order_item_quote').execute({ order_id: ORDER, item_id: ITEM, slice: { ...SLICE, part_settings } }, ctx())
    expect(body).toMatchObject({ part_settings })
    // #4673: the quote slices with the tower, supports and sequence its print will use.
    const setup = {
      prime_tower: { enabled: true, no_sparse_layers: true },
      supports: { enabled: true, type: 'tree', threshold_angle: 40 },
      print_sequence: 'by object',
    }
    await tool('order_item_quote').execute({ order_id: ORDER, item_id: ITEM, slice: { ...SLICE, ...setup } }, ctx())
    expect(body).toMatchObject(setup)
    const input = z.object(tool('order_item_quote').shape)
    const args = { order_id: ORDER, item_id: ITEM }
    // #9992: the quote slices with the switch its print will send.
    await tool('order_item_quote').execute({ ...args, slice: { ...SLICE, filament_process_values: false } }, ctx())
    expect(body).toMatchObject({ filament_process_values: false })
    expect(input.safeParse({ ...args, slice: { ...SLICE, filament_process_values: 'no' } }).success).toBe(false)
    // #10166: and with the mesh repair its print will send.
    await tool('order_item_quote').execute({ ...args, slice: { ...SLICE, repair_mesh: true } }, ctx())
    expect(body).toMatchObject({ repair_mesh: true })
    expect(input.safeParse({ ...args, slice: { ...SLICE, repair_mesh: 'yes' } }).success).toBe(false)
    // #11654: and with or without the file's own settings, as its print will send.
    await tool('order_item_quote').execute({ ...args, slice: { ...SLICE, file_settings: false } }, ctx())
    expect(body).toMatchObject({ file_settings: false })
    expect(input.safeParse({ ...args, slice: { ...SLICE, ...setup } }).success).toBe(true)
    expect(input.safeParse({ ...args, slice: { ...SLICE, print_sequence: 'by plate' } }).success).toBe(false)
    expect(input.safeParse({ ...args, slice: { ...SLICE, supports: { enabled: true, threshold_angle: 91 } } }).success).toBe(false)
    // The call's line names them (#5720 review).
    const title = tool('order_item_quote').title?.({ ...args, slice: { ...SLICE, ...setup } } as never)
    expect(title).toContain('with tree supports at 40°')
    expect(title).toContain('with a prime tower (no sparse layers)')
    expect(title).toContain('by object')
    // #4673 PR 3: new inputs or a commit make a revision first; the quote is of it.
    const design = { inputs: { params: { width: 14 } }, commit: 'a'.repeat(40) }
    await tool('order_item_quote').execute({ order_id: ORDER, item_id: ITEM, slice: { ...SLICE, ...design } }, ctx())
    expect(body).toMatchObject(design)
    expect(input.safeParse({ ...args, slice: { ...SLICE, commit: 'not a commit' } }).success).toBe(false)
    expect(tool('order_item_quote').description).toContain('`revision_superseded`')
    expect(tool('order_item_quote').title?.({ ...args, slice: { ...SLICE, ...design } } as never)).toContain(
      'with new inputs at commit aaaaaaa',
    )
  })

  it('answers a slice quote still running past the follow window', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quote`, () =>
        HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 }),
      ),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () => HttpResponse.json({ id: OPERATION, status: 'running' })),
    )
    const answer = await tool('order_item_quote').execute(
      { order_id: ORDER, item_id: ITEM, slice: SLICE },
      { ...ctx(), commandFollowMs: 0 },
    )
    expect(firstText(answer)).toMatchObject({ status: 'running', operation_id: OPERATION })
  })

  it("prints an item (#4719): the dialog's choices with a key, followed to the attempt", async () => {
    const keys: (string | null)[] = []
    let body: unknown
    const ATTEMPT = { id: 'f1', attempt: 1, outcome: 'unknown', quantity: 0, copies: 2, print_run_id: 'r1' }
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/print`, async ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        body = await request.json()
        return HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () =>
        HttpResponse.json({ id: OPERATION, status: 'succeeded', result: ATTEMPT }),
      ),
    )
    const { filaments: _priced, ...dialog } = SLICE
    const answer = await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, ...dialog }, ctx())
    expect(firstText(answer)).toEqual(ATTEMPT)
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/)
    // Copies and plates are the item's: the tool sends none.
    expect(body).toEqual({
      ...dialog,
      filament_plan: { ...dialog.filament_plan, force_colour_match: true, ids: 'sb' },
      choices: { nozzles: [{ size: '0.4', flow: 'standard' }] },
    })
    expect(tool('order_item_print').summarize?.({ order_id: ORDER, item_id: ITEM, ...dialog } as never)).toContain(
      'on Bambuddy printer 1',
    )
    // #5571: the quote's settings per slot go to the print, and its approval line names them.
    const part_settings = { '1': { wall_loops: 4 } }
    await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, ...dialog, part_settings }, ctx())
    expect(body).toMatchObject({ part_settings })
    expect(
      tool('order_item_print').summarize?.({ order_id: ORDER, item_id: ITEM, ...dialog, part_settings } as never),
    ).toContain("slot 1's parts at wall_loops 4")
    // #4673: omitted, the quote's tower, supports and sequence print; sent, the backend
    // compares them with the quote's, and the approval line names them.
    await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, ...dialog }, ctx())
    expect(body).not.toHaveProperty('prime_tower')
    expect(body).not.toHaveProperty('supports')
    expect(body).not.toHaveProperty('print_sequence')
    const setup = { prime_tower: { enabled: false }, supports: { enabled: false }, print_sequence: 'by object' }
    await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, ...dialog, ...setup }, ctx())
    expect(body).toMatchObject(setup)
    const line = tool('order_item_print').summarize?.({ order_id: ORDER, item_id: ITEM, ...dialog, ...setup } as never)
    expect(line).toContain('without supports')
    expect(line).toContain('without a prime tower')
    expect(line).toContain('by object')
    // #2998: any process setting goes as sent, omitted is the quote's, and the line names it.
    expect(body).not.toHaveProperty('process_overrides')
    const process_overrides = { skirt_loops: 0, wipe_tower_no_sparse_layers: true }
    await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, ...dialog, process_overrides }, ctx())
    expect(body).toMatchObject({ process_overrides })
    expect(
      tool('order_item_print').summarize?.({ order_id: ORDER, item_id: ITEM, ...dialog, process_overrides } as never),
    ).toContain('slicer settings skirt_loops=0, wipe_tower_no_sparse_layers=true')
    // #4673 PR 2: no choices or spools at all prints the accepted quote's whole setup.
    await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM }, ctx())
    expect(body).toEqual({})
    expect(tool('order_item_print').summarize?.({ order_id: ORDER, item_id: ITEM } as never)).toContain(
      "with its slice quote's print setup (refused when the quote records none)",
    )
  })

  // #9090: a settings re-quote's id prints it in one step, accepted first with the price policy.
  it('prints an item from its new quote and updates the quote in one step', async () => {
    const QUOTE = 'q2'
    let body: unknown
    let keys = 0
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quotes/${QUOTE}/print`, async ({ request }) => {
        if (request.headers.get('Idempotency-Key')) keys += 1
        body = await request.json()
        return HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () =>
        HttpResponse.json({ id: OPERATION, status: 'succeeded', result: { id: 'f1' } }),
      ),
    )
    const args = { order_id: ORDER, item_id: ITEM, quote_id: QUOTE, price_policy: 'update_charge', print_sequence: 'by object' }
    expect(firstText(await tool('order_item_print').execute(args, ctx()))).toEqual({ id: 'f1' })
    expect(keys).toBe(1)
    expect(body).toEqual({ print_sequence: 'by object', price_policy: 'update_charge' })
    expect(tool('order_item_print').summarize?.(args as never)).toContain('the customer is not told')
    await tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, quote_id: QUOTE }, ctx())
    expect(body).toEqual({})
    await expect(
      tool('order_item_print').execute({ order_id: ORDER, item_id: ITEM, price_policy: 'absorb' }, ctx()),
    ).rejects.toThrow('price_policy goes with quote_id')
  })

  it("prints an item through Bambuddy's queue with its calibrations and timelapse (#5352)", async () => {
    let body: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/print`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () =>
        HttpResponse.json({ id: OPERATION, status: 'succeeded', result: { id: 'f1' } }),
      ),
    )
    const { filaments: _priced, ...dialog } = SLICE
    const options = { bed_levelling: 'on', flow_cali: 'on', nozzle_offset_cali: 'on', vibration_cali: true, timelapse: true }
    const args = { order_id: ORDER, item_id: ITEM, ...dialog, options, path: 'bambuddy' }
    await tool('order_item_print').execute(args, ctx())
    expect(body).toMatchObject({ options, path: 'bambuddy' })
    expect(tool('order_item_print').summarize?.(args as never)).toContain("through Bambuddy's queue")
    // An unknown option is refused by the schema, as the backend would refuse it.
    expect(z.object(tool('order_item_print').shape).safeParse({ ...args, options: { flow_calibration: 'on' } }).success).toBe(false)
    expect(z.object(tool('order_item_print').shape).safeParse({ ...args, path: 'cloud' }).success).toBe(false)
  })

  it("reads an attempt's archives and copies one's finish photo with a key (#4253 §8.2)", async () => {
    expect([tool('order_attempt_archives').risk, tool('order_attempt_copy').risk]).toEqual(['read', 'write'])
    // #7237: the media are imported with no click; the read names what is attached and starts the import.
    expect(tool('order_attempt_archives').description).toMatch(/`finished_attachment_id`.*`timelapse_attachment_id`.*starts the import/s)
    expect(tool('order_item_fulfil').description).toContain('order_attempt_archives shows them once attached')
    expect(tool('order_attempt_copy').description).not.toContain('pull it off')
    expect(z.object(tool('order_attempt_copy').shape).safeParse({ order_id: ORDER, item_id: ITEM, fulfilment_id: 'f1', archive_id: 81, what: 'file' }).success).toBe(false)
    const keys: (string | null)[] = []
    let body: unknown
    const FILE = { id: 'a1', role: 'finished', kind: 'image' }
    server.use(
      http.get(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments/f1/archives`, () =>
        HttpResponse.json({ linked: true, attempt: { id: 'f1' }, archives: [{ archive_id: 81, finish_photos: ['finish_1.jpg'], timelapse: false }] }),
      ),
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments/f1/archives/81/copy`, async ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        body = await request.json()
        return HttpResponse.json(FILE)
      }),
    )
    const read = await tool('order_attempt_archives').execute({ order_id: ORDER, item_id: ITEM, fulfilment_id: 'f1' }, ctx())
    expect(firstText(read)).toMatchObject({ linked: true, archives: [{ archive_id: 81 }] })
    const copied = await tool('order_attempt_copy').execute(
      { order_id: ORDER, item_id: ITEM, fulfilment_id: 'f1', archive_id: 81, what: 'finished_photo' },
      ctx(),
    )
    expect(firstText(copied)).toEqual(FILE)
    expect(body).toEqual({ what: 'finished_photo' })
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/)
  })

  it('records a typed price in manual mode, and takes exactly one mode', async () => {
    let body: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quotes`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ id: 'q2', source: 'manual' }, { status: 201 })
      }),
    )
    const answer = await tool('order_item_quote').execute(
      { order_id: ORDER, item_id: ITEM, manual: { unit_price_minor: 1500, label: 'Typed' } },
      ctx(),
    )
    expect(firstText(answer)).toEqual({ id: 'q2', source: 'manual' })
    expect(body).toEqual({ unit_price_minor: 1500, label: 'Typed' })
    await expect(tool('order_item_quote').execute({ order_id: ORDER, item_id: ITEM }, ctx())).rejects.toThrow(ToolError)
    await expect(
      tool('order_item_quote').execute(
        { order_id: ORDER, item_id: ITEM, manual: { unit_price_minor: 1 }, slice: SLICE },
        ctx(),
      ),
    ).rejects.toThrow('exactly one')
  })

  it('quotes from a past print in archive mode (#4777)', async () => {
    let body: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quotes/archive`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ id: 'q4', source: 'archive' }, { status: 201 })
      }),
    )
    const answer = await tool('order_item_quote').execute(
      { order_id: ORDER, item_id: ITEM, archive: { archive_id: 81, filaments: { 0: 'f1' } } },
      ctx(),
    )
    expect(firstText(answer)).toEqual({ id: 'q4', source: 'archive' })
    expect(body).toEqual({ archive_id: 81, filaments: { 0: 'f1' } })
    await expect(
      tool('order_item_quote').execute(
        { order_id: ORDER, item_id: ITEM, manual: { unit_price_minor: 1 }, archive: {} },
        ctx(),
      ),
    ).rejects.toThrow('exactly one')
  })

  // #5328, job cost spec §6.3: the quote warning in the result, advice only.
  it("adds a price warning when the quote is below the model's real cost, or above it with a thin margin", async () => {
    const quote = { id: 'q3', order_item_id: ITEM, source: 'manual', unit_price_minor: 800 }
    const asked: Record<string, string>[] = []
    const history = (warning: boolean, price = 800) => ({
      slug: 'tag',
      currency: 'EUR',
      jobs: 4,
      units: 6,
      unit_cost_minor: 900,
      estimated: false,
      main_reason: 'failed_prints',
      main_reason_minor: 250,
      markup_percent: '0',
      thin_margin_percent: '15',
      suggested_unit_price_minor: 1059,
      unit_price_minor: price,
      margin_percent: price === 800 ? -12.5 : 10,
      warning,
      below_cost: price < 900,
      minor_exponent: 2,
    })
    let warn = true
    let price = 800
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quotes`, () => HttpResponse.json(quote, { status: 201 })),
      http.get(`${BACKEND}/api/v1/orders/${ORDER}`, () =>
        HttpResponse.json({ order: { id: ORDER, currency: 'EUR' }, items: [{ id: ITEM, reference: { slug: 'tag' } }] }),
      ),
      http.get(`${BACKEND}/api/v1/orders/history/unit-cost`, ({ request }) => {
        asked.push(Object.fromEntries(new URL(request.url).searchParams))
        return HttpResponse.json(history(warn, price))
      }),
    )
    const input = { order_id: ORDER, item_id: ITEM, manual: { unit_price_minor: 800 } }
    expect(firstText(await tool('order_item_quote').execute(input, ctx()))).toEqual({
      ...quote,
      price_warning: {
        jobs: 4,
        unit_cost_minor: 900,
        main_reason: 'failed_prints',
        main_reason_minor: 250,
        suggested_unit_price_minor: 1059,
        margin_percent: -12.5,
        below_cost: true,
        estimated: false,
      },
    })
    expect(asked).toEqual([{ slug: 'tag', currency: 'EUR', unit_price_minor: '800' }])
    // 10.00 over a cost of 9.00 is a 10 % margin: above the cost, and still thin.
    price = 1000
    const thin = { ...quote, unit_price_minor: 1000 }
    server.use(http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/quotes`, () => HttpResponse.json(thin, { status: 201 })))
    const answer = firstText(await tool('order_item_quote').execute(input, ctx())) as { price_warning: Record<string, unknown> }
    expect(answer.price_warning).toMatchObject({ below_cost: false, margin_percent: 10, unit_cost_minor: 900 })
    warn = false
    expect(firstText(await tool('order_item_quote').execute(input, ctx()))).toEqual(thin)
    // A lookup that fails leaves the recorded quote as it is.
    server.use(http.get(`${BACKEND}/api/v1/orders/history/unit-cost`, () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    expect(firstText(await tool('order_item_quote').execute(input, ctx()))).toEqual(thin)
  })

  it('reads the book, and sets the policy over what it was', async () => {
    const policy = { machine_rate_per_hour: '1.5', setup_fee: '0', labour_per_item: '2', markup_percent: '0', rounding: 'to_minor_unit' }
    const book = { currency: 'USD', minor_exponent: 2, policy, rough_estimate_factor: '1.15', filaments: [] }
    let put: unknown
    server.use(
      http.get(`${BACKEND}/api/v1/orders/price-book`, () => HttpResponse.json(book)),
      http.put(`${BACKEND}/api/v1/orders/price-book`, async ({ request }) => {
        put = await request.json()
        return HttpResponse.json(book)
      }),
    )
    expect(firstText(await tool('price_book_get').execute({}, ctx()))).toEqual(book)
    await tool('price_book_set').execute({ policy: { markup_percent: '15' } }, ctx())
    expect(put).toEqual({ ...policy, markup_percent: '15' })
  })

  it('patches, adds and archives a filament', async () => {
    const sent: { method: string; body: unknown }[] = []
    server.use(
      http.patch(`${BACKEND}/api/v1/orders/price-book/filaments/${FILAMENT}`, async ({ request }) => {
        sent.push({ method: 'PATCH', body: await request.json() })
        return HttpResponse.json({ id: FILAMENT, cost_per_kg: '30' })
      }),
      http.post(`${BACKEND}/api/v1/orders/price-book/filaments`, async ({ request }) => {
        sent.push({ method: 'POST', body: await request.json() })
        return HttpResponse.json({ id: 'new' }, { status: 201 })
      }),
      http.post(`${BACKEND}/api/v1/orders/price-book/filaments/${FILAMENT}/archive`, () => {
        sent.push({ method: 'ARCHIVE', body: null })
        return HttpResponse.json({ id: FILAMENT, archived_at: '2026-10-22T00:00:00Z' })
      }),
    )
    const patched = await tool('price_book_set').execute({ filament: { filament_id: FILAMENT, cost_per_kg: '30' } }, ctx())
    expect(firstText(patched)).toEqual({ filament: { id: FILAMENT, cost_per_kg: '30' } })
    await tool('price_book_set').execute({ filament: { material: 'PLA', colour: '#FFFFFF', cost_per_kg: '20' } }, ctx())
    await tool('price_book_set').execute({ filament: { filament_id: FILAMENT, archive: true } }, ctx())
    expect(sent).toEqual([
      { method: 'PATCH', body: { cost_per_kg: '30' } },
      { method: 'POST', body: { material: 'PLA', colour: '#FFFFFF', cost_per_kg: '20' } },
      { method: 'ARCHIVE', body: null },
    ])
    await expect(tool('price_book_set').execute({}, ctx())).rejects.toThrow(ToolError)
    // #6211: a new filament's colour is set by hand, so colour_source needs a filament_id.
    await expect(
      tool('price_book_set').execute(
        { filament: { material: 'PLA', colour: '#FFFFFF', cost_per_kg: '20', colour_source: 'import' } },
        ctx(),
      ),
    ).rejects.toThrow(/colour_source needs a filament_id/)
    expect(sent).toHaveLength(3)
  })

  // #4977
  it('lists the archived filaments and unarchives one', async () => {
    let url = ''
    let unarchived = 0
    server.use(
      http.get(`${BACKEND}/api/v1/orders/price-book`, ({ request }) => {
        url = request.url
        return HttpResponse.json({ filaments: [] })
      }),
      http.post(`${BACKEND}/api/v1/orders/price-book/filaments/${FILAMENT}/unarchive`, () => {
        unarchived += 1
        return HttpResponse.json({ id: FILAMENT, archived_at: null })
      }),
    )
    await tool('price_book_get').execute({ include_archived: true }, ctx())
    expect(new URL(url).searchParams.get('include_archived')).toBe('true')
    const back = await tool('price_book_set').execute({ filament: { filament_id: FILAMENT, unarchive: true } }, ctx())
    expect(firstText(back)).toEqual({ filament: { id: FILAMENT, archived_at: null } })
    expect(unarchived).toBe(1)
    await expect(tool('price_book_set').execute({ filament: { unarchive: true, material: 'PLA' } }, ctx())).rejects.toThrow('filament_id')
    await expect(tool('price_book_set').execute({ filament: { filament_id: FILAMENT, archive: true, unarchive: true } }, ctx())).rejects.toThrow(
      'cannot both',
    )
  })

  it('reads the rough estimate', async () => {
    let url = ''
    const estimate = { estimate: true, grams: '24.24', filament_minor: 62, currency: 'USD', minor_exponent: 2, factor: '1.15', parts: [], unknown_parts: 0 }
    server.use(
      http.get(`${BACKEND}/api/v1/orders/estimate`, ({ request }) => {
        url = request.url
        return HttpResponse.json(estimate)
      }),
    )
    const answer = await tool('order_estimate').execute({ output_id: 'a'.repeat(32), filament_id: FILAMENT }, ctx())
    expect(firstText(answer)).toEqual(estimate)
    expect(new URL(url).searchParams.get('filament_id')).toBe(FILAMENT)
  })
})

// #4625, order operations spec §6: each printer's machine rate, read and kept.
describe('machine rate tools (#4625)', () => {
  const PRINTER = '00000000-0000-4000-8000-000000000001'
  const VIEW = { printer: PRINTER, printer_name: 'H2C', inputs: null, breakdown: { source: 'price_book', rate_per_hour: '0.9' } }
  const INPUTS = {
    profile: { purchase_price: '1440', life_hours: '3000', watts: '120', kwh_price: '0.25' },
    wear_parts: [{ name: 'Nozzle', cost: '14', life_hours: '200' }],
    maintenance: [{ task: 'Lubricate rods', minutes: '20', consumables: '2', interval_hours: '100' }],
  }

  it('reads with read and keeps with write', () => {
    expect(['machine_rate_get', 'machine_rate_set'].map((n) => tool(n).risk)).toEqual(['read', 'write'])
  })

  it('reads a printer’s rate, replaces its inputs and removes them', async () => {
    const sent: { method: string; body: unknown }[] = []
    const path = `${BACKEND}/api/v1/printers/${PRINTER}/machine-rate`
    server.use(
      http.get(path, () => HttpResponse.json(VIEW)),
      http.put(path, async ({ request }) => {
        sent.push({ method: 'PUT', body: await request.json() })
        return HttpResponse.json({ ...VIEW, inputs: INPUTS })
      }),
      http.delete(path, () => {
        sent.push({ method: 'DELETE', body: null })
        return new HttpResponse(null, { status: 204 })
      }),
    )
    expect(firstText(await tool('machine_rate_get').execute({ printer: PRINTER }, ctx()))).toEqual(VIEW)
    const set = await tool('machine_rate_set').execute({ printer: PRINTER, inputs: INPUTS }, ctx())
    expect(firstText(set)).toEqual({ ...VIEW, inputs: INPUTS })
    await tool('machine_rate_set').execute({ printer: PRINTER, remove: true }, ctx())
    expect(sent).toEqual([
      { method: 'PUT', body: INPUTS },
      { method: 'DELETE', body: null },
    ])
    await expect(tool('machine_rate_set').execute({ printer: PRINTER }, ctx())).rejects.toThrow(ToolError)
    await expect(tool('machine_rate_set').execute({ printer: PRINTER, inputs: INPUTS, remove: true }, ctx())).rejects.toThrow(ToolError)
  })

  // #6665: everything the Settings page sets. Left out, the PUT keeps the stored value.
  it('sends priced_by per row, actuals_window and lan_hours_offset, and leaves them out when not given', async () => {
    const sent: unknown[] = []
    server.use(
      http.put(`${BACKEND}/api/v1/printers/${PRINTER}/machine-rate`, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(VIEW)
      }),
    )
    const actuals = {
      profile: { ...INPUTS.profile, actuals_window: 5, lan_hours_offset: '120.5' },
      wear_parts: [{ ...INPUTS.wear_parts[0], priced_by: 'actual' }],
      maintenance: [{ ...INPUTS.maintenance[0], priced_by: 'estimate' }],
    }
    await tool('machine_rate_set').execute({ printer: PRINTER, inputs: actuals }, ctx())
    await tool('machine_rate_set').execute({ printer: PRINTER, inputs: INPUTS }, ctx())
    expect(sent).toEqual([actuals, INPUTS])
    const wear = sent[1] as typeof INPUTS
    expect(Object.keys(wear.profile)).not.toContain('actuals_window')
    expect(Object.keys(wear.profile)).not.toContain('lan_hours_offset')
    expect(Object.keys(wear.wear_parts[0]!)).not.toContain('priced_by')
  })

  it('checks priced_by, actuals_window and lan_hours_offset', () => {
    const accepts = (inputs: Record<string, unknown>) => {
      try {
        tool('machine_rate_set').parse({ printer: PRINTER, inputs })
        return true
      } catch {
        return false
      }
    }
    expect(accepts({ ...INPUTS, profile: { actuals_window: 1, lan_hours_offset: '0' } })).toBe(true)
    expect(accepts({ ...INPUTS, profile: { actuals_window: 20 } })).toBe(true)
    expect(accepts({ ...INPUTS, profile: { actuals_window: 0 } })).toBe(false)
    expect(accepts({ ...INPUTS, profile: { actuals_window: 21 } })).toBe(false)
    expect(accepts({ ...INPUTS, profile: { actuals_window: 2.5 } })).toBe(false)
    expect(accepts({ ...INPUTS, profile: { lan_hours_offset: '-1' } })).toBe(false)
    expect(accepts({ ...INPUTS, wear_parts: [{ ...INPUTS.wear_parts[0], priced_by: 'actual' }] })).toBe(true)
    expect(accepts({ ...INPUTS, wear_parts: [{ ...INPUTS.wear_parts[0], priced_by: 'guess' }] })).toBe(false)
    expect(accepts({ ...INPUTS, maintenance: [{ ...INPUTS.maintenance[0], priced_by: 'actual' }] })).toBe(true)
    expect(accepts({ ...INPUTS, maintenance: [{ ...INPUTS.maintenance[0], priced_by: 'guess' }] })).toBe(false)
  })

  it('names the new fields in its description', () => {
    for (const field of ['priced_by', 'actuals_window', 'lan_hours_offset']) expect(tool('machine_rate_set').description).toContain(field)
  })
})

// #5774 (spec 2026-11-17-machine-rate-actuals §5, §10): a printer's logged maintenance and
// replaced parts, listed, added and corrected; machine_rate_get shows the actuals.
describe('machine rate event tools (#5774)', () => {
  const PRINTER = '00000000-0000-4000-8000-000000000001'
  const EVENT = 'e0000000-0000-4000-8000-000000000002'
  const events = `${BACKEND}/api/v1/printers/${PRINTER}/machine-rate/events`
  const LOGGED = {
    id: EVENT,
    kind: 'part',
    name: 'Nozzle',
    at: '2026-11-18T10:00:00Z',
    hours_at: '402',
    hours_source: 'lan_watch',
    cost: '20',
    origin: 'scadbuddy',
    source: 'agent:x',
    created_at: '2026-11-18T10:00:00Z',
    created_by: 'agent',
  }

  it('lists with read; adds and corrects with write (they reach no printer and no customer)', () => {
    expect(['machine_rate_events_list', 'machine_rate_event_add', 'machine_rate_event_update'].map((n) => tool(n).risk)).toEqual([
      'read',
      'write',
      'write',
    ])
    expect(tool('machine_rate_events_list').routes).toEqual(['GET /api/v1/printers/{printer_id}/machine-rate/events'])
    expect(tool('machine_rate_event_add').routes).toEqual(['POST /api/v1/printers/{printer_id}/machine-rate/events'])
    expect(tool('machine_rate_event_update').routes).toEqual(['PATCH /api/v1/printers/{printer_id}/machine-rate/events/{event_id}'])
    // No delete tool: deleting an event is a person's correction (§5).
    expect(ALL_TOOLS.some((t) => t.routes?.includes('DELETE /api/v1/printers/{printer_id}/machine-rate/events/{event_id}'))).toBe(false)
  })

  it('checks each schema', () => {
    const accepts = (name: string, args: Record<string, unknown>): boolean => {
      try {
        tool(name).parse(args)
        return true
      } catch {
        return false
      }
    }
    const list = 'machine_rate_events_list'
    expect(accepts(list, { printer: PRINTER, kind: 'part', name: 'Nozzle', limit: 200 })).toBe(true)
    expect(accepts(list, { printer: PRINTER, kind: 'tool' })).toBe(false)
    expect(accepts(list, { printer: PRINTER, limit: 201 })).toBe(false)
    const add = 'machine_rate_event_add'
    expect(accepts(add, { printer: PRINTER, kind: 'part', name: 'Nozzle', cost: '20', hours_used: '640' })).toBe(true)
    expect(accepts(add, { printer: PRINTER, kind: 'task', name: 'Lubricate rods', minutes: '15', consumables: '0.5' })).toBe(true)
    expect(accepts(add, { printer: PRINTER, kind: 'part', name: '', cost: '20' })).toBe(false)
    expect(accepts(add, { printer: PRINTER, kind: 'part', name: 'Nozzle', cost: '-1' })).toBe(false)
    // The counter's source is the route's to record, never the caller's (§3.2).
    expect(accepts(add, { printer: PRINTER, kind: 'part', name: 'Nozzle', cost: '20', hours_source: 'typed' })).toBe(false)
    expect(accepts(add, { printer: PRINTER, kind: 'part', name: 'Nozzle', cost: '20', notes: 'x'.repeat(1001) })).toBe(false)
    const update = 'machine_rate_event_update'
    expect(accepts(update, { printer: PRINTER, event_id: EVENT, minutes: null, notes: 'redone' })).toBe(true)
    // An imported event's time, counter source and Bambuddy id stay as read (§5).
    expect(accepts(update, { printer: PRINTER, event_id: EVENT, performed_at: '2026-11-18T10:00:00Z' })).toBe(false)
    expect(accepts(update, { printer: PRINTER, event_id: EVENT, bambuddy_history_id: 3 })).toBe(false)
  })

  it('lists a printer’s events a page at a time', async () => {
    let url = ''
    const page = { events: [LOGGED], next: 'c1' }
    server.use(
      http.get(events, ({ request }) => {
        url = request.url
        return HttpResponse.json(page)
      }),
    )
    const answer = await tool('machine_rate_events_list').execute({ printer: PRINTER, kind: 'part', name: 'Nozzle', cursor: 'c0' }, ctx())
    expect(firstText(answer)).toEqual(page)
    const query = new URL(url).searchParams
    expect([query.get('kind'), query.get('name'), query.get('cursor')]).toEqual(['part', 'Nozzle', 'c0'])
  })

  it('adds an event, keyed so a retry of the call writes once', async () => {
    const sent: unknown[] = []
    server.use(
      http.post(events, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(LOGGED, { status: 201 })
      }),
    )
    const keyed = { ...ctx(), callKey: 'call-1' }
    const body = { printer: PRINTER, kind: 'part', name: 'Nozzle', cost: '20' } as const
    expect(firstText(await tool('machine_rate_event_add').execute(body, keyed))).toEqual(LOGGED)
    await tool('machine_rate_event_add').execute(body, keyed)
    await tool('machine_rate_event_add').execute({ ...body, source: 'form:7', hours_at: '12.5' }, ctx())
    const [first, again, given] = sent as Record<string, unknown>[]
    expect(first).toEqual({ kind: 'part', name: 'Nozzle', cost: '20', source: first?.source })
    expect(String(first?.source)).toMatch(/^agent:[0-9a-f]{64}$/)
    expect(again?.source).toBe(first?.source)
    expect(given).toEqual({ kind: 'part', name: 'Nozzle', cost: '20', hours_at: '12.5', source: 'form:7' })
  })

  it('refuses an event its kind cannot hold before it asks the backend', async () => {
    const add = tool('machine_rate_event_add')
    await expect(add.execute({ printer: PRINTER, kind: 'part', name: 'Nozzle' }, ctx())).rejects.toThrow('cost')
    await expect(add.execute({ printer: PRINTER, kind: 'part', name: 'Nozzle', cost: '20', minutes: '5' }, ctx())).rejects.toThrow(
      'minutes',
    )
    await expect(add.execute({ printer: PRINTER, kind: 'task', name: 'Lubricate rods', cost: '1' }, ctx())).rejects.toThrow('cost')
  })

  it('refuses exactly the shapes the backend rule refuses, in its words (#6667 review)', async () => {
    // The tool's kind checks copy `MachineRateEventCreate._fields`. The rule as it reads
    // now is pinned here, so a change to it fails this test until the tool's copy (and
    // the shapes below) change with it.
    const source = readFileSync(new URL('../../backend/scadbuddy/orders/machine_rate.py', import.meta.url), 'utf8')
    const model = source.slice(source.indexOf('class MachineRateEventCreate('))
    const rule = / {4}def _fields\(self\) -> Self:\n([\s\S]*?)\n {8}return self\n/.exec(model)?.[1]
    expect(rule?.split('\n').map((line) => line.trim())).toEqual([
      'if self.kind == "part":',
      'if self.cost is None:',
      'raise ValueError("a replaced part needs its cost")',
      'if self.minutes is not None or self.consumables is not None:',
      'raise ValueError("a replaced part takes no minutes or consumables")',
      'elif self.cost is not None or self.hours_used is not None:',
      'raise ValueError("a task takes no cost or hours_used")',
    ])
    const sent: unknown[] = []
    server.use(
      http.post(events, async ({ request }) => {
        sent.push(await request.json())
        return HttpResponse.json(LOGGED, { status: 201 })
      }),
    )
    const part = { printer: PRINTER, kind: 'part', name: 'Nozzle' } as const
    const task = { printer: PRINTER, kind: 'task', name: 'Lubricate rods' } as const
    // Each shape the rule refuses, with the rule's own message: the tool refuses it too,
    // with the same words, and sends nothing.
    const refused: [Record<string, unknown>, string][] = [
      [part, 'a replaced part needs its cost'],
      [{ ...part, hours_used: '640' }, 'a replaced part needs its cost'],
      [{ ...part, cost: '20', minutes: '5' }, 'a replaced part takes no minutes or consumables'],
      [{ ...part, cost: '20', consumables: '1' }, 'a replaced part takes no minutes or consumables'],
      [{ ...task, cost: '1' }, 'a task takes no cost or hours_used'],
      [{ ...task, hours_used: '640' }, 'a task takes no cost or hours_used'],
    ]
    const add = tool('machine_rate_event_add')
    for (const [args, message] of refused) {
      await expect(add.execute(args, ctx())).rejects.toThrow(new ToolError(message))
    }
    expect(sent).toEqual([])
    // Each shape the rule lets through reaches the backend.
    const allowed: Record<string, unknown>[] = [
      { ...part, cost: '20' },
      { ...part, cost: '20', hours_used: '640' },
      task,
      { ...task, minutes: '15', consumables: '0.5' },
    ]
    for (const args of allowed) await add.execute(args, ctx())
    expect(sent).toHaveLength(allowed.length)
  })

  it('corrects the fields given, a null clearing one', async () => {
    let sent: unknown
    server.use(
      http.patch(`${events}/${EVENT}`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json(LOGGED)
      }),
    )
    const answer = await tool('machine_rate_event_update').execute({ printer: PRINTER, event_id: EVENT, minutes: null, notes: 'redone' }, ctx())
    expect(firstText(answer)).toEqual(LOGGED)
    expect(sent).toEqual({ minutes: null, notes: 'redone' })
    await expect(tool('machine_rate_event_update').execute({ printer: PRINTER, event_id: EVENT }, ctx())).rejects.toThrow(ToolError)
  })

  it('machine_rate_get shows the actuals, their confidences and the counter', async () => {
    const view = {
      printer: PRINTER,
      printer_name: 'H2C',
      inputs: null,
      breakdown: { source: 'profile', rate_per_hour: '0.68', actuals: true, actuals_window: 3, confidence: 66 },
      actuals: { rows: [{ kind: 'part', name: 'Nozzle', have: 2, need: 3, confidence: 66 }], events_read_at: null, orphaned: [] },
      counter: { source: 'lan_watch', hours: '102', lan_watch: { hours: '102', run_hours: '2', offset_hours: '100' } },
    }
    server.use(http.get(`${BACKEND}/api/v1/printers/${PRINTER}/machine-rate`, () => HttpResponse.json(view)))
    expect(firstText(await tool('machine_rate_get').execute({ printer: PRINTER }, ctx()))).toEqual(view)
    const described = tool('machine_rate_get').description
    for (const word of ['actuals', 'confidence', 'counter', 'machine_rate_events_list']) expect(described).toContain(word)
  })
})

// #4722 (spec 2026-10-18 §7.3): a file from the session workspace onto an order or an item,
// streamed into the multipart route as every workspace upload is (tools/workspaceUploads.ts).
describe('order attachment tools (#4722)', () => {
  const ATTACHMENT = 'a77ac4ed-1111-4222-8333-944455556666'

  function withWorkspace(files: Record<string, Buffer>, mediaType = 'image/png') {
    const ws = memoryWorkspace(files, mediaType)
    return { ...ws, ctx: { ...ctx(), workspace: ws.workspace } as ToolContext }
  }

  function textFields(form: FormData): Record<string, string> {
    return Object.fromEntries([...form.entries()].filter((e): e is [string, string] => typeof e[1] === 'string'))
  }

  it('tiers attaching and editing as write, removing as outward, and covers every attachment write', () => {
    expect(tool('order_attach').risk).toBe('write')
    expect(tool('order_attachment_update').risk).toBe('write')
    expect(tool('order_attachment_delete').risk).toBe('outward')
    expect(Object.keys(tool('order_attach').shape)).toEqual(expect.arrayContaining(['workspace_path', 'workspace_sha256']))
    const routes = ALL_TOOLS.flatMap((t) => t.routes)
    for (const operation of [
      'POST /api/v1/orders/{order_id}/attachments',
      'POST /api/v1/orders/{order_id}/items/{item_id}/attachments',
      'PATCH /api/v1/orders/{order_id}/attachments/{attachment_id}',
      'DELETE /api/v1/orders/{order_id}/attachments/{attachment_id}',
      'PUT /api/v1/orders/{order_id}/items/{item_id}/delivered',
    ]) {
      expect(routes).toContain(operation)
      expect(NOT_A_TOOL.map((n) => n.operation)).not.toContain(operation)
    }
  })

  it('streams a workspace file onto an item as a command, with its role and caption', async () => {
    const seen: { key: string | null; fields: Record<string, string>; file: { name: string; size: number } }[] = []
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/attachments`, async ({ request }) => {
        const form = await request.formData()
        const file = form.get('file') as File
        seen.push({ key: request.headers.get('Idempotency-Key'), fields: textFields(form), file: { name: file.name, size: file.size } })
        return HttpResponse.json({ id: ATTACHMENT, order_id: ORDER, item_id: ITEM, filename: file.name })
      }),
    )
    const { ctx: c, ref } = withWorkspace({ 'photos/finished.png': Buffer.from('png bytes') })
    const result = await tool('order_attach').execute(
      { order_id: ORDER, item_id: ITEM, ...ref('photos/finished.png'), role: 'finished', caption: 'Done' },
      c,
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]!.key).toBeTruthy()
    expect(seen[0]!.fields).toEqual({ role: 'finished', caption: 'Done' })
    expect(seen[0]!.file).toEqual({ name: 'finished.png', size: 9 })
    expect(firstText(result)).toMatchObject({
      id: ATTACHMENT,
      workspace_file: { path: 'photos/finished.png', size_bytes: 9, media_type: 'image/png' },
    })
  })

  it('attaches to the order itself without an item, under the filename given', async () => {
    let name = ''
    let fields: Record<string, string> = {}
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/attachments`, async ({ request }) => {
        const form = await request.formData()
        name = (form.get('file') as File).name
        fields = textFields(form)
        return HttpResponse.json({ id: ATTACHMENT, order_id: ORDER, item_id: null })
      }),
    )
    const { ctx: c, ref } = withWorkspace({ 'downloads/x.bin': Buffer.from('%PDF-1.7') }, 'application/pdf')
    await tool('order_attach').execute({ order_id: ORDER, ...ref('downloads/x.bin'), filename: 'drawing.pdf' }, c)
    expect(name).toBe('drawing.pdf')
    expect(fields).toEqual({})
  })

  it('attaches to a fulfilment attempt of an item (#4251)', async () => {
    const ATTEMPT = 'f0000000-1111-4222-8333-944455556666'
    let hit = false
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/fulfilments/${ATTEMPT}/attachments`, () => {
        hit = true
        return HttpResponse.json({ id: ATTACHMENT, order_id: ORDER, item_id: ITEM, fulfilment_id: ATTEMPT })
      }),
    )
    const { ctx: c, ref } = withWorkspace({ 'done.png': Buffer.from('png bytes') })
    await tool('order_attach').execute({ order_id: ORDER, item_id: ITEM, fulfilment_id: ATTEMPT, ...ref('done.png') }, c)
    expect(hit).toBe(true)
    const { ctx: c2, ref: ref2 } = withWorkspace({ 'done.png': Buffer.from('png bytes') })
    await expect(tool('order_attach').execute({ order_id: ORDER, fulfilment_id: ATTEMPT, ...ref2('done.png') }, c2)).rejects.toThrow(
      'item_id',
    )
  })

  it('refuses a file that changed since it was read, before anything is sent', async () => {
    const { ctx: c } = withWorkspace({ 'a.png': Buffer.from('x') })
    await expect(
      tool('order_attach').execute({ order_id: ORDER, workspace_path: 'a.png', workspace_sha256: 'b'.repeat(64) }, c),
    ).rejects.toThrow('changed since it was read')
  })

  it('captions, re-roles, marks delivered and removes an attachment through their routes', async () => {
    const calls: string[] = []
    server.use(
      http.patch(`${BACKEND}/api/v1/orders/${ORDER}/attachments/${ATTACHMENT}`, async ({ request }) => {
        calls.push(`PATCH ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: ATTACHMENT, caption: 'Packed', role: 'packed' })
      }),
      http.put(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/delivered`, async ({ request }) => {
        calls.push(`DELIVERED ${JSON.stringify(await request.json())}`)
        return HttpResponse.json({ id: ITEM, delivered_attachment_id: ATTACHMENT })
      }),
      http.delete(`${BACKEND}/api/v1/orders/${ORDER}/attachments/${ATTACHMENT}`, () => {
        calls.push('DELETE')
        return new HttpResponse(null, { status: 204 })
      }),
    )
    const edited = await tool('order_attachment_update').execute(
      { order_id: ORDER, attachment_id: ATTACHMENT, caption: 'Packed', role: 'packed' },
      ctx(),
    )
    expect(firstText(edited)).toEqual({ attachment: { id: ATTACHMENT, caption: 'Packed', role: 'packed' } })
    const marked = await tool('order_attachment_update').execute(
      { order_id: ORDER, attachment_id: ATTACHMENT, item_id: ITEM, delivered: true },
      ctx(),
    )
    expect(firstText(marked)).toEqual({ item: { id: ITEM, delivered_attachment_id: ATTACHMENT } })
    await tool('order_attachment_update').execute({ order_id: ORDER, attachment_id: ATTACHMENT, item_id: ITEM, delivered: false }, ctx())
    const gone = await tool('order_attachment_delete').execute({ order_id: ORDER, attachment_id: ATTACHMENT }, ctx())
    expect(firstText(gone)).toEqual({ deleted: ATTACHMENT })
    expect(calls).toEqual([
      'PATCH {"caption":"Packed","role":"packed"}',
      `DELIVERED {"attachment_id":"${ATTACHMENT}"}`,
      'DELIVERED {"attachment_id":null}',
      'DELETE',
    ])
    await expect(tool('order_attachment_update').execute({ order_id: ORDER, attachment_id: ATTACHMENT }, ctx())).rejects.toThrow(
      'nothing to change',
    )
    await expect(
      tool('order_attachment_update').execute({ order_id: ORDER, attachment_id: ATTACHMENT, delivered: true }, ctx()),
    ).rejects.toThrow('item_id')
  })
})

describe('design revisions (#5280)', () => {
  const C = 'a'.repeat(40)
  const REVISION = '5e0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b'
  const ATT = 'ad000000-1111-4222-8333-944455556666'
  const OPERATION = 'op000000-1111-4222-8333-944455556666'

  function withWorkspace(files: Record<string, Buffer>) {
    const ws = memoryWorkspace(files, 'image/png')
    return { ...ws, ctx: { ...ctx(), workspace: ws.workspace } as ToolContext }
  }

  it('order_item_revision_add posts the reference and note', async () => {
    let body: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/revisions`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ id: REVISION, status: 'draft' }, { status: 201 })
      }),
    )
    await tool('order_item_revision_add').execute(
      { order_id: ORDER, item_id: ITEM, reference: { slug: 'demo', commit: C, inputs: {} }, note: 'v2' },
      ctx(),
    )
    expect(body).toEqual({ reference: { slug: 'demo', commit: C, inputs: {} }, note: 'v2' })
  })

  it('revises an accepted item on its own route, as an outward step (#5350)', async () => {
    let body: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/revisions/after-acceptance`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ id: REVISION, number: 2 }, { status: 201 })
      }),
    )
    const revise = tool('order_item_revision_add_after_acceptance')
    expect(revise.risk).toBe('outward')
    expect(revise.routes).toEqual(['POST /api/v1/orders/{order_id}/items/{item_id}/revisions/after-acceptance'])
    // order_item_revision_add keeps the plain route and stays `write`.
    expect(tool('order_item_revision_add').routes).toEqual(['POST /api/v1/orders/{order_id}/items/{item_id}/revisions'])
    const result = await revise.execute(
      { order_id: ORDER, item_id: ITEM, output_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', filaments: { '0': null }, note: 'v3' },
      ctx(),
    )
    expect(body).toEqual({ note: 'v3', output_id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', filaments: { '0': null } })
    expect(firstText(result)).toEqual({ id: REVISION, number: 2 })
    expect(revise.summarize?.({ order_id: ORDER, item_id: ITEM } as never)).toBe(
      `Revise the design of accepted item ${ITEM} of order ${ORDER}`,
    )
  })

  it('names item_partly_fulfilled in the after-acceptance revision, and order_get passes `stale` through (#5592, #5598)', async () => {
    const revise = tool('order_item_revision_add_after_acceptance')
    expect(revise.description).toContain('`item_partly_fulfilled` once an attempt of it is accepted')
    expect(revise.description).toContain('cancel the item and add one with the new design')
    // order_item_fulfil tells the model that order_get marks an attempt of the old design.
    expect(tool('order_item_fulfil').description).toContain('order_get marks such an attempt `stale: true`')
    const attempts = [
      { id: 'f1', attempt: 1, purpose: 'production', accepted_at: null, stale: true },
      { id: 'f2', attempt: 2, purpose: 'production', accepted_at: null, stale: false },
    ]
    server.use(
      http.get(`${BACKEND}/api/v1/orders/${ORDER}`, () =>
        HttpResponse.json({ order: { id: ORDER }, items: [{ id: ITEM, fulfilments: attempts }] }),
      ),
    )
    const read = firstText(await tool('order_get').execute({ order_id: ORDER }, ctx())) as {
      items: { fulfilments: { id: string; stale: boolean }[] }[]
    }
    expect(read.items[0]!.fulfilments.map((f) => [f.id, f.stale])).toEqual([
      ['f1', true],
      ['f2', false],
    ])
  })

  it('tiers the revision tools', () => {
    expect(tool('order_item_revision_send').risk).toBe('outward')
    expect(tool('order_item_revision_add').risk).toBe('write')
    expect(
      tool('order_item_revision_send').summarize?.({ order_id: ORDER, item_id: ITEM, revision_id: REVISION } as never),
    ).toBe(`Send revision ${REVISION} of item ${ITEM} (order ${ORDER}) to the customer`)
  })

  it('order_item_revision_send posts the send', async () => {
    let hit = false
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/revisions/${REVISION}/send`, () => {
        hit = true
        return HttpResponse.json({ id: REVISION, status: 'sent' })
      }),
    )
    await tool('order_item_revision_send').execute({ order_id: ORDER, item_id: ITEM, revision_id: REVISION }, ctx())
    expect(hit).toBe(true)
  })

  it('order_item_print with test_revision_id posts the test print', async () => {
    let path = ''
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/revisions/${REVISION}/test-print`, ({ request }) => {
        path = new URL(request.url).pathname
        return HttpResponse.json({ id: OPERATION, status: 'running' }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/operations/${OPERATION}`, () =>
        HttpResponse.json({ id: OPERATION, status: 'succeeded', result: { id: 'f1' } }),
      ),
    )
    await tool('order_item_print').execute(
      {
        order_id: ORDER,
        item_id: ITEM,
        test_revision_id: REVISION,
        printer_id: 1,
        filament_plan: { slots: [] },
        choices: { nozzles: [{ size: '0.4' }] },
      },
      ctx(),
    )
    expect(path).toBe(`/api/v1/orders/${ORDER}/items/${ITEM}/revisions/${REVISION}/test-print`)
  })

  it('order_attach with revision_id posts to the revision, with the attempt as a field', async () => {
    let fields: Record<string, string> = {}
    server.use(
      http.post(`${BACKEND}/api/v1/orders/${ORDER}/items/${ITEM}/revisions/${REVISION}/attachments`, async ({ request }) => {
        const form = await request.formData()
        fields = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string')) as Record<string, string>
        return HttpResponse.json({ id: ATT })
      }),
    )
    const bytes = Buffer.from('png bytes')
    const { ctx: c, ref } = withWorkspace({ 'render.png': bytes })
    await tool('order_attach').execute(
      { order_id: ORDER, item_id: ITEM, revision_id: REVISION, fulfilment_id: 'f1', role: 'render', ...ref('render.png') },
      c,
    )
    expect(fields).toEqual({ role: 'render', fulfilment_id: 'f1' })
    const { ctx: c2, ref: ref2 } = withWorkspace({ 'render.png': bytes })
    await expect(
      tool('order_attach').execute({ order_id: ORDER, revision_id: REVISION, ...ref2('render.png') }, c2),
    ).rejects.toThrow('item_id')
  })

  it('leaves the answer and to-model to the people', () => {
    const left = NOT_A_TOOL.map((n) => n.operation)
    expect(left).toContain('POST /api/v1/orders/{order_id}/items/{item_id}/revisions/{revision_id}/answer')
    expect(left).toContain('POST /api/v1/orders/{order_id}/attachments/{attachment_id}/to-model')
  })
})
