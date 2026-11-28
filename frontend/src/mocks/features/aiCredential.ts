import { HttpResponse, delay, http } from 'msw'
import {
  AI_CREDENTIAL_NAME_MAX,
  type AiCredentialCreate,
  type AiCredentialEntry,
  type AiCredentialList,
  type AiCredentialSave,
} from '../../api/aiCredential'

/**
 * The agent service's Claude credentials (#255, #1000, #1093; `agent/src/routes/credentials.ts`)
 * for vitest and the mocked e2e run: the list routes under `/api/v1/ai/credentials/entries` and
 * `/order`, with the same shapes and save rules (`planPut`: a kind or base URL change needs the
 * secret again), and the connection test's limits as the route has them: one test at a time, and
 * 10 s from the end of one to the start of the next, refused with 429 and a `Retry-After` of at
 * least 1 s. Like the service, it keeps only the last four characters of a secret, and none of a
 * short one. A secret containing `bad` fails its connection test. A name (#3710) is trimmed, empty
 * is none, and one past 60 characters or with a control or format character is refused, as agent
 * `normaliseCredentialName` does.
 *
 * The seed has a working key first and a rate-limited gateway second, so the list shows both
 * states; `setCredentials` lets a test start from any list.
 */

const base = '/api/v1/ai/credentials'
const COOLDOWN_MS = 10_000

function entry(over: Partial<AiCredentialEntry> & Pick<AiCredentialEntry, 'id' | 'priority'>): AiCredentialEntry {
  return {
    kind: 'anthropic_api_key',
    name: null,
    base_url: null,
    last4: '',
    updated_at: '2026-09-28T14:02:00Z',
    usable: true,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    last_error_at: null,
    last_used_at: null,
    scope: 'agent',
    agent_uses: true,
    email: null,
    subscription_type: null,
    ...over,
  }
}

function seed(): AiCredentialEntry[] {
  return [
    entry({ id: 'default', priority: 0, last4: 'Q7xA', last_used_at: '2026-10-03T17:40:00Z' }),
    entry({
      id: 'c2',
      priority: 1,
      kind: 'gateway',
      base_url: 'https://gateway.example/anthropic',
      last4: 'GW99',
      status: 'cooling_down',
      cooldown_until: '2099-01-01T12:30:00Z',
      last_error: 'rate_limit_error: 429',
      last_error_at: '2026-10-03T17:41:00Z',
    }),
  ]
}

const state = {
  credentials: seed(),
  canSave: true,
  /** Ids whose secret fails the connection test. */
  failing: new Set<string>(),
  testing: false,
  /** When the last connection test ended. */
  lastTest: Number.NEGATIVE_INFINITY,
  nextId: 3,
}

export function reset(): void {
  state.credentials = seed()
  state.canSave = true
  state.failing = new Set()
  state.testing = false
  state.lastTest = Number.NEGATIVE_INFINITY
  state.nextId = 3
}

/** Tests: start from this list (renumbered by position) and save rule. */
export function setCredentials(credentials: AiCredentialEntry[], canSave = true): void {
  state.credentials = credentials.map((c, i) => ({ ...c, priority: i }))
  state.canSave = canSave
}

/** Tests: one credential with the given fields, the rest as a fresh active key. */
export function credentialEntry(over: Partial<AiCredentialEntry> & Pick<AiCredentialEntry, 'id'>): AiCredentialEntry {
  return entry({ priority: 0, ...over })
}

/** As the agent reads it: a cooldown that has ended is `active` again, with no write. */
function expire(): void {
  const now = Date.now()
  state.credentials = state.credentials.map((c) =>
    c.status === 'cooling_down' && c.cooldown_until && Date.parse(c.cooldown_until) <= now
      ? { ...c, status: 'active', cooldown_until: null }
      : c,
  )
}

function listView(): AiCredentialList {
  expire()
  // Agent `listView`: only the credentials the assistant uses count (#7983).
  const own = state.credentials.filter((c) => c.agent_uses)
  const usable = own.filter((c) => c.usable && c.status === 'active')
  // Agent `soonestRecovery`: only a credential the mounted key opens recovers.
  const cooling = own
    .filter((c) => c.usable && c.status === 'cooling_down' && c.cooldown_until)
    .map((c) => c.cooldown_until!)
    .sort()
  return {
    credentials: state.credentials,
    usable_now: usable.length > 0,
    recovers_at: usable.length > 0 ? null : (cooling[0] ?? null),
    can_save: state.canSave,
    cannot_save_reason: state.canSave ? null : 'no key-encryption key: SCADBUDDY_SECRET_KEY_FILE is not set',
  }
}

const detail = (message: string, status: number, init?: ResponseInit) =>
  HttpResponse.json({ detail: message }, { ...init, status })

/** The API's refusal of a fleet row to the agent's caller (#7983): Settings never changes one. */
const FLEET_ROW_MESSAGE =
  "the fleet's credentials are not changed here: the assistant may not save, delete, rename, reset, reorder or record an event on a claude_login or a credential whose scope is fleet"

/**
 * The API's refusal (backend `SHARED_ROW_MESSAGE`, #8587) of a save or a delete of a row whose
 * scope is both. The fleet's login rotator reads that row too. A rename, a reset and a reorder
 * of it still pass.
 */
export const SHARED_ROW_MESSAGE =
  'a credential whose scope is both is shared with the fleet: the assistant may use it, but may not give a credential a scope other than agent, or save over, delete or disable a credential whose scope is both'

const shared = (c: AiCredentialEntry) => c.agent_uses && c.scope === 'both'

/** The body's kind, base URL and secret checked as `planPut` does, or the refusal. */
function checked(body: AiCredentialSave): { baseUrl: string | null; secret?: string } | Response {
  const baseUrl = body.kind === 'gateway' ? (body.base_url ?? '').replace(/\/+$/, '') : null
  if (body.kind === 'gateway' && !baseUrl) return detail('kind "gateway" needs base_url', 400)
  if (body.kind !== 'gateway' && body.base_url) return detail('base_url applies to kind "gateway" only', 400)
  if (body.secret === undefined) return { baseUrl }
  const secret = body.secret.trim()
  if (!secret) return detail('secret is empty', 400)
  if (/\s/.test(secret)) return detail('secret must not contain whitespace', 400)
  if (!state.canSave) return detail('credentials cannot be saved: no key-encryption key is configured', 503)
  return { baseUrl, secret }
}

/** agent credentials.ts `normaliseCredentialName`: the stored name, or the refusal. */
function named(raw: string | null | undefined): { name: string | null } | Response {
  const name = (raw ?? '').trim()
  if (!name) return { name: null }
  if ([...name].length > AI_CREDENTIAL_NAME_MAX) {
    return detail(`name must be at most ${AI_CREDENTIAL_NAME_MAX} characters`, 400)
  }
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    return detail('name must be one line of plain text, with no control or formatting characters', 400)
  }
  return { name }
}

/** agent secrets.ts `last4()`: nothing for a secret shorter than 12 characters. */
const last4 = (secret: string) => (secret.length >= 12 ? secret.slice(-4) : '')

function find(id: string | readonly string[] | undefined): AiCredentialEntry | undefined {
  return state.credentials.find((c) => c.id === id)
}

export const handlers = [
  http.get(`${base}/entries`, () => HttpResponse.json(listView())),

  http.post(`${base}/entries`, async ({ request }) => {
    const body = (await request.json()) as AiCredentialCreate
    const ok = checked(body)
    if (ok instanceof Response) return ok
    if (ok.secret === undefined) return detail('secret: Required', 400)
    const name = named(body.name)
    if (name instanceof Response) return name
    // Agent MAX_CREDENTIALS and TOO_MANY_MESSAGE.
    if (state.credentials.length >= 100) {
      return detail('at most 100 Claude credentials can be stored; delete one first', 409)
    }
    const created = entry({
      id: `c${state.nextId++}`,
      priority: state.credentials.length,
      kind: body.kind,
      name: name.name,
      base_url: ok.baseUrl,
      last4: last4(ok.secret),
      updated_at: new Date().toISOString(),
    })
    if (ok.secret.includes('bad')) state.failing.add(created.id)
    state.credentials = [...state.credentials, created]
    return HttpResponse.json(created, { status: 201 })
  }),

  // Core's person route (#7984): a claude_login for the fleet, which the assistant never uses.
  http.post('/api/v1/fleet/logins', async ({ request }) => {
    const body = (await request.json()) as { kind?: string; secret?: string; name?: string }
    if (body.kind !== 'claude_login') {
      return detail('a fleet login is a claude_login, or another kind whose scope is "fleet" or "both"', 422)
    }
    let login: Record<string, unknown> | null
    try {
      login = JSON.parse(body.secret ?? '') as Record<string, unknown>
    } catch {
      login = null
    }
    if (!login || typeof login.accessToken !== 'string' || typeof login.refreshToken !== 'string') {
      return detail('a claude_login secret needs accessToken and refreshToken as text and expiresAt as a number', 400)
    }
    const name = named(body.name)
    if (name instanceof Response) return name
    const created = entry({
      id: `c${state.nextId++}`,
      priority: state.credentials.length,
      kind: 'claude_login',
      name: name.name,
      last4: last4(login.accessToken),
      scope: 'fleet',
      agent_uses: false,
      subscription_type: typeof login.subscriptionType === 'string' ? login.subscriptionType : null,
      updated_at: new Date().toISOString(),
    })
    state.credentials = [...state.credentials, created]
    return HttpResponse.json({ credential: created })
  }),

  http.put(`${base}/order`, async ({ request }) => {
    // The agent's rows only (#7983): a fleet row is refused, and keeps its place in the list.
    const { ids } = (await request.json()) as { ids: string[] }
    if (ids.some((id) => find(id)?.agent_uses === false)) return detail(FLEET_ROW_MESSAGE, 409)
    const known = state.credentials.filter((c) => c.agent_uses).map((c) => c.id)
    if (ids.length !== known.length || new Set(ids).size !== ids.length || !ids.every((id) => known.includes(id))) {
      return detail("the order must name every credential this caller may order exactly once (the assistant's caller: every credential the assistant uses, no fleet row); the list changed since it was read, so reload it", 409)
    }
    const next = [...ids]
    state.credentials = state.credentials
      .map((c) => (c.agent_uses ? find(next.shift()!)! : c))
      .map((c, priority) => ({ ...c, priority }))
    return HttpResponse.json(listView())
  }),

  http.put(`${base}/entries/:id`, async ({ params, request }) => {
    const current = find(params.id)
    if (!current) return detail(`no credential ${String(params.id)}`, 404)
    if (!current.agent_uses) return detail(FLEET_ROW_MESSAGE, 409)
    // The API refuses every save over a shared row, a save that keeps the key included (#8587).
    if (shared(current)) return detail(SHARED_ROW_MESSAGE, 409)
    const body = (await request.json()) as AiCredentialSave
    const ok = checked(body)
    if (ok instanceof Response) return ok
    if (ok.secret === undefined) {
      if (current.kind !== body.kind || current.base_url !== ok.baseUrl) {
        return detail(
          'changing kind or base_url needs the secret again: the stored one is not sent to a new destination',
          409,
        )
      }
      return HttpResponse.json(current)
    }
    const saved: AiCredentialEntry = {
      ...current,
      kind: body.kind,
      base_url: ok.baseUrl,
      last4: last4(ok.secret),
      updated_at: new Date().toISOString(),
      usable: true,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      last_error_at: null,
    }
    if (ok.secret.includes('bad')) state.failing.add(saved.id)
    else state.failing.delete(saved.id)
    state.credentials = state.credentials.map((c) => (c.id === saved.id ? saved : c))
    return HttpResponse.json(saved)
  }),

  http.delete(`${base}/entries/:id`, ({ params }) => {
    if (!find(params.id)) return detail(`no credential ${String(params.id)}`, 404)
    if (!find(params.id)!.agent_uses) return detail(FLEET_ROW_MESSAGE, 409)
    if (shared(find(params.id)!)) return detail(SHARED_ROW_MESSAGE, 409)
    state.credentials = state.credentials.filter((c) => c.id !== params.id).map((c, priority) => ({ ...c, priority }))
    return HttpResponse.json(listView())
  }),

  http.put(`${base}/entries/:id/name`, async ({ params, request }) => {
    const current = find(params.id)
    if (!current) return detail(`no credential ${String(params.id)}`, 404)
    if (!current.agent_uses) return detail(FLEET_ROW_MESSAGE, 409)
    // Strict, as agent `RenameBody` (a zod strictObject): `name` only, a string or null (#5772).
    const body: unknown = await request.json()
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return detail('body: Expected object', 400)
    const keys = Object.keys(body)
    if (keys.some((k) => k !== 'name')) return detail(`body: Unrecognized key(s) in object: ${keys.filter((k) => k !== 'name').join(', ')}`, 400)
    const raw = (body as { name?: unknown }).name
    if (raw !== null && typeof raw !== 'string') return detail('name: Expected string, received ' + typeof raw, 400)
    const name = named(raw)
    if (name instanceof Response) return name
    const renamed: AiCredentialEntry = { ...current, name: name.name }
    state.credentials = state.credentials.map((c) => (c.id === renamed.id ? renamed : c))
    return HttpResponse.json(renamed)
  }),

  http.post(`${base}/entries/:id/reset`, ({ params }) => {
    const current = find(params.id)
    if (!current) return detail(`no credential ${String(params.id)}`, 404)
    if (!current.agent_uses) return detail(FLEET_ROW_MESSAGE, 409)
    const reset: AiCredentialEntry = {
      ...current,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      last_error_at: null,
    }
    state.credentials = state.credentials.map((c) => (c.id === reset.id ? reset : c))
    return HttpResponse.json(reset)
  }),

  http.post(`${base}/entries/:id/test`, async ({ params }) => {
    const wait = state.testing ? COOLDOWN_MS : state.lastTest + COOLDOWN_MS - Date.now()
    if (wait > 0) {
      return detail(
        state.testing ? 'a connection test is already running' : 'a connection test ran moments ago; try again shortly',
        429,
        { headers: { 'Retry-After': String(Math.max(1, Math.ceil(wait / 1000))) } },
      )
    }
    const current = find(params.id)
    if (!current) return detail(`no credential ${String(params.id)}`, 404)
    if (!current.usable) {
      return detail('the stored credential cannot be decrypted: no key opens it; save it again', 409)
    }
    state.testing = true
    try {
      // The agent starts a Claude Code process; a moment here lets a second click meet the running test.
      await delay(20)
      const result = state.failing.has(current.id)
        ? { ok: false, detail: 'authentication_error: invalid x-api-key', duration_ms: 812, model: null }
        : { ok: true, detail: 'ok', duration_ms: 1430, model: 'claude-sonnet-5-5' }
      // As the agent's `lastTestEnded`: only a test that ran starts the cooldown.
      state.lastTest = Date.now()
      return HttpResponse.json(result)
    } finally {
      state.testing = false
    }
  }),
]
