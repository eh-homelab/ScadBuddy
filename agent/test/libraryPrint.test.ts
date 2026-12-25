import { MockActivityEnvironment } from '@temporalio/testing'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { tiersUpTo } from '../src/auth/principal.js'
import { NOT_A_TOOL } from '../src/tools/coverage.js'
import { REPAIR_CHECKS } from '../src/tools/print.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { effectiveTool, runTool, type Tool, type ToolContext } from '../src/tools/registry.js'
import { toolActivities, toolCallActivities } from '../src/temporal/toolActivities.js'
import { toolCallActivity } from '../src/temporal/toolCall.js'
import { TOOL_TIER_ACTIVITY } from '../src/temporal/toolTier.js'
import { BACKEND, firstText, services } from './helpers/mcp.js'

// #1756 (epic #1749, rows A1-A3): a library file prints through the same tools as an
// output; only the route differs. A call names one source: `output_id` or
// `library_file_id`.

// #10166: print_output runs the analyzers before every print; a clean report unless a
// test gives its own.
const CLEAN_ANALYSIS = {
  summary: { headline: 'No problems found', errors: 0, warnings: 0, suggestions: 0 },
  diagnostics: [],
  skipped: [],
  scopes: [],
}
const server = setupServer(
  http.post(`${BACKEND}/api/v1/analyzers/run`, () => HttpResponse.json(CLEAN_ANALYSIS)),
  // #10314: print_output reads what the printer does before it prints; no printer is busy
  // unless a test gives its own.
  http.get(`${BACKEND}/api/v1/print/printers/now`, () => HttpResponse.json({ printers: [] })),
)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

function tool(name: string): Tool {
  const t = ALL_TOOLS.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    ...services(),
    principal: { id: 'test', kind: 'browser', tiers: tiersUpTo('outward') },
    progress: async () => {},
    signal: new AbortController().signal,
    ...overrides,
  }
}

const FILE = 42
const SESSION = '0b6c1e4e-7d3a-4f5e-9a51-3f1c2d4e5f60'

/**
 * Runs `name` through the durable session's call activity (`toolCallActivities`), its
 * approval recorded; whether it answered ok.
 */
async function durableCall(name: string, input: Record<string, unknown>): Promise<boolean> {
  const calls = toolCallActivities(ALL_TOOLS, {
    services: services(),
    sessions: { ownerOf: async () => ({ kind: 'browser', id: 'browser', label: 'You' }) },
    approvals: { approved: async () => true },
  })
  const env = new MockActivityEnvironment({
    activityId: 'call',
    workflowExecution: { workflowId: `session-${SESSION}-call-toolu_1`, runId: 'call-run' },
    activityType: toolCallActivity(name),
    taskQueue: 'agent-tools',
  })
  const result = (await env.run(calls[toolCallActivity(name)]!, { tool: name, input })) as { ok: boolean }
  return result.ok
}
const LIB = `${BACKEND}/api/v1/print/library/${FILE}`
const OUT = '0123456789abcdef0123456789abcdef'

const SOURCE_TOOLS = [
  'get_print_choices',
  'get_print_filaments',
  'get_print_progress',
  'print_output',
  'file_output_under_project',
  'get_output_plates',
  'get_output_preview',
  'download_3mf',
]

describe('one source per call', () => {
  it.each(SOURCE_TOOLS)('%s refuses neither and both sources before anything runs', async (name) => {
    const t = tool(name)
    expect(() => t.parse({})).toThrow(/output_id or library_file_id/)
    expect(() => t.parse({ output_id: OUT, library_file_id: FILE })).toThrow(/output_id or library_file_id/)
    expect(t.parse({ library_file_id: FILE })).toMatchObject({ library_file_id: FILE })
  })

  it('refuses an outward call with no source at the gate, so nothing is approved', async () => {
    const result = await runTool(tool('print_output'), { printer_id: 1 }, ctx())
    expect(result.isError).toBe(true)
  })

  it('remember_model_print_choices takes a slug or a library file, one of them', () => {
    const t = tool('remember_model_print_choices')
    expect(() => t.parse({})).toThrow(/slug or library_file_id/)
    expect(() => t.parse({ slug: 'lid', library_file_id: FILE })).toThrow(/slug or library_file_id/)
  })

  it("remember_model_print_choices keeps a model's or a library file's part settings (#5627, #5628)", () => {
    const t = tool('remember_model_print_choices')
    const part_settings = { '2': { top_shell_layers: 8 } }
    expect(() => t.parse({ slug: 'lid', part_settings })).not.toThrow()
    expect(() => t.parse({ library_file_id: FILE, part_settings })).not.toThrow()
  })
})

describe('the library routes', () => {
  it('reads the choices, filaments and progress of a library file', async () => {
    const asked: string[] = []
    server.use(
      http.get(`${LIB}/choices`, ({ request }) => {
        asked.push(`choices ${new URL(request.url).search}`)
        return HttpResponse.json({ printer_id: 1 })
      }),
      http.get(`${LIB}/filaments`, ({ request }) => {
        asked.push(`filaments ${new URL(request.url).search}`)
        return HttpResponse.json({ slots: [] })
      }),
      http.get(`${LIB}/plates`, () => {
        asked.push('plates')
        return HttpResponse.json([
          { index: 1, has_thumbnail: true, name: 'Lid' },
          { index: 2, has_thumbnail: false, name: null },
        ])
      }),
      http.get(`${LIB}/progress`, () => {
        asked.push('progress')
        return HttpResponse.json({ settled: true })
      }),
    )
    // #986: the plates come with their names.
    expect(firstText(await tool('get_print_choices').execute({ library_file_id: FILE, printer_id: 3 }, ctx()))).toEqual({
      printer_id: 1,
      plates: [
        { index: 1, name: 'Lid' },
        { index: 2, name: null },
      ],
    })
    await tool('get_print_filaments').execute({ library_file_id: FILE, plate_id: 2 }, ctx())
    expect(firstText(await tool('get_print_progress').execute({ library_file_id: FILE }, ctx()))).toEqual({ settled: true })
    // The choices and plates reads run together; the rest in order.
    expect([...asked.slice(0, 2)].sort()).toEqual(['choices ?printer_id=3', 'plates'])
    expect(asked.slice(2)).toEqual(['filaments ?plate_id=2', 'progress'])
  })

  it("still answers get_print_choices when the plates can't be read (#986)", async () => {
    server.use(
      http.get(`${LIB}/choices`, () => HttpResponse.json({ printer_id: 1 })),
      http.get(`${LIB}/plates`, () => HttpResponse.json({ detail: 'Bambuddy could not read the plates' }, { status: 502 })),
    )
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    onTestFinished(() => warned.mockRestore())
    expect(firstText(await tool('get_print_choices').execute({ library_file_id: FILE }, ctx()))).toEqual({
      printer_id: 1,
      plates: [],
      plates_error: expect.stringMatching(/get plates of library file .* failed \(HTTP 502\).*Bambuddy could not read the plates/s),
    })
    // #1814: the log names the error and the backend's status; its message (the model sees it above) is not logged.
    expect(warned.mock.calls).toEqual([['get_print_choices: the plates could not be read (ToolError 502)']])
  })

  it("says why an output's plates could not be read, a missing scope included (#2107)", async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/print/outputs/${OUT}/choices`, () => HttpResponse.json({ printer_id: 1 })),
      http.get(`${BACKEND}/api/v1/outputs/${OUT}/plates`, () =>
        HttpResponse.json({ title: 'Forbidden', detail: 'the API key lacks the library:read scope' }, { status: 403 }),
      ),
    )
    expect(firstText(await tool('get_print_choices').execute({ output_id: OUT }, ctx()))).toEqual({
      printer_id: 1,
      plates: [],
      plates_error: expect.stringMatching(/get plates of .* failed \(HTTP 403\).*library:read scope/s),
    })
  })

  it("names an output's plates in get_print_choices (#986)", async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/print/outputs/${OUT}/choices`, () => HttpResponse.json({ printer_id: 1 })),
      http.get(`${BACKEND}/api/v1/outputs/${OUT}/plates`, () =>
        HttpResponse.json([
          { index: 1, has_thumbnail: true, name: 'Gear' },
          { index: 2, has_thumbnail: true, name: '' },
        ]),
      ),
    )
    expect(firstText(await tool('get_print_choices').execute({ output_id: OUT }, ctx()))).toEqual({
      printer_id: 1,
      plates: [
        { index: 1, name: 'Gear' },
        { index: 2, name: null },
      ],
    })
  })

  it('remembers choices for a library file', async () => {
    let body: unknown
    server.use(
      http.put(`${LIB}/choices`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({})
      }),
    )
    const result = await tool('remember_model_print_choices').execute(
      { library_file_id: FILE, tier: 'fine', print_sequence: 'by object' },
      ctx(),
    )
    expect(result.isError).toBeFalsy()
    expect(body).toEqual({
      printer_id: null,
      printer: null,
      filament_plan: [],
      nozzles: [],
      tier: 'fine',
      process_name: null,
      print_sequence: 'by object',
      part_settings: null,
      force_colour_match: null,
      process_overrides: null,
      filament_settings: null,
      filament_process_values: null,
      repair_mesh: null,
      file_settings: null,
    })
  })

  it('remembers whether the filament process values apply (#9992)', async () => {
    let body: Record<string, unknown> | undefined
    server.use(
      http.put(`${LIB}/choices`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({})
      }),
    )
    const t = tool('remember_model_print_choices')
    await t.execute({ library_file_id: FILE, filament_process_values: false }, ctx())
    expect(body).toMatchObject({ filament_process_values: false })
    expect(t.description).toContain('filament_process_values')
  })

  it("forgets a library file's remembered choices when given nothing else (#1964)", async () => {
    let body: unknown
    server.use(
      http.put(`${LIB}/choices`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({})
      }),
    )
    const result = await tool('remember_model_print_choices').execute({ library_file_id: FILE }, ctx())
    expect(result.isError).toBeFalsy()
    expect(body).toEqual({
      printer_id: null,
      printer: null,
      filament_plan: [],
      nozzles: [],
      tier: null,
      process_name: null,
      print_sequence: null,
      part_settings: null,
      force_colour_match: null,
      process_overrides: null,
      filament_settings: null,
      filament_process_values: null,
      repair_mesh: null,
      file_settings: null,
    })
    // And the listing says so, rather than sending the user to Settings.
    const listing = tool('get_remembered_choices').description
    expect(listing).toContain('library_file_id')
    expect(listing).not.toContain('forgotten in Settings')
  })

  it('files a library print under a project', async () => {
    let body: unknown
    server.use(
      http.post(`${LIB}/project`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ project_id: 7, queue_item_ids: [9], archive_ids: [] })
      }),
    )
    const t = tool('file_output_under_project')
    const result = await t.execute({ library_file_id: FILE, project_id: 7 }, ctx())
    expect(firstText(result)).toMatchObject({ project_id: 7 })
    expect(body).toEqual({ project_id: 7, queue_item_ids: [] })
    expect(t.summarize({ library_file_id: FILE, project_id: 7 })).toBe(`File library file ${FILE}'s prints under Bambuddy project 7`)
  })

  it("reads a library file's plates, preview and file", async () => {
    let plate: string | null = null
    server.use(
      http.get(`${LIB}/plates`, () => HttpResponse.json([{ index: 1, has_thumbnail: true, name: null }])),
      http.get(`${LIB}/preview.glb`, ({ request }) => {
        plate = new URL(request.url).searchParams.get('plate')
        return new HttpResponse(new Uint8Array([1, 2]), { headers: { 'content-type': 'model/gltf-binary' } })
      }),
      http.get(`${LIB}/file`, () =>
        new HttpResponse(new Uint8Array([3, 4]), { headers: { 'content-type': 'application/octet-stream' } }),
      ),
    )
    expect(firstText(await tool('get_output_plates').execute({ library_file_id: FILE }, ctx()))).toEqual([
      { index: 1, has_thumbnail: true, name: null },
    ])
    const preview = await tool('get_output_preview').execute({ library_file_id: FILE, plate: 2 }, ctx({ maxInlineBytes: 16 }))
    expect(plate).toBe('2')
    expect(preview.content).toContainEqual({
      type: 'resource',
      resource: { uri: `scadbuddy://print/library/${FILE}/preview.glb?plate=2`, mimeType: 'model/gltf-binary', blob: 'AQI=' },
    })
    const plateLink = await tool('get_output_preview').execute({ library_file_id: FILE, plate: 2 }, ctx({ maxInlineBytes: 1 }))
    expect(plateLink.content[0]).toMatchObject({
      type: 'resource_link',
      uri: `/api/v1/print/library/${FILE}/preview.glb?plate=2`,
      name: `library-${FILE}-plate-2.glb`,
    })
    // No plate is plate 1, under plate 1's one name, inline and as a link.
    plate = null
    const inline = await tool('get_output_preview').execute({ library_file_id: FILE }, ctx({ maxInlineBytes: 16 }))
    expect(plate).toBe('1')
    expect(inline.content).toContainEqual({
      type: 'resource',
      resource: { uri: `scadbuddy://print/library/${FILE}/preview.glb?plate=1`, mimeType: 'model/gltf-binary', blob: 'AQI=' },
    })
    plate = null
    const first = await tool('get_output_preview').execute({ library_file_id: FILE }, ctx({ maxInlineBytes: 1 }))
    expect(plate).toBe('1')
    expect(first.content[0]).toMatchObject({
      uri: `/api/v1/print/library/${FILE}/preview.glb?plate=1`,
      name: `library-${FILE}-plate-1.glb`,
    })
    const file = await tool('download_3mf').execute({ library_file_id: FILE }, ctx({ maxInlineBytes: 16 }))
    expect(file.content).toContainEqual({
      type: 'resource',
      resource: { uri: `scadbuddy://print/library/${FILE}/file`, mimeType: 'application/octet-stream', blob: 'AwQ=' },
    })
  })

  it("reads one plate of an output's 3MF, as the print dialog's pane does (#2169)", async () => {
    let plate: string | null = null
    server.use(
      http.get(`${BACKEND}/api/v1/outputs/${OUT}/preview.glb`, ({ request }) => {
        plate = new URL(request.url).searchParams.get('plate')
        return new HttpResponse(new Uint8Array([1, 2]), { headers: { 'content-type': 'model/gltf-binary' } })
      }),
    )
    const preview = await tool('get_output_preview').execute({ output_id: OUT, plate: 2 }, ctx({ maxInlineBytes: 16 }))
    expect(plate).toBe('2')
    expect(preview.content).toContainEqual({
      type: 'resource',
      resource: { uri: `scadbuddy://outputs/${OUT}/preview.glb?plate=2`, mimeType: 'model/gltf-binary', blob: 'AQI=' },
    })
    const link = await tool('get_output_preview').execute({ output_id: OUT, plate: 2 }, ctx({ maxInlineBytes: 1 }))
    expect(link.content[0]).toMatchObject({
      type: 'resource_link',
      uri: `/api/v1/outputs/${OUT}/preview.glb?plate=2`,
      name: `${OUT}-plate-2.glb`,
    })
  })

  it('lists one folder of the library, paged by the backend (#5291 review)', async () => {
    const queries: URLSearchParams[] = []
    const files = [
      { id: 1, filename: 'a.3mf', file_type: '3mf', printable: true },
      { id: 2, filename: 'b.stl', file_type: 'stl', printable: true },
    ]
    server.use(
      http.get(`${BACKEND}/api/v1/print/library`, ({ request }) => {
        const query = new URL(request.url).searchParams
        queries.push(query)
        const after = query.get('after')
        const start = after === null ? 0 : files.findIndex((file) => file.id === Number(after)) + 1
        return HttpResponse.json(
          {
            folder_id: 3,
            all: true,
            folders: [{ id: 3, name: 'Parts', parent_id: null, depth: 0 }],
            files: files.slice(start, start + Number(query.get('limit'))),
            hidden: 0,
          },
          { headers: { 'X-Total-Count': String(files.length) } },
        )
      }),
    )
    type Listing = { files: unknown[]; folders: unknown[]; next_cursor: string | null; total: number; hidden: number }
    const first = firstText(await tool('list_library').execute({ folder_id: 3, all: true, limit: 1 }, ctx())) as Listing
    // One file more than the page, to know whether another follows.
    expect(Object.fromEntries(queries[0]!)).toEqual({ folder_id: '3', all: 'true', limit: '2' })
    expect(first.files).toEqual([files[0]])
    expect(first.folders).toHaveLength(1)
    expect(first.hidden).toBe(0)
    expect(first.total).toBe(2)
    expect(first.next_cursor).toBeTruthy()

    const second = firstText(
      await tool('list_library').execute({ folder_id: 3, all: true, limit: 1, cursor: first.next_cursor! }, ctx()),
    ) as Listing
    expect(Object.fromEntries(queries[1]!)).toEqual({ folder_id: '3', all: 'true', limit: '2', after: '1' })
    expect(second.files).toEqual([files[1]])
    expect(second.next_cursor).toBeNull()
  })

  it("says a list_library cursor whose file went away is stale, on the backend's 409 (#5291 review)", async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/print/library`, () =>
        HttpResponse.json({ detail: 'no file is listed any more to page after' }, { status: 409 }),
      ),
    )
    const cursor = Buffer.from(JSON.stringify(['1', 0, JSON.stringify(['list_library', [['all', true], ['folder_id', 3]]])])).toString(
      'base64url',
    )
    await expect(tool('list_library').execute({ folder_id: 3, all: true, limit: 1, cursor }, ctx())).rejects.toThrow(
      /the cursor is stale/,
    )
  })

  it('finds files by name in every folder when the ranked search is not served (#3630, #7336)', async () => {
    let query = ''
    let named = 0
    const found = {
      query: 'dino',
      all: false,
      files: [{ id: 7, filename: 'dino.3mf', file_type: '3mf', printable: true, folder_path: ['Toys'] }],
      total: 1,
      hidden: 0,
    }
    server.use(
      // Core without area library-search: Python answers the path 404 with no reason.
      http.get(`${BACKEND}/api/v1/library/search`, () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })),
      http.get(`${BACKEND}/api/v1/print/library/search`, ({ request }) => {
        query = new URL(request.url).search
        named++
        return HttpResponse.json(found)
      }),
    )
    expect(tool('search_library').risk).toBe('read')
    const result = firstText(await tool('search_library').execute({ query: 'dino' }, ctx()))
    expect(query).toBe('?q=dino')
    expect(result).toEqual({ ranked: false, ...found })
    await tool('search_library').execute({ query: 'dino', fresh: true }, ctx())
    expect(query).toBe('?q=dino&fresh=true')
    // #10724, #10833: this fallback refuses a ranked-only filter too, and asks the name-only search nothing.
    await expect(tool('search_library').execute({ query: 'dino', types: ['stl'] }, ctx())).rejects.toThrow(/`types` does not apply/)
    expect(named).toBe(2)
  })

  it("ranks the native library's files, with the filters and the cursor (#7336)", async () => {
    let query: URLSearchParams | undefined
    const page = {
      query: 'dino',
      words: ['dino'],
      items: [{ id: 7, name: 'Dino.3mf', matches: [{ word: 'dino', field: 'name', index: 0, start: 0, end: 4, kind: 'prefix' }] }],
      next_cursor: 'c2',
    }
    server.use(
      http.get(`${BACKEND}/api/v1/library/search`, ({ request }) => {
        query = new URL(request.url).searchParams
        return HttpResponse.json(page)
      }),
    )
    const result = firstText(
      await tool('search_library').execute(
        { query: 'dino', types: ['3mf', 'sliced'], folder_id: 3, printed: false, include_trash: true, limit: 5, cursor: 'c1' },
        ctx(),
      ),
    )
    expect(result).toEqual({ ranked: true, ...page })
    expect(query?.get('q')).toBe('dino')
    expect(query?.getAll('type')).toEqual(['3mf', 'sliced'])
    expect(Object.fromEntries([...query!].filter(([k]) => k !== 'type'))).toEqual({
      q: 'dino',
      folder_id: '3',
      printed: 'false',
      include_trash: 'true',
      limit: '5',
      cursor: 'c1',
    })
  })

  it("falls back on Bambuddy's library, where a cursor does not apply, and passes other refusals on (#7336)", async () => {
    let named = 0
    server.use(
      http.get(`${BACKEND}/api/v1/library/search`, ({ request }) => {
        const q = new URL(request.url).searchParams.get('q')
        if (q === 'gone') return HttpResponse.json({ detail: 'no library folder has this id', reason: 'folder_not_found' }, { status: 404 })
        return HttpResponse.json({ detail: "the library is Bambuddy's", reason: 'library_not_native' }, { status: 409 })
      }),
      http.get(`${BACKEND}/api/v1/print/library/search`, () => {
        named++
        return HttpResponse.json({ query: 'dino', all: false, files: [], total: 0, hidden: 0 })
      }),
    )
    expect(firstText(await tool('search_library').execute({ query: 'dino' }, ctx()))).toMatchObject({ ranked: false })
    expect(named).toBe(1)
    await expect(tool('search_library').execute({ query: 'dino', cursor: 'c1' }, ctx())).rejects.toThrow(/cursor/)
    // #10724: a filter only the ranked search has is refused, never dropped without a word.
    await expect(
      tool('search_library').execute({ query: 'dino', types: ['stl'], printed: false }, ctx()),
    ).rejects.toThrow(/`types`, `printed` do not apply/)
    await expect(tool('search_library').execute({ query: 'dino', folder_id: 3 }, ctx())).rejects.toThrow(/`folder_id` does not apply/)
    await expect(tool('search_library').execute({ query: 'dino', include_trash: false }, ctx())).rejects.toThrow(/include_trash/)
    await expect(tool('search_library').execute({ query: 'gone', folder_id: 9 }, ctx())).rejects.toThrow(/HTTP 404/)
    expect(named).toBe(1)
  })

  it('get_library_file reads one file by id, any type, with its folder path (#5321)', async () => {
    const one = { id: FILE, filename: 'box.gcode.3mf', file_type: 'gcode.3mf', sliced: true, folder_path: ['Supplies'] }
    server.use(http.get(LIB, () => HttpResponse.json(one)))
    expect(tool('get_library_file').risk).toBe('read')
    expect(tool('get_library_file').routes).toEqual(['GET /api/v1/print/library/{file_id}'])
    expect(firstText(await tool('get_library_file').execute({ file_id: FILE }, ctx()))).toEqual(one)
  })
})

describe('print_output on a library file', () => {
  const RUN = 'fedcba9876543210fedcba9876543210'
  const running = { id: RUN, output_id: `library:${FILE}`, subject: `library:${FILE}`, status: 'running', created_at: '' }

  it("fills omitted choices from the file's own choices, and keeps print_sequence (#907)", async () => {
    let body: Record<string, unknown> | undefined
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(running, { status: 202 })
      }),
      http.get(`${BACKEND}/api/v1/print/runs/${RUN}`, () =>
        HttpResponse.json({ ...running, status: 'succeeded', result: { queue_item_ids: [9] } }),
      ),
    )
    const result = await tool('print_output').execute({ library_file_id: FILE, print_sequence: 'by object' }, ctx())
    expect(result.isError).toBeFalsy()
    expect(firstText(result)).toMatchObject({ id: RUN, status: 'succeeded' })
    expect(body).toMatchObject({
      printer_id: 1,
      print_sequence: 'by object',
      filament_plan: { slots: [{ slot_id: 1, spool_id: 10 }] },
      choices: { tier: 'fine', bed_type: 'Cool Plate' },
    })
  })

  describe('the filament process values switch (#9992)', () => {
    /** The run's body for a call with `given`, the model remembering `remembered`. */
    function serve(remembered: Record<string, unknown>) {
      const sent: Record<string, unknown>[] = []
      server.use(
        http.get(`${LIB}/choices`, () =>
          HttpResponse.json({
            printer_id: 1,
            bed_type: 'Cool Plate',
            filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
            model_choices: { tier: 'fine', ...remembered },
          }),
        ),
        http.post(`${LIB}/run`, async ({ request }) => {
          sent.push((await request.json()) as Record<string, unknown>)
          return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
        }),
      )
      return sent
    }

    it.each([
      ['nothing remembered', {}, {}, undefined],
      ['remembered null', { filament_process_values: null }, {}, undefined],
      ['remembered on', { filament_process_values: true }, {}, undefined],
      ['remembered off', { filament_process_values: false }, {}, false],
      ['named on over a remembered off', { filament_process_values: false }, { filament_process_values: true }, undefined],
      ['named off', {}, { filament_process_values: false }, false],
    ])('sends it only when off: %s', async (_case, remembered, given, sent) => {
      const bodies = serve(remembered)
      await tool('print_output').execute({ library_file_id: FILE, ...given }, ctx())
      if (sent === undefined) expect(bodies[0]).not.toHaveProperty('filament_process_values')
      else expect(bodies[0]).toMatchObject({ filament_process_values: sent })
    })

    it.each([
      ['nothing remembered', {}, {}, undefined],
      ['remembered null', { repair_mesh: null }, {}, undefined],
      ['remembered off', { repair_mesh: false }, {}, undefined],
      ['remembered on', { repair_mesh: true }, {}, true],
      ['named off over a remembered on', { repair_mesh: true }, { repair_mesh: false }, undefined],
      ['named on', {}, { repair_mesh: true }, true],
    ])('sends the mesh repair only when on (#10166): %s', async (_case, remembered, given, sent) => {
      const bodies = serve(remembered)
      await tool('print_output').execute({ library_file_id: FILE, ...given }, ctx())
      if (sent === undefined) expect(bodies[0]).not.toHaveProperty('repair_mesh')
      else expect(bodies[0]).toMatchObject({ repair_mesh: sent })
    })

    it.each([
      ['nothing remembered', {}, {}, undefined],
      ['remembered off', { file_settings: false }, {}, false],
      ['named on over a remembered off', { file_settings: false }, { file_settings: true }, undefined],
      ['named off', {}, { file_settings: false }, false],
    ])("sends the file's own settings only when off (#11654): %s", async (_case, remembered, given, sent) => {
      const bodies = serve(remembered)
      await tool('print_output').execute({ library_file_id: FILE, ...given }, ctx())
      if (sent === undefined) expect(bodies[0]).not.toHaveProperty('file_settings')
      else expect(bodies[0]).toMatchObject({ file_settings: sent })
    })

    it("names the file's own settings in the approval line only when off (#11654)", () => {
      const t = tool('print_output')
      expect(t.summarize({ library_file_id: FILE, file_settings: false })).toContain("without the file's own settings")
      expect(t.summarize({ library_file_id: FILE })).not.toContain('own settings')
      expect(tool('remember_model_print_choices').description).toContain('file_settings')
    })

    it('names the mesh repair in the approval line only when on (#10166)', () => {
      const t = tool('print_output')
      expect(t.summarize({ library_file_id: FILE, repair_mesh: true })).toContain('with the mesh repaired first')
      expect(t.summarize({ library_file_id: FILE })).not.toContain('mesh repaired')
      expect(t.summarize({ library_file_id: FILE, repair_mesh: false })).not.toContain('mesh repaired')
    })

    it('print_output and remember_model_print_choices take the mesh repair from the durable call activity (#10166)', async () => {
      const bodies = serve({ repair_mesh: true })
      expect(await durableCall('print_output', { library_file_id: FILE })).toBe(true)
      expect(bodies[0]).toMatchObject({ repair_mesh: true })
      let body: Record<string, unknown> | undefined
      server.use(
        http.put(`${LIB}/choices`, async ({ request }) => {
          body = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({})
        }),
      )
      expect(await durableCall('remember_model_print_choices', { library_file_id: FILE, repair_mesh: true })).toBe(true)
      expect(body).toMatchObject({ repair_mesh: true })
      expect(tool('remember_model_print_choices').description).toContain('repair_mesh')
    })

    it('names it in the approval line only when off', () => {
      const t = tool('print_output')
      expect(t.summarize({ library_file_id: FILE, filament_process_values: false })).toContain(
        'without the filament process values',
      )
      expect(t.summarize({ library_file_id: FILE })).not.toContain('filament process values')
    })

    it.each(['print_output', 'remember_model_print_choices'])(
      '%s answers its tier in classic mode and from the durable tool_tier activity',
      async (name) => {
        const svc = services()
        const classic = (await effectiveTool(tool(name), svc)).risk
        const env = new MockActivityEnvironment({
          activityId: 'tier-1',
          workflowExecution: { workflowId: `session-${SESSION}`, runId: 'run-1' },
          activityType: TOOL_TIER_ACTIVITY,
          taskQueue: 'agent-tools',
        })
        const activities = toolActivities(ALL_TOOLS, { services: svc, sessions: { ownerOf: async () => undefined } })
        expect(await env.run(activities[TOOL_TIER_ACTIVITY]!, { tool: name })).toEqual({ tier: classic, disabled: false })
      },
    )

    it('print_output sends a remembered off from the durable call activity, as in classic mode', async () => {
      const bodies = serve({ filament_process_values: false })
      expect(await durableCall('print_output', { library_file_id: FILE })).toBe(true)
      expect(bodies[0]).toMatchObject({ filament_process_values: false })
    })

    it('remember_model_print_choices keeps an off switch from the durable call activity, as in classic mode', async () => {
      let body: Record<string, unknown> | undefined
      server.use(
        http.put(`${LIB}/choices`, async ({ request }) => {
          body = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({})
        }),
      )
      expect(await durableCall('remember_model_print_choices', { library_file_id: FILE, filament_process_values: false })).toBe(
        true,
      )
      expect(body).toMatchObject({ filament_process_values: false })
    })
  })

  it('sends the filament profiles it is told to, and names them in its approval line (#717)', async () => {
    let body: Record<string, unknown> | undefined
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
      }),
    )
    const t = tool('print_output')
    await t.execute({ library_file_id: FILE, filament_profiles: ['silk-pla'] }, ctx())
    expect(body).toMatchObject({ filament_profiles: ['silk-pla'] })
    expect(t.summarize({ library_file_id: FILE, filament_profiles: ['silk-pla'] })).toContain(
      'with the silk-pla profile',
    )

    // Never sent unless named.
    await t.execute({ library_file_id: FILE }, ctx())
    expect(body).not.toHaveProperty('filament_profiles')
  })

  it('moves a prime tower the slicer would refuse, by the check before the slice (#6758)', async () => {
    let checked: Record<string, unknown> | undefined
    let body: Record<string, unknown> | undefined
    const conflict = { plate_id: 1, reason: 'keep-out', x: 200, y: 150, move_x: 157.243, move_y: 5, message: 'Plate 1: …' }
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/check`, async ({ request }) => {
        checked = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({
          errors: [],
          warnings: [],
          prime_tower: { conflicts: [conflict], fix: { wipe_tower_x: ['157.243'], wipe_tower_y: ['5'] } },
        })
      }),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
      }),
    )
    const t = tool('print_output')
    const args = {
      library_file_id: FILE,
      prime_tower: { enabled: true, no_sparse_layers: true },
      process_overrides: { skirt_loops: 2 },
      move_prime_tower: true,
    }
    const result = await t.execute(args, ctx())

    expect(checked).toMatchObject({ prime_tower: { enabled: true, no_sparse_layers: true } })
    expect(body?.['process_overrides']).toEqual({ skirt_loops: 2, wipe_tower_x: ['157.243'], wipe_tower_y: ['5'] })
    expect(firstText(result)).toMatchObject({ prime_tower: { conflicts: [conflict], moved: true } })
    expect(t.summarize(args)).toContain('moving the prime tower to a free spot')
  })

  it('reads the check again while the mesh repair runs, then moves the tower (#10166)', async () => {
    let checks = 0
    let body: Record<string, unknown> | undefined
    let stuck = false
    const conflict = { plate_id: 1, reason: 'keep-out', x: 200, y: 150, move_x: 157.243, move_y: 5, message: 'Plate 1: …' }
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/check`, () => {
        checks += 1
        // A check that still waits for the repair judged no tower.
        if (stuck || checks < 3) return HttpResponse.json({ errors: [], warnings: [], mesh_repair_pending: true })
        return HttpResponse.json({
          errors: [],
          warnings: [],
          mesh_repair_pending: false,
          prime_tower: { conflicts: [conflict], fix: { wipe_tower_x: ['157.243'], wipe_tower_y: ['5'] } },
        })
      }),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
      }),
    )
    const args = { library_file_id: FILE, repair_mesh: true, move_prime_tower: true }
    const result = await tool('print_output').execute(args, ctx())

    expect(checks).toBe(3)
    expect(body).toMatchObject({ repair_mesh: true, process_overrides: { wipe_tower_x: ['157.243'], wipe_tower_y: ['5'] } })
    expect(firstText(result)).toMatchObject({ prime_tower: { moved: true } })

    // A repair that outlasts every read: the print goes on, and the answer says the tower was not checked.
    stuck = true
    checks = 0
    const late = await tool('print_output').execute(args, ctx())
    expect(checks).toBe(REPAIR_CHECKS)
    expect(body).not.toHaveProperty('process_overrides')
    const answer = firstText(late) as { prime_tower: { conflicts: unknown[]; moved: boolean; note?: string } }
    expect(answer.prime_tower).toMatchObject({ conflicts: [], moved: false })
    expect(answer.prime_tower.note).toContain('mesh repair of this file is still running')
  })

  it('reads the check again while the prime tower is still judged, then moves the tower (#10194)', async () => {
    let checks = 0
    let body: Record<string, unknown> | undefined
    let stuck = false
    const conflict = { plate_id: 1, reason: 'keep-out', x: 200, y: 150, move_x: 157.243, move_y: 5, message: 'Plate 1: …' }
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/check`, () => {
        checks += 1
        // A check that answered before the tower was judged has no verdict of it.
        if (stuck || checks < 3) return HttpResponse.json({ errors: [], warnings: [], prime_tower_pending: true })
        return HttpResponse.json({
          errors: [],
          warnings: [],
          prime_tower_pending: false,
          prime_tower: { conflicts: [conflict], fix: { wipe_tower_x: ['157.243'], wipe_tower_y: ['5'] } },
        })
      }),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
      }),
    )
    const args = { library_file_id: FILE, move_prime_tower: true }
    const result = await tool('print_output').execute(args, ctx())

    expect(checks).toBe(3)
    expect(body).toMatchObject({ process_overrides: { wipe_tower_x: ['157.243'], wipe_tower_y: ['5'] } })
    expect(firstText(result)).toMatchObject({ prime_tower: { moved: true } })

    // A judgement that outlasts every read: the print goes on, and the answer says the tower was not moved.
    stuck = true
    checks = 0
    const late = await tool('print_output').execute(args, ctx())
    expect(checks).toBe(REPAIR_CHECKS)
    expect(body).not.toHaveProperty('process_overrides')
    const answer = firstText(late) as { prime_tower: { conflicts: unknown[]; moved: boolean; note?: string } }
    expect(answer.prime_tower).toMatchObject({ conflicts: [], moved: false })
    expect(answer.prime_tower.note).toContain('still checking where the prime tower stands')
  })

  it('says when a conflicting prime tower has no free spot to move to (#6758)', async () => {
    let body: Record<string, unknown> | undefined
    const conflict = { plate_id: 1, reason: 'keep-out', x: 200, y: 150, move_x: null, move_y: null, message: 'Plate 1: …' }
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/check`, () =>
        HttpResponse.json({ errors: [], warnings: [], prime_tower: { conflicts: [conflict], fix: null } }),
      ),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
      }),
    )
    const result = await tool('print_output').execute(
      { library_file_id: FILE, prime_tower: { enabled: true, no_sparse_layers: true }, move_prime_tower: true },
      ctx(),
    )

    expect(body).not.toHaveProperty('process_overrides')
    const answer = firstText(result) as { prime_tower: { conflicts: unknown[]; moved: boolean; note?: string } }
    expect(answer.prime_tower).toMatchObject({ conflicts: [conflict], moved: false })
    expect(answer.prime_tower.note).toMatch(/No free spot .* slicer will likely refuse it/)
    expect(answer.prime_tower.note).toContain('Re-arrange')
  })

  it('checks nothing and moves no tower unless asked (#6758)', async () => {
    let body: Record<string, unknown> | undefined
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/run`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })
      }),
    )
    const result = await tool('print_output').execute({ library_file_id: FILE }, ctx())
    expect(body).not.toHaveProperty('process_overrides')
    expect(firstText(result)).not.toHaveProperty('prime_tower')
  })

  it('names move_prime_tower when a slice fails on the prime tower (#6758)', async () => {
    server.use(
      http.get(`${LIB}/choices`, () =>
        HttpResponse.json({
          printer_id: 1,
          bed_type: 'Cool Plate',
          filaments: { slots: [{ slot_id: 1, colour_matches: [10] }], suggested: [{ slot_id: 1, spool_id: 10 }] },
          model_choices: { tier: 'fine' },
        }),
      ),
      http.post(`${LIB}/run`, () => HttpResponse.json(running, { status: 202 })),
      http.get(`${BACKEND}/api/v1/print/runs/${RUN}`, () =>
        HttpResponse.json({
          ...running,
          status: 'failed',
          error: {
            status: 502,
            title: 'Bad Gateway',
            detail: 'Object conflicts were detected',
            extensions: { warnings: [{ kind: 'object-conflict', plate_id: 1, message: 'Plate 1: …' }] },
          },
        }),
      ),
    )
    const result = await runTool({ ...tool('print_output'), gated: false }, { library_file_id: FILE }, ctx())
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('move_prime_tower: true')
  })

  it('lists the filament profiles (#717)', async () => {
    server.use(
      http.get(`${BACKEND}/api/v1/print/filament-profiles`, () =>
        HttpResponse.json([{ id: 'silk-pla', name: 'Silk PLA', settings: [] }]),
      ),
    )
    const t = tool('get_filament_profiles')
    expect(t.risk).toBe('read')
    const result = await t.execute({}, ctx())
    expect(firstText(result)).toEqual([{ id: 'silk-pla', name: 'Silk PLA', settings: [] }])
  })

  it('names the library file in its approval line and title', () => {
    const t = tool('print_output')
    expect(t.summarize({ library_file_id: FILE })).toMatch(new RegExp(`^Print library file ${FILE}: 1 copy of plate 1`))
    expect(t.title({ library_file_id: FILE, copies: 2 })).toBe(`Print library file ${FILE} × 2`)
  })

  it('reads the filament step for another plate from the library route', async () => {
    let asked: URLSearchParams | undefined
    server.use(
      http.get(`${LIB}/choices`, () => HttpResponse.json({ printer_id: 1, bed_type: 'Cool Plate', filaments: { slots: [] } })),
      http.get(`${LIB}/filaments`, ({ request }) => {
        asked = new URL(request.url).searchParams
        return HttpResponse.json({ slots: [] })
      }),
      http.post(`${LIB}/run`, () => HttpResponse.json({ ...running, status: 'succeeded' }, { status: 200 })),
    )
    await tool('print_output').execute({ library_file_id: FILE, plate_id: 2 }, ctx())
    expect(asked?.get('plate_id')).toBe('2')
  })
})

describe('coverage (#1756)', () => {
  it('leaves no library print route without a tool', () => {
    const left = NOT_A_TOOL.map((entry) => entry.operation as string)
    for (const route of [
      'GET /api/v1/print/library',
      'GET /api/v1/print/library/{file_id}/plates',
      'GET /api/v1/print/library/{file_id}/choices',
      'PUT /api/v1/print/library/{file_id}/choices',
      'GET /api/v1/print/library/{file_id}/filaments',
      'POST /api/v1/print/library/{file_id}/run',
      'GET /api/v1/print/library/{file_id}/progress',
      'POST /api/v1/print/library/{file_id}/project',
      'GET /api/v1/print/library/{file_id}/preview.glb',
      'GET /api/v1/print/library/{file_id}/file',
    ]) {
      expect(left, route).not.toContain(route)
    }
  })
})

describe('deleting library files (#2167)', () => {
  it('is outward, sends the ids with an Idempotency-Key, and passes the skipped files on', async () => {
    let sent: { body: unknown; key: string | null } | undefined
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/delete`, async ({ request }) => {
        sent = { body: await request.json(), key: request.headers.get('Idempotency-Key') }
        return HttpResponse.json({
          deleted: [{ id: 1, filename: 'a.3mf', trashed: true }],
          skipped: [{ id: 2, filename: 'b.3mf', reason: "Bambuddy deletes only files its API key's user added" }],
        })
      }),
    )
    expect(tool('delete_library_files').risk).toBe('outward')
    expect(tool('restore_library_files').risk).toBe('outward')
    const result = firstText(await tool('delete_library_files').execute({ file_ids: [1, 2] }, ctx())) as {
      deleted: unknown[]
      skipped: { id: number }[]
    }
    expect(sent?.body).toEqual({ file_ids: [1, 2] })
    expect(sent?.key).toBeTruthy()
    expect(result.deleted).toHaveLength(1)
    expect(result.skipped.map((file) => file.id)).toEqual([2])
  })

  it('restores from the trash', async () => {
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/restore`, () => HttpResponse.json({ restored: [1], skipped: [] })),
    )
    const result = firstText(await tool('restore_library_files').execute({ file_ids: [1] }, ctx()))
    expect(result).toEqual({ restored: [1], skipped: [] })
  })
})

describe('library writes for the mount (#2686)', () => {
  it('deleting a folder is outward and sends a key', async () => {
    let key: string | null = null
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/folders/4/delete`, ({ request }) => {
        key = request.headers.get('Idempotency-Key')
        return HttpResponse.json({ deleted: [], skipped: [], folders: [4] })
      }),
    )
    expect(tool('delete_library_folder').risk).toBe('outward')
    const result = firstText(await tool('delete_library_folder').execute({ folder_id: 4 }, ctx())) as { folders: number[] }
    expect(key).toBeTruthy()
    expect(result.folders).toEqual([4])
  })

  it('renames a file with only the fields given', async () => {
    let sent: unknown
    server.use(
      http.patch(`${BACKEND}/api/v1/print/library/7`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: 7, filename: 'b.3mf', folder_id: null })
      }),
    )
    await tool('update_library_file').execute({ file_id: 7, filename: 'b.3mf' }, ctx())
    expect(sent).toEqual({ filename: 'b.3mf' })
  })

  it('makes a folder', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/folders`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: 9, name: 'Parts', parent_id: 2 })
      }),
    )
    await tool('create_library_folder').execute({ name: 'Parts', parent_id: 2 }, ctx())
    expect(sent).toEqual({ name: 'Parts', parent_id: 2 })
  })

  it('renames and moves a folder with only the fields given', async () => {
    let sent: unknown
    server.use(
      http.patch(`${BACKEND}/api/v1/print/library/folders/9`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: 9, name: 'Bits', parent_id: null })
      }),
    )
    await tool('update_library_folder').execute({ folder_id: 9, name: 'Bits' }, ctx())
    expect(sent).toEqual({ name: 'Bits' })
  })

  it('every one is outward, so a human approves it', () => {
    for (const name of ['upload_library_file', 'update_library_file', 'create_library_folder', 'update_library_folder', 'delete_library_folder']) {
      expect(tool(name).risk).toBe('outward')
    }
  })

  it('every one asks for Manage Library', () => {
    for (const name of ['upload_library_file', 'update_library_file', 'create_library_folder', 'update_library_folder', 'delete_library_folder']) {
      expect(tool(name).bambuddyScope).toEqual(['Manage Library'])
    }
  })
})

describe('copying, moving and renaming library files (#2670)', () => {
  it('moves by folder path with an Idempotency-Key, and names the folder in its approval line', async () => {
    let sent: { body: unknown; key: string | null } | undefined
    const answer = {
      folder_id: 11,
      moved: [{ id: 1, filename: 'a.3mf', left_project: { id: 7, name: 'Lamp' } }],
      skipped: [],
    }
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/move`, async ({ request }) => {
        sent = { body: await request.json(), key: request.headers.get('Idempotency-Key') }
        return HttpResponse.json(answer)
      }),
    )
    const t = tool('move_library_file')
    expect(t.risk).toBe('outward')
    expect(firstText(await t.execute({ file_ids: [1], folder_path: 'Projects/Desk' }, ctx()))).toEqual(answer)
    expect(sent?.body).toEqual({ file_ids: [1], folder_path: 'Projects/Desk' })
    expect(sent?.key).toBeTruthy()
    expect(t.summarize({ file_ids: [1], folder_path: 'Projects/Desk' })).toBe(
      'Move library file 1 to library folder "Projects/Desk"',
    )
    expect(t.summarize({ file_ids: [1, 2], folder_id: 4 })).toBe('Move 2 library files to library folder 4')
    expect(t.summarize({ file_ids: [1] })).toBe("Move library file 1 to the library's top level")
  })

  it('copies into a folder by id', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/copy`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ folder_id: 4, copied: [{ source_id: 1, id: 9, filename: 'a.3mf' }], skipped: [] })
      }),
    )
    const t = tool('copy_library_file')
    expect(t.risk).toBe('outward')
    const result = firstText(await t.execute({ file_ids: [1], folder_id: 4 }, ctx())) as { copied: { id: number }[] }
    expect(sent).toEqual({ file_ids: [1], folder_id: 4 })
    expect(result.copied.map((file) => file.id)).toEqual([9])
  })

  it('renames a file', async () => {
    let sent: unknown
    server.use(
      http.post(`${BACKEND}/api/v1/print/library/rename`, async ({ request }) => {
        sent = await request.json()
        return HttpResponse.json({ id: 1, filename: 'Lamp.3mf', previous: 'a.3mf' })
      }),
    )
    const t = tool('rename_library_file')
    expect(t.risk).toBe('outward')
    expect(firstText(await t.execute({ file_id: 1, filename: 'Lamp.3mf' }, ctx()))).toEqual({
      id: 1,
      filename: 'Lamp.3mf',
      previous: 'a.3mf',
    })
    expect(sent).toEqual({ file_id: 1, filename: 'Lamp.3mf' })
    expect(t.summarize({ file_id: 1, filename: 'Lamp.3mf' })).toBe('Rename library file 1 to "Lamp.3mf"')
  })
})
