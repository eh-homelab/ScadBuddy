import { ApplicationFailure } from '@temporalio/common'
import { MockActivityEnvironment } from '@temporalio/testing'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createApp } from '../src/app.js'
import { originPolicy } from '../src/http/origins.js'
import { BUILTIN_SOURCES, type ToolAccess } from '../src/access/model.js'
import { BuiltInTools } from '../src/plugins/builtInTools.js'
import { FLOW_TOOLS_PATH } from '../src/routes/flowTools.js'
import { FLOW_TOOL_TIER_ACTIVITY, flowToolTiers } from '../src/temporal/flowTools.js'
import { toolActivities } from '../src/temporal/toolActivities.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { defineTool, json, type Tool } from '../src/tools/registry.js'
import { services } from './helpers/mcp.js'
import { memoryAccess, rowsFromOverrides } from './support/memoryAccess.js'
import { MemoryCredentials } from './support/memoryCredentials.js'

// #2704: a flow gets its tools' tiers as the agent's own turns do, live from
// `effectiveTool` (the tool's definition, Settings' raised tiers, disabled tools), never
// from a file baked into the backend's image: per call through the `flow_tool_tier`
// activity, and for the API (grants, the editor) through the loopback route.

const RUN = '0b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f60'
const tool = (name: string, risk: 'read' | 'write' | 'outward'): Tool =>
  defineTool({ name, label: name, description: name, input: z.object({}), risk, routes: [], handler: async () => json({ ran: name }) })
const TOOLS = [tool('look', 'read'), tool('change', 'write'), tool('send', 'outward'), tool('browser_click', 'write')]

function rig() {
  const { access } = memoryAccess()
  const sets = [
    {
      name: 'scadbuddy',
      tool_prefix: 'mcp__scadbuddy__',
      switchable: false,
      tools: TOOLS.map((t) => ({ name: t.name, harness_name: `mcp__scadbuddy__${t.name}`, risk: t.risk })),
    },
  ]
  const svc = services({ toolOverrides: new BuiltInTools(access, sets).registryOverrides() })
  const set = (tool_tiers: Record<string, string>, disabled_tools: string[]) =>
    access.replaceTools(
      BUILTIN_SOURCES.scadbuddy,
      Object.fromEntries(rowsFromOverrides(BUILTIN_SOURCES.scadbuddy, tool_tiers, disabled_tools).map((r) => [r.item, r.access as ToolAccess])),
    )
  return { svc, set }
}

const env = (workflowId: string) =>
  new MockActivityEnvironment({
    activityId: 'tier-1',
    workflowExecution: { workflowId, runId: 'run-1' },
    activityType: FLOW_TOOL_TIER_ACTIVITY,
    taskQueue: 'agent-tools',
  })

async function failure(p: Promise<unknown>): Promise<ApplicationFailure> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(ApplicationFailure)
  return err as ApplicationFailure
}

describe("a flow's tool tiers (#2704)", () => {
  it('lists every tool a flow may call at its tier as Settings raises it, with what is disabled', async () => {
    const { svc, set } = rig()
    await set({ look: 'outward' }, ['change'])
    expect(await flowToolTiers(TOOLS, svc)).toEqual([
      { name: 'look', tier: 'outward', disabled: false },
      { name: 'change', tier: 'write', disabled: true },
      { name: 'send', tier: 'outward', disabled: false },
    ])
  })

  it('reads the overrides once for the whole list, not once per tool (#7731)', async () => {
    const { access, reads } = memoryAccess()
    const many = Array.from({ length: 40 }, (_, i) => tool(`t${i}`, 'read'))
    const sets = [{ name: 'scadbuddy', tool_prefix: 'mcp__scadbuddy__', switchable: false, tools: many.map((t) => ({ name: t.name, harness_name: `mcp__scadbuddy__${t.name}`, risk: t.risk })) }]
    const svc = services({ toolOverrides: new BuiltInTools(access, sets).registryOverrides() })
    await access.setItem(BUILTIN_SOURCES.scadbuddy, 't3', 'outward')
    await access.setItem(BUILTIN_SOURCES.scadbuddy, 't7', 'off')
    reads.n = 0
    const listed = await flowToolTiers(many, svc)
    expect(reads.n).toBe(1)
    expect(listed.find((t) => t.name === 't3')).toEqual({ name: 't3', tier: 'outward', disabled: false })
    expect(listed.find((t) => t.name === 't7')).toEqual({ name: 't7', tier: 'read', disabled: true })
  })

  it("answers each tool as the per-tool read does, the browser's switch included (#7731)", async () => {
    const own = [tool('look', 'read'), tool('change', 'write'), tool('send', 'outward'), tool('browser_click', 'write'), tool('browser_type', 'write')]
    const { access } = memoryAccess()
    const sets = [{ name: 'scadbuddy', tool_prefix: 'mcp__scadbuddy__', switchable: false, tools: own.map((t) => ({ name: t.name, harness_name: `mcp__scadbuddy__${t.name}`, risk: t.risk })) }]
    const overrides = new BuiltInTools(access, sets).registryOverrides()
    await access.setItem(BUILTIN_SOURCES.scadbuddy, 'look', 'outward')
    await access.setItem(BUILTIN_SOURCES.scadbuddy, 'change', 'off')
    await access.setItem(BUILTIN_SOURCES.browser, 'browser_click', 'outward')
    const names = [...own.map((t) => t.name), 'not_a_tool']
    const each = async () => Promise.all(names.map((n) => overrides.of(n)))
    const snap = async () => {
      const s = await overrides.snapshot!()
      return Promise.all(names.map((n) => s.of(n)))
    }
    expect(await snap()).toEqual(await each())
    expect([...(await (await overrides.snapshot!()).disabled())].sort()).toEqual([...(await overrides.disabled())].sort())
    await access.setEnabled(BUILTIN_SOURCES.browser, false)
    expect(await snap()).toEqual(await each())
    expect((await (await overrides.snapshot!()).of('browser_type')).disabled).toBe(true)
  })

  it('flow_tool_tier answers the camera off as disabled', async () => {
    const { access } = memoryAccess([{ source: BUILTIN_SOURCES.scadbuddy, item: 'get_printer_camera', access: 'off', updated_by: 'browser:browser' }])
    const camera = [tool('get_printer_camera', 'read')]
    const sets = [{ name: 'scadbuddy', tool_prefix: 'mcp__scadbuddy__', switchable: false, tools: camera.map((t) => ({ name: t.name, harness_name: `mcp__scadbuddy__${t.name}`, risk: t.risk })) }]
    const svc = services({ toolOverrides: new BuiltInTools(access, sets).registryOverrides() })
    const tier = toolActivities(camera, { services: svc, sessions: { ownerOf: async () => undefined } })[FLOW_TOOL_TIER_ACTIVITY]!
    expect(await env(`flow-${RUN}`).run(tier, { tool: 'get_printer_camera' })).toEqual({ tier: 'read', disabled: true, declared: 'read', keyed: false })
  })

  it('/internal/flows/tools lists the camera off as disabled', async () => {
    const { access } = memoryAccess([{ source: BUILTIN_SOURCES.scadbuddy, item: 'get_printer_camera', access: 'off', updated_by: 'browser:browser' }])
    const camera = [tool('get_printer_camera', 'read')]
    const sets = [{ name: 'scadbuddy', tool_prefix: 'mcp__scadbuddy__', switchable: false, tools: camera.map((t) => ({ name: t.name, harness_name: `mcp__scadbuddy__${t.name}`, risk: t.risk })) }]
    const svc = services({ toolOverrides: new BuiltInTools(access, sets).registryOverrides() })
    expect(await flowToolTiers(camera, svc)).toEqual([{ name: 'get_printer_camera', tier: 'read', disabled: true }])
  })

  it('/internal/flows/tools answers a lowered tier', async () => {
    const { svc, set } = rig()
    await set({ send: 'write' }, [])
    expect(await flowToolTiers(TOOLS, svc)).toContainEqual({ name: 'send', tier: 'write', disabled: false })
  })

  it("answers a flow's call with the tool's tier as it is now", async () => {
    const { svc, set } = rig()
    const tier = toolActivities(TOOLS, { services: svc, sessions: { ownerOf: async () => undefined } })[FLOW_TOOL_TIER_ACTIVITY]!
    const flow = env(`flow-${RUN}`)
    expect(await flow.run(tier, { tool: 'look' })).toEqual({ tier: 'read', disabled: false, declared: 'read', keyed: false })
    await set({ look: 'outward' }, ['send'])
    expect(await flow.run(tier, { tool: 'look' })).toEqual({ tier: 'outward', disabled: false, declared: 'read', keyed: false })
    expect(await flow.run(tier, { tool: 'send' })).toEqual({ tier: 'outward', disabled: true, declared: 'outward', keyed: false })
  })

  it('answers the code tier as declared beside a lowered tier, so the flow retries by the stricter (review I2)', async () => {
    const { svc, set } = rig()
    const tier = toolActivities(TOOLS, { services: svc, sessions: { ownerOf: async () => undefined } })[FLOW_TOOL_TIER_ACTIVITY]!
    await set({ send: 'read' }, [])
    expect(await env(`flow-${RUN}`).run(tier, { tool: 'send' })).toEqual({ tier: 'read', disabled: false, declared: 'outward', keyed: false })
  })

  it('answers whether every write the tool makes is keyed to the call (#6345)', async () => {
    const { svc } = rig()
    const keyedSend = defineTool({ name: 'send', label: 'send', description: 'send', input: z.object({}), risk: 'outward', keyed: true, routes: [], handler: async () => json({}) })
    const tier = toolActivities([keyedSend], { services: svc, sessions: { ownerOf: async () => undefined } })[FLOW_TOOL_TIER_ACTIVITY]!
    expect(await env(`flow-${RUN}`).run(tier, { tool: 'send' })).toEqual({ tier: 'outward', disabled: false, declared: 'outward', keyed: true })
  })

  it('flags exactly the tools whose only write is one keyed command (#6345)', () => {
    // Each handler is a single command() to a run_operation route, or a single printer command
    // under the call's key (printerCommand, #7276 P53); a handler that writes any other way must
    // not be flagged, or a flow's retry of it could do it twice.
    expect(ALL_TOOLS.filter((t) => t.keyed).map((t) => t.name).sort()).toEqual([
      'create_print_project',
      'filament_colour_sync',
      'import_makerworld_model',
      'printer_kprofile_batch_set',
      'printer_kprofile_delete',
      'printer_kprofile_set',
      'printer_refill_set',
      'printer_slot_configure',
      'printer_slot_load',
      'printer_slot_refresh',
      'printer_slot_reset',
      'printer_slot_unload',
    ])
  })

  it('refuses a tool the agent does not have, one a flow cannot call, and any other caller', async () => {
    const { svc } = rig()
    const tier = toolActivities(TOOLS, { services: svc, sessions: { ownerOf: async () => undefined } })[FLOW_TOOL_TIER_ACTIVITY]!
    const flow = env(`flow-${RUN}`)
    const unknown = await failure(flow.run(tier, { tool: 'no_such_tool' }))
    // Retryable (Phase 11): an old replica handed the tier just after a new build went current says so too.
    expect([unknown.type, unknown.nonRetryable]).toEqual(['UnknownTool', false])
    expect((await failure(flow.run(tier, { tool: 'browser_click' }))).type).toBe('NotForFlows')
    expect((await failure(flow.run(tier, {}))).type).toBe('ToolError')
    expect((await failure(env(`session-${RUN}`).run(tier, { tool: 'look' }))).type).toBe('UnknownFlow')
  })

  describe('the loopback route', () => {
    const app = (peer: string, svc: ReturnType<typeof rig>['svc'] | undefined) =>
      createApp({
        database: { ping: () => Promise.resolve(true), ready: () => Promise.resolve(true) },
        backend: () => Promise.resolve(true),
        credentials: new MemoryCredentials(),
        remoteAddress: () => peer,
        origins: originPolicy('https://scadbuddy.example', '10.0.0.0/8'),
        testConnection: () => Promise.resolve({ ok: true, detail: '', duration_ms: 0, model: null }),
        ...(svc ? { flowTools: { tools: TOOLS, services: svc } } : {}),
      })

    it('answers the pod-local API with the tools as Settings has them now', async () => {
      const { svc, set } = rig()
      await set({ change: 'outward' }, ['look'])
      const res = await app('127.0.0.1', svc).request(FLOW_TOOLS_PATH)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        tools: [
          { name: 'look', tier: 'read', disabled: true },
          { name: 'change', tier: 'outward', disabled: false },
          { name: 'send', tier: 'outward', disabled: false },
        ],
      })
    })

    it('is not found from any other peer, through a proxy, or without its deps', async () => {
      const { svc } = rig()
      expect((await app('10.0.0.7', svc).request(FLOW_TOOLS_PATH)).status).toBe(404)
      const proxied = await app('127.0.0.1', svc).request(FLOW_TOOLS_PATH, { headers: { 'x-forwarded-for': '203.0.113.9' } })
      expect(proxied.status).toBe(404)
      expect((await app('127.0.0.1', undefined).request(FLOW_TOOLS_PATH)).status).toBe(404)
    })
  })
})
