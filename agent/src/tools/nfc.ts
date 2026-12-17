import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { deviceClient, type DeviceCallView, type DeviceProblem, type DeviceTagDump } from '../api/devices.js'
import type { components } from '../api/schema.js'
import { ok } from './call.js'
import { deviceOk, follow, onBehalfOf } from './devices.js'
import { defineTool, json, ToolError, type ToolContext } from './registry.js'
import { withoutBackground } from './sessions.js'

// #7273 G4: an agent reads or writes a tag through the person's phone. The tool queues an
// NFC job (backend filament/tags.py `create_job`); the /scan page shows it, the
// person taps Arm and holds a tag, and the page posts what the tag held. #9076: the paired
// phone app serves device calls, not jobs, so nfc_read and nfc_write call the app first.

const ENDED = new Set(['done', 'failed', 'expired', 'cancelled'])
const SOURCE = 'NDEF records read from a physical tag, which anyone holding the tag could have written'
const HOW =
  "When the user has a paired phone whose ScadBuddy app is in front and lists the method (device_list: `callable`), " +
  'the tool calls the app (a device call: the answer has `via: "device"`, `device_id` and `call_id`), which shows ' +
  "\"Tap the tag\". When there is none, when the caller acts for no person, when core serves no devices area, or " +
  "when core refuses the call as offline, it queues an NFC job (`job_id`) for ScadBuddy's /scan page (Scan in " +
  'the nav) open in Chrome on Android: the page shows the job, and the user taps Arm and holds a tag. Records are ' +
  'NDEF records with data as hex. The write replaces every record on the tag, after a backup the user can restore.'

const WAIT =
  'A call to the app has up to 120 seconds for the tap. A job waits up to timeout_s for the user to arm it, then the armed run has 60 seconds for the tap.'

const TIMEOUT = z.number().int().min(1).max(600).default(600).describe('How long to wait for the user, in seconds')
const RECORD = z.object({
  record_type: z.string().min(1).max(255).regex(/^[A-Za-z0-9:._/+-]+$/).describe('e.g. "mime", "url", "text"'),
  media_type: z.string().max(127).nullish().describe('The MIME type of a "mime" record'),
  id: z.string().max(255).nullish(),
  encoding: z.string().max(32).nullish(),
  lang: z.string().max(35).nullish(),
  data_hex: z.string().max(1776).regex(/^([0-9a-fA-F]{2})*$/).describe('The payload as hex'),
})

const JOB_ROUTES = [
  'POST /api/v1/filament/nfc-jobs',
  'GET /api/v1/filament/nfc-jobs/{job_id}',
  'POST /api/v1/filament/nfc-jobs/{job_id}/cancel',
] as const
// #9076: a read from the phone app is recorded as the /scan page records its own. The device
// routes are core's, which Python's OpenAPI does not list (devices.ts).
const ROUTES = ['POST /api/v1/filament/tags/reads', ...JOB_ROUTES] as const

type Job = { id: string; state: string; expires_at: string; write_begun?: boolean; result?: Record<string, unknown> | null }

/** How long an armed run has: the backend's `ARM_SECONDS` (filament/tags.py), which arming sets `expires_at` to. */
const ARM_MS = 60_000
/** How long a begun write is waited for: the backend's `BACKUP_TTL`, after which it ends `failed` `no_read_back`. */
const BACKUP_TTL_MS = 10 * 60_000
/** How long past an armed job's `expires_at`, or a begun write's `BACKUP_TTL`, the wait goes on, for the server to end it. */
const ARMED_MARGIN_MS = 60_000

/**
 * Queue the job, then wait as activity_watch does until it ends, the call is aborted or the
 * job's own time is up. The wait follows the job's current `expires_at` as each read answers it
 * (arming moves it), to one poll past it (#7273 I1), so the answer is the job's real state, never
 * a guess; an armed job gets `ARMED_MARGIN_MS` past it. A write that has begun (`write_begun`: its
 * tag is backed up, #7419 review) is never cancelled: the server ends it with its result, or
 * `failed` `no_read_back` after `BACKUP_TTL`, and the wait runs to that, from when it was first
 * seen begun, plus the margin. Any other job still open then, or when the call is aborted, is
 * cancelled first, so no page can arm it later (M1).
 */
async function followJob(
  ctx: ToolContext,
  body: { kind: 'read' | 'write'; ttl_s: number; records?: z.infer<typeof RECORD>[] },
): Promise<JobOutcome> {
  const made: Job = await ok(ctx.backend.POST('/api/v1/filament/nfc-jobs', { body }), `queue an NFC ${body.kind}`)
  const job_id = made.id
  const path = { params: { path: { job_id } } }
  const read = async () => ok(ctx.backend.GET('/api/v1/filament/nfc-jobs/{job_id}', path), `read NFC job ${job_id}`)
  let begunSeen: number | undefined
  const deadline = (job: Job) => {
    if (job.write_begun) return (begunSeen ??= Date.now()) + BACKUP_TTL_MS + ARMED_MARGIN_MS
    return Date.parse(job.expires_at) + (job.state === 'armed' ? ARMED_MARGIN_MS : ctx.pollIntervalMs)
  }
  let found: Job = made
  const wait = async () => {
    while (!ENDED.has(found.state) && Date.now() < deadline(found) && !ctx.signal.aborted) {
      try {
        await sleep(ctx.pollIntervalMs, undefined, { signal: ctx.signal })
      } catch (err) {
        if (ctx.signal.aborted) break
        throw err
      }
      found = await read()
      await ctx.progress(0, undefined, found.state)
    }
  }
  const begun = (): JobOutcome => ({ job_id, state: found.state, result: found.result ?? null, write_begun: true })
  await wait()
  // A begun write is never cancelled: the tag may hold the new records, and the server ends it.
  if (!ENDED.has(found.state) && found.write_begun) return begun()
  if (!ENDED.has(found.state)) {
    // The answer comes even when the cancel or the read after it fails: the last state read,
    // and why the cancel did not go through, so the agent knows the job may still be open.
    try {
      const cancel = await ctx.backend.POST('/api/v1/filament/nfc-jobs/{job_id}/cancel', path)
      const code = (cancel.error as { code?: unknown } | undefined)?.code
      if (cancel.response.status === 409 && code === 'write_begun') {
        // The write began after the last read (#7419 round 3): wait for it as for any begun write.
        found = { ...(await read()), write_begun: true }
        await wait()
        return ENDED.has(found.state) ? { job_id, state: found.state, result: found.result ?? null } : begun()
      }
      await ok(Promise.resolve(cancel), `cancel NFC job ${job_id}`)
      found = await read()
    } catch (err) {
      const cancel_failed = err instanceof Error ? err.message : String(err)
      return { job_id, state: found.state, result: found.result ?? null, cancel_failed }
    }
  }
  return { job_id, state: found.state, result: found.result ?? null }
}

type JobOutcome = { job_id: string; state: string; result: Record<string, unknown> | null; write_begun?: true; cancel_failed?: string }

const runJob = async (...args: Parameters<typeof followJob>) => json(await followJob(...args))

// #9076: the phone app serves device calls (core's `/api/v1/devices` routes), never NFC jobs.
// nfc_read and nfc_write call the person's phone when one is in front and lists the method, and
// queue a job for the /scan page when none is, when the caller acts for no person, when core serves no devices area, or when core refuses the call as offline. The answer keeps the job's shape (`state`,
// `result`), with `via`, `device_id` and `call_id` in place of `job_id`.

/** core `MaxTimeout`: the longest a device call waits for the tap, in seconds. */
const DEVICE_MAX_TIMEOUT_S = 120

type PhoneMethod = 'nfc.read' | 'nfc.write'
type Phone = { id: string; who: string }

type PhoneOutcome = {
  via: 'device'
  device_id: string
  call_id: string
  state: string
  result: Record<string, unknown> | null
  note?: string
}

/**
 * The person's phone that takes `method` now: core says it is `callable` (its app in front, the
 * rule core's call route uses), its last heartbeat was in front, and it lists the method.
 * Undefined when there is none; when the caller acts for no person (the device tools' rule:
 * only a person's own session, or a flow run a person started, reaches their devices); or when
 * core does not answer the list (no devices area): the job then.
 */
async function phoneFor(ctx: ToolContext, method: PhoneMethod): Promise<Phone | undefined> {
  let who: string
  try {
    who = onBehalfOf(ctx)
  } catch {
    return undefined
  }
  const answer = await deviceClient(ctx.backend)
    .GET('/api/v1/devices', { params: { query: { on_behalf_of: who } }, signal: ctx.signal })
    .catch(() => undefined)
  if (!answer?.response.ok || !answer.data) return undefined
  const phone = answer.data.devices.find((one) => one.callable && one.in_front !== false && one.capabilities.includes(method))
  return phone && { id: phone.id, who }
}

/** A device call's error code: its text before the first colon (the app's `DeviceProtocol.Failed`). */
function codeOf(error: string): string | undefined {
  const code = error.split(':', 1)[0]?.trim() ?? ''
  return /^[a-z_]{1,40}$/.test(code) ? code : undefined
}

/**
 * A call that did not end `done`, as a job's state: `timeout` (no tap before the deadline) is
 * `expired`, a person's stop on the phone or a refused approval `cancelled`, anything else
 * `failed`, each with the device's error and its code. A call still open when the wait stopped
 * (the tool call was aborted) is `armed`: core ends it at its deadline.
 */
function notDone(view: DeviceCallView): { state: string; result: Record<string, unknown> | null } {
  const { outcome } = view.call
  if (outcome === null) return { state: 'armed', result: null }
  const error = typeof view.result?.error === 'string' ? view.result.error : outcome
  const code = codeOf(error) ?? outcome
  const state = outcome === 'timeout' ? 'expired' : outcome === 'denied' || code === 'cancelled' ? 'cancelled' : 'failed'
  return { state, result: { error, code } }
}

/** The read's tag dump: its blob, which core gives to the person the call was made for. */
async function dumpOf(ctx: ToolContext, phone: Phone, readId: string): Promise<DeviceTagDump> {
  const { data } = await deviceOk(
    deviceClient(ctx.backend).GET('/api/v1/devices/reads/{id}/blob', {
      params: { path: { id: readId }, query: { on_behalf_of: phone.who } },
      signal: ctx.signal,
    }),
    `read device read ${readId}`,
  )
  return data
}

/** A MIFARE Classic 1K read that the tag decoder takes as blocks: a 4-byte UID and blocks 0 to 63 only (core tagreads `classic1K`). */
const classic1K = (dump: DeviceTagDump) =>
  dump.blocks.length > 0 && dump.uid.replace(/[^0-9a-fA-F]/g, '').length === 8 && dump.blocks.every((b) => b.index < 64)

type TagReadBody = components['schemas']['TagReadIn']
type Recorded = Record<string, unknown> & { tag?: { tag_uid?: string | null } | null }

/**
 * Record the dump as core records a device read for the /scan page (core tagreads
 * `fromDevice`): its UID, its tech as `tag_type`, and its blocks, or its records when it is no
 * MIFARE Classic 1K read. The route marks the tag seen and says what it holds. The read is sent
 * inline, not as `read_id`: core lets only the device's owner name a read there, and this
 * call comes with the agent's service credential. `tap` false keeps it out of the scan history:
 * a write's read-back, which the job marks seen only.
 */
async function recordRead(ctx: ToolContext, dump: DeviceTagDump, tap: boolean): Promise<Recorded> {
  // The dump's records are the API's NdefRecord already (the app's `DeviceProtocol.ApiRecord`).
  const body = {
    uid: dump.uid,
    tag_type: [...dump.tech].slice(0, 32).join('') || null,
    ...(classic1K(dump) ? { mifare_blocks: dump.blocks } : { records: dump.records }),
    tap,
  } as TagReadBody
  return (await ok(ctx.backend.POST('/api/v1/filament/tags/reads', { body, signal: ctx.signal }), 'record the tag read')) as Recorded
}

/** A record as core's nfc.write takes it: the app's wire record (core devices `ndef.go`). */
type WireRecord = { recordType: string; mediaType?: string; lang?: string; encoding?: string; text?: string; hex?: string }

const EXTERNAL_TYPE = /^[a-z0-9][a-z0-9.-]{0,62}:[A-Za-z0-9_.-]{1,63}$/

/** The text a record's bytes hold, or undefined when they are not valid text in that encoding. */
function textOf(hex: string, encoding: string): string | undefined {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(Buffer.from(hex, 'hex'))
  } catch {
    return undefined
  }
}

/**
 * The record as core's nfc.write takes it, or undefined when that shape cannot carry it (an `id`, a
 * smart poster, a text that is not valid in its encoding): the /scan page's job writes those. A
 * text record's `data_hex` is its text in its encoding, a URL record's its URL in UTF-8, as the
 * page writes them (frontend `lib/webNfc.ts` `toInit`).
 */
export function wireRecord(record: z.infer<typeof RECORD>): WireRecord | undefined {
  if (record.id) return undefined
  const type = record.record_type
  const hex = record.data_hex.toLowerCase()
  if (type === 'empty') return { recordType: type }
  if (type === 'url' || type === 'absolute-url') {
    const text = textOf(hex, 'utf-8')
    return text === undefined ? undefined : { recordType: type, text }
  }
  if (type === 'text') {
    const named = record.encoding?.toLowerCase() ?? 'utf-8'
    const utf16 = named === 'utf-16' || named === 'utf-16be' || named === 'utf-16le'
    if (!utf16 && named !== 'utf-8') return undefined
    const text = textOf(hex, named === 'utf-16le' ? 'utf-16le' : utf16 ? 'utf-16be' : 'utf-8')
    if (text === undefined) return undefined
    return { recordType: type, ...(record.lang ? { lang: record.lang } : {}), ...(utf16 ? { encoding: 'utf-16' } : {}), text }
  }
  if (type === 'mime') return record.media_type ? { recordType: type, mediaType: record.media_type, hex } : undefined
  return EXTERNAL_TYPE.test(type) ? { recordType: type, hex } : undefined
}

/**
 * Start a device call. Undefined when core says the phone is no longer in front (409 `offline`),
 * or refuses an `nfc.write`'s records (422 `bad_args`, core devices `ndef.go` `parseRecord`): the job then.
 */
async function startCall(
  ctx: ToolContext,
  phone: Phone,
  method: PhoneMethod,
  args: Record<string, unknown> | undefined,
  timeout_s: number,
): Promise<{ call_id: string; pending_action_id?: string } | undefined> {
  const answer = await deviceClient(ctx.backend).POST('/api/v1/devices/{id}/calls', {
    params: { path: { id: phone.id } },
    body: { method, ...(args ? { args } : {}), timeout_s: Math.min(timeout_s, DEVICE_MAX_TIMEOUT_S), on_behalf_of: phone.who },
    signal: ctx.signal,
  })
  const reason = (answer.error as DeviceProblem | undefined)?.reason
  if (answer.response.status === 409 && reason === 'offline') return undefined
  if (method === 'nfc.write' && answer.response.status === 422 && reason === 'bad_args') return undefined
  const { data } = await deviceOk(Promise.resolve(answer), `call ${method} on device ${phone.id}`)
  return data as { call_id: string; pending_action_id?: string }
}

/** nfc_read on the phone: the call, then its read recorded and answered as a read job's result. */
async function readByPhone(ctx: ToolContext, phone: Phone, timeout_s: number): Promise<PhoneOutcome | undefined> {
  const started = await startCall(ctx, phone, 'nfc.read', undefined, timeout_s)
  if (!started) return undefined
  const view = await follow(started.call_id, ctx)
  const base = { via: 'device' as const, device_id: phone.id, call_id: started.call_id }
  if (view.call.outcome !== 'done') return { ...base, ...notDone(view) }
  const readId = view.result?.read_id
  if (typeof readId !== 'string') return { ...base, state: 'failed', result: { error: 'the phone stored no read', code: 'no_read' } }
  const dump = await dumpOf(ctx, phone, readId)
  const found = await recordRead(ctx, dump, true)
  const result = {
    ...found,
    uid: found.tag?.tag_uid ?? dump.uid,
    records: dump.records,
    // The app's dump tells no chip (#8366); nfc_probe reads it.
    chip: null,
    max_ndef_bytes: null,
    writable: null,
    read_id: readId,
  }
  return { ...base, state: 'done', result }
}

const NOT_APPROVED =
  'Nothing was written: no person approved the write in the ScadBuddy UI within timeout_s, and the tool sends ' +
  'it only after an approval. Call nfc_write again to ask again.'

/**
 * Wait up to timeout_s for a person to approve the write's pending action, sending it once they
 * do (core's confirm). Undefined once it was sent; else the answer to give.
 */
async function confirmWhenApproved(
  ctx: ToolContext,
  phone: Phone,
  base: Omit<PhoneOutcome, 'state' | 'result'>,
  timeout_s: number,
): Promise<PhoneOutcome | undefined> {
  const until = Date.now() + timeout_s * 1000
  for (;;) {
    const answer = await deviceClient(ctx.backend).POST('/api/v1/devices/calls/{id}/confirm', {
      params: { path: { id: base.call_id } },
      body: { on_behalf_of: phone.who },
      signal: ctx.signal,
    })
    if (answer.response.ok) return undefined
    const reason = (answer.error as DeviceProblem | undefined)?.reason
    if (answer.response.status === 409 && reason === 'approval_pending') {
      if (Date.now() >= until || ctx.signal.aborted) {
        return { ...base, state: 'expired', result: { error: 'no person approved the write', code: 'not_approved' }, note: NOT_APPROVED }
      }
      await ctx.progress(0, undefined, 'waiting for approval')
      try {
        await sleep(ctx.pollIntervalMs, undefined, { signal: ctx.signal })
      } catch (err) {
        if (!ctx.signal.aborted) throw err
      }
      continue
    }
    if (answer.response.status === 409 && reason !== undefined && reason.startsWith('approval_')) {
      // Denied, cancelled, expired, used, revoked or mismatched: core ended the call, and nothing was written.
      return { ...base, state: reason === 'approval_expired' ? 'expired' : 'cancelled', result: { error: reason, code: reason } }
    }
    if (answer.response.status === 409 && reason === 'offline') {
      return { ...base, state: 'failed', result: { error: 'offline: the app was not in front when the write was approved', code: 'offline' } }
    }
    await deviceOk(Promise.resolve(answer), `confirm device call ${base.call_id}`)
  }
}

/**
 * nfc_write on the phone. Core holds an assistant's or a flow's `nfc.write` for a person's
 * approval (a pending action in the ScadBuddy UI); this waits up to timeout_s for it, sends the
 * call, and waits for its end. The app backs the tag up before it writes, and ends the call
 * `done` only when the read-back holds the records sent (#8069); the backup's blob key is in its
 * `tag_found` event.
 */
async function writeByPhone(
  ctx: ToolContext,
  phone: Phone,
  records: z.infer<typeof RECORD>[],
  timeout_s: number,
): Promise<PhoneOutcome | undefined> {
  const wire = records.map(wireRecord)
  if (wire.some((one) => one === undefined)) return undefined
  const started = await startCall(ctx, phone, 'nfc.write', { records: wire }, timeout_s)
  if (!started) return undefined
  const base = { via: 'device' as const, device_id: phone.id, call_id: started.call_id }
  if (started.pending_action_id) {
    const refused = await confirmWhenApproved(ctx, phone, base, timeout_s)
    if (refused) return refused
  }
  const view = await follow(started.call_id, ctx)
  const backup = view.events.map((event) => event.data.backup).find((key) => typeof key === 'string')
  const backed = typeof backup === 'string' ? { backup_key: backup } : {}
  if (view.call.outcome !== 'done') {
    const { state, result } = notDone(view)
    return { ...base, state, result: result && { ...result, ...backed } }
  }
  const readId = view.result?.read_id
  if (typeof readId !== 'string') {
    return { ...base, state: 'failed', result: { error: 'the phone stored no read-back', code: 'no_read_back', ...backed } }
  }
  const dump = await dumpOf(ctx, phone, readId)
  const seen = await recordRead(ctx, dump, false)
  return { ...base, state: 'done', result: { uid: seen.tag?.tag_uid ?? dump.uid, records: dump.records, read_id: readId, ...backed } }
}

/** A read job's result, as filament/tags.py `finish_job` writes it. */
type ReadResult = {
  uid?: string | null
  chip?: string | null
  max_ndef_bytes?: number | null
  writable?: boolean | null
  tag?: { id?: string } | null
  error?: string
}

const PROBE_UNTOLD =
  "The page read the tag but no chip: Chrome's Web NFC tells none. Run the probe again with /scan open in the ScadBuddy app on Android."

/**
 * #8366: what a probe answers: the chip, the largest NDEF message and whether the tag takes a
 * write, as the page read them, and the tag ScadBuddy keeps them on. A page that read none of
 * them (Chrome's Web NFC, an older app) answers nulls and says so.
 */
function probeOf(outcome: JobOutcome) {
  const read = (outcome.result ?? {}) as ReadResult
  const { job_id, state, cancel_failed } = outcome
  const told = read.chip != null || read.max_ndef_bytes != null || read.writable != null
  return {
    job_id,
    state,
    ...(cancel_failed === undefined ? {} : { cancel_failed }),
    ...(state === 'done'
      ? {
          uid: read.uid ?? null,
          tag_id: read.tag?.id ?? null,
          chip: read.chip ?? null,
          max_ndef_bytes: read.max_ndef_bytes ?? null,
          writable: read.writable ?? null,
          ...(told ? {} : { note: PROBE_UNTOLD }),
        }
      : { error: read.error ?? null }),
  }
}

/** Whether the call has no person behind it (see nfc_write). */
async function withoutPerson(ctx: ToolContext): Promise<boolean> {
  if (ctx.flowTurn) return true
  if (ctx.session === undefined) return false
  return !ctx.sessions || (await withoutBackground(ctx, ctx.sessions))
}

export const nfcTools = [
  defineTool({
    name: 'nfc_read',
    label: 'Read an NFC tag',
    description:
      `Read any NFC tag through the user's phone. ${WAIT} ${HOW} Any tag, not only a ` +
      "spool's. The answer is `{state, result}`: `state` done, failed, expired (no tap in time) or cancelled; a done " +
      "`result` holds the tag's UID, its records and what ScadBuddy makes of them (the spool that holds " +
      "it, or what to do next), and, when the /scan page is the ScadBuddy app, the tag's `chip` (NTAG213, NTAG215, " +
      'NTAG216, MF0UL11 or MF0UL21),`max_ndef_bytes` (the largest NDEF message it takes) and `writable` (null when nothing read them; ' +
      'a call to the app reads none: nfc_probe does). A flow that wants a person to tap a spool asks with a prompt ' +
      'field `x-sb-widget: scan` instead, which the app answers by itself.',
    input: z.object({ timeout_s: TIMEOUT }),
    // #7273 R8: it makes a job row or a device call (and its result records the tag as seen); the tap is the person's own act.
    risk: 'write',
    source: SOURCE,
    routes: ROUTES,
    waitsMs: ({ timeout_s }) => timeout_s * 1000 + ARM_MS + ARMED_MARGIN_MS,
    handler: async ({ timeout_s }, ctx) => {
      const phone = await phoneFor(ctx, 'nfc.read')
      const byPhone = phone && (await readByPhone(ctx, phone, timeout_s))
      return byPhone ? json(byPhone) : runJob(ctx, { kind: 'read', ttl_s: timeout_s })
    },
  }),
  defineTool({
    name: 'nfc_probe',
    label: 'Probe an NFC tag’s chip',
    description:
      "Ask the user's phone for a tag's chip and capacity, when filament_tag_get or filament_tag_list show " +
      "`chip`, `max_ndef_bytes` or `writable` as null (a tag read only by Chrome's Web NFC, or by an older app). " +
      'It runs an NFC read job, as nfc_read does when no phone app is in front, and writes nothing to the tag. It waits ' +
      "up to timeout_s for the user to arm the job, then the armed run has 60 seconds for the tap. The user opens ScadBuddy's " +
      '/scan page (Scan in the nav) in the ScadBuddy app on Android; it shows the job, the user taps Arm and holds the tag. Only the ScadBuddy ' +
      'app on Android reads the chip (GET_VERSION: NTAG213, NTAG215, NTAG216, MF0UL11 or MF0UL21), `max_ndef_bytes` (the largest ' +
      'NDEF message the tag takes) and `writable`; ScadBuddy keeps them on the tag (`tag_id`). A Bambu tag (MIFARE ' +
      'Classic) has no NTAG chip, so it answers nulls.',
    input: z.object({ timeout_s: TIMEOUT }),
    // As nfc_read: a job row, and its result records the tag as seen; the tap is the person's own act.
    risk: 'write',
    source: SOURCE,
    routes: JOB_ROUTES,
    waitsMs: ({ timeout_s }) => timeout_s * 1000 + ARM_MS + ARMED_MARGIN_MS,
    handler: async ({ timeout_s }, ctx) => json(probeOf(await followJob(ctx, { kind: 'read', ttl_s: timeout_s }))),
  }),
  defineTool({
    name: 'nfc_write',
    label: 'Write an NFC tag',
    description:
      `Write NDEF records to an NFC tag through the user's phone. ${WAIT} ${HOW} On the app, the write first waits ` +
      'up to timeout_s for the user to approve it in the ScadBuddy UI (a pending action; nothing is written without ' +
      'it), then the app backs the tag up (`result.backup_key`), writes, and reads it back; it never writes a Bambu ' +
      'tag. On the page, once the tag is backed up the write has begun, and it is waited for until its read-back, or ' +
      'up to 10 minutes, after which it fails with result.code no_read_back (the tag may hold the new records; its ' +
      'backup can restore it); it is never cancelled then. Either way it is done only when the tag reads back as the ' +
      'records sent; else it fails, with what the tag holds. A tag that already holds data (OpenPrintTag data, another ' +
      "spool's record, or another format's; or, as the app reads a tag's raw memory, data outside an NDEF message on a " +
      'tag that reads as blank) is written only when the person confirms it at the tag: on the page they ' +
      'press "Write over it" and keep the same tag on the phone, or tap it again when asked; on the app they press "Write over it" and tap the same ' +
      'tag again. Else it fails and the tag keeps its data (on the app, `overwrite_not_confirmed`, or ' +
      '`overwrite_not_tapped` when they pressed "Write over it" but did not tap the tag again). A flow run, or a ' +
      'session a flow run started or sent the ' +
      "turn of, cannot call it: its approval is a person's, the approval or the Arm on the page. A record the app " +
      'cannot take (one with an `id`, a smart poster, a text not valid in its encoding) is written through the page.',
    input: z.object({ records: z.array(RECORD).min(1).max(16), timeout_s: TIMEOUT }),
    risk: 'outward',
    // docs/superpowers/specs/2026-11-23-web-nfc-tags-design.md, Constraints: "The person's
    // arm-and-tap on the page is its approval, so no pending action is needed" (#7273 R8). On
    // the app, core's pending action is its approval (device_call_confirm's rule).
    approval: 'none',
    source: SOURCE,
    routes: ROUTES,
    waitsMs: ({ timeout_s }) => timeout_s * 1000 + ARM_MS + BACKUP_TTL_MS + 2 * ARMED_MARGIN_MS,
    handler: async ({ records, timeout_s }, ctx) => {
      // Its one approval is a person's Arm on the scan page (`approval: 'none'`), so a call with no
      // person behind it never queues one: a flow run's call, a turn a flow run sent, a session a flow
      // run started or forked, or a Workflow agent's chat (`withoutBackground`, as sessions_* reads
      // them). A session call it cannot check is refused too.
      if (await withoutPerson(ctx)) throw new ToolError('nfc_write cannot run from a flow run or a session no person drives: a person must ask for it')
      const phone = await phoneFor(ctx, 'nfc.write')
      const byPhone = phone && (await writeByPhone(ctx, phone, records, timeout_s))
      return byPhone ? json(byPhone) : runJob(ctx, { kind: 'write', records, ttl_s: timeout_s })
    },
  }),
]
