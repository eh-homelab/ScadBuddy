import { readFileSync } from 'node:fs'
import { MockActivityEnvironment } from '@temporalio/testing'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { toolActivities } from '../src/temporal/toolActivities.js'
import { TOOL_TIER_ACTIVITY } from '../src/temporal/toolTier.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { effectiveTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #9991: the agent's process preset tools. They call the filament preset routes
// (`tools/go/core/internal/filamentpresets`), which serve both kinds.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const wire = JSON.parse(readFileSync(`${import.meta.dirname}/../../test-fixtures/filament/preset-wire.json`, 'utf8')) as {
  detail: Record<string, unknown>
  process_row: Record<string, unknown>
  process_detail: Record<string, unknown>
  diff: Record<string, unknown>
  edited: Record<string, unknown>
}
const PRESETS = `${BACKEND}/api/v1/filament/presets`

const tool = (name: string): Tool => {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}
const ctx = (): ToolContext => ({
  ...services(),
  principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('outward') },
  progress: async () => {},
  signal: new AbortController().signal,
})
const problem = (status: number, body: Record<string, unknown>) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'x', status, ...body },
    { status, headers: { 'content-type': 'application/problem+json' } },
  )

const READS = ['process_preset_list', 'process_preset_get', 'process_preset_diff', 'process_preset_system_list']
const WRITES = [
  'process_preset_from_system',
  'process_preset_copy',
  'process_preset_update',
  'process_preset_restore',
  'process_preset_fork',
  'process_preset_pull',
  'process_preset_detach',
  'process_preset_rebase',
  'process_preset_delete',
]

describe('process preset tools (#9991)', () => {
  it.each(READS)('%s is read tier, never gated, with no OpenAPI route', (name) => {
    expect(tool(name).risk).toBe('read')
    expect(tool(name).gated).toBe(false)
    expect(tool(name).routes).toEqual([])
  })

  it.each(WRITES)('%s is outward tier, gated, with no OpenAPI route', (name) => {
    expect(tool(name).risk).toBe('outward')
    expect(tool(name).gated).toBe(true)
    expect(tool(name).routes).toEqual([])
  })

  it.each(WRITES)('%s answers the outward tier in classic mode and from the durable tool_tier activity', async (name) => {
    const svc = services()
    expect((await effectiveTool(tool(name), svc)).risk).toBe('outward')
    const activities = toolActivities(ALL_TOOLS, { services: svc, sessions: { ownerOf: async () => undefined } })
    const env = new MockActivityEnvironment({
      activityId: 'tier-1',
      workflowExecution: { workflowId: 'session-0b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f60', runId: 'run-1' },
      activityType: TOOL_TIER_ACTIVITY,
      taskQueue: 'agent-tools',
    })
    expect(await env.run(activities[TOOL_TIER_ACTIVITY]!, { tool: name })).toEqual({ tier: 'outward', disabled: false })
  })

  it.each(WRITES)('%s says how a print chooses the preset and that a person approves the write', (name) => {
    const d = tool(name).description
    expect(d).toContain('process_name: "sb-<id>"')
    expect(d).toContain('only when ScadBuddy slices')
    expect(d).toContain('Approved first')
  })

  it.each([...READS, ...WRITES])('%s has no count in its description', (name) => {
    expect(tool(name).description).not.toMatch(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten) (tools|routes|codes|problems)\b/i)
  })

  it('names the problem codes where they can happen', () => {
    expect(tool('process_preset_from_system').description).toContain('system_preset_not_found')
    expect(tool('process_preset_from_system').description).toContain('no_system_presets')
    expect(tool('process_preset_system_list').description).toContain('no_system_presets')
    expect(tool('process_preset_rebase').description).toContain('kind_mismatch')
    expect(tool('process_preset_fork').description).toContain('depth_exceeded')
    expect(tool('process_preset_pull').description).toContain('base_moved')
  })

  it('lists process presets with kind=process', async () => {
    let seen: URLSearchParams | undefined
    server.use(
      http.get(PRESETS, ({ request }) => {
        seen = new URL(request.url).searchParams
        return HttpResponse.json([wire.process_row])
      }),
    )
    const out = await tool('process_preset_list').execute(tool('process_preset_list').parse({}), ctx())
    expect(Object.fromEntries(seen!)).toEqual({ kind: 'process' })
    expect(firstText(out)).toMatchObject([{ id: 21, kind: 'process', mirror: 'none' }])
  })

  it('reads the system list with kind=process', async () => {
    let seen: URLSearchParams | undefined
    const list = [{ name: '0.20mm Standard @BBL H2C', compatible_printers: ['Bambu Lab H2C 0.4 nozzle'] }]
    server.use(
      http.get(`${PRESETS}/system`, ({ request }) => {
        seen = new URL(request.url).searchParams
        return HttpResponse.json(list)
      }),
    )
    const out = await tool('process_preset_system_list').execute(tool('process_preset_system_list').parse({}), ctx())
    expect(Object.fromEntries(seen!)).toEqual({ kind: 'process' })
    expect(firstText(out)).toEqual(list)
  })

  it('reads a process preset and diffs two versions', async () => {
    let query: URLSearchParams | undefined
    server.use(
      http.get(`${PRESETS}/21`, () => HttpResponse.json(wire.process_detail)),
      http.get(`${PRESETS}/21/diff`, ({ request }) => {
        query = new URL(request.url).searchParams
        return HttpResponse.json(wire.diff)
      }),
    )
    const one = await tool('process_preset_get').execute(tool('process_preset_get').parse({ preset_id: 21 }), ctx())
    expect(firstText(one)).toMatchObject({ id: 21, kind: 'process' })
    const diff = tool('process_preset_diff')
    await diff.execute(diff.parse({ preset_id: 21, from_version: 1, to_version: 2 }), ctx())
    expect(Object.fromEntries(query!)).toEqual({ from_version: '1', to_version: '2' })
  })

  it('refuses a filament preset in process_preset_get, naming filament_preset_get', async () => {
    server.use(http.get(`${PRESETS}/7`, () => HttpResponse.json(wire.detail)))
    const get = tool('process_preset_get')
    await expect(get.execute(get.parse({ preset_id: 7 }), ctx())).rejects.toThrow(/filament_preset_get/)
  })

  it('refuses to update a filament preset, naming filament_preset_get, and writes nothing', async () => {
    let patched = false
    server.use(
      http.get(`${PRESETS}/7`, () => HttpResponse.json(wire.detail)),
      http.patch(`${PRESETS}/7`, () => {
        patched = true
        return HttpResponse.json(wire.edited)
      }),
    )
    const update = tool('process_preset_update')
    await expect(update.execute(update.parse({ preset_id: 7, expected_version: 3, name: 'N' }), ctx())).rejects.toThrow(
      /filament_preset_get/,
    )
    expect(patched).toBe(false)
  })

  it('updates a process preset after reading its kind', async () => {
    let seen: { key: string | null; body: unknown } | undefined
    server.use(
      http.get(`${PRESETS}/21`, () => HttpResponse.json(wire.process_detail)),
      http.patch(`${PRESETS}/21`, async ({ request }) => {
        seen = { key: request.headers.get('Idempotency-Key'), body: await request.json() }
        return HttpResponse.json(wire.edited)
      }),
    )
    const update = tool('process_preset_update')
    const input = { preset_id: 21, expected_version: 1, set: { layer_height: '0.16' }, unset: ['x'], message: 'Finer' }
    await update.execute(update.parse(input), ctx())
    expect(seen?.key).toBeTruthy()
    expect(seen?.body).toEqual({ expected_version: 1, set: { layer_height: '0.16' }, unset: ['x'], message: 'Finer' })
    expect(update.summarize(update.parse(input))).toBe('Edit process preset sb-21 (from version 1) with message "Finer"')
  })

  it.each([
    [
      'process_preset_from_system',
      { system_name: 'A', name: 'B', message: 'm' },
      'from-system',
      { kind: 'process', system_name: 'A', name: 'B', message: 'm' },
      201,
    ],
    ['process_preset_copy', { preset_id: 21, name: 'B' }, '21/copy', { name: 'B' }, 201],
    ['process_preset_restore', { preset_id: 21, version: 1, expected_version: 2 }, '21/restore', { version: 1, expected_version: 2 }, 200],
    ['process_preset_fork', { preset_id: 21, name: 'B' }, '21/fork', { name: 'B' }, 201],
    [
      'process_preset_pull',
      { preset_id: 21, expected_version: 2, base_version: 3, take_base: ['k'] },
      '21/pull',
      { expected_version: 2, base_version: 3, take_base: ['k'] },
      200,
    ],
    ['process_preset_detach', { preset_id: 21, expected_version: 2 }, '21/detach', { expected_version: 2 }, 200],
    ['process_preset_rebase', { preset_id: 21, base_id: 22, expected_version: 2 }, '21/rebase', { base_id: 22, expected_version: 2 }, 200],
  ])('%s posts its body with an Idempotency-Key', async (name, input, path, body, status) => {
    let seen: { key: string | null; body: unknown } | undefined
    server.use(
      http.get(`${PRESETS}/21`, () => HttpResponse.json(wire.process_detail)),
      http.post(`${PRESETS}/${path}`, async ({ request }) => {
        seen = { key: request.headers.get('Idempotency-Key'), body: await request.json() }
        return HttpResponse.json(status === 201 ? wire.process_detail : wire.edited, { status })
      }),
    )
    const t = tool(name)
    const out = await t.execute(t.parse(input), ctx())
    expect(out.isError).toBeFalsy()
    expect(seen?.key).toBeTruthy()
    expect(seen?.body).toEqual(body)
  })

  it('summarizes a copy of a Bambu preset and bounds its name', () => {
    const t = tool('process_preset_from_system')
    expect(t.summarize(t.parse({ system_name: '0.20mm Standard @BBL H2C', name: 'Mine' }))).toBe(
      'Copy Bambu\'s "0.20mm Standard @BBL H2C" as "Mine"',
    )
    expect(t.summarize(t.parse({ system_name: 'A', name: 'B', message: 'Why' }))).toBe('Copy Bambu\'s "A" as "B" with message "Why"')
    expect(() => t.parse({ system_name: 'A', name: 'x'.repeat(200) })).not.toThrow()
    expect(() => t.parse({ system_name: 'A', name: '' })).toThrow()
    expect(() => t.parse({ system_name: 'A', name: 'x'.repeat(201) })).toThrow()
  })

  it('surfaces the code of a missing system preset', async () => {
    server.use(
      http.post(`${PRESETS}/from-system`, () =>
        problem(404, { code: 'system_preset_not_found', detail: 'Bambu Studio has no process preset of that name.' }),
      ),
    )
    const t = tool('process_preset_from_system')
    const run = t.execute(t.parse({ system_name: 'Nope', name: 'B' }), ctx())
    await expect(run).rejects.toMatchObject({ problem: 'system_preset_not_found', status: 404 })
    await expect(run).rejects.toThrow(/system_preset_not_found/)
  })

  it('names the area filament-presets on a 404 with no code', async () => {
    server.use(http.get(`${PRESETS}/system`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    const t = tool('process_preset_system_list')
    await expect(t.execute(t.parse({}), ctx())).rejects.toThrow(/filament-presets/)
  })

  it.each([
    ['process_preset_copy', { preset_id: 7, name: 'B' }, 'copy'],
    ['process_preset_restore', { preset_id: 7, version: 1, expected_version: 2 }, 'restore'],
    ['process_preset_fork', { preset_id: 7, name: 'B' }, 'fork'],
    ['process_preset_pull', { preset_id: 7, expected_version: 2, base_version: 3 }, 'pull'],
    ['process_preset_detach', { preset_id: 7, expected_version: 2 }, 'detach'],
    ['process_preset_rebase', { preset_id: 7, base_id: 22, expected_version: 2 }, 'rebase'],
  ])('%s refuses a filament preset, names its filament twin and sends no write', async (name, input, verb) => {
    let posted = false
    server.use(
      http.get(`${PRESETS}/7`, () => HttpResponse.json(wire.detail)),
      http.post(`${PRESETS}/7/${verb}`, () => {
        posted = true
        return HttpResponse.json(wire.edited)
      }),
    )
    const t = tool(name)
    await expect(t.execute(t.parse(input), ctx())).rejects.toThrow(new RegExp(`filament_preset_${verb}`))
    expect(posted).toBe(false)
  })

  it.each([
    ['filament_preset_update', { preset_id: 21, expected_version: 1, name: 'B' }, 'update', 'patch', ''],
    ['filament_preset_copy', { preset_id: 21, name: 'B' }, 'copy', 'post', '/copy'],
    ['filament_preset_restore', { preset_id: 21, version: 1, expected_version: 2 }, 'restore', 'post', '/restore'],
    ['filament_preset_fork', { preset_id: 21, name: 'B' }, 'fork', 'post', '/fork'],
    ['filament_preset_pull', { preset_id: 21, expected_version: 2, base_version: 3 }, 'pull', 'post', '/pull'],
    ['filament_preset_detach', { preset_id: 21, expected_version: 2 }, 'detach', 'post', '/detach'],
    ['filament_preset_rebase', { preset_id: 21, base_id: 22, expected_version: 2 }, 'rebase', 'post', '/rebase'],
  ] as const)('%s refuses a process preset, names its process twin and sends no write', async (name, input, verb, method, path) => {
    let written = false
    const wrote = () => {
      written = true
      return HttpResponse.json(wire.edited)
    }
    server.use(
      http.get(`${PRESETS}/21`, () => HttpResponse.json(wire.process_detail)),
      method === 'patch' ? http.patch(`${PRESETS}/21`, wrote) : http.post(`${PRESETS}/21${path}`, wrote),
    )
    const t = tool(name)
    await expect(t.execute(t.parse(input), ctx())).rejects.toThrow(new RegExp(`process_preset_${verb}`))
    expect(written).toBe(false)
    expect(t.description, name).toContain(`process_preset_${verb}`)
  })

  it('writes a filament preset with a filament tool after reading its kind', async () => {
    let read = false
    server.use(
      http.get(`${PRESETS}/7`, () => {
        read = true
        return HttpResponse.json(wire.detail)
      }),
      http.post(`${PRESETS}/7/copy`, () => HttpResponse.json(wire.detail, { status: 201 })),
    )
    const t = tool('filament_preset_copy')
    const out = await t.execute(t.parse({ preset_id: 7, name: 'B' }), ctx())
    expect(out.isError).toBeFalsy()
    expect(read).toBe(true)
  })

  it('refuses a filament preset in process_preset_diff, naming filament_preset_diff, and diffs nothing', async () => {
    let diffed = false
    server.use(
      http.get(`${PRESETS}/7`, () => HttpResponse.json(wire.detail)),
      http.get(`${PRESETS}/7/diff`, () => {
        diffed = true
        return HttpResponse.json(wire.diff)
      }),
    )
    const diff = tool('process_preset_diff')
    await expect(diff.execute(diff.parse({ preset_id: 7 }), ctx())).rejects.toThrow(/filament_preset_diff/)
    expect(diffed).toBe(false)
  })

  it('does not claim kind_mismatch on a write that cannot answer it', () => {
    for (const name of WRITES.filter((n) => n !== 'process_preset_rebase')) {
      expect(tool(name).description, name).not.toContain('kind_mismatch')
    }
  })

  it('names one form of a preset in every summary', () => {
    const inputs: Record<string, Record<string, unknown>> = {
      process_preset_copy: { preset_id: 21, name: 'B' },
      process_preset_update: { preset_id: 21, expected_version: 1, name: 'B' },
      process_preset_restore: { preset_id: 21, version: 1, expected_version: 2 },
      process_preset_fork: { preset_id: 21, name: 'B' },
      process_preset_pull: { preset_id: 21, expected_version: 2, base_version: 3 },
      process_preset_detach: { preset_id: 21, expected_version: 2 },
      process_preset_rebase: { preset_id: 21, base_id: 22, expected_version: 2 },
      process_preset_delete: { preset_id: 21, expected_version: 2 },
    }
    for (const [name, input] of Object.entries(inputs)) {
      expect(tool(name).summarize(tool(name).parse(input)), name).toContain('process preset sb-21')
    }
  })

  it('names the system list problems of the Go route', () => {
    const d = tool('process_preset_system_list').description
    for (const word of ['no_system_presets', 'writes_not_configured', 'in time']) expect(d).toContain(word)
  })

  it('gives each process preset its page as ui_path, and names the list page', async () => {
    server.use(
      http.get(PRESETS, () => HttpResponse.json([wire.process_row])),
      http.get(`${PRESETS}/21`, () => HttpResponse.json(wire.process_detail)),
      http.post(`${PRESETS}/21/detach`, () => HttpResponse.json({ changed: true, preset: wire.process_detail })),
    )
    const list = await tool('process_preset_list').execute(tool('process_preset_list').parse({}), ctx())
    expect(firstText(list)).toMatchObject([{ id: 21, ui_path: '/filament/presets/21' }])
    expect(tool('process_preset_list').description).toContain('/filament/presets?kind=process')
    const one = await tool('process_preset_get').execute(tool('process_preset_get').parse({ preset_id: 21 }), ctx())
    expect(firstText(one)).toMatchObject({ id: 21, ui_path: '/filament/presets/21' })
    const detach = tool('process_preset_detach')
    const out = await detach.execute(detach.parse({ preset_id: 21, expected_version: 2 }), ctx())
    expect(firstText(out)).toMatchObject({ changed: true, preset: { id: 21, ui_path: '/filament/presets/21' } })
  })
})
