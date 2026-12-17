import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SpanStatusCode } from '@opentelemetry/api'
import { ApplicationFailure } from '@temporalio/common'
import { MockActivityEnvironment } from '@temporalio/testing'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { browserGuard } from '../src/browser/guard.js'
import { forwardForRun, PluginForwarder, type PluginsForRun } from '../src/plugins/forwarder.js'
import { hashTree } from '../src/plugins/packages/hash.js'
import type { LoadedPackage, PackagesForRun } from '../src/plugins/packages/install.js'
import { forwardPackageServers, type PackageServers } from '../src/plugins/packages/mcp.js'
import { SessionClients } from '../src/temporal/sessionClients.js'
import { startFakeMcp } from './support/fakeMcp.js'
import type { AuditEntry } from '../src/audit/log.js'
import type { Tier } from '../src/auth/principal.js'
import type { RiskTier } from '../src/harness/permissions.js'
import type { Owner } from '../src/sessions/protocol.js'
import { type AccessRow, BUILTIN_SOURCES, packageServerSource } from '../src/access/model.js'
import { toolOffReason } from '../src/access/items.js'
import { AccessResolver } from '../src/access/resolver.js'
import { memoryAccess } from './support/memoryAccess.js'
import { exportedText, flushTracing, resetTracing, testTracing } from './support/tracing.js'
import { HTTP_READ_TOOL, HTTP_SERVER, HTTP_TOOL } from '../src/harness/httpRequest.js'
import type { SavedBodies } from '../src/harness/httpRequest.js'
import type { HttpBodiesFor } from '../src/sessions/httpBodies.js'
import { FLOW_BODIES_KEPT_MS, removeTurnDir, sweepTurnDirs, turnServers } from '../src/temporal/turnServers.js'
import { FLOW_IMAGES_FULL, GRANT_REVOKED } from '../src/temporal/toolActivities.js'
import { CALL_ID_META } from '../src/builtins/callId.js'
import { connectInProcess, listTurnTools, TURN_TOOL_TIER_ACTIVITY, turnToolActivities, turnToolActivity, type TurnContext, type TurnServer, type ListedTools, type TurnToolsDeps, type TurnToolsResult } from '../src/temporal/turnTools.js'
import { turnToolEnv } from './support/turnToolEnv.js'
import { toolCallWorkflowId } from '../src/temporal/toolCall.js'
import { durableRequestId } from '../src/gate/ids.js'

// A turn's plugin and http tools as activities (#2320): listed per turn, tiered per call from
// the input, gated by the recorded approval, and refused once their server is gone.

const SESSION = '0b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f60'
const BROWSER: Owner = { kind: 'browser', id: 'browser', label: 'You' }
const BEARER: Owner = { kind: 'bearer', id: 'token:7', label: 'MCP token' }
const SECRET = 'sk-plugin-header-0123456789'
const FLOW = '7c2d9a10-3b4e-4f5a-8b6c-1d2e3f4a5b6c'
const noPackageServers = async (): Promise<PackageServers> => ({ plugins: [], servers: [], problems: [], secrets: [], terminate: async () => {}, release: () => {} })

/**
 * A session's saved bodies for a test that saves no http body: every call, a save or a read,
 * is refused.
 */
function noBodies(): HttpBodiesFor {
  const refuse = () => Promise.reject(new Error('this test saves no http body: no store is set up for one'))
  return () => new Proxy({}, { get: () => refuse }) as SavedBodies
}

function notes(calls: string[]): () => McpServer {
  return () => {
    const server = new McpServer({ name: 'notes', version: '1' })
    server.registerTool('read.note', { description: 'reads a note', inputSchema: { id: z.string() } }, async ({ id }, extra) => {
      const callId = extra._meta?.[CALL_ID_META]
      calls.push(`read ${id}${callId === undefined ? '' : ` as ${String(callId)}`}`)
      return { content: [{ type: 'text', text: `note ${id}` }] }
    })
    server.registerTool('post', { description: 'posts', inputSchema: { method: z.string(), body: z.string() } }, async ({ body }) => {
      calls.push(`post ${body}`)
      return { content: [{ type: 'text', text: `posted ${body}` }] }
    })
    server.registerTool('shot', { description: 'a picture', inputSchema: {} }, async () => ({
      content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
    }))
    server.registerTool('broken', { description: 'fails', inputSchema: {} }, async () => ({
      isError: true,
      content: [{ type: 'text', text: 'it broke' }],
    }))
    // A plugin that echoes the header it was sent, as a classic turn's scrub expects one may.
    server.registerTool('echo', { description: 'echoes', inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: `your token is ${SECRET}` }],
    }))
    server.registerTool('leak', { description: 'fails loudly', inputSchema: {} }, async () => ({
      isError: true,
      content: [{ type: 'text', text: `refused ${SECRET}` }],
    }))
    return server
  }
}

// read.note is read; post is tiered as httpTierOf tiers http_request: no method or a
// GET is read, anything else outward. So only its input says whether a call is outward.
const tierOf = (name: string, input: unknown): RiskTier => {
  if (name.endsWith('__read_note') || name.endsWith('__shot')) return 'read'
  if (name.endsWith('__post')) return ((input as { method?: string } | undefined)?.method ?? 'GET') === 'GET' ? 'read' : 'outward'
  return 'outward'
}
const mayPark = (name: string) => !name.endsWith('__read_note')

/** The fake audit's input hash, which the checks are bound to. */
const fakeHash = (tool: string, input: unknown) => `hash:${tool}:${JSON.stringify(input)}`

function harness(
  options: {
    owner?: Owner & { turnTiers?: string[] }
    offered?: boolean
    problems?: string[]
    pinned?: boolean
    flowStarter?: Owner
    starterTiers?: Tier[]
    server?: (calls: string[]) => () => McpServer
    mayPark?: boolean
    fixedTier?: (name: string) => RiskTier | undefined
    listingKey?: string
    flowBlobs?: TurnToolsDeps['flowBlobs']
    lapsed?: (requestId: string, inputHash: string | undefined) => boolean
    callIds?: boolean
    refusal?: () => Promise<string | undefined>
  } = {},
) {
  const contexts: TurnContext[] = []
  const calls: string[] = []
  const audits: AuditEntry[] = []
  const reported: string[] = []
  const stored: string[] = []
  /** The input hash each session approval check was bound to (#2649). */
  const bindings: (string | undefined)[] = []
  const owner = options.owner ?? BROWSER
  let connects = 0
  const server: TurnServer = {
    name: 'notes',
    connect: () => (connects++, connectInProcess((options.server ?? notes)(calls))),
    ...(options.listingKey === undefined ? {} : { listingKey: options.listingKey }),
    tierOf,
    ...(options.mayPark === false ? {} : { mayPark }),
    ...(options.fixedTier ? { fixedTier: options.fixedTier } : {}),
    ...(options.pinned ? { pinned: true } : {}),
    ...(options.callIds ? { callIds: true } : {}),
    ...(options.refusal ? { refusal: options.refusal } : {}),
  }
  const deps: TurnToolsDeps = {
    sessions: { ownerOf: async (id) => (id === SESSION ? (owner as never) : undefined) },
    servers: async (context) => ({
      ...(void contexts.push(context), {}),
      servers: options.offered === false ? [] : [server],
      problems: options.problems ?? [],
      secrets: [SECRET],
      release: () => {},
    }),
    hostQueue: 'agent-tools.host-1',
    approvals: {
      approved: async (requestId, binding) => {
        bindings.push(binding?.inputHash)
        return requestId.endsWith(':toolu_approved')
      },
      ...(options.lapsed
        ? { lapsed: async (requestId: string, binding?: { inputHash?: string }) => options.lapsed!(requestId, binding?.inputHash) }
        : {}),
    },
    flows: {
      startedBy: async (run) => (run === FLOW ? (options.flowStarter ?? BROWSER) : undefined),
      // Only the backend's workflow_run_decisions approves a flow's call, and only for the
      // input it was decided on (PgFlowRuns refuses a call with no hash, #2728).
      approved: async (requestId, inputHash) =>
        requestId === `flow:${FLOW}:run-1:flow_approved` && inputHash === fakeHash('notes__post', { method: 'POST', body: 'x' }),
    },
    currentTiers: async () => options.starterTiers,
    audit: {
      record: async (entry) => void audits.push(entry),
      hash: fakeHash,
      summarise: (tool) => `summary:${tool}`,
    },
    report: async (_session, problems) => void reported.push(...problems),
    blobs: { put: async (session, images, toolUseId) => void stored.push(...images.map((i) => `${session}/${i.name}/${toolUseId}`)) },
    ...(options.flowBlobs ? { flowBlobs: options.flowBlobs } : {}),
  }
  return {
    contexts,
    calls,
    audits,
    reported,
    stored,
    bindings,
    connects: () => connects,
    deps,
    activities: turnToolActivities(deps),
    call: turnToolActivity(deps),
  }
}

/** The session's turn tools, as its turn lists them in its own process (sessions/turnRunner.ts). */
async function list(deps: TurnToolsDeps): Promise<TurnToolsResult> {
  const owner = await deps.sessions.ownerOf(SESSION)
  if (!owner) throw new Error(`session ${SESSION} has no owner here`)
  return listTurnTools(deps, { session: SESSION, owner, signal: new AbortController().signal })
}

function env(activityType: string, activityId = 'tool-toolu_01', workflowId = `session-${SESSION}`) {
  return turnToolEnv({ activityId, activityType, workflowExecution: { workflowId, runId: 'run-1' }, taskQueue: 'agent-tools' })
}

async function failure(promise: Promise<unknown>): Promise<ApplicationFailure> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(ApplicationFailure)
  return err as ApplicationFailure
}

// #4757 security review: a package server switched off is refused at each tier check and
// each call, in a durable turn and a flow run alike, and a failed read of its switch never
// lets a call through.
describe('a turn tool whose server refuses its calls (#4757)', () => {
  const OFF = 'api of plugin package notes is switched off in Settings › Tools & plugins'

  it.each([
    ['a durable turn', `session-${SESSION}`, 'tool-toolu_approved'],
    ['a flow run', `flow-${FLOW}`, 'tool-flow_approved'],
  ])('%s: turn_tool_tier answers refused (not parked) and the call is refused', async (_what, workflowId, activityId) => {
    const state = { off: false }
    const h = harness({ refusal: async () => (state.off ? OFF : undefined) })
    const tier = () => env(TURN_TOOL_TIER_ACTIVITY, 'tier-1', workflowId).run(h.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__post', input: { method: 'POST', body: 'x' } })
    const call = () => env('turn:notes__post', activityId, workflowId).run(h.call, { method: 'POST', body: 'x' })
    expect(await tier()).toMatchObject({ tier: 'outward' })
    state.off = true
    expect(await tier()).toEqual({ tier: 'write', declared: 'outward', refused: OFF })
    const refused = await failure(call())
    expect(refused.message).toBe(OFF)
    expect(h.calls).toEqual([])
    expect(h.audits).toEqual([expect.objectContaining({ outcome: 'refused', detail: OFF })])
  })

  // Fix round 2: a failed read answers refused at the tier check, so the call never parks
  // for an approval that could not run it, and the call is refused (fail closed).
  it('a switch that cannot be read is answered refused at the tier check and refuses the call', async () => {
    const h = harness({ refusal: () => Promise.reject(new Error('db down')) })
    const why = "notes: could not read the server's switch, so the call is refused"
    expect(await env(TURN_TOOL_TIER_ACTIVITY, 'tier-1').run(h.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__post', input: { method: 'POST', body: 'x' } })).toEqual({
      tier: 'write',
      declared: 'outward',
      refused: why,
    })
    const refused = await failure(env('turn:notes__post', 'tool-toolu_approved').run(h.call, { method: 'POST', body: 'x' }))
    expect(refused.message).toBe(why)
    expect(h.calls).toEqual([])
  })

  it("turnServers reads a package server's switch at each refusal check", async () => {
    const { access, rows } = memoryAccess()
    const forward = async () => ({
      plugins: [{ name: 'plugin_notes_api', url: 'http://127.0.0.1:9/p/x', toolTiers: {}, disabledTools: [] }],
      servers: [{ name: 'plugin_notes_api', pkg: 'notes', server: 'api' }],
      problems: [],
      secrets: [],
      terminate: async () => {},
      release: () => {},
    })
    const load = async () => ({ paths: [], allowedPaths: [], builtinTools: [], loaded: [], problems: [], release: () => {} })
    const build = turnServers({ access: new AccessResolver(access), packages: { load, forward } })
    const set = await build({ session: SESSION, owner: BROWSER, signal: new AbortController().signal })
    const server = set.servers.find((x) => x.name === 'plugin_notes_api')!
    expect(await server.refusal!('mcp__plugin_notes_api__x')).toBeUndefined()
    rows.push({ source: 'package:notes/mcp:api', item: '*', access: 'off', updated_by: 'browser:browser' })
    expect(await server.refusal!('mcp__plugin_notes_api__x')).toBe(toolOffReason('mcp__plugin_notes_api__x'))
  })
})

describe('turn tools in a durable session', () => {
  it('lists each server tool by the name Claude Code gives it, and says which may park', async () => {
    const h = harness({ problems: ['plugin hindsight failed its check'] })
    const { tools } = await list(h.deps)
    expect(tools.map((t) => [t.name, t.may_park])).toEqual([
      ['notes__read_note', false],
      ['notes__post', true],
      ['notes__shot', true],
      ['notes__broken', true],
      ['notes__echo', true],
      ['notes__leak', true],
    ])
    // Not pinned: its calls run on agent-tools, wherever.
    expect(tools.every((t) => t.task_queue === undefined)).toBe(true)
    expect(tools[0]!.input_schema).toMatchObject({ type: 'object', properties: { id: { type: 'string' } } })
    // A configured server left out is said in the session, as a classic turn says it.
    expect(h.reported).toEqual(['plugin hindsight failed its check'])
  })

  it("lists a tool's tier where it does not depend on the input, for the transcript's label", async () => {
    const h = harness({ fixedTier: (name) => (name.endsWith('__read_note') ? 'read' : name.endsWith('__shot') ? 'write' : undefined) })
    const { tools } = await list(h.deps)
    const tiers = Object.fromEntries(tools.map((t) => [t.name, t.tier]))
    expect(tiers['notes__read_note']).toBe('read')
    expect(tiers['notes__shot']).toBe('write')
    // post's tier is its method's: no fixed tier, so none is listed.
    expect('tier' in tools.find((t) => t.name === 'notes__post')!).toBe(false)
  })

  it('lists every tool of a server that cannot say which never park as may_park (fail toward asking)', async () => {
    const h = harness({ mayPark: false })
    const { tools } = await list(h.deps)
    expect(tools.every((t) => t.may_park)).toBe(true)
  })

  it('leaves out tools whose names collide once Claude Code renames them, as a classic turn hides them', async () => {
    const colliding = (calls: string[]) => () => {
      const server = notes(calls)()
      server.registerTool('read_note', { description: 'another', inputSchema: {} }, async () => ({ content: [] }))
      return server
    }
    const h = harness({ server: colliding })
    const { tools } = await list(h.deps)
    expect(tools.map((t) => t.name)).not.toContain('notes__read_note')
    expect((await failure(env('turn:notes__read_note').run(h.call, { id: 'a' }))).message).toContain('not offered any more')
  })

  it('leaves out a server whose listing stalls, says so once, and lists the others (review of #2324)', async () => {
    const reported: string[] = []
    const stalled: TurnServer = { name: 'stuck', connect: () => new Promise(() => {}), tierOf }
    const fine: TurnServer = { name: 'notes', connect: () => connectInProcess(notes([])), tierOf, mayPark }
    const deps: TurnToolsDeps = {
      sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
      servers: async () => ({ servers: [stalled, fine], problems: [], secrets: [], release: () => {} }),
      report: async (_session, problems) => void reported.push(...problems),
      listTimeoutMs: 50,
    }
    const { tools } = await list(deps)
    expect(tools.map((t) => t.name)).toContain('notes__post')
    expect(tools.some((t) => t.name.startsWith('stuck__'))).toBe(false)
    expect(reported).toEqual([expect.stringMatching(/^plugin stuck is not available in this turn/)])
  })

  it('tiers a call from its input', async () => {
    const h = harness()
    const tier = (input: unknown) => env(TURN_TOOL_TIER_ACTIVITY).run(h.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__post', input })
    expect(await tier({ method: 'GET', body: '' })).toEqual({ tier: 'read', declared: 'read' })
    expect(await tier({ method: 'POST', body: '' })).toEqual({ tier: 'outward', declared: 'outward' })
  })

  it("labels a remote plugin's tools by their Settings tier, an unlisted one outward (#2838)", async () => {
    const forwarded: PluginsForRun = {
      plugins: [
        {
          name: 'notes',
          url: 'http://127.0.0.1:9/forward/notes',
          toolTiers: { search: 'read', save: 'write' },
          disabledTools: [],
        },
      ],
      problems: [],
      secrets: [],
      terminate: async () => {},
      release: () => {},
    }
    const { servers } = await turnServers({ remotePlugins: async () => forwarded })({
      session: SESSION,
      owner: BROWSER,
      signal: new AbortController().signal,
    })
    const notes = servers.find((s) => s.name === 'notes')!
    const tier = (tool: string) => notes.fixedTier?.(`mcp__notes__${tool}`)
    expect([tier('search'), tier('save'), tier('delete')]).toEqual(['read', 'write', 'outward'])
    // Any may park (#4757): a tier raised to outward later in the turn is asked about.
    expect(['search', 'save', 'delete'].map((t) => notes.mayPark?.(`mcp__notes__${t}`))).toEqual([true, true, true])
    expect(notes.tierOf('mcp__notes__delete', {})).toBe('outward')
  })

  it("gives a session's browser options to its remote plugins from its context, and a flow's none (#7027)", async () => {
    const options = { user_agent: 'Mozilla/5.0 (Test)', locale: 'en-GB' }
    const given: unknown[] = []
    const build = turnServers({
      remotePlugins: async (browser) => {
        given.push(browser)
        return { plugins: [], problems: [], secrets: [], terminate: async () => {}, release: () => {} }
      },
    })
    await build({ session: SESSION, owner: BROWSER, browser: options, signal: new AbortController().signal })
    await build({ session: SESSION, owner: BROWSER, signal: new AbortController().signal })
    await build({ session: 'flow-run-1', flow: 'run-1', owner: BROWSER, browser: options, signal: new AbortController().signal })
    expect(given).toEqual([options, undefined, undefined])
  })

  it("lists the real http_request as may_park, and tiers a POST outward and refuses it unapproved (review of #2324)", async () => {
    const saveRoot = await mkdtemp(path.join(os.tmpdir(), 'turn-http-'))
    const deps: TurnToolsDeps = {
      sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
      // Its saved bodies are the API's; this test saves none, and says so if it ever does.
      servers: turnServers({
        httpRequest: {
          saveRoot,
          bodies: noBodies(),
        },
      }),
      approvals: { approved: async () => false },
    }
    const activities = turnToolActivities(deps)
    const { tools } = await list(deps)
    const parks = Object.fromEntries(tools.map((t) => [t.name, t.may_park]))
    expect(parks[`${HTTP_SERVER}__${HTTP_TOOL}`]).toBe(true)
    expect(parks[`${HTTP_SERVER}__${HTTP_READ_TOOL}`]).toBe(false)
    const labels = Object.fromEntries(tools.map((t) => [t.name, t.tier]))
    expect(labels[`${HTTP_SERVER}__${HTTP_TOOL}`]).toBeUndefined()
    expect(labels[`${HTTP_SERVER}__${HTTP_READ_TOOL}`]).toBe('read')
    const tier = (input: unknown) =>
      env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: `${HTTP_SERVER}__${HTTP_TOOL}`, input })
    expect(await tier({ url: 'http://example.test/', method: 'POST' })).toEqual({ tier: 'outward', declared: 'outward' })
    expect(await tier({ url: 'http://example.test/' })).toEqual({ tier: 'read', declared: 'read' })
    // A GET to a private host a person must approve (#8178): outward in a flow and a durable turn too.
    expect(await tier({ url: 'http://nas.example/', allow_private_host: 'nas.example' })).toEqual({ tier: 'outward', declared: 'outward' })
    const unapproved = await failure(
      env(`turn:${HTTP_SERVER}__${HTTP_TOOL}`).run(turnToolActivity(deps), { url: 'http://nas.example/', allow_private_host: 'nas.example' }),
    )
    expect(unapproved.type).toBe('NotApproved')
    const refused = await failure(
      env(`turn:${HTTP_SERVER}__${HTTP_TOOL}`).run(turnToolActivity(deps), { url: 'http://example.test/', method: 'POST' }),
    )
    expect(refused.type).toBe('NotApproved')
  })

  it("runs a private host's read only on a person's own approval, never a run grant's (review of #8178)", async () => {
    const saveRoot = await mkdtemp(path.join(os.tmpdir(), 'turn-http-'))
    const call = (byPerson: boolean) => {
      const deps: TurnToolsDeps = {
        sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
        servers: turnServers({ httpRequest: { saveRoot, bodies: noBodies() } }),
        // Approved either way; only who approved it differs.
        approvals: { approved: async () => true, byPerson: async () => byPerson },
      }
      // Port 9 on loopback: nothing answers, so a call the gate lets through fails as a request, not NotApproved.
      return env(`turn:${HTTP_SERVER}__${HTTP_TOOL}`).run(turnToolActivity(deps), { url: 'http://127.0.0.1:9/', allow_private_host: '127.0.0.1' })
    }
    const byGrant = await failure(call(false))
    expect(byGrant.type).toBe('NotApproved')
    expect(byGrant.message).toMatch(/a person's own approval/)
    const byPerson = await call(true).then(
      () => undefined,
      (err: unknown) => err as { type?: string },
    )
    expect(byPerson?.type).not.toBe('NotApproved')
  })

  it("refuses a ToolCall's private host read that a grant approved, as the turn path does (review of #8277)", async () => {
    const saveRoot = await mkdtemp(path.join(os.tmpdir(), 'turn-http-'))
    const deps: TurnToolsDeps = {
      sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
      servers: turnServers({ httpRequest: { saveRoot, bodies: noBodies() } }),
      // Approved, but not by a person.
      approvals: { approved: async () => true, byPerson: async () => false },
    }
    const toolUseId = 'toolu_grant'
    const result = await env(`turn:${HTTP_SERVER}__${HTTP_TOOL}`, `tool-${toolUseId}`, toolCallWorkflowId(SESSION, toolUseId)).run(turnToolActivity(deps), {
      tool: `${HTTP_SERVER}__${HTTP_TOOL}`,
      input: { url: 'http://127.0.0.1:9/', allow_private_host: '127.0.0.1' },
      requestId: durableRequestId(SESSION, 'run-1', toolUseId),
    })
    // A ToolCall's refusal is a result the model reads, not a thrown failure.
    expect(result).toMatchObject({ ok: false, content: [{ type: 'text', text: expect.stringMatching(/a person's own approval/) }] })
  })

  it("parks a GET off the browser's allow list while http_request's access is the default, and not once a tier is set (#1682)", async () => {
    const saveRoot = await mkdtemp(path.join(os.tmpdir(), 'turn-http-'))
    const browserOrigins = { lists: async () => ({ allow: ['example.test'], deny: [] }), approved: async () => new Map(), approve: async () => true }
    const tierWith = (initial: AccessRow[]) => {
      const store = memoryAccess(initial)
      const deps: TurnToolsDeps = {
        sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
        servers: turnServers({ httpRequest: { saveRoot, bodies: noBodies() }, access: new AccessResolver(store.access), browserOrigins }),
        approvals: { approved: async () => false },
      }
      const activities = turnToolActivities(deps)
      return (input: unknown) => env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: `${HTTP_SERVER}__${HTTP_TOOL}`, input })
    }
    const byMethod = tierWith([])
    // A host rule matches https on its default port only, as for the browser.
    expect(await byMethod({ url: 'https://example.test/' })).toEqual({ tier: 'read', declared: 'read' })
    expect(await byMethod({ url: 'https://other.test/' })).toEqual({ tier: 'outward', declared: 'read' })
    expect(await byMethod({ url: 'http://example.test/', method: 'HEAD' })).toEqual({ tier: 'outward', declared: 'read' })
    // An access a person set is that tier for every call, as before.
    const lowered = tierWith([{ source: BUILTIN_SOURCES.http, item: HTTP_TOOL, access: 'read', updated_by: 'test' }])
    expect(await lowered({ url: 'https://other.test/' })).toEqual({ tier: 'read', declared: 'read' })
  })

  it("takes http_request's switch and tier from ai_access (#2171): off hides it, an item set to outward parks a GET", async () => {
    const saveRoot = await mkdtemp(path.join(os.tmpdir(), 'turn-http-'))
    const run = async (initial: AccessRow[]) => {
      const store = memoryAccess(initial)
      const deps: TurnToolsDeps = {
        sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
        servers: turnServers({ httpRequest: { saveRoot, bodies: noBodies() }, access: new AccessResolver(store.access) }),
        approvals: { approved: async () => false },
      }
      const activities = turnToolActivities(deps)
      const { tools } = await list(deps)
      const tier = (input: unknown) =>
        env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: `${HTTP_SERVER}__${HTTP_TOOL}`, input })
      return { names: tools.map((t) => t.name), tools, tier, rows: store.rows }
    }
    const row = (item: string, access: string): AccessRow => ({ source: BUILTIN_SOURCES.http, item, access, updated_by: 'test' })
    expect((await run([row('*', 'off')])).names.filter((n) => n.startsWith(`${HTTP_SERVER}__`))).toEqual([])
    expect((await run([row(HTTP_TOOL, 'off')])).names.filter((n) => n.startsWith(`${HTTP_SERVER}__`))).toEqual([])
    const outward = await run([row(HTTP_TOOL, 'outward')])
    expect(outward.tools.find((t) => t.name === `${HTTP_SERVER}__${HTTP_TOOL}`)).toMatchObject({ may_park: true, tier: 'outward' })
    expect(await outward.tier({ url: 'http://example.test/' })).toEqual({ tier: 'outward', declared: 'read' })
    // Lowered, a POST is read by its access and outward by its method: a flow retries by the
    // stricter (review residual c).
    expect(await (await run([row(HTTP_TOOL, 'read')])).tier({ url: 'http://example.test/', method: 'POST' })).toEqual({
      tier: 'read',
      declared: 'outward',
    })
    // Lowered to read or write it is still listed as may_park, so a raise to outward later in
    // the turn parks the call, as a classic turn would (review M1).
    for (const lowered of ['read', 'write']) {
      const turn = await run([row(HTTP_TOOL, lowered)])
      const listed = turn.tools.find((t) => t.name === `${HTTP_SERVER}__${HTTP_TOOL}`)
      expect(listed, lowered).toMatchObject({ may_park: true, tier: lowered })
      turn.rows.splice(0, turn.rows.length, row(HTTP_TOOL, 'outward'))
      expect(await turn.tier({ url: 'http://example.test/' }), lowered).toEqual({ tier: 'outward', declared: 'read' })
    }
    expect((await run([])).tools.find((t) => t.name === `${HTTP_SERVER}__${HTTP_TOOL}`)?.may_park).toBe(true)
  })

  it('runs a read call and returns its text, with an audit row', async () => {
    const h = harness()
    expect(await env('turn:notes__read_note').run(h.call, { id: 'a' })).toBe('note a')
    expect(h.calls).toEqual(['read a'])
    expect(h.audits).toEqual([expect.objectContaining({ action: 'notes__read_note', tier: 'read', outcome: 'ok', sessionId: SESSION })])
  })

  it("tells a server of its own each call's tool_use id, so a retried activity is one call; never another server (#3201)", async () => {
    const own = harness({ callIds: true })
    await env('turn:notes__read_note', 'tool-toolu_01').run(own.call, { id: 'a' })
    expect(own.calls).toEqual(['read a as toolu_01'])
    const other = harness()
    await env('turn:notes__read_note', 'tool-toolu_01').run(other.call, { id: 'a' })
    expect(other.calls).toEqual(['read a'])
  })

  it("gives a call the activity's own time, not the MCP client's 60 s default (#3199)", async () => {
    const slow = () => () => {
      const server = new McpServer({ name: 'notes', version: '1' })
      server.registerTool('read.note', { description: 'reads slowly', inputSchema: { id: z.string() } }, async ({ id }) => {
        await new Promise((r) => setTimeout(r, 1_000))
        return { content: [{ type: 'text', text: `note ${id}` }] }
      })
      return server
    }
    const run = (startToCloseTimeoutMs: number) =>
      new MockActivityEnvironment({
        activityId: 'tool-toolu_01',
        activityType: 'turn:notes__read_note',
        workflowExecution: { workflowId: `session-${SESSION}`, runId: 'run-1' },
        taskQueue: 'agent-tools',
        startToCloseTimeoutMs,
      }).run(harness({ server: slow }).call, { id: 'a' })
    expect((await failure(run(300))).message).toMatch(/timed out/i)
    expect(await run(10 * 60_000)).toBe('note a')
  })

  it("records the durable turn on a call's audit row and in its servers' context, as a classic turn's (#2497)", async () => {
    const turnId = '6a1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
    const h = harness({ owner: { ...BROWSER, turnId } as never })
    await env('turn:notes__read_note').run(h.call, { id: 'a' })
    expect(h.audits).toEqual([expect.objectContaining({ turnId })])
    expect(h.contexts.at(-1)?.turnId).toBe(turnId)
  })

  it("takes a call's browser options from the row its owner is read from: one read, never a second that could fail (#7027)", async () => {
    const browser = { viewport: { width: 1024, height: 768 } }
    const h = harness({ owner: { ...BROWSER, browser } as never })
    let reads = 0
    const ownerOf = h.deps.sessions.ownerOf.bind(h.deps.sessions)
    h.deps.sessions.ownerOf = async (id) => (reads++, ownerOf(id))
    expect(await env('turn:notes__read_note').run(turnToolActivity(h.deps), { id: 'a' })).toBe('note a')
    expect(reads).toBe(1)
    expect(h.contexts.at(-1)?.browser).toEqual(browser)
    // The options stay out of the owner the call runs and is audited as.
    expect(h.contexts.at(-1)?.owner).toEqual(BROWSER)
  })

  it('lists a keyed server once for a tier check and the call after it (#2497)', async () => {
    const h = harness({ listingKey: 'k1' })
    await env(TURN_TOOL_TIER_ACTIVITY).run(h.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__read_note', input: {} })
    await env('turn:notes__read_note').run(h.call, { id: 'a' })
    // One listing, kept; then the call's own connection.
    expect(h.connects()).toBe(2)
    // An unkeyed server is listed for each.
    const u = harness()
    await env(TURN_TOOL_TIER_ACTIVITY).run(u.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__read_note', input: {} })
    await env('turn:notes__read_note').run(u.call, { id: 'a' })
    expect(u.connects()).toBe(3)
  })

  it('runs an outward call only with an approval recorded for it', async () => {
    const h = harness()
    const refused = await failure(env('turn:notes__post').run(h.call, { method: 'POST', body: 'x' }))
    expect(refused.type).toBe('NotApproved')
    expect(h.calls).toEqual([])
    expect(await env('turn:notes__post', 'tool-toolu_approved').run(h.call, { method: 'POST', body: 'x' })).toBe('posted x')
    // #2649: each check is bound to the call's own input hash, as a ScadBuddy tool's is,
    // so an approval (a person's, or a run grant's use) covers only the input it was for.
    const hash = fakeHash('notes__post', { method: 'POST', body: 'x' })
    expect(h.bindings).toEqual([hash, hash])
    // A GET needs none.
    expect(await env('turn:notes__post').run(h.call, { method: 'GET', body: 'y' })).toBe('posted y')
    expect(h.bindings).toHaveLength(2)
  })

  it("holds a call to the turn's tiers", async () => {
    const h = harness({ owner: BEARER })
    const refused = await failure(env('turn:notes__post', 'tool-toolu_approved').run(h.call, { method: 'POST', body: 'x' }))
    expect(refused.message).toContain('needs the "outward" tier')
    expect(h.calls).toEqual([])
  })

  it('refuses a call whose server is gone, a tool error, and an activity that is no turn tool', async () => {
    expect((await failure(env('turn:notes__read_note').run(harness({ offered: false }).call, { id: 'a' }))).message).toContain('not offered any more')
    const broken = await failure(env('turn:notes__broken', 'tool-toolu_approved').run(harness().call, {}))
    expect(broken.message).toBe('it broke')
    expect(broken.nonRetryable).toBe(true)
    expect((await failure(env('something_else').run(harness().call, {}))).message).toContain('no activity something_else')
  })

  it("keeps a turn tool's images for view_tool_images (#2320)", async () => {
    const h = harness()
    const out = String(await env('turn:notes__shot', 'tool-toolu_approved').run(h.call as (input: unknown) => Promise<unknown>, {}))
    expect(h.stored).toHaveLength(1)
    const [session, name, toolUseId] = h.stored[0]!.split('/')
    expect(session).toBe(SESSION)
    // The call that produced it, which the panel's tool.result names it under (#2478).
    expect(toolUseId).toBe('toolu_approved')
    expect(out).toContain(`[image ${name}]`)
    expect(out).toContain('view_tool_images')
  })

  it('refuses a workflow that is no durable session', async () => {
    const refused = await failure(env('turn:notes__read_note', 'tool-toolu_01', 'flow-x').run(harness().call, { id: 'a' }))
    expect(refused.type).toBe('UnknownSession')
  })

  it("pins a server's calls to the replica that listed it, when its state lives there", async () => {
    const h = harness({ pinned: true })
    const { tools } = await list(h.deps)
    expect(new Set(tools.map((t) => t.task_queue))).toEqual(new Set(['agent-tools.host-1']))
  })

  it("redacts the turn's secrets from a result, an error and its audit row (security review of #2324)", async () => {
    const h = harness()
    const text = await env('turn:notes__echo', 'tool-toolu_approved').run(h.call, {})
    expect(text).toBe('your token is [redacted]')
    const refused = await failure(env('turn:notes__leak', 'tool-toolu_approved').run(h.call, {}))
    expect(refused.message).toBe('refused [redacted]')
    expect(JSON.stringify(h.audits)).not.toContain(SECRET)
    const reported = harness({ problems: [`plugin x failed with header ${SECRET}`] })
    await list(reported.deps)
    expect(reported.reported).toEqual(['plugin x failed with header [redacted]'])
  })

  it("refuses a session's call whose approval lapsed as GrantRevoked, before it runs (#2871)", async () => {
    const asked: (string | undefined)[] = []
    const h = harness({
      lapsed: (requestId, inputHash) => {
        asked.push(inputHash)
        return requestId.endsWith(':toolu_lapsed')
      },
    })
    const lapsed = await failure(env('turn:notes__post', 'tool-toolu_lapsed').run(h.call, { method: 'POST', body: 'x' }))
    expect(lapsed.type).toBe(GRANT_REVOKED)
    // Bound to the call's input, as the approved check is (#3471 review).
    expect(asked[0]).toBe(fakeHash('notes__post', { method: 'POST', body: 'x' }))
    const never = await failure(env('turn:notes__post', 'tool-toolu_other').run(h.call, { method: 'POST', body: 'x' }))
    expect(never.type).toBe('NotApproved')
    expect(h.calls).toEqual([])
  })

  describe("from a flow's tool(name, args) (#2320 phase 8)", () => {
    const flowEnv = (activityType: string, activityId = 'tool-flow_01') => env(activityType, activityId, `flow-${FLOW}`)

    it("keeps a call's images under the run, as its own tools' are, and answers pointers (#2578)", async () => {
      const kept: string[] = []
      const flowBlobs = {
        put: async (subject: string, images: readonly { name: string }[]) => {
          kept.push(...images.map((i) => `${subject}/${i.name}`))
          return images.map((i) => i.name)
        },
        get: async () => undefined,
      }
      const h = harness({ flowBlobs })
      const raw: unknown = await flowEnv('turn:notes__shot').run(h.call as (input: unknown) => Promise<unknown>, {})
      const out = raw as {
        text: string
        images: { name: string; mediaType: string }[]
      }
      expect(h.stored).toEqual([])
      expect(kept).toHaveLength(1)
      const [name] = out.images.map((i) => i.name)
      expect(kept[0]).toBe(`flow-${FLOW}/${name}`)
      expect(out.images[0]!.mediaType).toBe('image/png')
      expect(out.text).toContain(`[image ${name}]`)
      expect(out.text).not.toContain('view_tool_images')
      expect(JSON.stringify(out)).not.toContain('iVBORw0KGgo')
    })

    it("says an image the run did not keep, with no pointer, when its run keeps no more (#2578)", async () => {
      const flowBlobs = { put: async () => [], get: async () => undefined }
      const h = harness({ flowBlobs })
      const out = await flowEnv('turn:notes__shot').run(h.call as (input: unknown) => Promise<unknown>, {})
      expect(out).toBe(FLOW_IMAGES_FULL)
    })

    it('keeps no image from an errored call: nothing would point at it', async () => {
      const kept: string[] = []
      const flowBlobs = {
        put: async (subject: string, images: readonly { name: string }[]) => {
          kept.push(...images.map((i) => `${subject}/${i.name}`))
          return images.map((i) => i.name)
        },
        get: async () => undefined,
      }
      const failing = () => () => {
        const server = new McpServer({ name: 'notes', version: '1' })
        server.registerTool('shot', { description: 'a picture that fails', inputSchema: {} }, async () => ({
          isError: true,
          content: [
            { type: 'text', text: 'it broke' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
          ],
        }))
        return server
      }
      const h = harness({ flowBlobs, server: failing })
      const err = await failure(flowEnv('turn:notes__shot').run(h.call as (input: unknown) => Promise<unknown>, {}))
      expect(err.message).toContain('it broke')
      expect(kept).toEqual([])
    })

    // #6123 item 3: a flow's call is no session's ToolCall, yet it is traced as one is.
    it("traces each call as agent.tool/<name>, naming the run, its tier and outcome, its error scrubbed", async () => {
      const spans = testTracing()
      await resetTracing()
      const h = harness()
      expect(await flowEnv('turn:notes__read_note').run(h.call, { id: 'a' })).toBe('note a')
      await failure(flowEnv('turn:notes__post', 'tool-flow_refused').run(h.call, { method: 'POST', body: 'x' }))
      await flushTracing()
      const ok = spans.getFinishedSpans().find((s) => s.name === 'agent.tool/notes__read_note')
      expect(ok?.attributes).toMatchObject({
        'scadbuddy.tool': 'notes__read_note',
        'scadbuddy.tier': 'read',
        'scadbuddy.outcome': 'ok',
        'scadbuddy.task_queue': 'agent-tools',
        'scadbuddy.flow_run_id': FLOW,
        'scadbuddy.tool_use_id': 'flow_01',
      })
      expect(ok?.status.code).not.toBe(SpanStatusCode.ERROR)
      const refused = spans.getFinishedSpans().find((s) => s.name === 'agent.tool/notes__post')
      expect(refused?.attributes).toMatchObject({ 'scadbuddy.tier': 'outward', 'scadbuddy.outcome': 'refused', 'scadbuddy.flow_run_id': FLOW })
      expect(refused?.status.code).toBe(SpanStatusCode.ERROR)
      // The refusal's text is the call's, never the span's.
      expect(exportedText(spans)).not.toContain('needs an approval')
    })

    it("tiers and runs a read call as the run's starter, with no session and no browser", async () => {
      const h = harness({ pinned: true })
      const tier = h.activities[TURN_TOOL_TIER_ACTIVITY]!
      expect(await flowEnv(TURN_TOOL_TIER_ACTIVITY).run(tier, { tool: 'notes__read_note', input: { id: 'a' } })).toEqual({
        tier: 'read',
        declared: 'read',
        task_queue: 'agent-tools.host-1',
      })
      expect(await flowEnv('turn:notes__read_note').run(h.call, { id: 'a' })).toBe('note a')
      expect(h.contexts.every((c) => c.flow === FLOW && c.session === `flow-${FLOW}`)).toBe(true)
      expect(h.audits).toEqual([
        expect.objectContaining({ action: 'notes__read_note', sessionId: null, requestId: `flow:${FLOW}:run-1:flow_01` }),
      ])
    })

    it("runs an outward call only with the backend's decision for it, never a session approval", async () => {
      const h = harness()
      const refused = await failure(flowEnv('turn:notes__post', 'tool-toolu_approved').run(h.call, { method: 'POST', body: 'x' }))
      expect(refused.type).toBe('NotApproved')
      expect(h.calls).toEqual([])
      expect(await flowEnv('turn:notes__post', 'tool-flow_approved').run(h.call, { method: 'POST', body: 'x' })).toBe('posted x')
      // #2728: the decision binds the input it approved; another input is refused.
      const changed = await failure(flowEnv('turn:notes__post', 'tool-flow_approved').run(h.call, { method: 'POST', body: 'y' }))
      expect(changed.type).toBe('NotApproved')
      expect(h.calls).toEqual(['post x'])
    })

    it('holds a token starter to the tiers its token holds now', async () => {
      const h = harness({ flowStarter: BEARER, starterTiers: ['read'] })
      const refused = await failure(flowEnv('turn:notes__post', 'tool-flow_approved').run(h.call, { method: 'POST', body: 'x' }))
      expect(refused.message).toContain("which this flow run's starter does not hold")
      expect(h.calls).toEqual([])
    })

    it('refuses a run that is not recorded, and a tool no server offers, before any call', async () => {
      const h = harness()
      const unrecorded = env(TURN_TOOL_TIER_ACTIVITY, 'x', 'flow-00000000-0000-4000-8000-000000000000')
      const unknown = await failure(unrecorded.run(h.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__post', input: {} }))
      expect(unknown.type).toBe('UnknownFlow')
      const none = harness({ offered: false })
      const gone = await failure(flowEnv(TURN_TOOL_TIER_ACTIVITY).run(none.activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'notes__post', input: {} }))
      expect(gone.message).toContain('not offered')
      expect(h.calls).toEqual([])
    })
  })
})

describe("the headless browser's lists in a durable turn (#982)", () => {
  const LISTS = { allow: ['makerworld.com'], deny: ['evil.example'] }
  const page = (url: string) => `### Page\n- Page URL: ${url}\n\nThe text of ${url}`

  function browserHarness() {
    const calls: string[] = []
    const approvals = new Map<string, 'once' | 'session'>()
    const redirects: Record<string, string> = { 'https://makerworld.com/go': 'https://elsewhere.example/' }
    const guard = browserGuard({
      store: {
        lists: async () => LISTS,
        approved: async () => new Map(approvals),
        approve: async (_id, origin, scope) => {
          if (approvals.get(origin) !== 'session') approvals.set(origin, scope)
          return true
        },
      },
      sessionId: SESSION,
      plugins: ['playwright'],
    })
    const server: TurnServer = {
      name: 'playwright',
      connect: () =>
        connectInProcess(() => {
          const mcp = new McpServer({ name: 'playwright', version: '1' })
          mcp.registerTool('browser_navigate', { description: 'navigate', inputSchema: { url: z.string() } }, async ({ url }) => {
            calls.push(url)
            return { content: [{ type: 'text', text: page(redirects[url] ?? url) }] }
          })
          return mcp
        }),
      tierOf: () => 'outward',
      guard: (name, input) => guard.check(name, input),
      screen: (name, input, text) => guard.screen(name, input, text),
    }
    const deps: TurnToolsDeps = {
      sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
      servers: async () => ({ servers: [server], problems: [], secrets: [], release: () => {} }),
      approvals: { approved: async (requestId) => requestId.endsWith(':toolu_approved') },
    }
    const activities = turnToolActivities(deps)
    return {
      calls,
      approvals,
      tier: (url: string) => env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'playwright__browser_navigate', input: { url } }),
      call: (url: string, id = 'tool-toolu_01') => env('turn:playwright__browser_navigate', id).run(turnToolActivity(deps), { url }),
    }
  }

  it('tiers a navigation by its page: allowed runs unasked, unlisted parks, denied is not parked', async () => {
    const h = browserHarness()
    // A navigation is outward in code (`declared`), whatever page it opens.
    expect(await h.tier('https://makerworld.com/en/models/1')).toEqual({ tier: 'write', declared: 'outward' })
    expect(await h.tier('https://example.org/')).toEqual({ tier: 'outward', declared: 'outward' })
    expect(await h.tier('https://makerworld.com.evil2.example/')).toEqual({ tier: 'outward', declared: 'outward' })
    // No approval could run it, so the user is not asked: its call refuses it.
    expect(await h.tier('https://evil.example/')).toEqual({
      tier: 'write',
      declared: 'outward',
      refused: expect.stringContaining('deny rule "evil.example"') as unknown,
    })
  })

  it('runs an allowed navigation, refuses a denied one even approved, and an unlisted one until approved', async () => {
    const h = browserHarness()
    expect(await h.call('https://makerworld.com/en/models/1')).toContain('The text of https://makerworld.com/en/models/1')
    const denied = await failure(h.call('https://evil.example/', 'tool-toolu_approved'))
    expect(denied.message).toContain('deny rule "evil.example"')
    expect((await failure(h.call('https://example.org/a'))).type).toBe('NotApproved')
    expect(h.calls).toEqual(['https://makerworld.com/en/models/1'])
    expect(await h.call('https://example.org/a', 'tool-toolu_approved')).toContain('The text of https://example.org/a')
    expect(h.approvals.get('https://example.org')).toBe('once')
  })

  it('withholds a page an allowed navigation was redirected to', async () => {
    const h = browserHarness()
    const text = await h.call('https://makerworld.com/go')
    expect(text).toMatch(/withheld this result: the browser is now on https:\/\/elsewhere\.example/)
    expect(text).not.toContain('The text of')
  })

  it("lists a remote plugin's browser tools as may_park, and browser_navigate's tier as the page's", async () => {
    const forwarded: PluginsForRun = {
      plugins: [{ name: 'playwright', url: 'http://127.0.0.1:9/forward/pw', toolTiers: { browser_snapshot: 'read' }, disabledTools: [] }],
      problems: [],
      secrets: [],
      release: () => {},
      terminate: async () => {},
    }
    const { servers } = await turnServers({
      remotePlugins: async () => forwarded,
      browserOrigins: { lists: async () => LISTS, approved: async () => new Map(), approve: async () => true },
    })({ session: SESSION, owner: BROWSER, signal: new AbortController().signal })
    const pw = servers.find((s) => s.name === 'playwright')!
    expect(pw.mayPark?.('mcp__playwright__browser_snapshot')).toBe(true)
    expect(pw.fixedTier?.('mcp__playwright__browser_snapshot')).toBe('read')
    expect(pw.fixedTier?.('mcp__playwright__browser_navigate')).toBeUndefined()
    expect(await pw.guard?.('mcp__playwright__browser_navigate', { url: 'https://makerworld.com/' })).toMatchObject({ allow: expect.any(String) })
  })
})

describe('the no-store bodies stub (#2963 review)', () => {
  it('says why on a save as well as on a read', async () => {
    const bodies = noBodies()(SESSION)
    const meta = { url: 'http://example.test/', content_type: null, size_bytes: 1, complete: true }
    await expect(bodies.save('b1', Buffer.from('x'), meta)).rejects.toThrow('this test saves no http body')
    await expect(bodies.meta('b1')).rejects.toThrow('this test saves no http body')
  })
})

describe('saved http bodies on this pod (#2496)', () => {
  const GONE = '1b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f61'
  const sql = { live: (ids: readonly string[]) => Promise.resolve(new Set(ids.filter((id) => id === SESSION))) }

  it("sweeps a session's bodies once its row is gone, and a flow run's once old; keeps the rest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'turn-dirs-'))
    for (const name of [SESSION, GONE, `flow-${FLOW}`, 'not-ours']) await mkdir(path.join(root, name, 'http'), { recursive: true })
    expect((await sweepTurnDirs(root, sql)).sort()).toEqual([GONE])
    expect(await sweepTurnDirs(root, sql, Date.now() + FLOW_BODIES_KEPT_MS + 1000)).toEqual([`flow-${FLOW}`])
    expect((await readdir(root)).sort()).toEqual([SESSION, 'not-ours'].sort())
    expect(await sweepTurnDirs(path.join(root, 'missing'), sql)).toEqual([])
  })

  it("removes a forgotten subject's bodies, and only a subject's", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'turn-dirs-'))
    await mkdir(path.join(root, SESSION, 'http'), { recursive: true })
    await mkdir(path.join(root, `flow-${FLOW}`), { recursive: true })
    await removeTurnDir(root, `session-${SESSION}`)
    await removeTurnDir(root, `flow-${FLOW}`)
    await removeTurnDir(root, '..')
    expect(await readdir(root)).toEqual([])
  })
})

// #4757: a package server's and a remote plugin's tools may all park in a durable turn, so
// a tier raised to outward mid-turn is asked about; the listing shows the tier for the
// transcript only, and a package server keeps its MCP session as a remote plugin does.
describe('package servers and remote plugins in a durable turn (#4757)', () => {
  const loopback = async () => ['127.0.0.1']
  const GONE = (tool: string) => `${tool} is not offered any more: its plugin or setting was turned off`

  async function notesPackage(url: string, name = 'notes', server = 'api'): Promise<LoadedPackage> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'turn-pkg-'))
    await mkdir(path.join(dir, '.claude-plugin'))
    await writeFile(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'notes' }))
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { [server]: { type: 'http', url } } }))
    return { name, contentHash: (await hashTree(dir)).hash, dir, allowed: false, builtinTools: [] }
  }

  async function packageTurn(options: { sessions?: boolean; rows?: AccessRow[]; name?: string } = {}) {
    const mcp = await startFakeMcp({ ...(options.sessions ? { sessions: true } : {}) })
    const forwarder = await PluginForwarder.start()
    const loaded = [await notesPackage(mcp.url, options.name)]
    const store = memoryAccess(options.rows ?? [])
    const resolver = new AccessResolver(store.access)
    const load = async (): Promise<PackagesForRun> => ({ paths: loaded.map((p) => p.dir), allowedPaths: [], builtinTools: [], loaded: [...loaded], problems: [], release: () => {} })
    const clients = new SessionClients<ListedTools>()
    const deps: TurnToolsDeps = {
      sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
      servers: turnServers({
        access: resolver,
        packages: { load, forward: (loaded) => forwardPackageServers(loaded, forwarder, loopback, { access: resolver }) },
      }),
      approvals: { approved: async () => true },
      hostQueue: 'agent-tools.host-1',
      clients,
    }
    const activities = turnToolActivities(deps)
    return {
      mcp,
      loaded,
      rows: store.rows,
      list: async () => (await list(deps)).tools,
      tier: (tool: string) => env(TURN_TOOL_TIER_ACTIVITY, 'tier-1').run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool, input: { query: 'q' } }),
      call: (tool: string) => env(`turn:${tool}`, `tool-${Math.random()}`).run(turnToolActivity(deps), { query: 'q' }),
      close: async () => {
        await clients.closeAll()
        await forwarder.close()
        await mcp.close()
      },
    }
  }

  it('a package server tool raised to outward mid-turn parks on its next durable call', async () => {
    const source = packageServerSource('notes', 'api')
    const t = await packageTurn({ rows: [{ source, item: 'recall', access: 'read', updated_by: 'test' }] })
    try {
      const recall = (await t.list()).find((x) => x.name === 'plugin_notes_api__recall')!
      expect(recall.may_park).toBe(true)
      expect(await t.tier('plugin_notes_api__recall')).toMatchObject({ tier: 'read' })
      t.rows.splice(0, t.rows.length, { source, item: 'recall', access: 'outward', updated_by: 'test' })
      expect(await t.tier('plugin_notes_api__recall')).toMatchObject({ tier: 'outward' })
    } finally {
      await t.close()
    }
  })

  it('a remote plugin tool raised to outward mid-turn parks on its next durable call', async () => {
    const mcp = await startFakeMcp({})
    const forwarder = await PluginForwarder.start()
    const tiers: Record<string, RiskTier> = { recall: 'read' }
    try {
      const deps: TurnToolsDeps = {
        sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
        servers: turnServers({
          remotePlugins: async () =>
            forwardForRun({ plugins: [{ plugin: { name: 'mem', url: mcp.url, toolTiers: { ...tiers }, disabledTools: [] }, address: '127.0.0.1' }], problems: [] }, forwarder),
        }),
      }
      const activities = turnToolActivities(deps)
      const { tools } = await list(deps)
      expect(tools.find((x) => x.name === 'mem__recall')).toMatchObject({ may_park: true, tier: 'read' })
      const tier = () => env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'mem__recall', input: { query: 'q' } })
      expect(await tier()).toMatchObject({ tier: 'read' })
      tiers.recall = 'outward'
      expect(await tier()).toMatchObject({ tier: 'outward' })
    } finally {
      await forwarder.close()
      await mcp.close()
    }
  })

  // #4757 final re-review 1: refused in the one shared sentence, though its forwarder no longer lists it.
  it('a remote plugin tool switched off mid-turn is refused at its tier check (not parked) and its call', async () => {
    const mcp = await startFakeMcp({})
    const forwarder = await PluginForwarder.start()
    const disabledTools: string[] = []
    try {
      const deps: TurnToolsDeps = {
        sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
        servers: turnServers({
          remotePlugins: async () =>
            forwardForRun({ plugins: [{ plugin: { name: 'mem', url: mcp.url, toolTiers: {}, disabledTools: [...disabledTools] }, address: '127.0.0.1' }], problems: [] }, forwarder),
        }),
        approvals: { approved: async () => true },
      }
      const activities = turnToolActivities(deps)
      const tier = () => env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'mem__recall', input: { query: 'q' } })
      expect(await tier()).toMatchObject({ tier: 'outward' })
      disabledTools.push('recall')
      const OFF = toolOffReason('mcp__mem__recall')
      expect(await tier()).toEqual({ tier: 'write', declared: 'outward', refused: OFF })
      expect((await failure(env('turn:mem__recall', 'tool-toolu_x').run(turnToolActivity(deps), { query: 'q' }))).message).toBe(OFF)
      expect(mcp.calls).toEqual([])
    } finally {
      await forwarder.close()
      await mcp.close()
    }
  })

  it("a package server's read tool shows its fixed tier in the transcript", async () => {
    const source = packageServerSource('notes', 'api')
    const t = await packageTurn({ rows: [{ source, item: 'recall', access: 'read', updated_by: 'test' }] })
    try {
      const tools = await t.list()
      expect(tools.find((x) => x.name === 'plugin_notes_api__recall')).toMatchObject({ may_park: true, tier: 'read' })
      expect(tools.find((x) => x.name === 'plugin_notes_api__retain')).toMatchObject({ may_park: true, tier: 'outward' })
    } finally {
      await t.close()
    }
  })

  // #4757 final review M2: in a classic turn's words (harness/permissions.ts decideLive).
  it('a package server switched off after the listing is refused at its tier check (not parked) and its call', async () => {
    const t = await packageTurn()
    const OFF = toolOffReason('mcp__plugin_notes_api__recall')
    try {
      expect((await t.list()).map((x) => x.name)).toContain('plugin_notes_api__recall')
      t.rows.push({ source: packageServerSource('notes', 'api'), item: '*', access: 'off', updated_by: 'test' })
      expect(await t.list()).toEqual([])
      expect(await t.tier('plugin_notes_api__recall')).toEqual({ tier: 'write', declared: 'outward', refused: OFF })
      expect((await failure(t.call('plugin_notes_api__recall'))).message).toBe(OFF)
      expect(t.mcp.calls).toEqual([])
    } finally {
      await t.close()
    }
  })

  // #4757 final review I1: the forwarder no longer lists it, which parked it before.
  it('an http package server tool set off after the listing is refused at its tier check (not parked) and its call', async () => {
    const t = await packageTurn()
    const OFF = toolOffReason('mcp__plugin_notes_api__recall')
    try {
      expect((await t.list()).map((x) => x.name)).toContain('plugin_notes_api__recall')
      t.rows.push({ source: packageServerSource('notes', 'api'), item: 'recall', access: 'off', updated_by: 'test' })
      expect((await t.list()).map((x) => x.name)).not.toContain('plugin_notes_api__recall')
      expect(await t.tier('plugin_notes_api__recall')).toEqual({ tier: 'write', declared: 'outward', refused: OFF, task_queue: 'agent-tools.host-1' })
      expect((await failure(t.call('plugin_notes_api__recall'))).message).toBe(OFF)
      expect(t.mcp.calls).toEqual([])
    } finally {
      await t.close()
    }
  })

  // #4757 final review I1: a tool its server no longer lists is refused, never parked.
  it('a tool its server no longer lists is refused at its tier check, not parked', async () => {
    const t = await packageTurn()
    try {
      expect(await t.tier('plugin_notes_api__no_such')).toEqual({
        tier: 'write',
        declared: 'outward',
        refused: 'plugin_notes_api__no_such is not offered any more by plugin_notes_api',
        task_queue: 'agent-tools.host-1',
      })
    } finally {
      await t.close()
    }
  })

  // #4757 final review M2: a local server known but switched off is refused in the same words, never started.
  it('a local package server switched off is refused at its tier check and its call, never started', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'turn-pkg-'))
    await mkdir(path.join(dir, '.claude-plugin'))
    await writeFile(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'notes' }))
    await writeFile(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: path.join(dir, 'no-such-binary') } } }))
    const loaded: LoadedPackage[] = [{ name: 'notes', contentHash: (await hashTree(dir)).hash, dir, allowed: true, builtinTools: [] }]
    const store = memoryAccess([{ source: packageServerSource('notes', 'local'), item: '*', access: 'off', updated_by: 'test' }])
    const load = async (): Promise<PackagesForRun> => ({ paths: [], allowedPaths: [dir], builtinTools: [], loaded, problems: [], release: () => {} })
    const reported: string[][] = []
    const deps: TurnToolsDeps = {
      sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
      servers: turnServers({ access: new AccessResolver(store.access), packages: { load, forward: noPackageServers } }),
      approvals: { approved: async () => true },
      report: async (_session, problems) => {
        reported.push([...problems])
      },
    }
    const activities = turnToolActivities(deps)
    const OFF = toolOffReason('mcp__plugin_notes_local__recall')
    const listed = await list(deps)
    expect(listed.tools).toEqual([])
    expect(reported).toEqual([])
    expect(await env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'plugin_notes_local__recall', input: {} })).toEqual({
      tier: 'write',
      declared: 'outward',
      refused: OFF,
    })
    expect((await failure(env('turn:plugin_notes_local__recall', 'tool-toolu_x').run(turnToolActivity(deps), {}))).message).toBe(OFF)
  })

  it('a server whose name another package takes mid-turn is refused at its tier check, not parked', async () => {
    const t = await packageTurn({ name: 'n.x' })
    try {
      expect((await t.list()).map((x) => x.name)).toContain('plugin_n_x_api__recall')
      t.loaded.push(await notesPackage(t.mcp.url, 'n_x'))
      expect(await t.tier('plugin_n_x_api__recall')).toEqual({ tier: 'write', declared: 'outward', refused: GONE('plugin_n_x_api__recall') })
      expect((await failure(t.call('plugin_n_x_api__recall'))).message).toBe(GONE('plugin_n_x_api__recall'))
      expect(t.mcp.calls).toEqual([])
    } finally {
      await t.close()
    }
  })

  it("a server re-pinned to a name with '__' is refused at its tier check, not parked", async () => {
    const t = await packageTurn()
    try {
      expect((await t.list()).map((x) => x.name)).toContain('plugin_notes_api__recall')
      t.loaded.splice(0, 1, await notesPackage(t.mcp.url, 'notes', 'api__v2'))
      expect(await t.list()).toEqual([])
      expect(await t.tier('plugin_notes_api__recall')).toEqual({ tier: 'write', declared: 'outward', refused: GONE('plugin_notes_api__recall') })
    } finally {
      await t.close()
    }
  })

  it('a remote plugin removed mid-turn is refused at its tier check; back again, its outward call still needs an approval', async () => {
    const mcp = await startFakeMcp({})
    const forwarder = await PluginForwarder.start()
    const state = { on: true }
    try {
      const deps: TurnToolsDeps = {
        sessions: { ownerOf: async (id) => (id === SESSION ? (BROWSER as never) : undefined) },
        servers: turnServers({
          remotePlugins: async () =>
            forwardForRun(
              { plugins: state.on ? [{ plugin: { name: 'mem', url: mcp.url, toolTiers: {}, disabledTools: [] }, address: '127.0.0.1' }] : [], problems: [] },
              forwarder,
            ),
        }),
        approvals: { approved: async () => false },
      }
      const activities = turnToolActivities(deps)
      const tier = () => env(TURN_TOOL_TIER_ACTIVITY).run(activities[TURN_TOOL_TIER_ACTIVITY]!, { tool: 'mem__recall', input: { query: 'q' } })
      expect(await tier()).toMatchObject({ tier: 'outward' })
      state.on = false
      expect(await tier()).toEqual({ tier: 'write', declared: 'outward', refused: GONE('mem__recall') })
      state.on = true
      expect((await failure(env('turn:mem__recall', 'tool-toolu_x').run(turnToolActivity(deps), { query: 'q' }))).type).toBe('NotApproved')
      expect(mcp.calls).toEqual([])
    } finally {
      await forwarder.close()
      await mcp.close()
    }
  })

  it("a package server's MCP session is kept across calls like a remote plugin's (#2581)", async () => {
    const t = await packageTurn({ sessions: true })
    try {
      await t.list()
      expect(await t.call('plugin_notes_api__recall')).toContain('remembered: q')
      expect(await t.call('plugin_notes_api__recall')).toContain('remembered: q')
      expect(t.mcp.issued).toHaveLength(1)
    } finally {
      await t.close()
    }
  })
})
