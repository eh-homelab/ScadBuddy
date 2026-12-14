import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { ToolError, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #10489: print_video_produce calls Go core's produce route (`tools/go/core/internal/printrecordings`).

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const RECORDING = '0b5e2f4a-3c1d-4e6f-8a9b-1c2d3e4f5a6b'
const PRODUCE = `${BACKEND}/api/v1/prints/recordings/${RECORDING}/video`
const ROW = { id: RECORDING, video_from: '2026-12-14T10:00:00Z', video_to: '2026-12-14T11:01:00Z' }

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'browser', kind: 'browser', tiers: tiersUpTo('write') },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

const caught = (p: Promise<unknown>) => p.catch((e: unknown) => e) as Promise<ToolError>

describe('print_video_produce', () => {
  it('is a write over core, and sends no body when no bounds are given', async () => {
    const bodies: string[] = []
    server.use(
      http.post(PRODUCE, async ({ request }) => {
        bodies.push(await request.text())
        return HttpResponse.json(ROW)
      }),
    )
    const t = tool('print_video_produce')
    expect(t.risk).toBe('write')
    expect(t.routes).toEqual([])
    expect(firstText(await t.execute({ recording_id: RECORDING }, ctx()))).toEqual(ROW)
    expect(bodies).toEqual([''])
  })

  it('sends the bounds it is given', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(PRODUCE, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(ROW)
      }),
    )
    const bounds = { from: '2026-12-14T10:00:00Z', to: '2026-12-14T10:30:00Z' }
    await tool('print_video_produce').execute({ recording_id: RECORDING, ...bounds }, ctx())
    expect(bodies).toEqual([bounds])
  })

  it("names core's reason when the print still runs", async () => {
    server.use(
      http.post(PRODUCE, () =>
        HttpResponse.json({ status: 409, reason: 'recording_open', detail: 'The print is still running.' }, { status: 409 }),
      ),
    )
    const err = await caught(tool('print_video_produce').execute({ recording_id: RECORDING }, ctx()))
    expect(err).toBeInstanceOf(ToolError)
    expect(err.message).toContain('recording_open')
  })

  it('says the area is off on a 404 with no reason', async () => {
    server.use(http.post(PRODUCE, () => new HttpResponse(null, { status: 404 })))
    const err = await caught(tool('print_video_produce').execute({ recording_id: RECORDING }, ctx()))
    expect(err.message).toContain('print-recordings')
  })
})

// #7331: the timelapse's start and the recording's read.
const TIMELAPSE = `${BACKEND}/api/v1/prints/recordings/${RECORDING}/timelapse`
const ONE = `${BACKEND}/api/v1/prints/recordings/${RECORDING}`

describe('print_timelapse_make', () => {
  it('is a write over core, and asks again only when told to', async () => {
    const bodies: string[] = []
    server.use(
      http.post(TIMELAPSE, async ({ request }) => {
        bodies.push(await request.text())
        return HttpResponse.json({ ...ROW, timelapse_status: 'pending' }, { status: 202 })
      }),
    )
    const t = tool('print_timelapse_make')
    expect(t.risk).toBe('write')
    expect(t.routes).toEqual([])
    expect(firstText(await t.execute({ recording_id: RECORDING }, ctx()))).toEqual({ ...ROW, timelapse_status: 'pending' })
    await t.execute({ recording_id: RECORDING, again: true }, ctx())
    expect(bodies[0]).toBe('')
    expect(JSON.parse(bodies[1] ?? '')).toEqual({ again: true })
  })

  it("names core's reason when the print has no layer changes", async () => {
    server.use(
      http.post(TIMELAPSE, () =>
        HttpResponse.json({ status: 422, reason: 'no_layers', detail: 'This print has no layer changes.' }, { status: 422 }),
      ),
    )
    const err = await caught(tool('print_timelapse_make').execute({ recording_id: RECORDING }, ctx()))
    expect(err.message).toContain('no_layers')
  })
})

describe('get_print_recording', () => {
  it('is a read of one recording', async () => {
    server.use(http.get(ONE, () => HttpResponse.json({ ...ROW, timelapse_status: 'done' })))
    const t = tool('get_print_recording')
    expect(t.risk).toBe('read')
    expect(firstText(await t.execute({ recording_id: RECORDING }, ctx()))).toEqual({ ...ROW, timelapse_status: 'done' })
  })
})
