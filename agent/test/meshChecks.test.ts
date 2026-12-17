import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #10216: the background mesh check of a saved output, through
// backend/scadbuddy/api/render_checks.py. The render tools say it is pending or return
// its findings; the list reads, and the dismissal is ScadBuddy's own reversible state.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(tier: 'read' | 'write' = 'write'): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo(tier) },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

const OUTPUT = 'a'.repeat(32)
const JOB = 'b'.repeat(32)

const CHECK = {
  sha256: 'c'.repeat(64),
  output_id: OUTPUT,
  slug: 'keychain',
  name: 'Reagan',
  state: 'open',
  severity: 'warning',
  errors: 0,
  warnings: 1,
  suggestions: 0,
  plate: 1,
  detail: null,
  created_at: '2026-12-10T09:00:00Z',
  checked_at: '2026-12-10T09:00:05Z',
}

const FINDING = {
  id: 'SB1002',
  key: 'SB1002:part-2',
  title: 'Open edges',
  severity: 'warning',
  status: 'open',
  message: 'The Black part (part 2) has 3 open edges.',
  why: 'not in the summary',
}

function output() {
  server.use(http.get(`${BACKEND}/api/v1/outputs/${OUTPUT}`, () => HttpResponse.json({ id: OUTPUT, name: 'Reagan' })))
}

function check(view: unknown, status = 200) {
  const asked: string[] = []
  server.use(
    http.get(`${BACKEND}/api/v1/render-checks/${OUTPUT}`, ({ request }) => {
      asked.push(new URL(request.url).search)
      return HttpResponse.json(view as never, { status })
    }),
  )
  return asked
}

describe('mesh check tools (#10216)', () => {
  it.each([
    ['list_mesh_checks', 'read', ['GET /api/v1/render-checks']],
    ['dismiss_mesh_check', 'write', ['POST /api/v1/render-checks/{output_id}/dismiss']],
    ['get_output', 'read', ['GET /api/v1/outputs/{output_id}', 'GET /api/v1/render-checks/{output_id}']],
  ] as const)('%s is %s, covering its routes', (name, risk, routes) => {
    const t = tool(name)
    expect(t.risk).toBe(risk)
    expect(t.gated).toBe(false)
    expect(t.routes).toEqual(routes)
  })

  it("get_output returns the check's findings with the output", async () => {
    output()
    const asked = check({ enabled: true, check: CHECK, plate: 1, report: { diagnostics: [FINDING] } })
    const answer = firstText(await runTool(tool('get_output'), { output_id: OUTPUT }, ctx('read')))
    expect(answer).toMatchObject({
      id: OUTPUT,
      mesh_check: {
        state: 'open',
        severity: 'warning',
        warnings: 1,
        findings: [{ id: 'SB1002', key: 'SB1002:part-2', title: 'Open edges', severity: 'warning', status: 'open' }],
      },
    })
    expect(JSON.stringify(answer)).not.toContain('not in the summary')
    // Info-level findings too: the stored report, nothing measured again.
    expect(asked).toEqual(['?detail=advanced'])
  })

  it('get_output says the check is pending', async () => {
    output()
    check({ enabled: true, check: { ...CHECK, state: 'pending', severity: null, warnings: 0, checked_at: null }, plate: 1, report: null })
    const answer = firstText(await runTool(tool('get_output'), { output_id: OUTPUT }, ctx('read'))) as { mesh_check: { note: string } }
    expect(answer.mesh_check).toMatchObject({ state: 'pending', findings: [] })
    expect(answer.mesh_check.note).toContain('still runs')
  })

  it('get_output says the counts are from an older analysis (#10442)', async () => {
    output()
    check({ enabled: true, check: { ...CHECK, older_analysis: true }, plate: 1, report: null })
    const answer = firstText(await runTool(tool('get_output'), { output_id: OUTPUT }, ctx('read'))) as {
      mesh_check: { note: string }
    }
    expect(answer.mesh_check).toMatchObject({ state: 'open', older_analysis: true, warnings: 1, findings: [] })
    expect(answer.mesh_check.note).toContain('older analysis')
  })

  it('get_output says the check is off, or that none is recorded', async () => {
    output()
    check({ enabled: false, check: null, plate: 1, report: null })
    expect(firstText(await runTool(tool('get_output'), { output_id: OUTPUT }, ctx('read')))).toMatchObject({ mesh_check: { state: 'off' } })
    check({ enabled: true, check: null, plate: 1, report: null })
    expect(firstText(await runTool(tool('get_output'), { output_id: OUTPUT }, ctx('read')))).toMatchObject({ mesh_check: { state: 'none' } })
  })

  it('get_output still answers the output when the check cannot be read', async () => {
    output()
    check({ title: 'Service Unavailable', status: 503, detail: 'the store is away' }, 503)
    const result = await runTool(tool('get_output'), { output_id: OUTPUT }, ctx('read'))
    expect(result.isError).toBeFalsy()
    expect(firstText(result)).toMatchObject({ id: OUTPUT, mesh_check: { state: 'unread' } })
  })

  it('get_render_job says a finished job is checked once it is saved', async () => {
    server.use(http.get(`${BACKEND}/api/v1/jobs/${JOB}`, () => HttpResponse.json({ id: JOB, status: 'done' })))
    expect(firstText(await runTool(tool('get_render_job'), { job_id: JOB }, ctx('read')))).toMatchObject({
      status: 'done',
      mesh_check: { state: 'not_saved' },
    })
    server.use(http.get(`${BACKEND}/api/v1/jobs/${JOB}`, () => HttpResponse.json({ id: JOB, status: 'running' })))
    expect(firstText(await runTool(tool('get_render_job'), { job_id: JOB }, ctx('read')))).not.toHaveProperty('mesh_check')
  })

  it('list_mesh_checks lists the notices that wait', async () => {
    server.use(http.get(`${BACKEND}/api/v1/render-checks`, () => HttpResponse.json({ checks: [CHECK] })))
    expect(firstText(await runTool(tool('list_mesh_checks'), {}, ctx('read')))).toMatchObject({
      items: [{ output_id: OUTPUT, state: 'open', warnings: 1 }],
    })
  })

  it('dismiss_mesh_check closes the notice, and needs the write tier', async () => {
    let dismissed = 0
    server.use(
      http.post(`${BACKEND}/api/v1/render-checks/${OUTPUT}/dismiss`, () => {
        dismissed += 1
        return HttpResponse.json({ dismissed: dismissed === 1 })
      }),
    )
    const refused = await runTool(tool('dismiss_mesh_check'), { output_id: OUTPUT }, ctx('read'))
    expect(refused.isError).toBe(true)
    expect(dismissed).toBe(0)
    expect(firstText(await runTool(tool('dismiss_mesh_check'), { output_id: OUTPUT }, ctx()))).toMatchObject({ output_id: OUTPUT, dismissed: true })
    expect(dismissed).toBe(1)
    expect(firstText(await runTool(tool('dismiss_mesh_check'), { output_id: OUTPUT }, ctx()))).toMatchObject({ output_id: OUTPUT, dismissed: false })
  })
})
