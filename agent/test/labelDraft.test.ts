import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { TOUCHES_NOTHING } from '../src/sessions/touched.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import type { Tool, ToolContext } from '../src/tools/registry.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'
import { memoryWorkspace } from './helpers/workspace.js'

// #8069: filament_label_draft, a spool draft from a photo of its label (Go's area scan).

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const IMAGES = `${BACKEND}/api/v1/scan/images`
const DRAFTS = `${BACKEND}/api/v1/scan/label-drafts`
const KEY = `scan_image-${'a'.repeat(64)}`
const ANSWER = {
  draft: { material_id: '8d6f3c1e-0000-4000-8000-0000000061a1' },
  existing: null,
  label: {},
  matches: {},
  codes: [],
  unmatched: [],
  scan_id: null,
  image_error: null,
}

function tool(): Tool {
  const t = ALL_TOOLS.find((x) => x.name === 'filament_label_draft')
  if (!t) throw new Error('no tool filament_label_draft')
  return t
}

function ctx(extra: Partial<ToolContext> = {}): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('write') },
    progress: async () => {},
    signal: new AbortController().signal,
    ...extra,
  }
}

describe('filament_label_draft', () => {
  it('is write tier, never gated, and records no resource', () => {
    expect(tool().risk).toBe('write')
    expect(tool().gated).toBe(false)
    expect(TOUCHES_NOTHING.has('filament_label_draft')).toBe(true)
  })

  it("sends the label's text and codes, and answers the draft", async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(DRAFTS, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json(ANSWER)
      }),
    )
    const result = await tool().execute({ brand: 'Bambu Lab', material: 'PLA Basic', weight_g: 1000, codes: ['S-12'] }, ctx())
    expect(bodies).toEqual([{ label: { brand: 'Bambu Lab', material: 'PLA Basic', weight_g: 1000 }, codes: ['S-12'] }])
    expect(firstText(result)).toEqual(ANSWER)
  })

  it('streams the photo from the workspace as bytes, then sends only its key', async () => {
    const seen: { type: string | null; bytes: string }[] = []
    const bodies: unknown[] = []
    server.use(
      http.post(IMAGES, async ({ request }) => {
        seen.push({ type: request.headers.get('Content-Type'), bytes: Buffer.from(await request.arrayBuffer()).toString() })
        return HttpResponse.json({ key: KEY, media_type: 'image/jpeg', sha256: 'a'.repeat(64), size: 9 })
      }),
      http.post(DRAFTS, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ ...ANSWER, scan_id: 'scan-1' })
      }),
    )
    const ws = memoryWorkspace({ 'label.jpg': Buffer.from('jpg bytes') }, 'image/jpeg')
    const result = await tool().execute({ material: 'PLA', ...ws.ref('label.jpg') }, ctx({ workspace: ws.workspace }))
    expect(seen).toEqual([{ type: 'image/jpeg', bytes: 'jpg bytes' }])
    expect(bodies).toEqual([{ label: { material: 'PLA' }, key: KEY }])
    expect(JSON.stringify(bodies)).not.toContain('jpg bytes')
    expect(firstText(result)).toMatchObject({ scan_id: 'scan-1' })
  })

  it('refuses a path without its sha256', async () => {
    await expect(tool().execute({ material: 'PLA', workspace_path: 'label.jpg' }, ctx())).rejects.toThrow('go together')
  })

  it("names a scan route's reason, and a server whose core does not serve the route", async () => {
    server.use(
      http.post(IMAGES, () =>
        HttpResponse.json({ status: 415, detail: 'a HEIC photo is not read here', reason: 'image_not_supported' }, { status: 415 }),
      ),
    )
    const ws = memoryWorkspace({ 'label.heic': Buffer.from('heic') }, 'image/heic')
    await expect(tool().execute({ ...ws.ref('label.heic') }, ctx({ workspace: ws.workspace }))).rejects.toMatchObject({
      status: 415,
      problem: 'image_not_supported',
    })

    server.use(http.post(DRAFTS, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
    await expect(tool().execute({ material: 'PLA' }, ctx())).rejects.toThrow('core area scan')
  })
})
