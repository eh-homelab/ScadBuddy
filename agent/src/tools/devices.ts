import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { hasTier } from '../auth/principal.js'
import { deviceClient, type DeviceCallView, type DeviceProblem, type DeviceRead } from '../api/devices.js'
import { defineTool, json, ToolError, type ToolContext } from './registry.js'

// #8244 Task 10: the assistant calls a paired device's methods (the phone app) through Go
// core's device routes (`tools/go/core/internal/devices`, README "devices"). Python does not
// serve them, so the types are hand-written (`api/devices.ts`) and each tool has `routes: []`.
//
// The agent calls with its service credential, so every request names the person it acts for
// in `on_behalf_of`: the turn's principal. Core lets the agent do that by its delegation grant
// (`SCADBUDDY_DEVICE_DELEGATES`, `agent` by default, or the scope `devices.call`) and checks
// that the device is that person's.
//
// Tiers (#2171): the read methods are `read`. `nfc.write` is outward: core holds an assistant's
// write for a person's approval (a pending action in the ScadBuddy UI, `ai_approvals`), and
// `device_call_confirm` sends it once a person approved it. That approval is the gate, so
// neither tool parks for a second one here; `nfc.write` needs the caller's `outward` tier, and
// so does the confirm (its tool tier).

const METHODS = ['nfc.read', 'nfc.write', 'code.scan', 'camera.capture'] as const
/** core `DefaultTimeout` and `MaxTimeout`, in seconds. */
const DEFAULT_TIMEOUT_S = 60
const MAX_TIMEOUT_S = 120
/** How long past a call's deadline a wait goes on, for core to end the call. */
const MARGIN_MS = 15_000
/** A call's budget past its wait: the margin, the last read of the call and its read. */
const BUDGET_MS = 2 * MARGIN_MS

const SOURCE =
  "a paired device's answer (the person's phone app): tag records, codes and event data that anyone holding the tag or the code could have written"

const ROUTE_CODES = new Set([
  'offline',
  'method_not_announced',
  'not_your_device',
  'no_delegation',
  'device_not_found',
  'call_not_found',
  'args_too_large',
  'not_configured',
  'call_closed',
  'no_approval',
  'approval_denied',
  'approval_cancelled',
  'approval_expired',
  'approval_used',
  'approval_revoked',
  'approval_mismatch',
  'timeout',
  'denied',
])

const HINTS: Record<string, string> = {
  offline: ' The device is not online, or its app is not in front: ask the user to open the ScadBuddy app on it, then call again.',
  method_not_announced: " The device did not announce this method: read device_list's capabilities.",
  not_your_device: ' The device is not the person this call acts for.',
  no_delegation: ' This server does not let the assistant call a device for a person (SCADBUDDY_DEVICE_DELEGATES).',
  args_too_large: ' The args are too large: send fewer or shorter records. No call was made.',
  timeout: ' The device did not answer before the call timed out.',
}

/**
 * Who the call acts for, as core names the person (`user:<issuer>#<subject>`, or `anonymous`
 * with no sign-in: core `principal()`). The browser user is that person: signed in, its id is
 * the session's principal; signed out, it is `browser` (BROWSER_USER), which core calls
 * `anonymous`. Any other principal (an /mcp token or OIDC client) owns no device, so it is
 * refused here rather than answered an empty list.
 */
export function onBehalfOf(ctx: ToolContext): string {
  const { id } = ctx.principal
  if (id === 'browser') return 'anonymous'
  if (id.startsWith('user:')) return id
  throw new ToolError("the device tools act for a person: only a person's own session, or a flow run a person started, reaches their devices")
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Answer<T> = { data?: T; error?: unknown; response: Response }

/**
 * The route's answer, or a ToolError whose summary names core's `reason` (only one of
 * `ROUTE_CODES`; the detail stays untrusted). Args too large is 422 `args_too_large`. A 404
 * with no reason is a core that does not serve the area `devices`.
 */
export async function deviceOk<T>(pending: Promise<Answer<T>>, what: string): Promise<{ data: T; status: number }> {
  const { data, error, response } = await pending
  const status = response.status
  if (response.ok) return { data: data as T, status }
  const problem = (error ?? {}) as DeviceProblem
  const reason = typeof problem.reason === 'string' && ROUTE_CODES.has(problem.reason) ? problem.reason : undefined
  const detail = typeof problem.detail === 'string' ? problem.detail : undefined
  if (status === 404 && reason === undefined) {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve the devices area yet (core area devices)`, status)
  }
  const named = reason ? `, ${reason}` : ''
  // A 504's body names the call that ended at its deadline (core `wait`).
  const call = typeof problem.call_id === 'string' && UUID.test(problem.call_id) ? ` Its call_id is ${problem.call_id}.` : ''
  throw new ToolError(`${what} failed (HTTP ${status}${named}).${reason ? (HINTS[reason] ?? '') : ''}${call}`, status, detail, reason)
}

/** A call's end as the model reads it: data only, and a read's blob as a pointer, never bytes. */
async function ended(view: DeviceCallView, ctx: ToolContext) {
  const { call, events, result } = view
  const readId = typeof result?.read_id === 'string' ? result.read_id : undefined
  let read: Omit<DeviceRead, 'device_id' | 'call_id'> | undefined
  let read_error: string | undefined
  if (readId !== undefined) {
    try {
      const { data } = await deviceOk(
        deviceClient(ctx.backend).GET('/api/v1/devices/reads/{id}', {
          params: { path: { id: readId }, query: { on_behalf_of: onBehalfOf(ctx) } },
          signal: ctx.signal,
        }),
        `read device read ${readId}`,
      )
      const { device_id: _device, call_id: _call, ...pointer } = data
      read = pointer
    } catch (err) {
      read_error = err instanceof Error ? err.message : String(err)
    }
  }
  return {
    call_id: call.id,
    device_id: call.device_id,
    method: call.method,
    outcome: call.outcome,
    result,
    events: events.map(({ kind, at, data }) => ({ kind, at, data })),
    ...(read ? { read } : {}),
    ...(read_error ? { read_error } : {}),
    ...(call.outcome === null
      ? { note: 'The call had not ended when the tool stopped waiting. Core ends it at its deadline; call device_call again if it is still needed.' }
      : {}),
  }
}

async function readCall(callId: string, ctx: ToolContext): Promise<DeviceCallView> {
  const { data } = await deviceOk(
    deviceClient(ctx.backend).GET('/api/v1/devices/calls/{id}', {
      params: { path: { id: callId }, query: { on_behalf_of: onBehalfOf(ctx) } },
      signal: ctx.signal,
    }),
    `read device call ${callId}`,
  )
  return data
}

/** Reads the call until it ends or its deadline (plus a margin) passes, or the call is aborted. */
export async function follow(callId: string, ctx: ToolContext): Promise<DeviceCallView> {
  const read = () => readCall(callId, ctx)
  let view = await read()
  while (view.call.outcome === null && Date.now() < Date.parse(view.call.deadline) + MARGIN_MS && !ctx.signal.aborted) {
    try {
      await sleep(ctx.pollIntervalMs, undefined, { signal: ctx.signal })
    } catch (err) {
      if (ctx.signal.aborted) break
      throw err
    }
    view = await read()
    await ctx.progress(0, undefined, view.call.outcome ?? 'running')
  }
  return view
}

const pendingAnswer = (callId: string, pendingActionId: string, next: string) => ({
  status: 'pending_approval',
  call_id: callId,
  pending_action_id: pendingActionId,
  next,
})

const CONFIRM_NEXT =
  'Nothing was written. An nfc.write by the assistant needs a human approval in the ScadBuddy UI (a pending ' +
  'action). Once the user has approved it there, call device_call_confirm with this call_id; until then it ' +
  'answers pending_approval. The approval ends after 10 minutes, and the call with it.'

export const deviceTools = [
  defineTool({
    name: 'device_list',
    label: 'List paired devices',
    description:
      "The user's paired devices (the ScadBuddy phone app), newest first: each one's `id`, `name`, `model`, " +
      "`app_version`, `capabilities` (the methods device_call may call on it: nfc.read, nfc.write, code.scan, " +
      'camera.capture), `callable` (whether core would send it a call now), `online` (its socket is up, the app in front or behind), ' +
      '`in_front` and `last_seen_at`, with any other field core gives. Call device_call only on a device whose `callable` is true, ' +
      'and a method it lists. A device can be `online` with `callable` false while its app listens in the back; a call to it then is ' +
      '409 `offline`. ' +
      "The device tools act for a person: only a person's own session, or a flow run a person started, reaches their devices.",
    input: z.object({}),
    risk: 'read',
    source: "the person's paired devices, as each app announced itself",
    routes: [],
    handler: async (_input, ctx) =>
      json(
        (
          await deviceOk(
            deviceClient(ctx.backend).GET('/api/v1/devices', {
              params: { query: { on_behalf_of: onBehalfOf(ctx) } },
              signal: ctx.signal,
            }),
            'list the devices',
          )
        ).data,
      ),
  }),
  defineTool({
    name: 'device_call',
    label: 'Call a paired device',
    description:
      "Call a method of the user's paired device (device_list: a device whose `callable` is true, and one of its `capabilities`). " +
      'nfc.read reads a tag the user holds to the phone; code.scan scans a code; camera.capture takes a photo; ' +
      'each waits up to timeout_s for the user and answers `{call_id, outcome, result, events, read}`: `events` ' +
      'are what the device saw on the way (tag_found, tag_progress, tag_lost), `result` holds `read_id`, and ' +
      '`read` is the read as a pointer (`blob_key`, `media_type`, `uid`, `tech`, `complete`), never its bytes. ' +
      'nfc.write is not a read: it changes the tag, writing NDEF records (`args.records`), and never a Bambu tag. It needs a human approval: it ' +
      'answers `status: pending_approval` with `call_id` and `pending_action_id`, and nothing is written until ' +
      'the user approves it in the ScadBuddy UI and device_call_confirm sends it. 409 `offline`: the app is not ' +
      'open. 422 `method_not_announced`. 422 `args_too_large`: no call was made. 504: the call ended at ' +
      'its deadline (`timeout`).',
    input: z.object({
      device_id: z.string().uuid().describe("The device's id (device_list)"),
      method: z.enum(METHODS),
      // `catchall`, not `z.record`: see `params` in common.ts.
      args: z
        .object({})
        .catchall(z.unknown())
        .optional()
        .describe(
          "The method's args. nfc.write takes `{records: [...]}`, each record one of " +
            '`{recordType: "text", text, lang?, encoding?: "utf-8" | "utf-16"}`, `{recordType: "url" | "absolute-url", text}` ' +
            '(an absolute URI), `{recordType: "mime", mediaType, text | hex}`, `{recordType: "<domain>:<type>", text | hex}` ' +
            'or `{recordType: "empty"}`; hex is lower-case. Any other key is refused (422 `bad_args`)',
        ),
      timeout_s: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_S)
        .default(DEFAULT_TIMEOUT_S)
        .describe('How long the device has to answer, in seconds'),
    }),
    // The read methods. nfc.write is held by core for a person's approval (above) and needs the
    // caller's outward tier, checked in the handler. So /mcp shows readOnlyHint for every call,
    // and the description says plainly that an nfc.write changes a tag.
    risk: 'read',
    source: SOURCE,
    routes: [],
    title: ({ method }) => `Call ${method} on a device`,
    waitsMs: ({ timeout_s }) => timeout_s * 1000 + BUDGET_MS,
    handler: async ({ device_id, method, args, timeout_s }, ctx) => {
      if (method === 'nfc.write' && !hasTier(ctx.principal, 'outward')) {
        throw new ToolError(
          `device_call nfc.write needs the "outward" tier; this caller has ${ctx.principal.tiers.join(', ') || 'none'}`,
        )
      }
      const { data, status } = await deviceOk(
        deviceClient(ctx.backend).POST('/api/v1/devices/{id}/calls', {
          params: { path: { id: device_id }, query: { wait: true } },
          body: { method, ...(args ? { args } : {}), timeout_s, on_behalf_of: onBehalfOf(ctx) },
          signal: ctx.signal,
        }),
        `call ${method} on device ${device_id}`,
      )
      if (status === 202) {
        const started = data as { call_id: string; pending_action_id?: string }
        if (started.pending_action_id) return json(pendingAnswer(started.call_id, started.pending_action_id, CONFIRM_NEXT))
        // A core that answered at once: follow the call to its end.
        return json(await ended(await follow(started.call_id, ctx), ctx))
      }
      return json(await ended(data as DeviceCallView, ctx))
    },
  }),
  defineTool({
    name: 'device_call_confirm',
    label: 'Send an approved device call',
    description:
      'Send an nfc.write that device_call answered as pending_approval, once the user has approved its pending ' +
      'action in the ScadBuddy UI. Pass its `call_id`. It answers pending_approval while no one has decided; ' +
      'when approved it sends the write and waits for its end, answering as device_call does. 409 ' +
      '`approval_denied`, `approval_cancelled`, `approval_expired`, `approval_used`, `approval_revoked` or ' +
      '`approval_mismatch`: the call ended and nothing was written. 409 `no_approval`: the call is not waiting ' +
      'for one (it was sent already, or it ended). 409 `offline`: the app was not open at the confirm.',
    input: z.object({ call_id: z.string().uuid().describe("device_call's `call_id`") }),
    risk: 'outward',
    // Core's pending action is this call's approval, which a person gave in the UI; gating this
    // tool would only ask for a second one.
    approval: 'none',
    source: SOURCE,
    routes: [],
    waitsMs: () => MAX_TIMEOUT_S * 1000 + BUDGET_MS,
    handler: async ({ call_id }, ctx) => {
      const answer = await deviceClient(ctx.backend).POST('/api/v1/devices/calls/{id}/confirm', {
        params: { path: { id: call_id } },
        body: { on_behalf_of: onBehalfOf(ctx) },
        signal: ctx.signal,
      })
      const reason = (answer.error as DeviceProblem | undefined)?.reason
      if (answer.response.status === 409 && reason === 'approval_pending') {
        // The answer stands without the read: the pending action's id is only a convenience.
        const view = await readCall(call_id, ctx).catch(() => undefined)
        return json(
          pendingAnswer(
            call_id,
            view?.call.pending_action_id ?? '',
            'Not approved yet: nothing was written. Ask the user to approve it in the ScadBuddy UI, then call device_call_confirm again.',
          ),
        )
      }
      await deviceOk(Promise.resolve(answer), `confirm device call ${call_id}`)
      return json(await ended(await follow(call_id, ctx), ctx))
    },
  }),
]
