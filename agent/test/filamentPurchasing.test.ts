import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #6266: Bambu Studio's colour table. The purchasing tools are test/purchasing.test.ts's.

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const FILAMENT = `${BACKEND}/api/v1/filament`

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('write') },
    progress: async () => {},
    signal: new AbortController().signal,
  }
}

describe('filament_bambu_colour', () => {
  it('looks a Bambu colour code up by the `code` query', async () => {
    let seen: string | null = null
    server.use(
      http.get(`${FILAMENT}/bambu-colour-codes`, ({ request }) => {
        seen = new URL(request.url).searchParams.get('code')
        return HttpResponse.json({ code: '10100', name: 'Jade White', rgba: ['#FFFFFFFF'], fila_type: 'PLA', fila_id: 'GFA00' })
      }),
    )
    const result = await runTool(tool('filament_bambu_colour'), { code: '10100' }, ctx())
    expect(seen).toBe('10100')
    expect(firstText(result)).toMatchObject({ name: 'Jade White', fila_id: 'GFA00' })
    expect((await runTool(tool('filament_bambu_colour'), {}, ctx())).isError).toBe(true)
  })

  it('explains a colour code the table does not have', async () => {
    server.use(http.get(`${FILAMENT}/bambu-colour-codes`, () => HttpResponse.json({ detail: 'no such code' }, { status: 404 })))
    const result = await runTool(tool('filament_bambu_colour'), { code: '99999' }, ctx())
    expect(result.isError).toBe(true)
  })
})
