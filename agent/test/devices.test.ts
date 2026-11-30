import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo, type Tier } from '../src/auth/principal.js'
import { TOUCHES_NOTHING } from '../src/sessions/touched.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #8244 Task 10: the assistant calls a paired device through Go core's device routes.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const DEVICE = '0b6f3c1e-0000-4000-8000-000000008244'
const CALL = '1c6f3c1e-0000-4000-8000-000000008244'
const READ = '2d6f3c1e-0000-4000-8000-000000008244'
const PENDING = '3e6f3c1e-0000-4000-8000-000000008244'
const ME = 'user:https://id.test#me'

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(max: Tier = 'outward'): ToolContext {
  return {
    ...services(),
    principal: { id: ME, kind: 'browser', tiers: tiersUpTo(max) },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

function call(extra: Record<string, unknown> = {}) {
  return {
    id: CALL,
    device_id: DEVICE,
    method: 'nfc.read',
    args: {},
    caller_kind: 'assistant',
    outcome: 'done',
    created_at: '2026-11-28T10:00:00Z',
    deadline: new Date(Date.now() + 60_000).toISOString(),
    sent_at: '2026-11-28T10:00:00Z',
    ended_at: '2026-11-28T10:00:03Z',
    pending_action_id: null,
    ...extra,
  }
}

const EVENT = { id: 'e1', kind: 'tag_found', at: '2026-11-28T10:00:01Z', data: { call: CALL, device: DEVICE, uid: '04AA' } }
const THE_READ = {
  id: READ,
  device_id: DEVICE,
  call_id: CALL,
  at: '2026-11-28T10:00:03Z',
  kind: 'tag_dump',
  uid: '04AA',
  tech: 'MifareClassic',
  blob_key: 'blobs/sha256/ab',
  media_type: 'application/json',
  complete: true,
  missing_blocks: null,
}

const text = (result: { content: unknown }) => JSON.stringify(result.content)

describe('device tools', () => {
  it('are registered with their tiers', () => {
    expect(tool('device_list').risk).toBe('read')
    expect(tool('device_call').risk).toBe('read')
    expect(tool('device_call').gated).toBe(false)
    expect(tool('device_call_confirm').risk).toBe('outward')
    // Core's pending action is the approval; the agent asks for no second one.
    expect(tool('device_call_confirm').gated).toBe(false)
    expect(TOUCHES_NOTHING.has('device_call')).toBe(true)
    expect(TOUCHES_NOTHING.has('device_call_confirm')).toBe(true)
  })

  it('device_list lists the devices of the person the call acts for', async () => {
    let asked: string | null = null
    // With #8624's fields: the tool passes every field through.
    const devices = [
      { id: DEVICE, name: 'Pixel', capabilities: ['nfc.read'], online: true, front_at: '2026-11-28T10:00:00Z', tasks_enabled: true, places: ['L-7'] },
    ]
    server.use(
      http.get(`${BACKEND}/api/v1/devices`, ({ request }) => {
        asked = new URL(request.url).searchParams.get('on_behalf_of')
        return HttpResponse.json({ devices })
      }),
    )
    const got = await runTool(tool('device_list'), {}, ctx('read'))
    expect(got.isError).toBeFalsy()
    expect(asked).toBe(ME)
    expect(firstText(got)).toEqual({ devices })
  })

  // #8772: `online` is only the socket; a call goes through only when `callable` is true.
  it('tells the caller to call only a device whose callable is true', async () => {
    const devices = [{ id: DEVICE, name: 'Pixel', capabilities: ['nfc.read'], online: true, in_front: false, callable: false }]
    server.use(http.get(`${BACKEND}/api/v1/devices`, () => HttpResponse.json({ devices })))
    expect(firstText(await runTool(tool('device_list'), {}, ctx('read')))).toEqual({ devices })
    expect(tool('device_list').description).toContain('Call device_call only on a device whose `callable` is true')
    expect(tool('device_call').description).toContain('a device whose `callable` is true')
    expect(tool('device_list').description).not.toContain('`online` (whether core would send it a call now)')
  })

  it("names the signed-out browser user as core's anonymous person, and refuses an /mcp token", async () => {
    let asked: string | null = null
    server.use(
      http.get(`${BACKEND}/api/v1/devices`, ({ request }) => {
        asked = new URL(request.url).searchParams.get('on_behalf_of')
        return HttpResponse.json({ devices: [] })
      }),
    )
    const signedOut = { ...ctx(), principal: { id: 'browser', kind: 'browser' as const, tiers: tiersUpTo('outward') } }
    expect((await runTool(tool('device_list'), {}, signedOut)).isError).toBeFalsy()
    expect(asked).toBe('anonymous')
    asked = null
    const token = { ...ctx(), principal: { id: 'token:t1', kind: 'bearer' as const, tiers: tiersUpTo('outward') } }
    const refused = await runTool(tool('device_list'), {}, token)
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain('act for a person')
    expect(asked).toBeNull()
  })

  it('device_call says so when the call had not ended at the end of its wait', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, () =>
        HttpResponse.json({ call: call({ outcome: null, ended_at: null }), events: [], result: null }),
      ),
    )
    const got = await runTool(tool('device_call'), { device_id: DEVICE, method: 'code.scan' }, ctx())
    expect(firstText(got)).toMatchObject({ outcome: null, note: expect.stringContaining('had not ended') })
  })

  it('device_call waits for the call and answers its result, events and read as a pointer', async () => {
    const bodies: unknown[] = []
    let wait: string | null = null
    let readFor: string | null = null
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, async ({ request }) => {
        wait = new URL(request.url).searchParams.get('wait')
        bodies.push(await request.json())
        return HttpResponse.json({ call: call(), events: [EVENT], result: { read_id: READ, uid: '04AA', complete: true } })
      }),
      http.get(`${BACKEND}/api/v1/devices/reads/${READ}`, ({ request }) => {
        readFor = new URL(request.url).searchParams.get('on_behalf_of')
        return HttpResponse.json(THE_READ)
      }),
    )
    const got = await runTool(tool('device_call'), { device_id: DEVICE, method: 'nfc.read' }, ctx('read'))
    expect(got.isError).toBeFalsy()
    expect(wait).toBe('true')
    expect(readFor).toBe(ME)
    expect(bodies).toEqual([{ method: 'nfc.read', timeout_s: 60, on_behalf_of: ME }])
    const { device_id: _d, call_id: _c, ...pointer } = THE_READ
    expect(firstText(got)).toEqual({
      call_id: CALL,
      device_id: DEVICE,
      method: 'nfc.read',
      outcome: 'done',
      result: { read_id: READ, uid: '04AA', complete: true },
      events: [{ kind: 'tag_found', at: EVENT.at, data: EVENT.data }],
      read: pointer,
    })
  })

  it('device_call answers an nfc.write as a pending action, and device_call_confirm sends it once approved', async () => {
    const records = [{ recordType: 'text', text: 'PLA' }]
    const bodies: unknown[] = []
    let confirms = 0
    let sent = false
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ call_id: CALL, pending_action_id: PENDING }, { status: 202 })
      }),
      http.post(`${BACKEND}/api/v1/devices/calls/${CALL}/confirm`, async ({ request }) => {
        confirms += 1
        expect(await request.json()).toEqual({ on_behalf_of: ME })
        if (confirms === 1) {
          return HttpResponse.json({ status: 409, detail: 'No person has approved the call yet.', reason: 'approval_pending' }, { status: 409 })
        }
        sent = true
        return HttpResponse.json({ call_id: CALL }, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/devices/calls/${CALL}`, () =>
        HttpResponse.json({
          call: call({ method: 'nfc.write', pending_action_id: PENDING, outcome: sent ? 'done' : null }),
          events: [],
          result: sent ? { written: true } : null,
        }),
      ),
    )
    const made = await runTool(tool('device_call'), { device_id: DEVICE, method: 'nfc.write', args: { records } }, ctx())
    expect(made.isError).toBeFalsy()
    expect(bodies).toEqual([{ method: 'nfc.write', args: { records }, timeout_s: 60, on_behalf_of: ME }])
    expect(firstText(made)).toMatchObject({ status: 'pending_approval', call_id: CALL, pending_action_id: PENDING })

    const waiting = await runTool(tool('device_call_confirm'), { call_id: CALL }, ctx())
    expect(waiting.isError).toBeFalsy()
    expect(firstText(waiting)).toMatchObject({ status: 'pending_approval', call_id: CALL, pending_action_id: PENDING })

    const done = await runTool(tool('device_call_confirm'), { call_id: CALL }, ctx())
    expect(done.isError).toBeFalsy()
    expect(firstText(done)).toMatchObject({ call_id: CALL, method: 'nfc.write', outcome: 'done', result: { written: true } })
  })

  it('device_call names a 504 timeout, and device_call_confirm names a denied approval', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, () =>
        HttpResponse.json(
          { status: 504, detail: 'The call ended at its deadline: timeout.', reason: 'timeout', call_id: CALL },
          { status: 504 },
        ),
      ),
      http.post(`${BACKEND}/api/v1/devices/calls/${CALL}/confirm`, () =>
        HttpResponse.json({ status: 409, detail: 'The call was not approved: denied.', reason: 'approval_denied' }, { status: 409 }),
      ),
    )
    const timedOut = await runTool(tool('device_call'), { device_id: DEVICE, method: 'code.scan', timeout_s: 1 }, ctx())
    expect(timedOut.isError).toBe(true)
    expect(text(timedOut)).toContain('HTTP 504, timeout')
    expect(text(timedOut)).toContain(`Its call_id is ${CALL}`)
    const denied = await runTool(tool('device_call_confirm'), { call_id: CALL }, ctx())
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('HTTP 409, approval_denied')
  })

  it('device_call follows a call core answered at once, and names a read it could not get', async () => {
    let reads = 0
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, () => HttpResponse.json({ call_id: CALL }, { status: 202 })),
      http.get(`${BACKEND}/api/v1/devices/calls/${CALL}`, () => {
        reads += 1
        return HttpResponse.json({
          call: call({ outcome: reads < 2 ? null : 'done' }),
          events: [],
          result: reads < 2 ? null : { read_id: READ },
        })
      }),
      http.get(`${BACKEND}/api/v1/devices/reads/${READ}`, () =>
        HttpResponse.json({ status: 404, detail: 'That read is not there.', reason: 'read_not_found' }, { status: 404 }),
      ),
    )
    const got = firstText(await runTool(tool('device_call'), { device_id: DEVICE, method: 'camera.capture' }, ctx())) as Record<string, unknown>
    expect(reads).toBe(2)
    expect(got).toMatchObject({ call_id: CALL, outcome: 'done', result: { read_id: READ } })
    expect(got.read).toBeUndefined()
    expect(got.read_error).toContain('HTTP 404')
  })

  it('device_call_confirm answers pending even when the call cannot be read', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/devices/calls/${CALL}/confirm`, () =>
        HttpResponse.json({ status: 409, detail: 'No person has approved the call yet.', reason: 'approval_pending' }, { status: 409 }),
      ),
      http.get(`${BACKEND}/api/v1/devices/calls/${CALL}`, () => HttpResponse.json({ detail: 'down' }, { status: 503 })),
    )
    const got = await runTool(tool('device_call_confirm'), { call_id: CALL }, ctx())
    expect(got.isError).toBeFalsy()
    expect(firstText(got)).toMatchObject({ status: 'pending_approval', call_id: CALL })
  })

  it('device_call refuses an nfc.write from a caller without the outward tier, and calls nothing', async () => {
    const got = await runTool(tool('device_call'), { device_id: DEVICE, method: 'nfc.write', args: { records: [] } }, ctx('write'))
    expect(got.isError).toBe(true)
    expect(text(got)).toContain('outward')
  })

  it('device_call names args_too_large on a 422', async () => {
    const status = 422
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, () =>
        HttpResponse.json({ status, detail: "The call's args are too large.", reason: 'args_too_large' }, { status }),
      ),
    )
    const got = await runTool(tool('device_call'), { device_id: DEVICE, method: 'nfc.write', args: { records: [] } }, ctx())
    expect(got.isError).toBe(true)
    expect(text(got)).toContain(`HTTP ${status}, args_too_large`)
    expect(text(got)).toContain('No call was made')
  })

  it('device_call says the device is offline, and that core does not serve the area on a bare 404', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/devices/${DEVICE}/calls`, () =>
        HttpResponse.json({ status: 409, detail: 'The device is not online.', reason: 'offline', error: 'offline' }, { status: 409 }),
      ),
    )
    const offline = await runTool(tool('device_call'), { device_id: DEVICE, method: 'code.scan' }, ctx())
    expect(text(offline)).toContain('HTTP 409, offline')
    server.use(http.get(`${BACKEND}/api/v1/devices`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    expect(text(await runTool(tool('device_list'), {}, ctx()))).toContain('core area devices')
  })
})
