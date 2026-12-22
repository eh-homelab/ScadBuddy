import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { idempotencyKey, ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #9452: printer_refill_get calls Go core's auto-refill read, printer_refill_set its switch.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const PRINTER = '6a1b0c4e-5d2f-4a77-9a9b-31b598000001'
const ROUTE = `${BACKEND}/api/v1/printers/${PRINTER}/refill`

function tool(name = 'printer_refill_get'): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no ${name}`)
  return t
}

function ctx(tier: 'read' | 'outward' = 'read'): ToolContext {
  return {
    ...services(),
    principal: { id: 'user:https://id.test#me', kind: 'browser', tiers: tiersUpTo(tier) },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

// The H2C's answer, decoded from its report as measured on 2026-12-22.
const SLOT = { ams_id: 3, created: null, material: 'PLA', colour: '#000080', tray_info_idx: 'P56e25b4' }
const ANSWER = {
  printer_id: PRINTER,
  seen_at: '2026-12-22T10:00:00Z',
  format: 'fila_backup',
  enabled: true,
  editable: false,
  groups: [
    {
      extruder: 0,
      tag: null,
      filament_id: 'P56e25b4',
      colours: ['#000080'],
      colour_type: 'single',
      nozzle: null,
      slots: [
        { ...SLOT, slot_id: 0 },
        { ...SLOT, slot_id: 1 },
      ],
    },
  ],
}

describe('printer_refill_get', () => {
  it('is a read tool with no Python route', () => {
    expect(tool().risk).toBe('read')
    expect(tool().routes).toEqual([])
  })

  it("answers core's groups as they came", async () => {
    server.use(http.get(ROUTE, () => HttpResponse.json(ANSWER)))
    expect(firstText(await tool().execute({ printer_id: PRINTER }, ctx()))).toEqual(ANSWER)
  })

  it('says the area is off on a 404 with no reason', async () => {
    server.use(http.get(ROUTE, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const err = (await tool().execute({ printer_id: PRINTER }, ctx()).catch((e: unknown) => e)) as ToolError
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('core area printer-refill')
  })

  it("names core's unknown printer", async () => {
    server.use(
      http.get(ROUTE, () => HttpResponse.json({ detail: 'no printer has this id', reason: 'printer_not_found' }, { status: 404 })),
    )
    const err = (await tool().execute({ printer_id: PRINTER }, ctx()).catch((e: unknown) => e)) as ToolError
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).not.toContain('core area')
    expect(err.status).toBe(404)
    expect(err.untrusted).toContain('no printer has this id')
  })

  it('refuses an id that is no UUID before any call', async () => {
    await expect(async () => tool().execute({ printer_id: 'one' }, ctx())).rejects.toThrow()
  })
})

// Core's id for the switch: lan-command-<printer>-refill-set-<sha256[:32] of the key>.
const COMMAND = `lan-command-${PRINTER}-refill-set-${'c'.repeat(32)}`
const UNCONFIRMED = { replies: [{ confirmed: false, reply: null, received_at: null }] }

describe('printer_refill_set', () => {
  it('is an outward, keyed tool with no Python route', () => {
    const t = tool('printer_refill_set')
    expect(t.risk).toBe('outward')
    expect(t.gated).toBe(true)
    expect(t.routes).toEqual([])
    expect(t.description).toMatch(/refill_not_supported/)
  })

  it("sends core's switch under the call key and answers its outcome", async () => {
    const sent: { key: string | null; body: unknown }[] = []
    server.use(
      http.put(ROUTE, async ({ request }) => {
        sent.push({ key: request.headers.get('Idempotency-Key'), body: await request.json() })
        return HttpResponse.json(UNCONFIRMED)
      }),
    )
    const t = tool('printer_refill_set')
    const call = { ...ctx('outward'), callKey: 'call-9' }
    expect(firstText(await t.execute(t.parse({ printer_id: PRINTER, enabled: false }), call))).toEqual(UNCONFIRMED)
    expect(sent).toEqual([{ key: idempotencyKey(call), body: { enabled: false } }])
  })

  it("follows core's 202 through the command read", async () => {
    server.use(
      http.put(ROUTE, () => HttpResponse.json({ workflow_id: COMMAND }, { status: 202 })),
      http.get(`${BACKEND}/api/v1/printers/${PRINTER}/commands/${COMMAND}`, () => HttpResponse.json(UNCONFIRMED)),
    )
    const t = tool('printer_refill_set')
    const result = await t.execute(t.parse({ printer_id: PRINTER, enabled: true }), { ...ctx('outward'), callKey: 'call-10' })
    expect(firstText(result)).toEqual(UNCONFIRMED)
  })

  it("names core's refusal and says when the area is off", async () => {
    const t = tool('printer_refill_set')
    server.use(
      http.put(ROUTE, () =>
        HttpResponse.json(
          { detail: "H2C's stored report shows no auto-refill", code: 'refill_not_supported', reason: 'refill_not_supported' },
          { status: 409 },
        ),
      ),
    )
    const refused = (await t.execute(t.parse({ printer_id: PRINTER, enabled: true }), ctx('outward')).catch((e: unknown) => e)) as ToolError
    expect(refused).toBeInstanceOf(ToolError)
    expect(refused.status).toBe(409)
    expect(refused.untrusted).toContain('shows no auto-refill')
    server.use(http.put(ROUTE, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const off = (await t.execute(t.parse({ printer_id: PRINTER, enabled: true }), ctx('outward')).catch((e: unknown) => e)) as ToolError
    expect(off.message).toContain('core area printer-refill')
  })
})
