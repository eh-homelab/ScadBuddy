import { readFile } from 'node:fs/promises'
import type { Middleware } from 'openapi-fetch'
import { backendCallStarted } from '../http/lastEvent.js'
import { backendNotUp } from './backendUp.js'

// #4975 phase 4 (spec 2026-11-01 §7.1, §7.2): the agent's service credential on every call
// to the backend: the openapi-fetch client (`serviceCredentialMiddleware`), the CRUD routes and
// the workspace blob routes' plain fetches (`withServiceCredential`). It is exchanged for the
// proof the pod mounts (`ExchangeCredential`, below); the agent has no database view to read a
// sealed one from (#5299 step 12), so a proof is required (`config.ts` `serviceProof`).

/** Where the agent's credential comes from: the exchange (`ExchangeCredential`); tests give a fixed one. */
export type CredentialSource = {
  current(): Promise<string | undefined>
  /**
   * `current()`, but with no token held it first waits, within a bound, for the next exchange
   * (#6647), so a call made in a back-off does not go out without a credential. It ends with no
   * token as soon as `signal` (the call's own) aborts.
   */
  untilCurrent?(signal?: AbortSignal): Promise<string | undefined>
  /** The backend answered 401 to `token`. */
  invalidate(token: string): void
}

// #5494 (spec 2026-11-05 §6.2, §6.3, §8 step 1): with SCADBUDDY_SERVICE_TOKEN_FILE (the projected
// ServiceAccount token, audience `scadbuddy`) or SCADBUDDY_SERVICE_BOOTSTRAP_FILE, the agent exchanges
// its proof at the backend's POST /api/v1/auth/service-token for a 15-minute credential with no
// sealed copy. Mirrors `backend/scadbuddy/auth/service_credentials.py`
// `ExchangeReader`.

export const EXCHANGE_PATH = '/api/v1/auth/service-token'
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange'
const TOKEN_TYPES = {
  k8s: 'urn:ietf:params:oauth:token-type:jwt',
  bootstrap: 'urn:scadbuddy:params:token-type:bootstrap',
} as const
/**
 * A failed exchange is tried again after 5 s, doubling to 60 s (§6.3). A refused connection
 * (the backend not up yet, #5868) is not a failure: it is tried again at the next call, which
 * goes to the same backend and would be refused too, and logged once until the backend answers.
 */
export const EXCHANGE_RETRY_FIRST_MS = 5_000
export const EXCHANGE_RETRY_MAX_MS = 60_000
/** A 401 exchanges again at once, but never sooner than this after the last exchange. */
export const REEXCHANGE_MIN_MS = 10_000
const EXCHANGE_TIMEOUT_MS = 10_000
/**
 * How long a backend call waits for the next exchange when no token is held (#6647). At pod start
 * the first exchange can fail while the API comes up; a call made in that back-off went out with no
 * credential and got 401. The bound counts the exchange after the wait (up to EXCHANGE_TIMEOUT_MS):
 * a wait that could end past it is not taken, and the call goes out as before.
 */
export const CREDENTIAL_WAIT_MS = 15_000
const TOKEN_RE = /^sbsvc_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/
/**
 * How long a process that held a credential may go without one before it stops, so that
 * Kubernetes starts the container again: a worker with no credential still polls Temporal and
 * fails every task it takes (the payload keys, the CRUD routes). A held credential lives 15
 * minutes and is renewed at half-life, so this counts only once it has expired or the backend
 * answered 401 to it.
 */
export const CREDENTIAL_LOST_EXIT_MS = 300_000
/** How often `watchCredential` checks. */
export const CREDENTIAL_WATCH_MS = 30_000

export type ExchangeOptions = {
  backendUrl: string
  proofFile: string
  proof: keyof typeof TOKEN_TYPES
  fetchImpl?: typeof fetch
  /** Reads the proof file again before each exchange: the kubelet rotates a projected token. */
  readProof?: (path: string) => Promise<string>
  now?: () => number
  log?: (message: string) => void
  /** Waits `ms`, or less when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export class ExchangeCredential implements CredentialSource {
  private token: string | undefined
  private expiresAt = 0
  private renewAt = 0
  private nextTry = 0
  private delay = EXCHANGE_RETRY_FIRST_MS
  private exchangedAt: number | undefined
  /** When the backend answered 401 to the held token, while no other has been exchanged since. */
  private refusedAt: number | undefined
  /** Whether "waiting for the backend" was logged since the backend last answered. */
  private waiting = false
  private exchanging: Promise<void> | undefined

  private readonly url: string
  private readonly options: ExchangeOptions
  private readonly fetchImpl: typeof fetch
  private readonly readProof: (path: string) => Promise<string>
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>

  constructor(options: ExchangeOptions) {
    this.options = options
    this.url = options.backendUrl.replace(/\/+$/, '') + EXCHANGE_PATH
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.readProof = options.readProof ?? ((path) => readFile(path, 'utf8'))
    this.now = options.now ?? Date.now
    this.log = options.log ?? ((message) => console.error(message))
    // Not unref'd: a one-shot process (forget-subject.ts) must wait too, and the wait is bounded.
    this.sleep = options.sleep ?? sleepUnlessAborted
  }

  async current(): Promise<string | undefined> {
    if (this.token !== undefined && this.now() < this.renewAt) return this.token
    if (this.now() >= this.nextTry) {
      this.exchanging ??= this.exchange().finally(() => {
        this.exchanging = undefined
      })
      await this.exchanging
    }
    if (this.token !== undefined && this.now() < this.expiresAt) return this.token
    return undefined
  }

  async untilCurrent(signal?: AbortSignal): Promise<string | undefined> {
    // The bound starts once the first answer is in: a call made while an exchange is in flight
    // (up to EXCHANGE_TIMEOUT_MS, which it waited for before #6647 too) still waits for the retry.
    let deadline: number | undefined
    const aborted = abortOf(signal)
    try {
      for (;;) {
        const token = await Promise.race([this.current(), aborted.promise])
        if (token !== undefined || signal?.aborted) return token
        deadline ??= this.now() + CREDENTIAL_WAIT_MS
        // A backend not up yet sets no back-off (nextTry is due): the call would be refused too.
        const wait = this.nextTry - this.now()
        if (wait <= 0 || this.now() + wait + EXCHANGE_TIMEOUT_MS > deadline) return undefined
        await Promise.race([this.sleep(wait, signal), aborted.promise])
        if (signal?.aborted) return undefined
      }
    } finally {
      aborted.dispose()
    }
  }

  /**
   * How long this process has gone without a credential since it last held one: 0 while it holds
   * one, and 0 when it never held one (the startup gate holds the workers until the first exchange).
   */
  lostFor(): number {
    if (this.exchangedAt === undefined) return 0
    const now = this.now()
    if (this.token !== undefined && now < this.expiresAt) return 0
    return Math.max(0, now - Math.min(this.refusedAt ?? this.expiresAt, this.expiresAt))
  }

  invalidate(token: string): void {
    if (token !== this.token) return
    this.token = undefined
    this.refusedAt = this.now()
    this.nextTry = Math.max(this.now(), (this.exchangedAt ?? 0) + REEXCHANGE_MIN_MS)
  }

  private failed(reason: string): void {
    this.log(`could not exchange the agent's service credential (${reason})`)
    this.nextTry = this.now() + this.delay
    this.delay = Math.min(this.delay * 2, EXCHANGE_RETRY_MAX_MS)
  }

  private async exchange(): Promise<void> {
    let proof: string
    try {
      proof = (await this.readProof(this.options.proofFile)).trim()
    } catch (error) {
      this.failed(`no proof: ${(error as Error).name}`)
      return
    }
    if (!proof) {
      this.failed('empty proof')
      return
    }
    let response: Response
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: GRANT_TYPE,
          subject_token: proof,
          subject_token_type: TOKEN_TYPES[this.options.proof],
          // Never believed: when sent, the backend refuses a proof of another caller.
          client_id: 'agent',
        }).toString(),
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      })
    } catch (error) {
      if (backendNotUp(error)) {
        if (!this.waiting) this.log("the agent's service credential: waiting for the backend, which is not up yet")
        this.waiting = true
        return
      }
      this.failed((error as Error).name)
      return
    }
    this.waiting = false
    const now = this.now()
    if (response.status === 200) {
      let body: { access_token?: unknown; expires_in?: unknown }
      try {
        body = (await response.json()) as typeof body
      } catch {
        this.failed('an answer without a token')
        return
      }
      const token = body.access_token
      const lifetime = Number(body.expires_in) * 1000
      if (typeof token !== 'string' || !TOKEN_RE.test(token) || !(lifetime > 0)) {
        this.failed('an answer without a token')
        return
      }
      this.token = token
      this.exchangedAt = now
      this.refusedAt = undefined
      this.expiresAt = now + lifetime
      this.renewAt = now + lifetime / 2
      this.nextTry = this.renewAt
      this.delay = EXCHANGE_RETRY_FIRST_MS
      return
    }
    await response.body?.cancel()
    if (response.status === 429) {
      const wait = Number(response.headers.get('retry-after'))
      this.log("the agent's service-token exchange was rate limited")
      this.nextTry = now + (Number.isFinite(wait) && wait >= 1 ? wait * 1000 : this.delay)
      return
    }
    this.failed(`HTTP ${response.status}`)
  }
}

export type CredentialWatch = {
  /** Called once, when the process has gone `lostAfterMs` without a credential. */
  onLost: (lostForMs: number) => void
  lostAfterMs?: number
  everyMs?: number
  /**
   * How long a check waits for its exchange before it reads `lostFor`; at most half of `everyMs`, so
   * a check has ended when the next one is due and no tick is dropped.
   */
  exchangeWaitMs?: number
}

/** How long `watchCredential` waits for a check's exchange (`CredentialWatch.exchangeWaitMs`). */
export const CREDENTIAL_WATCH_EXCHANGE_MS = 10_000

/**
 * Checks the credential every `everyMs`: an exchange when one is due (`current`), unless one is
 * still running, then how long it has been lost (`lostFor`). It waits at most `exchangeWaitMs` for
 * the exchange, so one that succeeds in time still counts on the check that would pass
 * `lostAfterMs`, and one that rejects or never settles does not hold the check. Past `lostAfterMs`
 * it calls `onLost` once and stops checking. Its timers are unref'd. Returns the stop.
 */
export function watchCredential(credential: Pick<ExchangeCredential, 'current' | 'lostFor'>, watch: CredentialWatch): () => void {
  const lostAfterMs = watch.lostAfterMs ?? CREDENTIAL_LOST_EXIT_MS
  const everyMs = watch.everyMs ?? CREDENTIAL_WATCH_MS
  const waitMs = Math.min(watch.exchangeWaitMs ?? CREDENTIAL_WATCH_EXCHANGE_MS, everyMs / 2)
  let exchange: Promise<void> | undefined
  let checking = false
  let stopped = false
  const check = async (): Promise<void> => {
    if (checking) return
    checking = true
    try {
      exchange ??= credential
        .current()
        .then(() => undefined, () => undefined)
        .finally(() => {
          exchange = undefined
        })
      await settledWithin(exchange, waitMs)
      const lost = credential.lostFor()
      if (stopped || lost < lostAfterMs) return
      stopped = true
      clearInterval(timer)
      watch.onLost(lost)
    } finally {
      checking = false
    }
  }
  const timer = setInterval(() => void check(), everyMs)
  timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/** Resolves when `work` settles or after `ms`, whichever is first, and then clears its timer. */
function settledWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  return Promise.race([work, elapsed]).finally(() => clearTimeout(timer))
}

/**
 * Resolves after `ms`, or at once when `signal` aborts, and then clears its timer (#7144): the timer
 * is ref'd, so a one-shot process does not stay alive for a wait whose call has settled.
 */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    if (signal?.aborted) done()
    else signal?.addEventListener('abort', done, { once: true })
  })
}

/** Resolves (with no token) when `signal` aborts; never without one. */
function abortOf(signal: AbortSignal | undefined): { promise: Promise<undefined>; dispose: () => void } {
  if (!signal) return { promise: new Promise(() => {}), dispose: () => undefined }
  let onAbort = (): void => undefined
  const promise = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined)
    if (signal.aborted) resolve(undefined)
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) }
}

/**
 * `fetchImpl` with the bearer added to requests under `baseUrl` (the backend) only, so a
 * presigned transfer URL elsewhere never sees it. A 401 drops that token, so the next
 * request carries a fresh one; the refused request is not sent again (a write might run twice).
 * A request to the backend follows no redirect (#7180). Each backend call's answer is counted
 * toward an opted-in route's cursor (`http/lastEvent.ts`, #8647).
 */
export function withServiceCredential(fetchImpl: typeof fetch, credential: CredentialSource, baseUrl: string): typeof fetch {
  const base = baseUrl.replace(/\/+$/, '') + '/'
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith(base)) return fetchImpl(input, init)
    // A backend call follows no redirect (#7180, as `createBackendClient`, #7104): the API's
    // trailing-slash 307 would send the same method and credential to another route. A presigned
    // transfer URL elsewhere (above) keeps following them: S3 can answer 307 for its region.
    const backendInit: RequestInit = { ...init, redirect: 'error' }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const token = await (credential.untilCurrent?.(signal ?? undefined) ?? credential.current())
    if (token === undefined) {
      const answered = backendCallStarted()
      const response = await fetchImpl(input, backendInit)
      answered(response)
      return response
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
    const answered = backendCallStarted()
    const response = await fetchImpl(input, { ...backendInit, headers })
    answered(response)
    if (response.status === 401 && headers.get('authorization') === `Bearer ${token}`) credential.invalidate(token)
    return response
  }
}

/**
 * `Authorization: Bearer <token>` on every backend call, when there is one (after the bounded wait
 * of `untilCurrent`, which the request's signal ends); a 401 drops it.
 */
export function serviceCredentialMiddleware(credential: CredentialSource): Middleware {
  // Each call's cursor, for an opted-in route's scope (http/lastEvent.ts, #8647).
  const calls = new WeakMap<Request, (response: Response) => void>()
  return {
    async onRequest({ request }) {
      calls.set(request, backendCallStarted())
      const token = await (credential.untilCurrent?.(request.signal) ?? credential.current())
      if (token !== undefined && !request.headers.has('authorization')) {
        request.headers.set('authorization', `Bearer ${token}`)
      }
      return request
    },
    onResponse({ request, response }) {
      calls.get(request)?.(response)
      const sent = request.headers.get('authorization')
      if (response.status === 401 && sent?.startsWith('Bearer sbsvc_')) credential.invalidate(sent.slice('Bearer '.length))
      return undefined
    },
  }
}
