import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { AccessResolver } from '../src/access/resolver.js'
import { tiersUpTo } from '../src/auth/principal.js'
import { invoiceImportPrompt } from '../src/filament/invoiceImportPrompt.js'
import { BuiltInTools, builtInPolicy, builtInToolSets } from '../src/plugins/builtInTools.js'
import { flowToolTiers } from '../src/temporal/flowTools.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { SessionError } from '../src/sessions/manager.js'
import { effectiveTool, ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'
import { memoryAccess, rowsFromOverrides } from './support/memoryAccess.js'

// The purchasing tools for every item (#9006, K3 plan Task 15): each on its
// `/api/v1/inventory/*` route (backend/scadbuddy/api/inventory_purchasing.py, api/inventory.py),
// and the filament and `inventory_offer_*` names as aliases for one release (R-K3-8, #9011).

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const INV = `${BACKEND}/api/v1/inventory`
const SUPPLIER = 'ab740000-0000-4000-8000-000000009001'
const ITEM = 'ab700000-0000-4000-8000-000000009002'
const OFFER = 'ab730000-0000-4000-8000-000000009003'
const PRICE = 'ab760000-0000-4000-8000-000000009004'
const INVOICE = 'ab770000-0000-4000-8000-000000009005'
const LINE = 'ab780000-0000-4000-8000-000000009006'
const SHOP = 'ab790000-0000-4000-8000-000000009007'

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(callKey?: string): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal: new AbortController().signal,
    ...(callKey === undefined ? {} : { callKey }),
  }
}

/** Every request the backend sees, as `METHOD path`, answered with a body any tool takes. */
function record(): string[] {
  const seen: string[] = []
  server.use(
    http.all(`${INV}/*`, ({ request }) => {
      seen.push(`${request.method} ${new URL(request.url).pathname}`)
      if (request.method === 'DELETE' && !new URL(request.url).pathname.endsWith('/shopping-list')) return new HttpResponse(null, { status: 204 })
      return HttpResponse.json({ id: 'x', removed: 0, items: [], offers: [], prices: [], invoices: [] })
    }),
  )
  return seen
}

/** Runs a tool past its gate: confirm and amend are `outward`, and runTool would park them. */
const run = (t: Tool, input: Record<string, unknown>, c: ToolContext) => t.execute(input, c)

const ALIAS = /^Alias of `([a-z_]+)` for one release/

/** Each generic tool, and an input that reaches each of its routes. */
const CALLS: Record<string, Record<string, unknown>[]> = {
  supplier_list: [{}, { supplier_id: SUPPLIER }],
  supplier_upsert: [{ fields: { name: 'Shop' } }, { supplier_id: SUPPLIER, fields: { note: 'n' } }],
  supplier_stats: [{}],
  offer_list: [{ item_id: ITEM }, { supplier_id: SUPPLIER }, { offer_id: OFFER }],
  offer_upsert: [{ fields: { item_id: ITEM, supplier_id: SUPPLIER, sku: 'N3' } }, { offer_id: OFFER, fields: { note: 'n' }, archived: true }],
  price_list: [{ offer_id: OFFER }, { item_id: ITEM }],
  price_add: [{ offer_id: OFFER, price: '4.99' }],
  price_delete: [{ price_id: PRICE }],
  price_sheet: [{ supplier_id: SUPPLIER }],
  invoice_list: [{}],
  invoice_get: [{ invoice_id: INVOICE }],
  invoice_candidates: [{ invoice_id: INVOICE }, { invoice_id: INVOICE, new_lines: [{ description: 'Hooks' }] }],
  invoice_upsert: [{ fields: { supplier_id: SUPPLIER } }, { invoice_id: INVOICE, fields: { note: 'n' }, lines: [] }],
  invoice_confirm: [{ invoice_id: INVOICE }],
  invoice_amend: [{ invoice_id: INVOICE, subtotal: '10' }],
  invoice_receive_owed: [{ invoice_id: INVOICE, line_id: LINE, units: 2 }],
  invoice_line_links_set: [{ line_id: LINE, links: [{ entity: `printer:${ITEM}` }] }],
  invoice_delete: [{ invoice_id: INVOICE }],
  invoice_review: [{}],
  shopping_list: [{}],
  shopping_add: [{ item_id: ITEM }],
  shopping_update: [{ shopping_id: SHOP, status: 'purchased' }],
  shopping_remove: [{ shopping_id: SHOP }, { clear: 'purchased' }],
  purchasing_metrics: [{}],
  cost_per_unit: [{ price: '20', pack_size: '1000', uom: 'g' }],
}

describe('purchasing tools', () => {
  it('pages the invoices and the offers by the last id read (#11027)', async () => {
    const asked: string[] = []
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-00000000000${i + 1}` }))
    server.use(
      http.get(`${INV}/invoices`, ({ request }) => {
        asked.push(new URL(request.url).search)
        const after = new URL(request.url).searchParams.get('after')
        return HttpResponse.json({ invoices: after === null ? rows(3) : rows(1), total: 4 })
      }),
      http.get(`${INV}/suppliers/${SUPPLIER}/offers`, ({ request }) => (asked.push(new URL(request.url).search), HttpResponse.json({ offers: rows(2), total: 2 }))),
    )
    const first = firstText(await run(tool('invoice_list'), { status: 'draft', limit: 2 }, ctx('session-1:call-1'))) as {
      invoices: { id: string }[]
      next_cursor: string | null
      total: number
    }
    expect(first.invoices.map((i) => i.id)).toEqual(rows(2).map((r) => r.id))
    expect(first.total).toBe(4)
    expect(first.next_cursor).not.toBeNull()
    await run(tool('invoice_list'), { status: 'draft', limit: 2, cursor: first.next_cursor }, ctx('session-1:call-1'))
    expect(asked).toEqual(['?status=draft&limit=3', `?status=draft&limit=3&after=${rows(2)[1]!.id}`])
    const offers = firstText(await run(tool('offer_list'), { supplier_id: SUPPLIER, limit: 5 }, ctx('session-1:call-1'))) as { offers: unknown[]; next_cursor: string | null; total: number }
    expect([offers.offers.length, offers.next_cursor, offers.total]).toEqual([2, null, 2])
    expect(asked[2]).toBe('?archived=false&limit=6')
    await expect(run(tool('offer_list'), { offer_id: OFFER, limit: 5 }, ctx('session-1:call-1'))).rejects.toThrow('not an offer')
  })

  it("pages an item's offers by the last id read and keeps the total (#11041)", async () => {
    const asked: string[] = []
    const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-00000000000${from + i}` }))
    server.use(
      http.get(`${INV}/items/${ITEM}/offers`, ({ request }) => {
        asked.push(new URL(request.url).search)
        const after = new URL(request.url).searchParams.get('after')
        return HttpResponse.json({ offers: after === null ? rows(1, 3) : rows(3, 1), total: 3 })
      }),
    )
    type Page = { offers: { id: string }[]; next_cursor: string | null; total: number }
    const first = firstText(await run(tool('offer_list'), { item_id: ITEM, limit: 2 }, ctx('session-1:call-1'))) as Page
    expect([first.offers.map((o) => o.id), first.total]).toEqual([rows(1, 2).map((r) => r.id), 3])
    expect(first.next_cursor).not.toBeNull()
    const second = firstText(await run(tool('offer_list'), { item_id: ITEM, limit: 2, cursor: first.next_cursor }, ctx('session-1:call-1'))) as Page
    expect([second.offers.map((o) => o.id), second.next_cursor, second.total]).toEqual([rows(3, 1).map((r) => r.id), null, 3])
    expect(asked).toEqual(['?archived=false&limit=3', `?archived=false&limit=3&after=${rows(1, 2)[1]!.id}`])
  })

  it('has every tool the plan names, each on the /api/v1/inventory routes only', () => {
    for (const name of Object.keys(CALLS)) {
      const t = tool(name)
      expect(t.routes.length, name).toBeGreaterThan(0)
      for (const route of t.routes) expect(route, name).toMatch(/^[A-Z]+ \/api\/v1\/inventory\//)
    }
  })

  it.each(Object.entries(CALLS))('%s reaches each of its routes', async (name, inputs) => {
    const seen = record()
    for (const input of inputs) await run(tool(name), input, ctx('session-1:call-1'))
    const routes = tool(name).routes.map((r) => r.replace(/\{[a-z_]+\}/g, '[^/]+'))
    for (const one of seen) expect(routes.some((r) => new RegExp(`^${r}$`).test(one))).toBe(true)
    expect(seen.length).toBeGreaterThan(0)
  })

  it('every alias calls its tool\'s route', async () => {
    const aliases = ALL_TOOLS.filter((t) => ALIAS.test(t.description))
    expect(aliases.map((t) => t.name).sort()).toEqual(
      [
        'filament_supplier_list',
        'filament_supplier_upsert',
        'filament_supplier_stats',
        'filament_product_list',
        'filament_product_upsert',
        'filament_price_list',
        'filament_price_add',
        'filament_price_delete',
        'filament_price_sheet',
        'filament_invoice_list',
        'filament_invoice_get',
        'filament_invoice_candidates',
        'filament_invoice_upsert',
        'filament_invoice_confirm',
        'filament_invoice_delete',
        'filament_shopping_list',
        'filament_shopping_add',
        'filament_shopping_update',
        'filament_shopping_remove',
        'filament_purchasing_metrics',
        'filament_cost_per_kg',
        'inventory_offer_list',
        'inventory_offer_upsert',
        'inventory_offer_price_add',
      ].sort(),
    )
    for (const alias of aliases) {
      const target = tool(ALIAS.exec(alias.description)![1]!)
      expect(alias.routes, alias.name).toEqual(target.routes)
      expect(alias.risk, alias.name).toBe(target.risk)
      expect(alias.gated, alias.name).toBe(target.gated)
      for (const input of CALLS[target.name]!) {
        const viaAlias = record()
        await run(alias, input, ctx('session-1:alias'))
        server.resetHandlers()
        const viaTool = record()
        await run(target, input, ctx('session-1:alias'))
        server.resetHandlers()
        expect(viaAlias, alias.name).toEqual(viaTool)
        expect(viaAlias.length, alias.name).toBeGreaterThan(0)
      }
    }
  })

  it('invoice_confirm sends one key', async () => {
    const keys: (string | null)[] = []
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/confirm`, ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        return HttpResponse.json({ id: INVOICE, status: 'confirmed', lines: [], new_type_ids: [] })
      }),
    )
    expect(tool('invoice_confirm').risk).toBe('outward')
    expect(tool('invoice_confirm').gated).toBe(true)
    await run(tool('invoice_confirm'), { invoice_id: INVOICE }, ctx('session-1:confirm'))
    await run(tool('invoice_confirm'), { invoice_id: INVOICE }, ctx('session-1:confirm'))
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(/^[0-9a-f]{64}:confirm$/)
    expect(keys[1]).toBe(keys[0])
  })

  it('says a write that runs past 15 s still runs, and never sends it again', async () => {
    let calls = 0
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/amend`, () => {
        calls += 1
        return HttpResponse.json({ id: 'op-1', status: 'running' }, { status: 202 })
      }),
    )
    const out = firstText(await run(tool('invoice_amend'), { invoice_id: INVOICE, subtotal: '10' }, ctx('session-1:amend'))) as Record<string, unknown>
    expect(out).toMatchObject({ still_running: true, operation_id: 'op-1' })
    expect(calls).toBe(1)
  })

  it('says an offer or price write that runs past 15 s still runs, and sends nothing after it', async () => {
    const sent: string[] = []
    const running = ({ request }: { request: Request }) => {
      sent.push(`${request.method} ${new URL(request.url).pathname}`)
      return HttpResponse.json({ id: 'op-2', status: 'running' }, { status: 202 })
    }
    server.use(http.post(`${INV}/offers/${OFFER}/prices`, running), http.patch(`${INV}/offers/${OFFER}`, running), http.post(`${INV}/offers/${OFFER}/archive`, running))
    const price = firstText(await run(tool('price_add'), { offer_id: OFFER, price: '19.99' }, ctx('session-1:price'))) as Record<string, unknown>
    expect(price).toMatchObject({ still_running: true, operation_id: 'op-2' })
    const offer = firstText(await run(tool('offer_upsert'), { offer_id: OFFER, fields: { note: 'x' }, archived: true }, ctx('session-1:offer'))) as Record<string, unknown>
    expect(offer).toMatchObject({ still_running: true, operation_id: 'op-2' })
    expect(sent).toEqual([`POST /api/v1/inventory/offers/${OFFER}/prices`, `PATCH /api/v1/inventory/offers/${OFFER}`])
  })

  it('an old name refuses an old field by name, and a parked old call fails the same way', async () => {
    const seen = record()
    await expect(tool('filament_supplier_list').execute({ include_archived: true }, ctx())).rejects.toThrow('`include_archived`')
    await expect(tool('filament_invoice_upsert').prepareApproval({ invoice_id: INVOICE, fields: {}, update_spool_ids: [] }, ctx())).rejects.toThrow(
      'filament_invoice_upsert is now `invoice_upsert`, which does not take `update_spool_ids`',
    )
    expect(seen).toHaveLength(0)
  })

  it('an old name names an old line field once, however many lines send it, and takes a line of the new shape', async () => {
    const seen = record()
    const old = { description: 'PLA', quantity: 1, unit_price: '20.00', type_id: ITEM }
    await expect(tool('filament_invoice_upsert').execute({ invoice_id: INVOICE, lines: [old, old] }, ctx())).rejects.toThrow(
      'filament_invoice_upsert is now `invoice_upsert`, which does not take `lines[].type_id`: see its input',
    )
    expect(seen).toHaveLength(0)
    const line = { description: 'PLA', quantity: 1, unit_price: '20.00', kind: 'stock', item_id: ITEM, adopt_ids: [] }
    expect(tool('filament_invoice_upsert').parse({ invoice_id: INVOICE, lines: [line] }).lines).toEqual([line])
  })

  // Each old field a saved call may still send, and its refusal, for #9011's removal notes.
  it.each([
    ['filament_price_list', 'price_list', { type_id: ITEM }, 'type_id'],
    ['filament_shopping_add', 'shopping_add', { type_id: ITEM }, 'type_id'],
    ['filament_invoice_upsert', 'invoice_upsert', { invoice_id: INVOICE, fields: {}, update_spool_ids: [] }, 'update_spool_ids'],
    ['filament_cost_per_kg', 'cost_per_unit', { price: '20', net_weight_g: 1000 }, 'net_weight_g'],
    [
      'filament_invoice_upsert',
      'invoice_upsert',
      { invoice_id: INVOICE, lines: [{ description: 'PLA', quantity: 1, unit_price: '20.00', type_id: ITEM }] },
      'lines[].type_id',
    ],
    [
      'filament_invoice_upsert',
      'invoice_upsert',
      { invoice_id: INVOICE, lines: [{ description: 'PLA', quantity: 1, unit_price: '20.00', supplier_product_id: OFFER }] },
      'lines[].supplier_product_id',
    ],
    [
      'filament_invoice_upsert',
      'invoice_upsert',
      { invoice_id: INVOICE, lines: [{ description: 'PLA', quantity: 1, unit_price: '20.00', proposed_type: {} }] },
      'lines[].proposed_type',
    ],
    [
      'filament_invoice_upsert',
      'invoice_upsert',
      { invoice_id: INVOICE, lines: [{ description: 'PLA', quantity: 1, unit_price: '20.00', update_spool_ids: [] }] },
      'lines[].update_spool_ids',
    ],
    ['inventory_offer_upsert', 'offer_upsert', { fields: { type_id: ITEM } }, 'fields.type_id'],
  ] as const)('%s refuses the old field of %s by name', async (alias, target, args, field) => {
    const seen = record()
    await expect(tool(alias).execute(args, ctx())).rejects.toThrow(`${alias} is now \`${target}\`, which does not take \`${field}\`: see its input`)
    expect(seen).toHaveLength(0)
  })

  it('answers invoice_candidates with each adoptable spool\'s page', async () => {
    const SPOOL = 'ab7a0000-0000-4000-8000-00000000900a'
    server.use(http.get(`${INV}/invoices/${INVOICE}/candidates`, () => HttpResponse.json({ lines: [{ position: 1, items: [], adopt: [{ spool_id: SPOOL, lot_id: null, unit_id: null, item_id: ITEM, costed: true, archived: false, invoice_line_id: null }] }] })))
    for (const name of ['invoice_candidates', 'filament_invoice_candidates']) {
      const answer = firstText(await tool(name).execute({ invoice_id: INVOICE }, ctx())) as { lines: { adopt: Record<string, unknown>[] }[] }
      expect(answer.lines[0]!.adopt[0], name).toMatchObject({ spool_id: SPOOL, spool_ui_path: `/filament/spools/${SPOOL}` })
    }
  })

  it('reads the candidates of an amend\'s new lines with a POST of the lines (#9277)', async () => {
    let sent: unknown = null
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/candidates`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ candidates: [{ position: 3, items: [], adopt: [] }] })
      }),
    )
    const answer = firstText(await tool('invoice_candidates').execute({ invoice_id: INVOICE, new_lines: [{ description: 'Hooks', item_id: ITEM }] }, ctx())) as { candidates: { position: number }[] }
    expect(sent).toEqual({ lines: [{ description: 'Hooks', item_id: ITEM }] })
    expect(answer.candidates[0]!.position).toBe(3)
  })

  it('never lets the model set the import link (#6267)', async () => {
    const seen = record()
    await expect(tool('invoice_upsert').execute({ invoice_id: INVOICE, fields: { import_run_id: 'x' } }, ctx())).rejects.toThrow('import_run_id')
    expect(seen).toHaveLength(0)
  })

  it('the prompt names no filament-only tool', () => {
    const prompt = invoiceImportPrompt(INVOICE)
    for (const alias of ALL_TOOLS.filter((t) => ALIAS.test(t.description))) expect(prompt, alias.name).not.toContain(alias.name)
    for (const name of ['invoice_get', 'invoice_upsert', 'invoice_candidates', 'offer_list', 'invoice_confirm']) expect(prompt).toContain(name)
    expect(prompt).toMatch(/any kind/i)
    expect(prompt).toMatch(/not filament is made only at the person's yes/i)
    expect(prompt).toContain('`purchasing` skill')
  })
})

// The behaviour the filament tools had (#6266), on the generic tools and routes.
describe('purchasing tool behaviour', () => {
  it('reads one supplier, with its page', async () => {
    server.use(http.get(`${INV}/suppliers/${SUPPLIER}`, () => HttpResponse.json({ id: SUPPLIER })))
    expect(firstText(await run(tool('supplier_list'), { supplier_id: SUPPLIER }, ctx()))).toEqual({ id: SUPPLIER, ui_path: `/inventory/suppliers/${SUPPLIER}` })
  })

  it('adds a supplier with its fields and edits one with archived; refuses archived without an id', async () => {
    const seen: unknown[] = []
    server.use(
      http.post(`${INV}/suppliers`, async ({ request }) => {
        seen.push(await request.json())
        return HttpResponse.json({ id: SUPPLIER }, { status: 201 })
      }),
      http.patch(`${INV}/suppliers/${SUPPLIER}`, async ({ request }) => {
        seen.push(await request.json())
        return HttpResponse.json({ id: SUPPLIER })
      }),
    )
    await run(tool('supplier_upsert'), { fields: { name: 'Acme', website: 'https://acme.test', note: null } }, ctx())
    await run(tool('supplier_upsert'), { supplier_id: SUPPLIER, fields: { note: 'x' }, archived: true }, ctx())
    expect(seen).toEqual([{ name: 'Acme', website: 'https://acme.test', note: null }, { note: 'x', archived: true }])
    await expect(run(tool('supplier_upsert'), { fields: { name: 'A' }, archived: true }, ctx())).rejects.toThrow('archived needs a supplier_id')
  })

  it('lists prices by offer or by item, never neither', async () => {
    server.use(
      http.get(`${INV}/offers/${OFFER}/prices`, () => HttpResponse.json({ prices: [{ id: 'p' }] })),
      http.get(`${INV}/items/${ITEM}/prices`, () => HttpResponse.json({ prices: [{ id: 'i' }] })),
    )
    expect(firstText(await run(tool('price_list'), { offer_id: OFFER }, ctx()))).toEqual({ prices: [{ id: 'p' }] })
    expect(firstText(await run(tool('price_list'), { item_id: ITEM }, ctx()))).toEqual({ prices: [{ id: 'i' }] })
    await expect(run(tool('price_list'), {}, ctx())).rejects.toThrow('one of')
  })

  it('adds a price as a string, and deletes a manual one answering its id', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(`${INV}/offers/${OFFER}/prices`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: PRICE, price: '21.4000' }, { status: 201 })
      }),
      http.delete(`${INV}/prices/${PRICE}`, () => new HttpResponse(null, { status: 204 })),
    )
    await run(tool('price_add'), { offer_id: OFFER, price: '21.40', on_date: '2026-11-17' }, ctx())
    expect(bodies).toEqual([{ price: '21.40', on_date: '2026-11-17' }])
    expect(firstText(await run(tool('price_delete'), { price_id: PRICE }, ctx()))).toEqual({ deleted: PRICE })
  })

  it('adds an invoice with its lines and edits one by header then lines', async () => {
    const seen: unknown[] = []
    server.use(
      http.post(`${INV}/invoices`, async ({ request }) => {
        seen.push(['POST', await request.json()])
        return HttpResponse.json({ id: INVOICE }, { status: 201 })
      }),
      http.patch(`${INV}/invoices/${INVOICE}`, async ({ request }) => {
        seen.push(['PATCH', await request.json()])
        return HttpResponse.json({ id: INVOICE })
      }),
      http.put(`${INV}/invoices/${INVOICE}/lines`, async ({ request }) => {
        seen.push(['PUT', await request.json()])
        return HttpResponse.json({ id: INVOICE, lines: [] })
      }),
    )
    const line = { description: 'M3 nut', quantity: 2, unit_price: '4.00', kind: 'stock', item_id: ITEM, pack_size: '50' }
    const made = await run(tool('invoice_upsert'), { fields: { supplier_id: SUPPLIER, total: '8.00' }, lines: [line] }, ctx())
    expect(firstText(made)).toEqual({ id: INVOICE, ui_path: `/inventory/invoices/${INVOICE}` })
    await run(tool('invoice_upsert'), { invoice_id: INVOICE, fields: { shipping: '5.00' }, lines: [line] }, ctx())
    expect(seen).toEqual([
      ['POST', { supplier_id: SUPPLIER, total: '8.00', lines: [line] }],
      ['PATCH', { shipping: '5.00' }],
      ['PUT', { lines: [line] }],
    ])
    await expect(run(tool('invoice_upsert'), { invoice_id: INVOICE }, ctx())).rejects.toThrow('give fields or lines')
  })

  it('deletes an invoice draft and answers its id', async () => {
    server.use(http.delete(`${INV}/invoices/${INVOICE}`, () => new HttpResponse(null, { status: 204 })))
    expect(firstText(await run(tool('invoice_delete'), { invoice_id: INVOICE }, ctx()))).toEqual({ deleted: INVOICE })
  })

  it("amends with the header and new lines, and sets a line's links", async () => {
    const seen: unknown[] = []
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/amend`, async ({ request }) => {
        seen.push(await request.json())
        return HttpResponse.json({ id: INVOICE, lines: [], changed: [] })
      }),
      http.put(`${INV}/invoice-lines/${LINE}/links`, async ({ request }) => {
        seen.push(await request.json())
        return HttpResponse.json({ links: [] })
      }),
    )
    await run(tool('invoice_amend'), { invoice_id: INVOICE, subtotal: '171.12', tax: '12.00', respread: true }, ctx())
    await run(tool('invoice_line_links_set'), { line_id: LINE, links: [{ entity: `printer:${ITEM}`, share: '1' }] }, ctx())
    expect(seen).toEqual([{ subtotal: '171.12', tax: '12.00', respread: true }, { links: [{ entity: `printer:${ITEM}`, share: '1' }] }])
    expect(tool('invoice_amend').risk).toBe('outward')
    expect(tool('invoice_line_links_set').risk).toBe('write')
  })

  it('confirms with the values of the lines that cost 0, and with no body when there are none (#9301)', async () => {
    const bodies: string[] = []
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/confirm`, async ({ request }) => {
        bodies.push(await request.text())
        return HttpResponse.json({ id: INVOICE })
      }),
    )
    const zero_cost = [
      { position: 2, offer_value_minor: 1250, type_cost_per_kg: '25.5' },
      { position: 3, offer_value_minor: 499 },
    ]
    await run(tool('invoice_confirm'), { invoice_id: INVOICE, zero_cost }, ctx())
    await run(tool('invoice_confirm'), { invoice_id: INVOICE }, ctx())
    expect(JSON.parse(bodies[0]!)).toEqual({ zero_cost })
    expect(bodies[1]).toBe('')
    expect(tool('invoice_confirm').description).toContain('zero_cost_line_needs_value')
  })

  it('amends with the values of the $0 lines it adds (#9301)', async () => {
    const seen: unknown[] = []
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/amend`, async ({ request }) => {
        seen.push(await request.json())
        return HttpResponse.json({ id: INVOICE, lines: [], changed: [] })
      }),
    )
    const zero_cost = [{ position: 2, offer_value_minor: 1250, type_cost_per_kg: '25.5' }]
    await run(tool('invoice_amend'), { invoice_id: INVOICE, subtotal: '171.12', zero_cost }, ctx())
    expect(seen).toEqual([{ subtotal: '171.12', zero_cost }])
    expect(tool('invoice_amend').description).toContain('zero_cost_line_needs_value')
  })

  it('adds and changes shopping rows by item, and reads the list by status', async () => {
    let status: string | null = null
    const bodies: unknown[] = []
    server.use(
      http.get(`${INV}/shopping-list`, ({ request }) => {
        status = new URL(request.url).searchParams.get('status')
        return HttpResponse.json({ items: [] })
      }),
      http.post(`${INV}/shopping-list`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: SHOP }, { status: 201 })
      }),
      http.patch(`${INV}/shopping-list/${SHOP}`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: SHOP })
      }),
    )
    await run(tool('shopping_list'), { status: 'pending' }, ctx())
    expect(status).toBe('pending')
    expect(firstText(await run(tool('shopping_add'), { item_id: ITEM, quantity_packs: 2 }, ctx()))).toEqual({ id: SHOP, ui_path: '/inventory/shopping-list' })
    await run(tool('shopping_update'), { shopping_id: SHOP, status: 'purchased', note: null }, ctx())
    expect(bodies).toEqual([{ item_id: ITEM, quantity_packs: 2 }, { status: 'purchased', note: null }])
  })

  it('removes one shopping row or clears the list, and never both or neither', async () => {
    let purchasedOnly: string | null = null
    let clears = 0
    server.use(
      http.delete(`${INV}/shopping-list/${SHOP}`, () => new HttpResponse(null, { status: 204 })),
      http.delete(`${INV}/shopping-list`, ({ request }) => {
        clears += 1
        purchasedOnly = new URL(request.url).searchParams.get('purchased_only')
        return HttpResponse.json({ removed: 2 })
      }),
    )
    expect(firstText(await run(tool('shopping_remove'), { shopping_id: SHOP }, ctx()))).toEqual({ removed: 1 })
    expect(firstText(await run(tool('shopping_remove'), { clear: 'purchased' }, ctx()))).toEqual({ removed: 2 })
    expect(purchasedOnly).toBe('true')
    await run(tool('shopping_remove'), { clear: 'all' }, ctx())
    expect(purchasedOnly).toBe('false')
    await expect(run(tool('shopping_remove'), { shopping_id: SHOP, clear: 'all' }, ctx())).rejects.toThrow('one of')
    await expect(run(tool('shopping_remove'), {}, ctx())).rejects.toThrow('one of')
    expect(clears).toBe(2)
  })

  it('asks for a cost per unit with money as decimal strings', async () => {
    let query = new URLSearchParams()
    server.use(
      http.get(`${INV}/cost-per-unit`, ({ request }) => {
        query = new URL(request.url).searchParams
        return HttpResponse.json({ currency: 'USD', cost_per_unit: '0.0321', per: 'kg' })
      }),
    )
    await run(tool('cost_per_unit'), { price: '19.99', tax: '1.40', pack_size: '1000', uom: 'g' }, ctx())
    expect([query.get('price'), query.get('tax'), query.get('pack_size'), query.get('uom')]).toEqual(['19.99', '1.40', '1000', 'g'])
  })
})

// An alias and its tool are one tool to Settings' access overrides (#9006 K3, R-K3-8): an
// override on either name reaches the other, and where both hold one the stricter applies. So an
// alias never weakens a switch or a tier that a person set (#2171).
describe('purchasing aliases and tool access', () => {
  const S = 'builtin:scadbuddy'
  const resolver = (tiers: Record<string, string>, off: string[]) => new AccessResolver(memoryAccess(rowsFromOverrides(S, tiers, off)).access)
  const own = builtInToolSets().find((set) => set.name === 'scadbuddy')!

  it('names its tool in `aliasOf`', () => {
    expect(tool('filament_invoice_confirm').aliasOf).toBe('invoice_confirm')
    expect(tool('inventory_offer_list').aliasOf).toBe('offer_list')
    expect(tool('invoice_confirm').aliasOf).toBeUndefined()
  })

  it('disabling the target disables its alias', async () => {
    const r = resolver({}, ['invoice_confirm'])
    const overrides = r.registryOverrides()
    expect(await overrides.of('filament_invoice_confirm')).toEqual({ disabled: true })
    expect(await overrides.disabled()).toEqual(new Set(['invoice_confirm', 'filament_invoice_confirm']))
    expect(await (await overrides.snapshot!()).of('filament_invoice_confirm')).toEqual({ disabled: true })
    expect(await effectiveTool(tool('filament_invoice_confirm'), { toolOverrides: overrides })).toMatchObject({ disabled: true })
    const flows = await flowToolTiers([tool('filament_invoice_confirm')], { toolOverrides: overrides })
    expect(flows).toEqual([{ name: 'filament_invoice_confirm', tier: 'outward', disabled: true }])
    const policy = builtInPolicy([{ set: own, overrides: (await r.registry()) }])
    expect(policy.disallowed).toContain('mcp__scadbuddy__filament_invoice_confirm')
  })

  it('an override on the old filament name applies to the new tool', async () => {
    const overrides = resolver({ filament_product_list: 'outward' }, ['filament_shopping_remove']).registryOverrides()
    expect(await overrides.of('offer_list')).toEqual({ tier: 'outward', disabled: false })
    // One tool, three names: offer_list's other alias takes it too.
    expect(await overrides.of('inventory_offer_list')).toEqual({ tier: 'outward', disabled: false })
    expect(await overrides.of('shopping_remove')).toEqual({ disabled: true })
    expect(await effectiveTool(tool('offer_list'), { toolOverrides: overrides })).toEqual({ risk: 'outward', gated: true, disabled: false })
  })

  it('an alias takes the stricter tier', async () => {
    const r = resolver({ invoice_get: 'write', filament_invoice_get: 'outward', price_add: 'outward', inventory_offer_price_add: 'read' }, [])
    const overrides = r.registryOverrides()
    for (const name of ['invoice_get', 'filament_invoice_get']) expect(await overrides.of(name)).toEqual({ tier: 'outward', disabled: false })
    for (const name of ['price_add', 'filament_price_add', 'inventory_offer_price_add']) expect(await overrides.of(name)).toEqual({ tier: 'outward', disabled: false })
    const policy = await new BuiltInTools(memoryAccess(rowsFromOverrides(S, { invoice_get: 'write', filament_invoice_get: 'outward' }, [])).access).policy()
    expect(policy.tierOf('mcp__scadbuddy__invoice_get', 'read')).toBe('outward')
  })

  it('takes a lowered tier on one name when the other holds none', async () => {
    expect(await resolver({ invoice_confirm: 'write' }, []).registryOverrides().of('filament_invoice_confirm')).toEqual({ tier: 'write', disabled: false })
    // A tier lowered on the old name before K3 lowers the new tool too: the group is one tool.
    const old = resolver({ filament_invoice_confirm: 'write' }, []).registryOverrides()
    for (const name of ['invoice_confirm', 'filament_invoice_confirm']) expect(await old.of(name)).toEqual({ tier: 'write', disabled: false })
  })

  // R-K3-19: a row that sets a name back to its default counts, so the stricter row wins.
  it('a tier set back to the default on the new name raises the old name\'s lower one', async () => {
    const tiers = { filament_invoice_confirm: 'write', invoice_confirm: 'outward' }
    const r = resolver(tiers, [])
    for (const name of ['invoice_confirm', 'filament_invoice_confirm']) expect(await r.registryOverrides().of(name)).toEqual({ disabled: false })
    expect((await r.registry()).tool_tiers).not.toHaveProperty('filament_invoice_confirm')
    const tools = new BuiltInTools(memoryAccess(rowsFromOverrides(S, tiers, [])).access)
    // Settings shows each name at the tier the gate applies, never the alias's own lower row.
    const shown = (await tools.list()).find((set) => set.name === 'scadbuddy')!
    expect(shown.tool_tiers).not.toHaveProperty('filament_invoice_confirm')
    const lowered = (await new BuiltInTools(memoryAccess(rowsFromOverrides(S, { filament_invoice_confirm: 'write' }, [])).access).list()).find((set) => set.name === 'scadbuddy')!
    expect(lowered.tool_tiers).toMatchObject({ invoice_confirm: 'write', filament_invoice_confirm: 'write' })
  })
})

// #8774 Task 6: the invoice-import flow's two tools. invoice_proposal calls core's proposal
// route (area `invoice-proposals`); invoice_import_claim holds an invoice's import for the
// calling flow run, by the run id of the call's own context.
describe('invoice proposal and import claim (#8774)', () => {
  const RUN = 'ab7a0000-0000-4000-8000-000000009101'
  const HOLDER = 'ab7a0000-0000-4000-8000-000000009102'
  const SESSION = 'ab7a0000-0000-4000-8000-000000009103'

  /** A session row; `hidden` is one the caller may not see (another principal's, Ruling T6-1). */
  type SessionRow = { status: string; archivedAt: string | null; hidden?: boolean }

  /**
   * The session manager's `get` (owner-scoped: a hidden row is not found, as for any id with no
   * row) and `liveness` (owner-blind: missing, ended or live), over rows by id.
   */
  function sessionsOf(rows: Record<string, SessionRow> = {}) {
    return {
      async get(id: string) {
        await Promise.resolve()
        const row = rows[id]
        if (!row || row.hidden) throw new SessionError('not_found', `no session ${id}`)
        return { id, status: row.status, archivedAt: row.archivedAt }
      },
      async liveness(id: string) {
        await Promise.resolve()
        const row = rows[id]
        if (!row) return 'missing'
        return row.archivedAt !== null || row.status === 'done' || row.status === 'failed' ? 'ended' : 'live'
      },
    }
  }

  /** A flow run's call (RUN's), or with `inFlow` false a call from no flow run. */
  function flowCtx(rows: Record<string, SessionRow> = {}, inFlow = true): ToolContext {
    return {
      ...ctx('flow:call-1'),
      sessions: sessionsOf(rows) as never,
      ...(inFlow ? { flowTurn: { run_id: RUN, call_id: 'call-1' } } : {}),
    }
  }

  /** The invoice's read and its conditional PATCH, and the flow runs by id (any other is 404). */
  function claimBackend(held: string | null, runs: Record<string, string> = {}) {
    const state = { held, status: 'draft' as 'draft' | 'confirmed' }
    const patches: Record<string, unknown>[] = []
    /** Runs before a PATCH is applied: a rival that claims between the tool's read and write. */
    const beforePatch: { run: (() => void) | null } = { run: null }
    server.use(
      http.get(`${INV}/invoices/${INVOICE}`, () => HttpResponse.json({ id: INVOICE, status: state.status, import_run_id: state.held, lines: [] })),
      http.patch(`${INV}/invoices/${INVOICE}`, async ({ request }) => {
        const body = (await request.json()) as { import_run_id?: string | null; if_import_run_id?: string | null }
        patches.push(body)
        beforePatch.run?.()
        if (body.if_import_run_id !== state.held) {
          return HttpResponse.json({ detail: "the invoice's import run changed since it was read", code: 'import_run_changed' }, { status: 409 })
        }
        state.held = body.import_run_id ?? null
        return HttpResponse.json({ id: INVOICE, status: state.status, import_run_id: state.held, lines: [] })
      }),
      http.get(`${BACKEND}/api/v1/workflow-runs/:run_id`, ({ params }) => {
        const id = String(params['run_id'])
        const status = runs[id]
        return status === undefined ? HttpResponse.json({ detail: 'No such flow run.' }, { status: 404 }) : HttpResponse.json({ id, status })
      }),
    )
    return { state, patches, beforePatch }
  }

  const claim = async (c: ToolContext, input: Record<string, unknown> = { invoice_id: INVOICE }) =>
    firstText(await run(tool('invoice_import_claim'), input, c)) as Record<string, unknown>

  it('invoice_proposal answers the route as it came', async () => {
    const answer = {
      outcome: 'read',
      reason: null,
      detail: null,
      parser: 'bambu_lab',
      supplier_name: 'Bambu Lab',
      header: { number: 'X-1', invoice_date: '2026-01-02', currency: 'USD', subtotal: '20.00', shipping: '5.00', shipping_tax: '0.40', tax: '2.00', total: '27.00' },
      lines: [{ position: 1, sku: 'A00-K0-1.75-1000-SPL', line: { description: 'PLA Basic', proposed_item: null } }],
    }
    const bodies: unknown[] = []
    server.use(
      http.post(`${INV}/invoices/${INVOICE}/proposal`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(answer)
      }),
    )
    expect(tool('invoice_proposal').risk).toBe('read')
    expect(tool('invoice_proposal').routes).toEqual([])
    expect(firstText(await run(tool('invoice_proposal'), { invoice_id: INVOICE }, ctx()))).toEqual(answer)
    const colours = { '10101': { name: 'Jade White', rgba: ['#FFFFFFFF'] } }
    expect(firstText(await run(tool('invoice_proposal'), { invoice_id: INVOICE, colours }, ctx()))).toEqual(answer)
    expect(bodies).toEqual([{}, { colours }])
  })

  it('invoice_proposal says the area is off on a 404 with no code', async () => {
    server.use(http.post(`${INV}/invoices/${INVOICE}/proposal`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const off = (await run(tool('invoice_proposal'), { invoice_id: INVOICE }, ctx()).catch((e: unknown) => e)) as ToolError
    expect(off).toBeInstanceOf(ToolError)
    expect(off.message).toContain('invoice-proposals')
    // The code the flow script reads from `(HTTP <status>, <code>)`, so the page can say why.
    expect(off.message).toContain('(HTTP 404, proposal_unserved)')
    expect(off.problem).toBe('proposal_unserved')
    // Core's own refusals carry their code (Ruling T4-3): a confirmed invoice, a read still running, no invoice.
    for (const [status, code] of [
      [409, 'invoice_confirmed'],
      [503, 'proposal_pending'],
      [404, 'invoice_not_found'],
    ] as const) {
      server.use(http.post(`${INV}/invoices/${INVOICE}/proposal`, () => HttpResponse.json({ detail: 'refused', code }, { status })))
      const err = (await run(tool('invoice_proposal'), { invoice_id: INVOICE }, ctx()).catch((e: unknown) => e)) as ToolError
      expect(err).toBeInstanceOf(ToolError)
      expect(err.problem).toBe(code)
      expect(err.status).toBe(status)
      expect(err.message).not.toContain('invoice-proposals')
    }
  })

  it('claim takes the run id from the call, never from the input', async () => {
    expect(Object.keys(tool('invoice_import_claim').shape)).toEqual(['invoice_id'])
    expect(tool('invoice_import_claim').risk).toBe('write')
    const b = claimBackend(null)
    expect(await claim(flowCtx(), { invoice_id: INVOICE, run_id: HOLDER, import_run_id: HOLDER })).toEqual({ claimed: true, run_id: RUN })
    expect(b.patches).toEqual([{ import_run_id: RUN, if_import_run_id: null }])
    // The run's own claim again answers claimed, and writes nothing.
    expect(await claim(flowCtx())).toEqual({ claimed: true, run_id: RUN })
    expect(b.patches).toHaveLength(1)
  })

  it('claim refuses outside a flow run', async () => {
    const b = claimBackend(null)
    const outside = (await run(tool('invoice_import_claim'), { invoice_id: INVOICE }, flowCtx({}, false)).catch((e: unknown) => e)) as ToolError
    expect(outside).toBeInstanceOf(ToolError)
    expect(outside.message).toContain('flow run')
    expect(b.patches).toHaveLength(0)
  })

  it('claim refuses while another run is live', async () => {
    for (const status of ['starting', 'running']) {
      const b = claimBackend(HOLDER, { [HOLDER]: status })
      expect(await claim(flowCtx()), status).toEqual({ claimed: false, code: 'import_running', holder: 'run', run_id: HOLDER })
      expect(b.patches).toHaveLength(0)
      server.resetHandlers()
    }
  })

  it('claim refuses while another run waits', async () => {
    const b = claimBackend(HOLDER, { [HOLDER]: 'waiting' })
    expect(await claim(flowCtx())).toEqual({ claimed: false, code: 'import_running', holder: 'run', run_id: HOLDER })
    expect(b.patches).toHaveLength(0)
  })

  it('claim refuses while a session imports', async () => {
    const b = claimBackend(SESSION)
    expect(await claim(flowCtx({ [SESSION]: { status: 'running', archivedAt: null } }))).toEqual({
      claimed: false,
      code: 'import_running',
      holder: 'session',
      session_id: SESSION,
    })
    expect(b.patches).toHaveLength(0)
  })

  // Ruling T6-1: a flow call runs as the run's starter, which may not see a browser's session.
  it('claim refuses while a session it cannot see imports, and does not name that session', async () => {
    const b = claimBackend(SESSION)
    const answer = await claim(flowCtx({ [SESSION]: { status: 'running', archivedAt: null, hidden: true } }))
    expect(answer).toEqual({ claimed: false, code: 'import_running', holder: 'session' })
    expect(answer).not.toHaveProperty('session_id')
    expect(JSON.stringify(answer)).not.toContain(SESSION)
    expect(b.patches).toHaveLength(0)
  })

  it('claim takes over a session it cannot see once that session has ended', async () => {
    for (const [name, row] of [
      ['done', { status: 'done', archivedAt: null, hidden: true }],
      ['failed', { status: 'failed', archivedAt: null, hidden: true }],
      ['archived', { status: 'idle', archivedAt: '2026-12-01T00:00:00Z', hidden: true }],
    ] as const) {
      const b = claimBackend(SESSION)
      expect(await claim(flowCtx({ [SESSION]: row })), name).toEqual({ claimed: true, run_id: RUN })
      expect(b.patches, name).toEqual([{ import_run_id: RUN, if_import_run_id: SESSION }])
      server.resetHandlers()
    }
  })

  it('a claim that answers 202 says to claim again once its operation ends', async () => {
    claimBackend(null)
    server.use(http.patch(`${INV}/invoices/${INVOICE}`, () => HttpResponse.json({ id: 'op-9', status: 'running' }, { status: 202 })))
    const answer = await claim(flowCtx())
    expect(answer).toMatchObject({ still_running: true, operation_id: 'op-9', run_id: RUN })
    expect(answer['note']).toContain('inventory_operation_get')
    expect(answer['note']).toContain('invoice_import_claim again')
    expect(answer['note']).not.toContain('do not call it again')
    expect(tool('invoice_import_claim').description).toContain('then call invoice_import_claim again')
  })

  it('claim takes over a holder with no session row and no run', async () => {
    const b = claimBackend(SESSION)
    expect(await claim(flowCtx())).toEqual({ claimed: true, run_id: RUN })
    expect(b.patches).toEqual([{ import_run_id: RUN, if_import_run_id: SESSION }])
  })

  it('claim takes over a dead session or an ended run', async () => {
    const dead: [string, Record<string, SessionRow>, Record<string, string>][] = [
      ['a done session', { [SESSION]: { status: 'done', archivedAt: null } }, {}],
      ['an archived session', { [SESSION]: { status: 'idle', archivedAt: '2026-12-01T00:00:00Z' } }, {}],
      ['a holder that is gone', {}, {}],
      ['a succeeded run', {}, { [SESSION]: 'succeeded' }],
      ['a failed run', {}, { [SESSION]: 'failed' }],
      ['a terminated run', {}, { [SESSION]: 'terminated' }],
    ]
    for (const [name, rows, runs] of dead) {
      const b = claimBackend(SESSION, runs)
      expect(await claim(flowCtx(rows)), name).toEqual({ claimed: true, run_id: RUN })
      expect(b.patches, name).toEqual([{ import_run_id: RUN, if_import_run_id: SESSION }])
      server.resetHandlers()
    }
  })

  it('claim names the holder that won a race, and refuses a confirmed invoice', async () => {
    const b = claimBackend(null, { [HOLDER]: 'running' })
    b.beforePatch.run = () => {
      b.state.held = HOLDER
    }
    expect(await claim(flowCtx())).toEqual({ claimed: false, code: 'import_running', holder: 'run', run_id: HOLDER })
    server.resetHandlers()
    const confirmed = claimBackend(null)
    confirmed.state.status = 'confirmed'
    const err = (await run(tool('invoice_import_claim'), { invoice_id: INVOICE }, flowCtx()).catch((e: unknown) => e)) as ToolError
    expect(err).toBeInstanceOf(ToolError)
    expect(err.problem).toBe('invoice_confirmed')
    expect(confirmed.patches).toHaveLength(0)
  })
})

// #8778 Task 4: owed units on a line, and their later receive.
describe('owed units (#8778)', () => {
  const RECEIVE = `${INV}/invoices/${INVOICE}/lines/${LINE}/receive-owed`

  it('invoice_receive_owed sends an Idempotency-Key and follows a 202', async () => {
    const seen: { key: string | null; body: unknown }[] = []
    let status = 200
    server.use(
      http.post(RECEIVE, async ({ request }) => {
        seen.push({ key: request.headers.get('Idempotency-Key'), body: await request.json() })
        return HttpResponse.json({ id: status === 202 ? 'op-1' : LINE, owed_units: '0' }, { status })
      }),
    )
    const t = tool('invoice_receive_owed')
    expect(t.risk).toBe('outward')
    const input = { invoice_id: INVOICE, line_id: LINE, units: '2', received_at: '2026-12-05' }
    expect(firstText(await t.execute(input, ctx('call:s:1')))).toMatchObject({ id: LINE })
    expect(seen[0]?.key).toMatch(/^[0-9a-f]{64}:receive-owed$/)
    expect(seen[0]?.body).toEqual({ units: '2', received_at: '2026-12-05' })
    // The same call sends the same key again.
    await t.execute(input, ctx('call:s:1'))
    expect(seen[1]?.key).toBe(seen[0]?.key)
    status = 202
    expect(firstText(await t.execute(input, ctx('call:s:2')))).toMatchObject({ still_running: true, operation_id: 'op-1' })
  })

  it('invoice_upsert takes owed_units on a line', async () => {
    const bodies: unknown[] = []
    server.use(
      http.put(`${INV}/invoices/${INVOICE}/lines`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: INVOICE })
      }),
    )
    const lines = [{ description: 'PLA', quantity: 3, unit_price: '10', received_units: 1, owed_units: 2 }]
    expect(tool('invoice_upsert').parse({ invoice_id: INVOICE, lines }).lines).toEqual(lines)
    await tool('invoice_upsert').execute({ invoice_id: INVOICE, lines }, ctx('call:s:3'))
    expect(bodies).toEqual([{ lines }])
    expect(tool('invoice_upsert').description).toContain('owed_units')
  })
})
