import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { TOUCHES_NOTHING } from '../src/sessions/touched.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { wireRecord } from '../src/tools/nfc.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #7273 G4: an agent reads and writes a tag through the phone page's NFC jobs.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const JOB = '8d6f3c1e-0000-4000-8000-000000007273'
const JOBS = `${BACKEND}/api/v1/filament/nfc-jobs`
const REC = { record_type: 'mime', media_type: 'application/json', data_hex: '7b7d' }

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(signal: AbortSignal = new AbortController().signal): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal,
  }
}

/** A job whose server-side deadline is `inMs` from now (#7273 I1: the tool waits for it). */
function job(state: string, extra: Record<string, unknown> = {}, inMs = 600_000) {
  const expires_at = new Date(Date.now() + inMs).toISOString()
  return {
    id: JOB,
    kind: 'read',
    records: null,
    state,
    result: null,
    created_by: 'test',
    armed_by: null,
    expires_at,
    ...extra,
  }
}

describe('NFC job tools', () => {
  it.each([
    ['nfc_read', 'write', false],
    ['nfc_probe', 'write', false],
    ['nfc_write', 'outward', false],
  ])('%s is %s tier, gated: %s', (name, risk, gated) => {
    expect(tool(name).risk).toBe(risk)
    expect(tool(name).gated).toBe(gated)
    expect(TOUCHES_NOTHING.has(name)).toBe(true)
    expect(tool(name).source).toMatch(/physical tag/)
  })

  it('nfc_read creates a read job and answers its result once done', async () => {
    const bodies: unknown[] = []
    let reads = 0
    const result = { next: 'bind_or_create', uid: '04AA', records: [REC] }
    server.use(
      http.post(JOBS, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(job('pending'), { status: 201 })
      }),
      http.get(`${JOBS}/${JOB}`, () => {
        reads += 1
        return HttpResponse.json(reads < 3 ? job(reads === 1 ? 'pending' : 'armed') : job('done', { result }))
      }),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 30 }, ctx())
    expect(got.isError).toBeFalsy()
    expect(bodies).toEqual([{ kind: 'read', ttl_s: 30 }])
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'done', result })
    expect(reads).toBe(3)
  })

  it('nfc_probe runs a read job and answers the chip it read (#8366)', async () => {
    const bodies: unknown[] = []
    const result = { next: 'bind_or_create', uid: '04AA', records: [], chip: 'NTAG215', max_ndef_bytes: 496, writable: true, tag: { id: 't1' } }
    server.use(
      http.post(JOBS, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(job('pending'), { status: 201 })
      }),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job('done', { result }))),
    )
    const got = await runTool(tool('nfc_probe'), { timeout_s: 30 }, ctx())
    expect(got.isError).toBeFalsy()
    expect(bodies).toEqual([{ kind: 'read', ttl_s: 30 }])
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'done', uid: '04AA', tag_id: 't1', chip: 'NTAG215', max_ndef_bytes: 496, writable: true })
  })

  it('nfc_probe says why when the page read no chip, and passes a failed job on', async () => {
    let state = 'done'
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending'), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () =>
        HttpResponse.json(job(state, { result: state === 'done' ? { uid: '04AA', records: [], chip: null, max_ndef_bytes: null, writable: null, tag: null } : { error: 'no tag' } })),
      ),
    )
    const untold = firstText(await runTool(tool('nfc_probe'), { timeout_s: 30 }, ctx())) as Record<string, unknown>
    expect(untold).toMatchObject({ state: 'done', chip: null, max_ndef_bytes: null, writable: null, tag_id: null })
    expect(untold.note).toMatch(/ScadBuddy app/)
    state = 'failed'
    expect(firstText(await runTool(tool('nfc_probe'), { timeout_s: 30 }, ctx()))).toEqual({ job_id: JOB, state: 'failed', error: 'no tag' })
  })

  it('nfc_write sends the records and answers expired when the job expires', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(JOBS, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(job('pending', { kind: 'write', records: [REC] }), { status: 201 })
      }),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job('expired', { kind: 'write' }))),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC] }, ctx())
    expect(got.isError).toBeFalsy()
    expect(bodies).toEqual([{ kind: 'write', records: [REC], ttl_s: 600 }])
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'expired', result: null })
  })

  it("nfc_write refuses a flow run's call and queues no job", async () => {
    let posted = false
    server.use(
      http.post(JOBS, () => {
        posted = true
        return HttpResponse.json(job('pending'), { status: 201 })
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), flowTurn: { run_id: 'r', call_id: 'c' } })
    expect(got.isError).toBe(true)
    expect(JSON.stringify(got.content)).toMatch(/cannot run from a flow run/)
    expect(posted).toBe(false)
  })

  it("refuses a flow-started session's turn, and runs in a person's session", async () => {
    const FLOWS = '0e5a3c1e-1111-4222-8333-000000000001'
    const PERSONS = '0e5a3c1e-1111-4222-8333-000000000002'
    let posts = 0
    server.use(
      http.post(JOBS, () => {
        posts += 1
        return HttpResponse.json(job('done', { kind: 'write', records: [REC] }), { status: 201 })
      }),
    )
    const sessions = { keepsBackgroundTools: async (id: string) => id === PERSONS } as unknown as ToolContext['sessions']
    const refused = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), sessions, session: FLOWS })
    expect(refused.isError).toBe(true)
    expect(posts).toBe(0)
    const noManager = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), session: PERSONS })
    expect(noManager.isError).toBe(true)
    expect(posts).toBe(0)
    const ran = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), sessions, session: PERSONS })
    expect(ran.isError).toBeFalsy()
    expect(firstText(ran)).toMatchObject({ job_id: JOB, state: 'done' })
    expect(posts).toBe(1)
  })

  it('nfc_write refuses records past 16', async () => {
    let posted = false
    server.use(
      http.post(JOBS, () => {
        posted = true
        return HttpResponse.json(job('pending'), { status: 201 })
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: Array(17).fill(REC) }, ctx())
    expect(got.isError).toBe(true)
    expect(posted).toBe(false)
    const none = await runTool(tool('nfc_write'), { records: [] }, ctx())
    expect(none.isError).toBe(true)
  })

  it("waits until the server's expires_at, not its own timeout, and answers the job's real state", async () => {
    // #7273 I1: the job is made after the call starts, so it ends later than timeout_s from then.
    const started = Date.now()
    const result = { next: 'bind_or_create', uid: '04AA', records: [] }
    let cancels = 0
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending', {}, 1_500), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () =>
        HttpResponse.json(Date.now() - started < 1_200 ? job('armed') : job('done', { result })),
      ),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancels += 1
        return HttpResponse.json(job('cancelled'))
      }),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 1 }, { ...ctx(), pollIntervalMs: 50 })
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'done', result })
    expect(cancels).toBe(0)
  })

  it('cancels a job still open past its expires_at and answers what the server then says', async () => {
    // #7273 M1: no page may arm the job once the agent stopped waiting for it.
    let cancelled = false
    const expires_at = new Date(Date.now() + 100).toISOString()
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending', { expires_at }), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job(cancelled ? 'cancelled' : 'pending', { expires_at }))),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancelled = true
        return HttpResponse.json(job('cancelled'))
      }),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 1 }, { ...ctx(), pollIntervalMs: 20 })
    expect(cancelled).toBe(true)
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'cancelled', result: null })
  })

  it('answers the done result of a write that finished after the first expires_at', async () => {
    // #7419 review: arming moves expires_at, and a write that began is not expired at it.
    const made = Date.now()
    const first = new Date(made + 100).toISOString()
    const armed = new Date(made + 300).toISOString()
    const result = { uid: '04AA', records: [REC], backup_id: 'b' }
    let cancels = 0
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending', { kind: 'write', records: [REC], expires_at: first }), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () =>
        HttpResponse.json(Date.now() - made < 700 ? job('armed', { kind: 'write', expires_at: armed }) : job('done', { kind: 'write', expires_at: armed, result })),
      ),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancels += 1
        return HttpResponse.json(job('cancelled'))
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), pollIntervalMs: 50 })
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'done', result })
    expect(cancels).toBe(0)
  })

  it('never cancels a begun write past its expires_at, and answers its late done', async () => {
    // #7419 round 2: the tag is backed up, so only the server ends the job.
    const made = Date.now()
    const past = new Date(made - 120_000).toISOString()
    const result = { uid: '04AA', records: [REC], backup_id: 'b' }
    let cancels = 0
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending', { kind: 'write', records: [REC] }), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () =>
        HttpResponse.json(
          Date.now() - made < 400
            ? job('armed', { kind: 'write', expires_at: past, write_begun: true })
            : job('done', { kind: 'write', expires_at: past, write_begun: true, result }),
        ),
      ),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancels += 1
        return HttpResponse.json({ title: 'Conflict', status: 409, code: 'write_begun' }, { status: 409 })
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), pollIntervalMs: 50 })
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'done', result })
    expect(cancels).toBe(0)
  })

  it('waits for a write that began just before its cancel, which answers 409 write_begun', async () => {
    // #7419 round 3: the page backed the tag up after the last read, so the cancel is refused.
    const expires_at = new Date(Date.now() + 100).toISOString()
    const result = { uid: '04AA', records: [REC], backup_id: 'b' }
    let cancelled = 0
    let reads = 0
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending', { kind: 'write', records: [REC], expires_at }), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () => {
        reads += 1
        if (cancelled === 0) return HttpResponse.json(job('pending', { kind: 'write', expires_at, write_begun: false }))
        return HttpResponse.json(
          reads < 6 ? job('armed', { kind: 'write', expires_at, write_begun: true }) : job('done', { kind: 'write', expires_at, write_begun: true, result }),
        )
      }),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancelled += 1
        return HttpResponse.json({ title: 'Conflict', status: 409, detail: 'the write has begun', code: 'write_begun' }, { status: 409 })
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...ctx(), pollIntervalMs: 20 })
    expect(cancelled).toBe(1)
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'done', result })
  })

  it('does not cancel a begun write when the call is aborted', async () => {
    let cancels = 0
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending', { kind: 'write', records: [REC] }), { status: 201 })),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job('armed', { kind: 'write', write_begun: true }))),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancels += 1
        return HttpResponse.json(job('cancelled'))
      }),
    )
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 120)
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 600 }, { ...ctx(abort.signal), pollIntervalMs: 30 })
    expect(cancels).toBe(0)
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'armed', result: null, write_begun: true })
  })

  it('cancels the job when the call is aborted', async () => {
    let cancelled = false
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending'), { status: 201 })),
      http.post(`${JOBS}/${JOB}/cancel`, () => {
        cancelled = true
        return HttpResponse.json(job('cancelled'))
      }),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job(cancelled ? 'cancelled' : 'pending'))),
    )
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 30)
    const started = Date.now()
    const got = await runTool(tool('nfc_read'), { timeout_s: 600 }, { ...ctx(abort.signal), pollIntervalMs: 1000 })
    expect(Date.now() - started).toBeLessThan(900)
    expect(cancelled).toBe(true)
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'cancelled', result: null })
  })

  it('still answers when the cancel on abort fails, with the last state it read and why', async () => {
    server.use(
      http.post(JOBS, () => HttpResponse.json(job('pending'), { status: 201 })),
      http.post(`${JOBS}/${JOB}/cancel`, () => HttpResponse.json({ title: 'Internal Server Error', status: 500, detail: 'down' }, { status: 500 })),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job('pending'))),
    )
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 30)
    const got = await runTool(tool('nfc_read'), { timeout_s: 600 }, { ...ctx(abort.signal), pollIntervalMs: 1000 })
    expect(got.isError).toBeFalsy()
    expect(firstText(got)).toEqual({ job_id: JOB, state: 'pending', result: null, cancel_failed: expect.stringContaining('HTTP 500') })
  })

  it('names the cancel route among its routes', () => {
    for (const name of ['nfc_read', 'nfc_write']) {
      expect(tool(name).routes).toContain('POST /api/v1/filament/nfc-jobs/{job_id}/cancel')
    }
  })
})

// #7575: the tools' waits copy the backend's `ARM_SECONDS` and `BACKUP_TTL`
// (backend/scadbuddy/filament/tags.py); this keeps the copies equal.
describe("the NFC tools' waits follow the backend", () => {
  const py = readFileSync(new URL('../../backend/scadbuddy/filament/tags.py', import.meta.url), 'utf8')
  const armMs = Number(/^ARM_SECONDS: Final = (\d+)$/m.exec(py)?.[1]) * 1000
  const ttlMs = Number(/^BACKUP_TTL: Final = timedelta\(minutes=(\d+)\)$/m.exec(py)?.[1]) * 60_000

  it('reads both constants', () => {
    expect(armMs).toBeGreaterThan(0)
    expect(ttlMs).toBeGreaterThan(0)
  })

  it('waits the armed window and, for a write, the backup window', () => {
    const c = { ...ctx(), toolDeadlineMs: 0 }
    const read = tool('nfc_read').deadlineMs({ timeout_s: 30 }, c) - 30_000
    const write = tool('nfc_write').deadlineMs({ timeout_s: 30, records: [REC] }, c) - 30_000
    // read = ARM + margin; write = ARM + TTL + 2 * margin.
    expect(write - 2 * read + armMs).toBe(ttlMs)
    expect(tool('nfc_read').description).toContain(`${armMs / 1000} seconds for the tap`)
  })
})

// #9076: the paired phone app serves device calls, never NFC jobs, so nfc_read and nfc_write
// call the person's phone in front first, and queue a job when there is none or the call cannot reach it.
describe('NFC tools on the paired phone', () => {
  const ME = 'user:https://id.test#me'
  const DEVICE = '0b6f3c1e-0000-4000-8000-000000009076'
  const CALL = '1c6f3c1e-0000-4000-8000-000000009076'
  const READ = '2d6f3c1e-0000-4000-8000-000000009076'
  const PENDING = '3e6f3c1e-0000-4000-8000-000000009076'
  const DEVICES = `${BACKEND}/api/v1/devices`
  const TAG_READS = `${BACKEND}/api/v1/filament/tags/reads`
  const NTAG = { uid: '04A1B2C3D4E5F6', tech: 'NfcA', blocks: [], records: [REC] }
  const FOUND = { tag: { id: 't1', tag_uid: '04A1B2C3D4E5F6' }, spool: null, decoded: null, draft: null, resolved: null, next: 'bind_or_create' }

  function me(signal: AbortSignal = new AbortController().signal): ToolContext {
    return { ...ctx(signal), principal: { id: ME, kind: 'browser', tiers: tiersUpTo('outward') } }
  }

  function phone(extra: Record<string, unknown> = {}) {
    return {
      id: DEVICE,
      name: 'Pixel',
      model: 'Pixel 8',
      app_version: '1.0.1',
      capabilities: ['nfc.read', 'nfc.write', 'code.scan', 'camera.capture'],
      created_at: '2026-11-30T00:00:00Z',
      last_seen_at: '2026-11-30T03:46:50Z',
      online: true,
      in_front: true,
      callable: true,
      expires_at: null,
      hard_cap_at: null,
      ...extra,
    }
  }

  function view(outcome: string | null, result: Record<string, unknown> | null, extra: Record<string, unknown> = {}, events: unknown[] = []) {
    return {
      call: {
        id: CALL,
        device_id: DEVICE,
        method: 'nfc.read',
        args: {},
        caller_kind: 'assistant',
        outcome,
        created_at: '2026-11-30T03:46:54Z',
        deadline: new Date(Date.now() + 60_000).toISOString(),
        sent_at: '2026-11-30T03:46:54Z',
        ended_at: outcome === null ? null : '2026-11-30T03:47:10Z',
        pending_action_id: null,
        ...extra,
      },
      events,
      result,
    }
  }

  /** A job route that keeps what it is asked, so a test can say whether a job was queued. */
  function jobs() {
    const made: unknown[] = []
    server.use(
      http.post(JOBS, async ({ request }) => {
        made.push(await request.json())
        return HttpResponse.json(job('pending'), { status: 201 })
      }),
      http.get(`${JOBS}/${JOB}`, () => HttpResponse.json(job('done', { result: { next: 'none', uid: null, records: [] } }))),
    )
    return made
  }

  it('reads through the phone in front and answers the read as a job would', async () => {
    const made = jobs()
    const asked: Record<string, unknown> = {}
    let reads = 0
    server.use(
      http.get(DEVICES, ({ request }) => {
        asked.list = new URL(request.url).searchParams.get('on_behalf_of')
        return HttpResponse.json({ devices: [phone()] })
      }),
      http.post(`${DEVICES}/${DEVICE}/calls`, async ({ request }) => {
        asked.call = await request.json()
        asked.wait = new URL(request.url).searchParams.get('wait')
        return HttpResponse.json({ call_id: CALL }, { status: 202 })
      }),
      http.get(`${DEVICES}/calls/${CALL}`, ({ request }) => {
        asked.view = new URL(request.url).searchParams.get('on_behalf_of')
        reads += 1
        return HttpResponse.json(reads < 2 ? view(null, null) : view('done', { read_id: READ, uid: NTAG.uid, complete: true }))
      }),
      http.get(`${DEVICES}/reads/${READ}/blob`, ({ request }) => {
        asked.blob = new URL(request.url).searchParams.get('on_behalf_of')
        return HttpResponse.json(NTAG)
      }),
      http.post(TAG_READS, async ({ request }) => {
        asked.tagRead = await request.json()
        return HttpResponse.json(FOUND)
      }),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 30 }, me())
    expect(got.isError).toBeFalsy()
    expect(made).toEqual([])
    expect(reads).toBe(2)
    expect(asked).toEqual({
      list: ME,
      call: { method: 'nfc.read', timeout_s: 30, on_behalf_of: ME },
      wait: null,
      view: ME,
      blob: ME,
      // Core loads the read by its id for the person the call was made for, and links its history row (#9079).
      tagRead: { read_id: READ, on_behalf_of: ME, tap: true },
    })
    expect(firstText(got)).toEqual({
      via: 'device',
      device_id: DEVICE,
      call_id: CALL,
      state: 'done',
      result: { ...FOUND, uid: NTAG.uid, records: [REC], chip: null, max_ndef_bytes: null, writable: null, read_id: READ },
    })
  })

  it("names a Bambu tag's read for core to decode, and caps the call at core's 120 s", async () => {
    jobs()
    const blocks = Array.from({ length: 3 }, (_, index) => ({ index, data_hex: '00'.repeat(16) }))
    const dump = { uid: '9CC69CE3', tech: 'mifare_classic', blocks, records: [] }
    let call: unknown
    let tagRead: unknown
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, async ({ request }) => {
        call = await request.json()
        return HttpResponse.json({ call_id: CALL }, { status: 202 })
      }),
      http.get(`${DEVICES}/calls/${CALL}`, () => HttpResponse.json(view('done', { read_id: READ }))),
      http.get(`${DEVICES}/reads/${READ}/blob`, () => HttpResponse.json(dump)),
      http.post(TAG_READS, async ({ request }) => {
        tagRead = await request.json()
        return HttpResponse.json({ ...FOUND, tag: { id: 't2', tag_uid: '9CC69CE30400' }, bambu: { complete: true } })
      }),
    )
    const got = firstText(await runTool(tool('nfc_read'), { timeout_s: 600 }, me())) as { result: Record<string, unknown> }
    expect(call).toMatchObject({ timeout_s: 120 })
    expect(tagRead).toEqual({ read_id: READ, on_behalf_of: ME, tap: true })
    expect(got.result).toMatchObject({ uid: '9CC69CE30400', bambu: { complete: true }, records: [] })
  })

  it.each([
    ['no phone', []],
    ['a phone behind', [phone({ callable: false, in_front: false })]],
    ['a phone that does not read NFC', [phone({ capabilities: ['code.scan'] })]],
  ])('queues the job with %s', async (_name, devices) => {
    const made = jobs()
    let calls = 0
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => {
        calls += 1
        return HttpResponse.json({ call_id: CALL }, { status: 202 })
      }),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 30 }, me())
    expect(calls).toBe(0)
    expect(made).toEqual([{ kind: 'read', ttl_s: 30 }])
    expect(firstText(got)).toMatchObject({ job_id: JOB, state: 'done' })
  })

  it('queues the job when core serves no devices area, or the phone went behind at the call', async () => {
    const made = jobs()
    server.use(http.get(DEVICES, () => HttpResponse.json({ title: 'Not Found', status: 404 }, { status: 404 })))
    expect(firstText(await runTool(tool('nfc_read'), { timeout_s: 30 }, me()))).toMatchObject({ job_id: JOB })
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () =>
        HttpResponse.json({ status: 409, detail: 'The device is not online.', reason: 'offline' }, { status: 409 }),
      ),
    )
    expect(firstText(await runTool(tool('nfc_read'), { timeout_s: 30 }, me()))).toMatchObject({ job_id: JOB })
    expect(made).toHaveLength(2)
  })

  it('never asks core for a device for a caller that is no person', async () => {
    const made = jobs()
    let listed = false
    server.use(
      http.get(DEVICES, () => {
        listed = true
        return HttpResponse.json({ devices: [phone()] })
      }),
    )
    // ctx()'s principal is `test`, as an /mcp token's would be: it owns no device.
    expect(firstText(await runTool(tool('nfc_read'), { timeout_s: 30 }, ctx()))).toMatchObject({ job_id: JOB })
    expect(listed).toBe(false)
    expect(made).toHaveLength(1)
  })

  it.each([
    ['timeout', { error: 'timeout' }, 'expired', 'timeout'],
    ['error', { outcome: 'error', error: 'cancelled: the person stopped the call on the phone' }, 'cancelled', 'cancelled'],
    ['error', { outcome: 'error', error: 'tag_lost: the tag moved before its records were read' }, 'failed', 'tag_lost'],
    ['offline', { error: 'offline' }, 'failed', 'offline'],
  ])('answers a call that ended %s (%j) as %s', async (outcome, result, state, code) => {
    const made = jobs()
    let recorded = false
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => HttpResponse.json({ call_id: CALL }, { status: 202 })),
      http.get(`${DEVICES}/calls/${CALL}`, () => HttpResponse.json(view(outcome, result))),
      http.post(TAG_READS, () => {
        recorded = true
        return HttpResponse.json(FOUND)
      }),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 30 }, me())
    expect(got.isError).toBeFalsy()
    expect(made).toEqual([])
    expect(recorded).toBe(false)
    expect(firstText(got)).toEqual({ via: 'device', device_id: DEVICE, call_id: CALL, state, result: { error: result.error, code } })
  })

  it('writes through the phone once a person approved it, with the backup and the read-back', async () => {
    const made = jobs()
    const asked: Record<string, unknown> = {}
    let confirms = 0
    const backup = { id: 'e1', kind: 'tag_found', at: '2026-11-30T03:47:00Z', data: { call: CALL, uid: NTAG.uid, backup: 'blobs/sha256/bk' } }
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, async ({ request }) => {
        asked.call = await request.json()
        return HttpResponse.json({ call_id: CALL, pending_action_id: PENDING }, { status: 202 })
      }),
      http.post(`${DEVICES}/calls/${CALL}/confirm`, async ({ request }) => {
        confirms += 1
        asked.confirm = await request.json()
        if (confirms < 3) return HttpResponse.json({ status: 409, reason: 'approval_pending' }, { status: 409 })
        return HttpResponse.json({ call_id: CALL }, { status: 202 })
      }),
      http.get(`${DEVICES}/calls/${CALL}`, () => HttpResponse.json(view('done', { read_id: READ }, { method: 'nfc.write' }, [backup]))),
      http.get(`${DEVICES}/reads/${READ}/blob`, () => HttpResponse.json(NTAG)),
      http.post(TAG_READS, async ({ request }) => {
        asked.tagRead = await request.json()
        return HttpResponse.json(FOUND)
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 30 }, me())
    expect(got.isError).toBeFalsy()
    expect(made).toEqual([])
    expect(confirms).toBe(3)
    expect(asked).toEqual({
      // Core's nfc.write takes the app's wire records, not the API's (#10365).
      call: { method: 'nfc.write', args: { records: [{ recordType: 'mime', mediaType: 'application/json', hex: '7b7d' }] }, timeout_s: 30, on_behalf_of: ME },
      confirm: { on_behalf_of: ME },
      // A read-back marks the tag seen and keeps no scan history row, as the job's does.
      tagRead: { read_id: READ, on_behalf_of: ME, tap: false },
    })
    expect(firstText(got)).toEqual({
      via: 'device',
      device_id: DEVICE,
      call_id: CALL,
      state: 'done',
      result: { uid: NTAG.uid, records: [REC], read_id: READ, backup_key: 'blobs/sha256/bk' },
    })
  })

  it('writes through the page when a record is one the app cannot take, and makes no call', async () => {
    const made = jobs()
    let called = false
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => {
        called = true
        return HttpResponse.json({ call_id: CALL }, { status: 202 })
      }),
    )
    const withId = { ...REC, id: 'x' }
    const got = await runTool(tool('nfc_write'), { records: [withId], timeout_s: 30 }, me())
    expect(got.isError).toBeFalsy()
    expect(called).toBe(false)
    expect(made).toEqual([{ kind: 'write', records: [withId], ttl_s: 30 }])
  })

  it('writes through the page when core refuses the records as bad_args', async () => {
    const made = jobs()
    let calls = 0
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => {
        calls += 1
        return HttpResponse.json({ status: 422, detail: 'bad record', reason: 'bad_args' }, { status: 422 })
      }),
    )
    const mailto = { record_type: 'url', data_hex: Buffer.from('mailto:a@b.example', 'utf8').toString('hex') }
    const got = await runTool(tool('nfc_write'), { records: [mailto], timeout_s: 30 }, me())
    expect(got.isError).toBeFalsy()
    expect(calls).toBe(1)
    expect(made).toEqual([{ kind: 'write', records: [mailto], ttl_s: 30 }])
  })

  it.each([
    ['approval_denied', 'cancelled'],
    ['approval_expired', 'expired'],
  ])('ends a write whose approval came back %s as %s, and follows no call', async (reason, state) => {
    let followed = false
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => HttpResponse.json({ call_id: CALL, pending_action_id: PENDING }, { status: 202 })),
      http.post(`${DEVICES}/calls/${CALL}/confirm`, () => HttpResponse.json({ status: 409, reason }, { status: 409 })),
      http.get(`${DEVICES}/calls/${CALL}`, () => {
        followed = true
        return HttpResponse.json(view('denied', null))
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 30 }, me())
    expect(followed).toBe(false)
    expect(firstText(got)).toEqual({ via: 'device', device_id: DEVICE, call_id: CALL, state, result: { error: reason, code: reason } })
  })

  it('stops waiting for an approval after timeout_s, and sends nothing', async () => {
    let confirms = 0
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => HttpResponse.json({ call_id: CALL, pending_action_id: PENDING }, { status: 202 })),
      http.post(`${DEVICES}/calls/${CALL}/confirm`, () => {
        confirms += 1
        return HttpResponse.json({ status: 409, reason: 'approval_pending' }, { status: 409 })
      }),
    )
    const got = firstText(await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...me(), pollIntervalMs: 100 })) as Record<string, unknown>
    expect(confirms).toBeGreaterThan(1)
    expect(got).toMatchObject({ via: 'device', call_id: CALL, state: 'expired', result: { code: 'not_approved' } })
    expect(got.note).toMatch(/Nothing was written/)
  })

  it("answers a write the phone stopped with the device's error and its backup", async () => {
    const backup = { id: 'e1', kind: 'tag_found', at: '2026-11-30T03:47:00Z', data: { call: CALL, backup: 'blobs/sha256/bk' } }
    const error = 'read_back_mismatch: the tag holds other records than were written'
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => HttpResponse.json({ call_id: CALL, pending_action_id: PENDING }, { status: 202 })),
      http.post(`${DEVICES}/calls/${CALL}/confirm`, () => HttpResponse.json({ call_id: CALL }, { status: 202 })),
      http.get(`${DEVICES}/calls/${CALL}`, () => HttpResponse.json(view('error', { outcome: 'error', error }, { method: 'nfc.write' }, [backup]))),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 30 }, me())
    expect(firstText(got)).toEqual({
      via: 'device',
      device_id: DEVICE,
      call_id: CALL,
      state: 'failed',
      result: { error, code: 'read_back_mismatch', backup_key: 'blobs/sha256/bk' },
    })
  })

  it("refuses a flow run's write before it looks for a phone", async () => {
    let listed = false
    server.use(
      http.get(DEVICES, () => {
        listed = true
        return HttpResponse.json({ devices: [phone()] })
      }),
    )
    const got = await runTool(tool('nfc_write'), { records: [REC], timeout_s: 1 }, { ...me(), flowTurn: { run_id: 'r', call_id: 'c' } })
    expect(got.isError).toBe(true)
    expect(listed).toBe(false)
  })

  it("reads through the phone of the person who started a flow run", async () => {
    const made = jobs()
    server.use(
      http.get(DEVICES, () => HttpResponse.json({ devices: [phone()] })),
      http.post(`${DEVICES}/${DEVICE}/calls`, () => HttpResponse.json({ call_id: CALL }, { status: 202 })),
      http.get(`${DEVICES}/calls/${CALL}`, () => HttpResponse.json(view('timeout', { error: 'timeout' }))),
    )
    const got = await runTool(tool('nfc_read'), { timeout_s: 30 }, { ...me(), flowTurn: { run_id: 'r', call_id: 'c' } })
    expect(made).toEqual([])
    expect(firstText(got)).toMatchObject({ via: 'device', state: 'expired' })
  })
})

// #10365: core's nfc.write takes the app's wire records (core devices `ndef.go`); the tool's are
// the API's, as the /scan page's job takes them.
describe('wireRecord', () => {
  const hex = (text: string, encoding: BufferEncoding = 'utf8') => Buffer.from(text, encoding).toString('hex')

  it.each([
    ['a place URL', { record_type: 'url', data_hex: hex('https://sb.example/x/L-91') }, { recordType: 'url', text: 'https://sb.example/x/L-91' }],
    ['a text', { record_type: 'text', lang: 'en', data_hex: hex('L-91') }, { recordType: 'text', lang: 'en', text: 'L-91' }],
    [
      'a UTF-16 text',
      { record_type: 'text', encoding: 'utf-16', data_hex: Buffer.from('L-91', 'utf16le').swap16().toString('hex') },
      { recordType: 'text', encoding: 'utf-16', text: 'L-91' },
    ],
    [
      'a UTF-16LE text, sent as utf-16',
      { record_type: 'text', encoding: 'utf-16le', data_hex: Buffer.from('L-91', 'utf16le').toString('hex') },
      { recordType: 'text', encoding: 'utf-16', text: 'L-91' },
    ],
    ['a MIME record, hex lower-cased', { record_type: 'mime', media_type: 'application/json', data_hex: '7B7D' }, { recordType: 'mime', mediaType: 'application/json', hex: '7b7d' }],
    ['an external type', { record_type: 'openspool.org:spool', data_hex: '01' }, { recordType: 'openspool.org:spool', hex: '01' }],
    ['an empty record', { record_type: 'empty', data_hex: '' }, { recordType: 'empty' }],
    ['a URL record with a null media type', { record_type: 'url', media_type: null, data_hex: hex('https://a.example/') }, { recordType: 'url', text: 'https://a.example/' }],
  ])('carries %s', (_name, record, wire) => {
    expect(wireRecord(record)).toEqual(wire)
  })

  it.each([
    ['an id', { record_type: 'mime', media_type: 'text/plain', id: 'x', data_hex: '00' }],
    ['a smart poster', { record_type: 'smart-poster', data_hex: '00' }],
    ['a URL that is not UTF-8', { record_type: 'url', data_hex: 'ff' }],
    ['a MIME record with no media type', { record_type: 'mime', data_hex: '00' }],
    ['a text in another encoding', { record_type: 'text', encoding: 'latin1', data_hex: '41' }],
  ])('carries no record with %s', (_name, record) => {
    expect(wireRecord(record)).toBeUndefined()
  })
})
