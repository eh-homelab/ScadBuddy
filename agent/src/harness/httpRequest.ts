import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from 'node:http'
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createSdkMcpServer, type McpSdkServerConfigWithInstance, tool } from '@anthropic-ai/claude-agent-sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { type AuditActor, type AuditSink, safeDetail } from '../audit/log.js'
import { assertHostAllowed, assertHttpUrl, embeddedIPv4, isInternalAddress, isLoopbackHost, type Resolver, systemResolver } from '../http/egress.js'
import { pinnedRequestOptions, requestFor } from '../http/pinned.js'
import { markUntrusted } from '../safety/untrusted.js'
import { pinnedOutward } from '../tools/pinnedOutward.js'
import { type WorkspaceFiles, sha256, WorkspaceError, type WorkspaceRef, workspacePath } from '../workspace/store.js'
import type { ToolAccess } from '../access/model.js'
import type { RiskTier, TierResolver } from './permissions.js'

// The assistant's `http_request` tool (#827): "curl" for a harness that runs
// with `tools: []` (options.ts: no Bash, no WebFetch) and refuses plugins that
// start a process (plugins.ts). An in-process SDK MCP server, added to a session's
// turn unless `builtin:http` is switched off, or its item is `off`, in `ai_access`
// (#2171, access/capabilities.ts; on by default).
//
// REACH: the internet, `*.internal` names and plain `http:` to any host (#827).
// A GET or HEAD to a private or loopback host (10/8, 172.16/12, 192.168/16,
// fc00::/7, CGNAT 100.64/10, 127/8, ::1, 0/8, `localhost`) is refused (#8178), unless
// the call names that host as `allow_private_host`, which pins the call outward
// (tools/pinnedOutward.ts): a person approves that one call to that one host, and a
// flow run's grant does not cover it (`needsPersonsApproval`, temporal/turnTools.ts). So a
// turn, or a prompt that got into one, cannot read in-cluster services alone. A
// write (POST and the rest) is outward anyway (a person's approval, or a flow run's
// grant), so it may reach such a host without the argument. What egress.ts refuses for every URL the agent itself
// fetches stays refused here: link-local addresses (169.254/16, fe80::/10) and the
// cloud metadata hosts, where a node's own cloud credentials live, and URLs
// carrying user:password.
//
// TIERS, by method (permissions.ts reads the call's input for this one tool):
//   GET, HEAD                  read     runs at once while its URL is on the allow list
//                                       (httpOrigins.ts, #1682); outward when it is not
//   POST, PUT, PATCH, DELETE   outward  parks for a human approval (#258),
//                                       bound to the exact input
//   any, with allow_private_host  outward, whatever its access tier (#8178)
// Anything the resolver does not recognise is `outward`.
//
// GUARDS
//   - Headers are ONLY what the model passed. Nothing from the agent's
//     environment is added (no proxy variables, no user agent, no cookies):
//     the request is built from the tool input alone, and Claude Code's
//     environment, which holds its credential gateway token (run.ts
//     credentialEnv), never reaches this process's request code.
//   - The connection-level headers Node sets itself are refused.
//   - No request carries the turn's secrets (the Claude credential and the
//     plugins' header tokens, the same list the event log is redacted of): a
//     header value, the URL or the body that contains one is refused, so the
//     model cannot be talked into sending its own credential anywhere.
//   - Every hop is checked (assertHttpUrl, assertHostAllowed, and for a GET or
//     HEAD the private-host check) and connects to exactly the address that was
//     checked (pinned.ts), so a name re-pointed between check and connect (DNS
//     rebinding) reaches nothing new. A redirect to a private host other than
//     `allow_private_host` is refused.
//   - Limits: at most MAX_REDIRECTS redirects; one deadline for the whole
//     request (timeout_ms, default 30 s, at most 120 s); the body is read up
//     to SAVE_MAX_BYTES (20 MiB) and returned inline up to INLINE_MAX_BYTES
//     (1 MiB). A longer body is saved (`SavedBodies`: a session's in Postgres,
//     sessions/httpBodies.ts, #2374; a flow's on its pod) and read in pages with
//     `http_response_read`.
//   - Redirects follow fetch's rules (303, and 301/302 after a POST, become a
//     GET with no body); credentials (Authorization, Cookie) are dropped when
//     a redirect leaves the origin, and a 307/308 that would re-send an
//     outward method to another origin is returned instead of followed: the
//     human approved one URL.
//   - Responses are untrusted data (safety/untrusted.ts): every result is
//     wrapped in the `untrusted_data` envelope naming the URL's host.
//   - `save_to_workspace: "<path>"` (#2329) stores the whole body as a file in
//     the session's workspace (workspace/store.ts), under its caps, instead of
//     as a saved body, so workspace_read reads it and an upload can send it.
//     A body cut at SAVE_MAX_BYTES is not stored.
//   - A binary body is never in a result (#2511): it is stored as a workspace
//     file (at save_to_workspace, else `http/<sha256 prefix>-<URL's file name>`)
//     and the result names it, `{name, mediaType, size, sha256}`; workspace_read
//     shows an image as an image. One the workspace cannot hold (cut, over its
//     caps, or no workspace) is kept as a saved body only for the person's
//     download (#1292): http_response_read pages text, never binary.
//   - Every request (every hop) is an `http` audit row: method, scheme, host,
//     status, size and timing, and on the hop that answered, the id its body
//     was saved under, if it was (#1292: AI activity links to the body, served
//     by GET /api/v1/ai/sessions/:id/http/:saved). Never a path, a header or a
//     body.

export const HTTP_SERVER = 'scadbuddy_http'
export const HTTP_TOOL = 'http_request'
export const HTTP_READ_TOOL = 'http_response_read'
export const HTTP_TOOL_NAME = `mcp__${HTTP_SERVER}__${HTTP_TOOL}`
export const HTTP_READ_TOOL_NAME = `mcp__${HTTP_SERVER}__${HTTP_READ_TOOL}`

export const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
export type HttpMethod = (typeof METHODS)[number]
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD'])

export const INLINE_MAX_BYTES = 1024 * 1024
export const SAVE_MAX_BYTES = 20 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 30_000
export const MAX_TIMEOUT_MS = 120_000
export const MAX_REDIRECTS = 5
/** Saved bodies kept per session; the oldest go first. */
export const MAX_SAVED = 10
/** Largest page `http_response_read` returns. */
export const PAGE_MAX_BYTES = INLINE_MAX_BYTES
const PAGE_DEFAULT_BYTES = 256 * 1024

/**
 * The tier of an http tool call by its input, or undefined for any other tool.
 * GET and HEAD (and no method, which the schema defaults to GET) are `read`;
 * anything else, including a method the schema would refuse, is `outward`. The allow
 * list's guard (httpOrigins.ts) raises a GET or HEAD to a URL off the list to `outward`.
 */
export function httpTierOf(toolName: string, input?: unknown): RiskTier | undefined {
  if (toolName === HTTP_READ_TOOL_NAME) return 'read'
  if (toolName !== HTTP_TOOL_NAME) return undefined
  if (pinnedOutward(toolName, input)) return 'outward'
  const method = typeof input === 'object' && input !== null ? (input as { method?: unknown }).method : undefined
  if (method === undefined) return 'read'
  return typeof method === 'string' && READ_METHODS.has(method) ? 'read' : 'outward'
}

/**
 * The http tools' tiers under `http_request`'s access in `ai_access` (#2171): where it is
 * a tier, http_request takes it whatever the method; else `httpTierOf`. `off` is never a
 * tier here: an http_request that is off is not offered at all. A call with
 * `allow_private_host` is outward whatever the access (#8178, pinnedOutward.ts).
 */
export function httpAccessTierOf(override: ToolAccess | undefined): TierResolver {
  return (toolName, input) =>
    toolName === HTTP_TOOL_NAME && override !== undefined && override !== 'off' && !pinnedOutward(toolName, input)
      ? override
      : httpTierOf(toolName, input)
}

/** Header names the model may not set: Node sets them from the request. */
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'te',
  'trailer',
])

/** Dropped when a redirect leaves the origin, as fetch does. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(['authorization', 'cookie', 'proxy-authorization'])

export const HttpRequestInput = {
  method: z.enum(METHODS).optional().describe('HTTP method (default GET); GET and HEAD to a site on the allow list run at once, the others wait for the user to approve'),
  url: z
    .string()
    .max(8192)
    .describe('Absolute http:// or https:// URL; plain http is allowed. A private or loopback host needs allow_private_host'),
  // `catchall`, not `z.record`: see `params` in tools/common.ts (the MCP server
  // bundled in SDK 0.3.283 failed tools/list on a z.record field).
  headers: z
    .object({})
    .catchall(z.string().max(8192))
    .optional()
    .describe('Request headers, exactly as sent; nothing is added'),
  body: z.string().max(SAVE_MAX_BYTES).optional().describe('Request body as text (not for GET or HEAD)'),
  timeout_ms: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`Deadline for the whole request, redirects included (default ${DEFAULT_TIMEOUT_MS}, at most ${MAX_TIMEOUT_MS})`),
  save_to_workspace: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe(
      'Save the whole response body as this file in your workspace (e.g. "downloads/part.stl"), replacing any ' +
        'file there; workspace_read reads it, and uploads can send it',
    ),
  allow_private_host: z
    .string()
    .min(1)
    .max(253)
    .regex(/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/, "must be the URL's host name, lower case, as the URL has it (an IPv6 address in brackets)")
    .optional()
    .describe(
      'Only after a GET or HEAD was refused because its host is, or resolves to, a private or loopback address, ' +
        "and the user wants that request: the URL's host, exactly. The call then waits for a person to approve " +
        'this one request to that host. Always needs a person\'s approval',
    ),
}
// Defaults are applied here, not with zod's `.default()`: the MCP server
// bundled in the SDK validated tool input without applying them (measured on
// SDK 0.3.283: "expected nonoptional, received undefined"; 0.3.287 applies
// them, #1540).
export type HttpRequestInputArgs = z.infer<z.ZodObject<typeof HttpRequestInput>>
export type HttpRequestArgs = Omit<HttpRequestInputArgs, 'method' | 'timeout_ms'> & { method: HttpMethod; timeout_ms: number }

/** The input with its defaults. */
export function withDefaults(input: HttpRequestInputArgs): HttpRequestArgs {
  return { ...input, method: input.method ?? 'GET', timeout_ms: input.timeout_ms ?? DEFAULT_TIMEOUT_MS }
}

const SAVED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const HttpReadInput = {
  id: z
    .string()
    .regex(SAVED_ID, 'a saved response id')
    .describe('The `saved.id` an http_request result gave'),
  // At most what Postgres's `substring` takes (an int4), where a session's saved body is read: the
  // API's ranged read takes the same bound (backend api/crud_agent_blobs.py `OFFSET_MAX`).
  offset: z
    .number()
    .int()
    .min(0)
    .max(2 ** 31 - 2)
    .optional()
    .describe('Byte offset to start at (the previous page\'s next_offset)'),
  length: z
    .number()
    .int()
    .min(1)
    .max(PAGE_MAX_BYTES)
    .optional()
    .describe(`Bytes to read (default ${PAGE_DEFAULT_BYTES}, at most ${PAGE_MAX_BYTES})`),
}
export type HttpReadArgs = z.infer<z.ZodObject<typeof HttpReadInput>>

export type HttpLimits = {
  inlineMaxBytes: number
  saveMaxBytes: number
  maxRedirects: number
}

export const DEFAULT_LIMITS: HttpLimits = {
  inlineMaxBytes: INLINE_MAX_BYTES,
  saveMaxBytes: SAVE_MAX_BYTES,
  maxRedirects: MAX_REDIRECTS,
}

export type HttpRequestContext = {
  /**
   * Where bodies too long to return inline are saved: a session's in Postgres
   * (sessions/httpBodies.ts, #2374), so any replica serves them; a flow's in a directory.
   */
  saved: SavedBodies
  /** The turn's secrets (credential, plugin tokens); no request may carry one. */
  secrets: () => readonly string[]
  /** The audit log; one `http` row per request. */
  audit?: AuditSink | undefined
  actor: AuditActor
  sessionId?: string | undefined
  turnId?: string | undefined
  /** Aborts every request in flight (the turn stopped). */
  signal?: AbortSignal | undefined
  resolve?: Resolver
  limits?: Partial<HttpLimits>
  /**
   * Where `save_to_workspace` and a binary body go (#2329, #2511): a session's workspace, or a
   * flow run's starter's own. save_to_workspace is refused without it.
   */
  workspace?: { files: WorkspaceFiles; ref: WorkspaceRef } | undefined
  /** A redirect to another host is returned (`redirectTo`) instead of followed, as Claude Code's WebFetch does (#2393). */
  sameHostRedirects?: boolean | undefined
  /** Refuse a host that is, or resolves to, the pod's loopback: WebFetch fetches web pages, and loopback is the agent's own services (#2679). */
  refuseLoopback?: boolean | undefined
  /**
   * Refuse a host that is, or resolves to, a private or loopback address (`isInternalAddress`)
   * unless it is the call's `allow_private_host` (#8178). `runHttpRequest` sets it for a GET
   * or HEAD; WebFetch does not.
   */
  refusePrivate?: boolean | undefined
  /** Tests only: a GET or HEAD may reach a private or loopback host with no allow_private_host (their servers listen on loopback). */
  allowPrivate?: boolean | undefined
  /**
   * Whether the allow list matches a URL (#1682, httpOrigins.ts `onList`): a redirect to
   * another origin off the list is not followed (its 3xx is the result, with a note), and a
   * GET or HEAD off it is audited `outward`. Unset while http_request's access is a tier.
   */
  onList?: ((url: URL) => Promise<boolean>) | undefined
}

/** The tier an http request is audited at: its method's, and `outward` for a GET or HEAD off the allow list. */
async function auditTier(method: string, allowPrivateHost: string | undefined, url: string, context: Pick<HttpRequestContext, 'onList'>): Promise<RiskTier> {
  if (!READ_METHODS.has(method) || allowPrivateHost !== undefined) return 'outward'
  if (!context.onList) return 'read'
  try {
    return (await context.onList(new URL(url))) ? 'read' : 'outward'
  } catch {
    return 'outward'
  }
}

function contains(value: string, secrets: readonly string[]): boolean {
  // The same floor as secrets.ts `redact`: shorter strings are not secrets.
  return secrets.some((secret) => secret.length >= 4 && value.includes(secret))
}

/** Why this request must not be sent, or undefined. */
export function requestProblem(args: HttpRequestArgs, secrets: readonly string[]): string | undefined {
  for (const [name, value] of Object.entries(args.headers ?? {})) {
    const lower = name.toLowerCase()
    if (FORBIDDEN_HEADERS.has(lower)) return `the ${name} header is set by the connection and cannot be given`
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return `${JSON.stringify(name)} is not a valid header name`
    if (/[\r\n\0]/.test(value)) return `the ${name} header value contains a line break or NUL`
    if (contains(value, secrets)) return `the ${name} header contains the agent's own credential or a plugin token; it is never sent`
  }
  if (contains(args.url, secrets)) return "the URL contains the agent's own credential or a plugin token; it is never sent"
  if (args.body !== undefined && contains(args.body, secrets)) {
    return "the body contains the agent's own credential or a plugin token; it is never sent"
  }
  if (args.body !== undefined && READ_METHODS.has(args.method)) return `a ${args.method} request cannot have a body`
  if (args.allow_private_host !== undefined) {
    let host: string | undefined
    try {
      host = new URL(args.url).hostname
    } catch {
      // not a URL; exchange says so
    }
    if (host !== undefined && host !== args.allow_private_host) {
      return `allow_private_host is ${args.allow_private_host}, but the URL's host is ${host}`
    }
  }
  return undefined
}

export type Hop = {
  status: number
  statusText: string
  headers: IncomingHttpHeaders
  /** At most `saveMaxBytes`. */
  bytes: Buffer
  /** Whether the body ended before the cap. */
  complete: boolean
}

function textual(contentType: string | undefined, bytes: Buffer): boolean {
  if (contentType) {
    const type = contentType.split(';')[0]!.trim().toLowerCase()
    return (
      type.startsWith('text/') ||
      /[/+](json|xml|javascript|ecmascript|yaml|csv|x-www-form-urlencoded|graphql)$/.test(type) ||
      type === 'image/svg+xml' ||
      type === 'application/x-ndjson'
    )
  }
  return !bytes.subarray(0, 8192).includes(0)
}

/**
 * Whether a final hop's body is saved for paging: when it has one and it does not
 * fit inline, or is binary (never inlined).
 */
function savesBody(hop: Hop, limits: HttpLimits): boolean {
  const contentType = typeof hop.headers['content-type'] === 'string' ? hop.headers['content-type'] : undefined
  const fits = hop.bytes.length <= limits.inlineMaxBytes && hop.complete
  return hop.bytes.length > 0 && !(fits && textual(contentType, hop.bytes))
}

/** `end` moved back so it does not split a UTF-8 sequence. */
function utf8Boundary(bytes: Buffer, end: number): number {
  if (end >= bytes.length) return bytes.length
  let cut = end
  // Back over continuation bytes (10xxxxxx) to the start of the sequence.
  while (cut > 0 && cut > end - 4 && (bytes[cut]! & 0xc0) === 0x80) cut--
  return cut
}

function combinedSignal(signals: (AbortSignal | undefined)[]): AbortSignal {
  return AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined))
}

/** One request to the pinned address; the body read up to `maxBytes`. */
function sendOnce(
  target: URL,
  address: string,
  method: string,
  headers: OutgoingHttpHeaders,
  body: Buffer | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const sent: OutgoingHttpHeaders = { ...headers, host: target.host }
    if (body) sent['content-length'] = body.length
    const req = requestFor(target)({
      ...pinnedRequestOptions(target, address),
      method,
      headers: sent,
      signal,
    })
    req.on('error', reject)
    req.on('response', (res: IncomingMessage) => {
      const chunks: Buffer[] = []
      let size = 0
      let done = false
      const finish = (complete: boolean) => {
        if (done) return
        done = true
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers: res.headers,
          bytes: Buffer.concat(chunks),
          complete,
        })
      }
      res.on('data', (chunk: Buffer) => {
        if (done) return
        const room = maxBytes - size
        if (chunk.length > room) {
          if (room > 0) chunks.push(chunk.subarray(0, room))
          size = maxBytes
          finish(false)
          res.destroy()
          return
        }
        size += chunk.length
        chunks.push(chunk)
      })
      res.on('end', () => finish(true))
      res.on('error', (err) => (done ? undefined : reject(err)))
      res.on('aborted', () => (done ? undefined : reject(new Error('the response was cut off'))))
    })
    req.end(body)
  })
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

export type Outcome =
  | {
      ok: true
      url: URL
      redirects: string[]
      hop: Hop
      /** Set when a redirect was returned instead of followed. */
      note?: string
      /** Where that redirect pointed, with `HttpRequestContext.sameHostRedirects`. */
      redirectTo?: string
      /**
       * Writes the last hop's audit row, naming `saved` when its body was saved
       * under that id. Left to the caller so a row never names a body whose save
       * failed (#2224).
       */
      audit: (saved?: string) => Promise<void>
    }
  | { ok: false; reason: string }

/**
 * Sends the request, following redirects within the limits; audits every hop but
 * the last one of a completed exchange, whose row the caller writes with `audit`
 * once it knows whether the body was saved (#1292, #2224).
 */
export async function exchange(args: HttpRequestArgs, context: Omit<HttpRequestContext, 'saved'>, callSignal?: AbortSignal): Promise<Outcome> {
  const limits = { ...DEFAULT_LIMITS, ...context.limits }
  const resolve = context.resolve ?? systemResolver
  const deadline = AbortSignal.timeout(args.timeout_ms)
  const signal = combinedSignal([deadline, context.signal, callSignal])
  let method: string = args.method
  let body = args.body === undefined ? undefined : Buffer.from(args.body, 'utf8')
  let headers: Record<string, string> = { ...args.headers }
  const redirects: string[] = []
  let url: URL
  try {
    url = assertHttpUrl(args.url, 'url')
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
  for (let hop = 0; ; hop++) {
    const startedAt = new Date()
    const tier = await auditTier(method, args.allow_private_host, url.href, context)
    const audited = (
      outcome: 'ok' | 'error' | 'refused',
      extra: { status?: number; size?: number; detail?: string; saved?: string },
    ) =>
      context.audit?.record({
        kind: 'http',
        action: method,
        surface: 'harness',
        actor: context.actor,
        sessionId: context.sessionId,
        turnId: context.turnId,
        tier,
        inputSummary: JSON.stringify({
          method,
          scheme: url.protocol.replace(/:$/, ''),
          host: url.host,
          ...(hop > 0 ? { redirect: hop } : {}),
          ...(extra.status !== undefined ? { status: extra.status } : {}),
          ...(extra.size !== undefined ? { size_bytes: extra.size } : {}),
          ...(extra.saved !== undefined ? { saved: extra.saved } : {}),
        }),
        outcome,
        ...(extra.detail !== undefined ? { detail: safeDetail(extra.detail, context.secrets()) } : {}),
        startedAt,
        finishedAt: new Date(),
      })
    let addresses: string[]
    try {
      addresses = await assertHostAllowed(url.href, resolve, 'url', 'an allowed host')
      const loopback = context.refuseLoopback ? addresses.find((a) => isLoopbackHost(embeddedIPv4(a) ?? a)) : undefined
      if (loopback !== undefined || (context.refuseLoopback && isLoopbackHost(url.hostname))) {
        throw new Error(`url host ${url.hostname} is, or resolves to, this pod's loopback, not a web page`)
      }
      if (context.refusePrivate && url.hostname !== args.allow_private_host) {
        const internal = addresses.find(isInternalAddress) ?? (isLoopbackHost(url.hostname) ? 'loopback' : undefined)
        if (internal !== undefined) {
          throw new Error(
            `${hop > 0 ? 'redirect' : 'url'} host ${url.hostname} is, or resolves to, ${internal}, a private or loopback address. ` +
              `To read it, call ${HTTP_TOOL} again with allow_private_host: "${url.hostname}" and the URL of that host; ` +
              'a person must then approve that one request',
          )
        }
      }
    } catch (err) {
      const reason = (err as Error).message
      await audited('refused', { detail: reason })
      return { ok: false, reason }
    }
    let result: Hop
    try {
      result = await sendOnce(url, addresses[0]!, method, headers, body, limits.saveMaxBytes, signal)
    } catch (err) {
      const reason = deadline.aborted
        ? `no complete answer within ${args.timeout_ms} ms`
        : signal.aborted
          ? 'the request was stopped'
          : `the request failed: ${(err as Error).message}`
      await audited('error', { detail: reason })
      return { ok: false, reason }
    }
    // The row of the hop whose body is the result names where that body was saved.
    const last = async (saved?: string) => {
      await audited('ok', { status: result.status, size: result.bytes.length, ...(saved !== undefined ? { saved } : {}) })
    }
    const location = result.headers.location
    if (!isRedirect(result.status) || typeof location !== 'string') {
      return { ok: true, url, redirects, hop: result, audit: last }
    }
    if (redirects.length >= limits.maxRedirects) {
      await audited('ok', { status: result.status, size: result.bytes.length })
      return { ok: false, reason: `more than ${limits.maxRedirects} redirects (last: ${url.href} → ${location})` }
    }
    let next: URL
    try {
      next = assertHttpUrl(new URL(location, url).href, 'redirect')
    } catch (err) {
      await audited('ok', { status: result.status, size: result.bytes.length })
      return { ok: false, reason: (err as Error).message }
    }
    const crossOrigin = next.origin !== url.origin
    if (crossOrigin && context.onList && !(await context.onList(next).catch(() => false))) {
      return {
        ok: true,
        url,
        redirects,
        hop: result,
        audit: last,
        note: `not followed: a redirect to ${next.origin}, which is not on the allow list; call ${HTTP_TOOL} with that URL to read it, and a person approves it`,
        redirectTo: next.href,
      }
    }
    if (context.sameHostRedirects && next.host !== url.host) {
      return { ok: true, url, redirects, hop: result, audit: last, note: `not followed: a redirect to another host`, redirectTo: next.href }
    }
    const toGet = result.status === 303 ? method !== 'HEAD' : (result.status === 301 || result.status === 302) && method === 'POST'
    if (!toGet && crossOrigin && !READ_METHODS.has(method)) {
      return {
        ok: true,
        url,
        redirects,
        hop: result,
        audit: last,
        note: `not followed: a ${result.status} would re-send the approved ${method} to another origin (${next.origin})`,
      }
    }
    await audited('ok', { status: result.status, size: result.bytes.length })
    if (toGet) {
      method = 'GET'
      body = undefined
      headers = Object.fromEntries(
        Object.entries(headers).filter(([k]) => !['content-type', 'content-encoding', 'content-language', 'content-location'].includes(k.toLowerCase())),
      )
    }
    if (crossOrigin) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !CREDENTIAL_HEADERS.has(k.toLowerCase())))
    redirects.push(next.href)
    url = next
  }
}

/** What is recorded about a saved body; its id is a UUID. */
export type SavedMeta = { content_type: string | null; size_bytes: number; complete: boolean; url: string }

/** Where a turn's saved bodies are kept, the newest MAX_SAVED of them. Ids are checked UUIDs. */
export interface SavedBodies {
  save(id: string, bytes: Buffer, meta: SavedMeta): Promise<void>
  meta(id: string): Promise<SavedMeta | undefined>
  /** Up to `length` bytes from `offset`; fewer at the end. */
  read(id: string, offset: number, length: number): Promise<Buffer>
  whole(id: string): Promise<{ meta: SavedMeta; bytes: Buffer } | undefined>
}

/**
 * Saved bodies as files in `dir`: `<id>.body`, and its metadata `<id>.json`. A flow
 * turn's, on the pod that runs it (turnServers.ts); a session's are in Postgres.
 */
export function dirBodies(dir: string): SavedBodies {
  return {
    async save(id, bytes, meta) {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, `${id}.body`), bytes, { mode: 0o600 })
      await writeFile(path.join(dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 })
      await prune(dir)
    },
    async meta(id) {
      try {
        return JSON.parse(await readFile(path.join(dir, `${id}.json`), 'utf8')) as SavedMeta
      } catch {
        return undefined
      }
    },
    async read(id, offset, length) {
      const file = await open(path.join(dir, `${id}.body`), 'r')
      try {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await file.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await file.close()
      }
    },
    async whole(id) {
      const meta = await this.meta(id)
      if (!meta) return undefined
      try {
        return { meta, bytes: await readFile(path.join(dir, `${id}.body`)) }
      } catch {
        return undefined
      }
    },
  }
}

/** Keeps the MAX_SAVED newest bodies. */
async function prune(dir: string): Promise<void> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.body'))
  if (names.length <= MAX_SAVED) return
  const dated = await Promise.all(names.map(async (n) => ({ n, t: (await stat(path.join(dir, n))).mtimeMs })))
  dated.sort((a, b) => a.t - b.t)
  for (const { n } of dated.slice(0, dated.length - MAX_SAVED)) {
    const id = n.slice(0, -'.body'.length)
    await rm(path.join(dir, `${id}.body`), { force: true })
    await rm(path.join(dir, `${id}.json`), { force: true })
  }
}

function text(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) }
}

function source(url: string): string {
  let host = url
  try {
    host = new URL(url).host
  } catch {
    // keep the raw text
  }
  return `an HTTP response from ${host}, written by whoever runs that server`
}

/** The `http_request` handler, on already-parsed input. The result is NOT yet marked untrusted. */
export async function runHttpRequest(
  args: HttpRequestArgs,
  context: HttpRequestContext,
  callSignal?: AbortSignal,
): Promise<CallToolResult> {
  const problem = requestProblem(args, context.secrets())
  if (problem) {
    let host = ''
    try {
      host = new URL(args.url).host
    } catch {
      // not a URL; the summary says so below
    }
    await context.audit?.record({
      kind: 'http',
      action: args.method,
      surface: 'harness',
      actor: context.actor,
      sessionId: context.sessionId,
      turnId: context.turnId,
      tier: await auditTier(args.method, args.allow_private_host, args.url, context),
      inputSummary: JSON.stringify({ method: args.method, host }),
      outcome: 'refused',
      detail: safeDetail(problem, context.secrets()),
    })
    return text({ error: `Not sent: ${problem}.` }, true)
  }
  // The workspace path is checked before anything is sent.
  let target: string | undefined
  if (args.save_to_workspace !== undefined) {
    if (!context.workspace) return text({ error: 'Not sent: save_to_workspace needs a session workspace, which is not available here.' }, true)
    if (args.method === 'HEAD') return text({ error: 'Not sent: a HEAD request has no body to save_to_workspace.' }, true)
    try {
      target = workspacePath(args.save_to_workspace)
    } catch (err) {
      return text({ error: `Not sent: ${(err as Error).message}.` }, true)
    }
  }
  const limits = { ...DEFAULT_LIMITS, ...context.limits }
  // A GET or HEAD reaches a private or loopback host only when a person approved it (#8178).
  const refusePrivate = READ_METHODS.has(args.method) && context.allowPrivate !== true
  const outcome = await exchange(args, { ...context, refusePrivate }, callSignal)
  if (!outcome.ok) return text({ error: `Not completed: ${outcome.reason}.` }, true)
  const { hop } = outcome
  const contentType = typeof hop.headers['content-type'] === 'string' ? hop.headers['content-type'] : undefined
  const isText = textual(contentType, hop.bytes)
  const fits = hop.bytes.length <= limits.inlineMaxBytes && hop.complete
  // A binary body is never in the result (#2511): it goes to the workspace, named by its
  // content and the URL's file name unless save_to_workspace names it.
  const binary = !isText && hop.bytes.length > 0 && args.method !== 'HEAD'
  if (target === undefined && binary) target = autoName(outcome.url, hop.bytes)
  const workspace =
    target === undefined
      ? undefined
      : context.workspace
        ? await saveToWorkspace(context, target, hop, contentType, outcome.url)
        : { name: target, error: 'not saved: there is no workspace here' }
  const inWorkspace = workspace !== undefined && 'sha256' in workspace
  // Saved when it does not fit inline, or is binary (not inlined at all), so text can be
  // paged and a person can download it; not when the workspace holds it.
  let saved: string | undefined
  if (savesBody(hop, limits) && !inWorkspace) {
    try {
      saved = randomUUID()
      await context.saved.save(saved, hop.bytes, {
        content_type: contentType ?? null,
        size_bytes: hop.bytes.length,
        complete: hop.complete,
        url: outcome.url.href,
      })
    } catch (err) {
      // The request was made, so its row is still written, naming no body (#2224).
      await outcome.audit()
      throw err
    }
  }
  await outcome.audit(saved)
  let inline: string | null = null
  if (isText) {
    const end = utf8Boundary(hop.bytes, Math.min(hop.bytes.length, limits.inlineMaxBytes))
    inline = hop.bytes.subarray(0, end).toString('utf8')
  }
  const result = {
    status: hop.status,
    status_text: hop.statusText,
    url: outcome.url.href,
    ...(outcome.redirects.length ? { redirects: outcome.redirects } : {}),
    ...(outcome.note ? { note: outcome.note } : {}),
    headers: hop.headers,
    size_bytes: hop.bytes.length,
    // False when the body was longer than the save cap and was cut there.
    body_complete: hop.complete,
    body: args.method === 'HEAD' ? null : inline,
    ...(binary
      ? {
          body_omitted: inWorkspace
            ? `binary content; it is the workspace file ${workspace.name} (workspace_read reads it, an image as an image)`
            : 'binary content; it is not in the workspace (see workspace.error), so it cannot be read here',
        }
      : {}),
    inline_truncated: inline !== null && !fits,
    ...(workspace ? { workspace } : {}),
    saved: saved
      ? {
          id: saved,
          size_bytes: hop.bytes.length,
          // A binary body is kept only for the person to download from AI activity (#1292).
          ...(isText
            ? { read_with: `${HTTP_READ_TOOL_NAME} (id, offset, length)` }
            : { binary: 'kept for the user to download from AI activity; it cannot be read here' }),
          ...(hop.complete ? {} : { note: `only the first ${limits.saveMaxBytes} bytes were kept` }),
        }
      : null,
  }
  return text(result)
}

/**
 * Where a binary body goes without save_to_workspace (#2511): `http/<first 12 of its
 * sha256>-<the URL's file name>`, so the same body from the same URL is the same file.
 */
export function autoName(url: URL, bytes: Buffer): string {
  let base = url.pathname.split('/').pop() ?? ''
  try {
    base = decodeURIComponent(base)
  } catch {
    // keep it encoded
  }
  base = base.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100) || 'body'
  return `http/${sha256(bytes).slice(0, 12)}-${base}`
}

/** A workspace file as a pointer (#2479): its path as the name, never its bytes. */
type WorkspaceSaved =
  | { name: string; mediaType: string; size: number; sha256: string; read_with: string }
  | { name: string; error: string }

/** The body as a workspace file (#2329); a refusal (cut body, caps) is reported, never thrown. */
async function saveToWorkspace(
  context: HttpRequestContext,
  target: string,
  hop: Hop,
  contentType: string | undefined,
  url: URL,
): Promise<WorkspaceSaved> {
  if (!hop.complete) return { name: target, error: `not saved: the body was cut at ${hop.bytes.length} bytes` }
  try {
    const info = await context.workspace!.files.write(context.workspace!.ref, target, hop.bytes, {
      mediaType: contentType?.split(';')[0]?.trim() || undefined,
      // The URL without its query, which can carry a token of the server's.
      source: { tool: HTTP_TOOL, url: `${url.origin}${url.pathname}`, status: hop.status },
    })
    return { name: info.path, mediaType: info.mediaType, size: info.size, sha256: info.sha256, read_with: 'workspace_read' }
  } catch (err) {
    if (err instanceof WorkspaceError) return { name: target, error: `not saved: ${err.message}` }
    throw err
  }
}

/**
 * A saved body whole, with what was recorded about it, for the UI to download
 * (#1292); undefined for anything that is not a saved response id, or one `saved`
 * does not hold (pruned).
 */
export async function savedBody(saved: SavedBodies, id: string): Promise<{ meta: SavedMeta; bytes: Buffer } | undefined> {
  if (!SAVED_ID.test(id)) return undefined
  return saved.whole(id)
}

/** The `http_response_read` handler: one page of a saved body. NOT yet marked untrusted. */
export async function readSavedResponse(input: HttpReadArgs, context: Pick<HttpRequestContext, 'saved'>): Promise<CallToolResult> {
  const args = { id: input.id, offset: input.offset ?? 0, length: input.length ?? PAGE_DEFAULT_BYTES }
  // The schema already refuses anything else; checked again so no name can leave the directory.
  if (!SAVED_ID.test(args.id)) return text({ error: 'not a saved response id' }, true)
  const meta = await context.saved.meta(args.id)
  if (!meta) return text({ error: `no saved response ${args.id} in this session (only the ${MAX_SAVED} newest are kept)` }, true)
  const want = Math.min(args.length, PAGE_MAX_BYTES)
  // Read a few bytes more so a page can end on a whole UTF-8 sequence.
  const chunk = await context.saved.read(args.id, args.offset, want + 4)
  // A binary body is never shown as text or base64 (#2511): http_request stores it in the workspace.
  if (!textual(meta.content_type ?? undefined, chunk)) {
    return text(
      {
        error:
          `saved response ${args.id} is binary, which ${HTTP_READ_TOOL} does not return; ` +
          `request it again with ${HTTP_TOOL}, which stores a binary body as a workspace file for workspace_read`,
      },
      true,
    )
  }
  const bytesRead = chunk.length
  // Skip a split sequence at the start (the previous page ended before it).
  let start = 0
  let end = Math.min(bytesRead, want)
  while (start < end && args.offset + start > 0 && (chunk[start]! & 0xc0) === 0x80) start++
  end = utf8Boundary(chunk, end)
  if (end <= start) end = Math.min(bytesRead, want)
  const page = chunk.subarray(start, end)
  const next = args.offset + end
  return text({
    id: args.id,
    url: meta.url,
    size_bytes: meta.size_bytes,
    offset: args.offset + start,
    next_offset: next < meta.size_bytes ? next : null,
    encoding: 'utf8',
    content: page.toString('utf8'),
  })
}

function signalOf(extra: unknown): AbortSignal | undefined {
  const signal = typeof extra === 'object' && extra !== null ? (extra as { signal?: unknown }).signal : undefined
  return signal instanceof AbortSignal ? signal : undefined
}

/** What the model reads of http_request, and the Tools and plugins page shows. */
export const HTTP_TOOL_DESCRIPTION =
  'Make one HTTP request, like curl, to any http or https URL. ' +
  'GET and HEAD to a site on the allow list (Settings, the headless browser\'s "Opens without asking") run at once; ' +
  'a GET or HEAD to any other site, and every POST, PUT, PATCH and DELETE, waits for the user to approve that exact request. ' +
  'A redirect to another site that is not on the allow list is returned, not followed. ' +
  'A GET or HEAD to a private or loopback address (the local network, the cluster, localhost) is refused unless ' +
  'you name its host as allow_private_host; that request then waits for the user to approve it. ' +
  'Only the headers you give are sent. Returns the status, the response headers and the body ' +
  `(up to ${INLINE_MAX_BYTES} bytes inline); a longer text body is saved and read with ${HTTP_READ_TOOL}. ` +
  'A binary body (an image, a 3MF, a zip) is stored as a workspace file and the result names it; ' +
  'workspace_read reads it, an image as an image. ' +
  'With save_to_workspace any body is stored as that workspace file instead. ' +
  `Follows up to ${MAX_REDIRECTS} redirects.`

/** The in-process MCP server a turn gets while the setting is on. */
export function httpRequestServer(context: HttpRequestContext): McpSdkServerConfigWithInstance {
  const request = tool(
    HTTP_TOOL,
    HTTP_TOOL_DESCRIPTION,
    HttpRequestInput,
    async (args, extra) => {
      const result = await runHttpRequest(withDefaults(args), context, signalOf(extra))
      return markUntrusted(result, HTTP_TOOL, source(args.url))
    },
    { annotations: { openWorldHint: true } },
  )
  const read = tool(
    HTTP_READ_TOOL,
    `Read one page of a response body that ${HTTP_TOOL} saved (its \`saved.id\`), from a byte offset. ` +
      'Text only: a binary body is a workspace file instead. A body saved in an earlier turn may be gone; ' +
      `pass save_to_workspace to ${HTTP_TOOL} to keep one.`,
    HttpReadInput,
    async (args) => markUntrusted(await readSavedResponse(args, context), HTTP_READ_TOOL, 'a saved HTTP response body'),
    { annotations: { readOnlyHint: true } },
  )
  return createSdkMcpServer({ name: HTTP_SERVER, tools: [request, read] })
}

