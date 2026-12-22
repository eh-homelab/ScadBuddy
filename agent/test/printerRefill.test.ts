import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #9452: printer_refill_get calls Go core's auto-refill read.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const PRINTER = '6a1b0c4e-5d2f-4a77-9a9b-31b598000001'
const ROUTE = `${BACKEND}/api/v1/printers/${PRINTER}/refill`

function tool(): Tool {
  const t = ALL_TOOLS.find((x) => x.name === 'printer_refill_get')
  if (!t) throw new Error('no printer_refill_get')
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'user:https://id.test#me', kind: 'browser', tiers: tiersUpTo('read') },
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
