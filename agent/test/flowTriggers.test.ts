import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { NOT_A_TOOL } from '../src/tools/coverage.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, services } from './helpers/mcp.js'
import eventKinds from '../src/api/eventKinds.json' with { type: 'json' }

// Flow triggers (#2484, spec 2026-10-11 §12.5): making, editing or resuming a trigger and
// attaching its standing grant set up unattended runs, so they are outward; approving or
// declining a standing grant has no tool at all.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const DEFINITION = '6f1c2b0e-1d2a-4c3b-9e8f-0a1b2c3d4e5f'
const TRIGGER = '0d8f6e1a-2b3c-4d5e-8f90-a1b2c3d4e5f6'

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal: new AbortController().signal,
    pollIntervalMs: 1,
  }
}

describe('flow trigger tools (#2484)', () => {
  it('tiers each as the spec does', () => {
    const tiers = Object.fromEntries(
      [
        'list_flow_triggers',
        'get_flow_trigger',
        'create_flow_trigger',
        'update_flow_trigger',
        'pause_flow_trigger',
        'resume_flow_trigger',
        'delete_flow_trigger',
        'attach_flow_trigger_grant',
        'revoke_flow_trigger_grant',
      ].map((n) => [n, tool(n).risk]),
    )
    expect(tiers).toEqual({
      list_flow_triggers: 'read',
      get_flow_trigger: 'read',
      create_flow_trigger: 'outward',
      update_flow_trigger: 'outward',
      pause_flow_trigger: 'write',
      resume_flow_trigger: 'outward',
      delete_flow_trigger: 'write',
      attach_flow_trigger_grant: 'outward',
      revoke_flow_trigger_grant: 'write',
    })
  })

  it('gives no tool to approve or decline a standing grant', () => {
    const routes = ALL_TOOLS.flatMap((t) => t.routes)
    for (const action of ['approve', 'decline']) {
      const operation = `POST /api/v1/flow-triggers/{trigger_id}/grant/${action}`
      expect(routes).not.toContain(operation)
      expect(NOT_A_TOOL.map((n) => n.operation)).toContain(operation)
    }
  })

  it('sends a trigger with no author or grant status of its own', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/flow-triggers`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: TRIGGER }, { status: 201 })
      }),
    )
    // Run as an approved call runs it: outward, it would otherwise wait for the user.
    await tool('create_flow_trigger').execute(
      { definition_id: DEFINITION, schedule: { cron: ['0 9 * * 1'], time_zone: 'Europe/London' } },
      ctx(),
    )
    expect(sent).toEqual({
      definition_id: DEFINITION,
      schedule: { cron: ['0 9 * * 1'], time_zone: 'Europe/London', offset_s: 0, catchup_window_s: 300 },
      overlap: 'skip',
    })
  })

  it('sends an order event with its subject and match (#4252)', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/flow-triggers`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: TRIGGER }, { status: 201 })
      }),
    )
    const event = { kind: 'order.changed', subject: { kind: 'order', id: 'o1' }, match: { status: ['accepted'] } }
    await tool('create_flow_trigger').execute({ definition_id: DEFINITION, event }, ctx())
    expect(sent).toEqual({ definition_id: DEFINITION, event, overlap: 'skip' })
  })

  it('sends a print.blocked trigger with a printer subject and a reason match', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/flow-triggers`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: TRIGGER }, { status: 201 })
      }),
    )
    const printer = '3c2f8e1b-7d90-4e8a-9a51-6f1c2a7e0d4b'
    const event = { kind: 'print.blocked', subject: { kind: 'printer', id: printer }, match: { reason: ['plate_clear'] } }
    await tool('create_flow_trigger').execute({ definition_id: DEFINITION, event }, ctx())
    expect(sent).toEqual({ definition_id: DEFINITION, event, overlap: 'skip' })
    expect(() =>
      tool('create_flow_trigger').parse({ definition_id: DEFINITION, event: { kind: 'print.unblocked', match: { reason: ['spools'] } } }),
    ).not.toThrow()
  })

  // The tool's schema leaves a match's facts and values to the server (#10517): its 422 must
  // reach the model with the server's own words, so the model can correct the trigger.
  it.each([
    ['an unknown fact', { colour: ['red'] }, "Value error, a spool.changed event has no field 'colour' to match"],
    ['an unknown value', { event_kind: ['melted'] }, 'Value error, match.event_kind: melted is not one it takes'],
  ])("hands the server's 422 for %s back to the model", async (_, match, msg) => {
    server.use(
      http.post(`${BACKEND}/api/v1/flow-triggers`, () =>
        HttpResponse.json(
          { detail: [{ type: 'value_error', loc: ['body', 'event'], msg, input: { kind: 'spool.changed', match } }] },
          { status: 422 },
        ),
      ),
    )
    const event = { kind: 'spool.changed', match }
    // As an approved call runs it (the workflow's gate): outward, it would otherwise park.
    const result = await runTool(tool('create_flow_trigger'), { definition_id: DEFINITION, event }, { ...ctx(), gate: 'workflow' })
    expect(result.isError).toBe(true)
    const text = result.content.map((part) => ('text' in part ? part.text : '')).join('\n')
    expect(text).toContain(msg)
  })

  it('refuses fields the routes do not take', () => {
    // An author the model makes up is dropped: the backend names the author from the request.
    const parsed = tool('create_flow_trigger').parse({
      definition_id: DEFINITION,
      schedule: { interval_s: 3600 },
      created_by: 'browser',
    })
    expect('created_by' in parsed).toBe(false)
    expect(() =>
      tool('attach_flow_trigger_grant').parse({
        trigger_id: TRIGGER,
        grant: { expires_at: '2026-11-01T00:00:00Z', rules: [], status: 'approved' },
      }),
    ).toThrow()
  })
})

describe('flow trigger event kinds come from the catalog', () => {
  const parse = (event: unknown) => tool('create_flow_trigger').parse({ definition_id: DEFINITION, event })

  it('accepts spool.changed with a subject and a match on event_kind', () => {
    expect(() => parse({ kind: 'spool.changed', subject: { kind: 'spool', id: 'sp-1' }, match: { event_kind: ['loaded'] } })).not.toThrow()
  })

  it('refuses an unknown kind', () => {
    expect(() => parse({ kind: 'nope' })).toThrow()
  })

  it('accepts every kind of the catalog, with each of its subject kinds', () => {
    for (const e of eventKinds) {
      // The server enforces requires_match; the tool schema only checks shape.
      expect(() => parse({ kind: e.kind })).not.toThrow()
      for (const subject of e.subjects) expect(() => parse({ kind: e.kind, subject: { kind: subject, id: 'x1' } })).not.toThrow()
    }
  })

  it("names bus_event() in register_flow's description", () => {
    expect(tool('register_flow').description).toContain('bus_event()')
    expect(tool('register_flow').description).toContain('event_kind')
  })

  it('builds the kind, subject and match descriptions from the catalog', () => {
    const event = tool('create_flow_trigger').shape.event as unknown as {
      unwrap(): { shape: Record<'kind' | 'subject' | 'match', { description?: string }> }
    }
    const { kind, subject, match } = event.unwrap().shape
    for (const e of eventKinds) {
      for (const text of [kind.description, subject.description, match.description]) expect(text).toContain(`\`${e.kind}\``)
    }
    const spool = eventKinds.find((e) => e.kind === 'spool.changed')
    expect(spool?.requires_match).toContain('event_kind')
    expect(match.description).toMatch(/`spool\.changed`: .*`event_kind`.* required/)
    expect(subject.description).toMatch(/`spool\.changed`: .*`spool`/)
  })
})
