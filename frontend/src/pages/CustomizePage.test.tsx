import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, delay, http } from 'msw'
import type { ReactNode } from 'react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../api/client'
import type { BoundingBox, ChoicesView, Job, Plate } from '../api/types'
import { choicesView } from '../mocks/choices'
import {
  BUILTIN_SLUG,
  CANCELLED_ERROR,
  keychainSchema,
  projectViews,
  settings as settingsFixture,
  targets,
  versionIds,
} from '../mocks/fixtures'
import * as fixtures from '../mocks/fixtures'
import {
  mockSettings,
  setMockJobOutputs,
  setMockPlates,
  setMockPresets,
  setMockRenderColors,
  setMockRemembered,
  setMockSettings,
} from '../mocks/handlers'
import { emitRealtime } from '../mocks/realtime'
import { server } from '../mocks/server'
import { selectOption } from '../test/select'
import { COPY, duplicateWithUpdate, theirs } from '../test/upstream'
import { renderPage } from '../test/utils'
import { AssistantOpenerContext } from '../agent/chat/opener'
import { setSessionResources } from '../mocks/features/assistantSessions'
import { RENDER_DEBOUNCE_MS } from '../lib/useRenderJob'
import { CustomizePage, PARAMS_HIDDEN_KEY } from './CustomizePage'
import { chooseProject, pickerValue } from '../test/projectPicker'

// WebGL does not exist in jsdom, so the canvas is replaced with a readable stand-in.
// The viewer itself is covered by the Playwright smoke test. The page's own buttons,
// which the viewer lays over the scene, are rendered as they are.
vi.mock('../components/Preview', () => ({
  Preview: ({
    job,
    rendering,
    plate,
    leading,
    controls,
    rejected,
    blocked,
    onCancel,
  }: {
    job?: Job
    rendering: boolean
    plate?: Plate
    leading?: ReactNode
    controls?: ReactNode
    rejected?: boolean
    blocked?: string
    onCancel?: () => void
  }) => (
    <div data-testid="preview">
      {rendering && onCancel && (job?.status === 'pending' || job?.status === 'running') && (
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      )}
      {rejected && <span data-testid="preview-rejected" />}
      {blocked && <span data-testid="preview-blocked" data-reason={blocked} />}
      {leading}
      {controls}
      {rendering && <span>rendering</span>}
      {plate && (
        <span data-testid="plate">
          {plate.name} {plate.size[0]} × {plate.size[1]}
        </span>
      )}
      {(job?.status === 'failed' || job?.status === 'cancelled') && (
        <pre data-testid="render-log">{(job.log_tail ?? []).join('\n')}</pre>
      )}
      {job?.bbox_mm && (
        <span data-testid="bbox">
          {job.bbox_mm.size[0]} × {job.bbox_mm.size[1]} × {job.bbox_mm.size[2]} mm
        </span>
      )}
    </div>
  ),
}))

function render(route = '/m/name-keychain', state?: unknown) {
  return renderPage(<CustomizePage />, { route, path: '/m/:slug', state })
}

/** Reads back where the router ended up, so a redirect is observable. */
function Where() {
  const { pathname, search } = useLocation()
  return <div data-testid="where">{pathname + search}</div>
}

/**
 * Records the paths msw is asked for, so a route CHOICE can be asserted without an
 * override handler: one that re-fetched the same URL to stay transparent is
 * intercepted by msw again and recurses until the worker runs out of heap.
 */
function watchRequests(): string[] {
  const seen: string[] = []
  server.events.on('request:start', ({ request }) => seen.push(new URL(request.url).pathname))
  return seen
}

/** Records every render request's body, so what was ASKED of the server can be asserted. */
function watchRenders(): Promise<{ inputs: { params: Record<string, unknown> }; version?: string }>[] {
  const bodies: Promise<{ inputs: { params: Record<string, unknown> }; version?: string }>[] = []
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/render')) {
      bodies.push(
        request.clone().json() as Promise<{ inputs: { params: Record<string, unknown> }; version?: string }>,
      )
    }
  })
  return bodies
}

async function firstRender() {
  // The whole mocked render pipeline; on a loaded host it took over 4 s to show (#1485).
  await waitFor(() => expect(screen.getByTestId('bbox')).toBeInTheDocument(), { timeout: 10_000 })
}

/**
 * Holds the next render running (#2116, #2121): POST /render answers a job that
 * `GET /jobs/:id` keeps reporting `running`, so the page sits on a submitted render.
 * `posted` counts the renders submitted since, `read` the page's reads of them.
 */
function holdRenders() {
  const held = { posted: 0, read: 0, workflowId: '' }
  server.use(
    http.post('/api/v1/models/:slug/render', async ({ request, params }) => {
      const body = (await request.json()) as { inputs?: Record<string, unknown> }
      held.posted += 1
      const id = String(held.posted).padStart(32, 'a')
      held.workflowId = `render-${id}`
      heldJobs.set(id, {
        id,
        slug: String(params['slug']),
        status: 'running',
        created_at: new Date().toISOString(),
        params: (body.inputs?.['params'] as Record<string, unknown>) ?? {},
        inputs: body.inputs ?? {},
        log_tail: ['Compiling design (CSG Tree generation)...'],
        workflow_id: held.workflowId,
      })
      return HttpResponse.json(
        { job_id: id, status_url: `/api/v1/jobs/${id}`, inputs: body.inputs ?? {} },
        { status: 202 },
      )
    }),
    http.get('/api/v1/jobs/:id', ({ params }) => {
      const job = heldJobs.get(String(params['id']))
      if (!job) return undefined
      held.read += 1
      return HttpResponse.json(job)
    }),
  )
  return held
}
const heldJobs = new Map<string, Record<string, unknown>>()
afterEach(() => heldJobs.clear())

describe('CustomizePage', () => {
  it("never heads the page with OpenSCAD's customizer title while the record loads (#939)", async () => {
    // The schema's title is the .scad file's name, "model" for every model.
    server.use(
      http.get('/api/v1/models/:slug/schema', () =>
        HttpResponse.json({ ...fixtures.keychainSchema, title: 'model' }),
      ),
      http.get('/api/v1/models/:slug', async () => {
        await delay('infinite')
        return HttpResponse.json({})
      }),
    )
    render()
    const heading = await screen.findByRole('heading', { level: 1 })
    expect(heading).not.toHaveTextContent(/^model$/)
    expect(heading).toHaveTextContent('name-keychain')
  })

  it('offers to delete the model, naming it', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    expect(await screen.findByRole('alertdialog', { name: 'Delete Name Keychain?' })).toBeInTheDocument()
  })

  it('says in the delete dialog why the inbox-copies choice is missing when the settings did not load (#5438)', async () => {
    server.use(http.get('/api/v1/settings', () => HttpResponse.json({ detail: 'boom' }, { status: 500 })))
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Name Keychain?' })
    expect(
      await within(dialog).findByText(/The settings did not load, so the choice to also delete the inbox copies/),
    ).toBeInTheDocument()
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('offers the inbox-copies choice, and no note, once the settings load on the native library (#5438)', async () => {
    server.use(http.get('/api/v1/settings', () => HttpResponse.json({ ...settingsFixture, library_backend: 'native' })))
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete Name Keychain?' })
    expect(
      await within(dialog).findByRole('checkbox', { name: "Also delete the inbox copies in ScadBuddy's library" }),
    ).toBeInTheDocument()
    expect(dialog).not.toHaveTextContent('The settings did not load')
  })

  it('manages the template media from a Media dialog (#279)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Media' }))
    const dialog = screen.getByRole('dialog', { name: 'Media' })
    // The keychain's legacy thumbnail.png is its one item, and so its cover.
    const items = within(within(dialog).getByRole('list', { name: 'Media items' })).getAllByRole(
      'listitem',
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toHaveTextContent('Cover')
    expect(within(dialog).getByLabelText('Add images or videos')).toBeInTheDocument()
  })

  it('opens the README of a template that has one (#1074)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'README' }))
    const dialog = screen.getByRole('dialog', { name: 'README' })
    expect(await within(dialog).findByText(/A name in raised letters on a base plate/)).toBeInTheDocument()
  })

  it('offers no README for a template without one (#1074)', async () => {
    render(`/m/${encodeURIComponent(BUILTIN_SLUG)}`)
    expect(await screen.findByRole('button', { name: 'Media' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'README' })).not.toBeInTheDocument()
  })

  it("opens a built-in's media to add to, what it ships read-only (#279, #722)", async () => {
    const { user } = render(`/m/${encodeURIComponent(BUILTIN_SLUG)}`)
    await user.click(await screen.findByRole('button', { name: 'Media' }))
    const dialog = screen.getByRole('dialog', { name: 'Media' })
    expect(within(dialog).getByText(/ships is read-only/)).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Add images or videos')).toBeInTheDocument()
  })

  it('offers to edit the model details (#179)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Edit details' }))
    const dialog = screen.getByRole('dialog', { name: 'Edit details' })
    expect(await within(dialog).findByLabelText('Name')).toHaveValue('Name Keychain')
  })

  it('takes a rename from Edit details into the heading and Duplicate without a reload (#179)', async () => {
    const { user } = render()
    await user.click(await screen.findByRole('button', { name: 'Edit details' }))
    const details = screen.getByRole('dialog', { name: 'Edit details' })
    const name = await within(details).findByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Keyring')
    await user.click(within(details).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    // The still-open page's heading and Duplicate's prefill both take the new name.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Keyring')
    await user.click(screen.getByRole('button', { name: 'Duplicate' }))
    const duplicate = screen.getByRole('dialog', { name: /^Duplicate / })
    expect(within(duplicate).getByLabelText('Name')).toHaveValue('Keyring copy')
  })

  // #938 — the extruder a colour parameter gets is the render's, not its place among
  // the colour parameters: a hard-coded colour can take extruder 1, and an unused
  // parameter takes none.
  it("labels each colour parameter with the render's extruder, or as not in the render", async () => {
    setMockRenderColors('name-keychain', ['#3366FF', '#E8532F'])
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('tab', { name: 'Colours' }))
    const field = (name: string) => screen.getByRole('textbox', { name }).closest('[data-param]')!
    await waitFor(() => expect(field('Text')).toHaveTextContent('extruder 2'))
    expect(field('Plate')).toHaveTextContent('not in this render')
    expect(field('Plate')).not.toHaveTextContent(/extruder \d/)
  })

  // #938 review — the previous render's colours cannot speak for a colour changed since:
  // while its render is pending, the edited field must not claim it is not printed.
  it('does not label a just-changed colour "not in this render" while it renders', async () => {
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('tab', { name: 'Colours' }))
    const hex = screen.getByRole('textbox', { name: 'Text' })
    const field = hex.closest('[data-param]')!
    await waitFor(() => expect(field).toHaveTextContent('extruder 2'))
    // One whole valid colour: clear-then-type left '#000000#00FF00', which is not one,
    // so the field never took a new value and the test passed whatever the label did
    // (#2033).
    const held = holdRenders()
    await user.tripleClick(hex)
    await user.paste('#00FF00')
    expect(hex).toHaveValue('#00FF00')
    // Before the debounce has submitted anything…
    expect(field).not.toHaveTextContent('not in this render')
    // …and once the render is submitted and still running (#2121).
    await waitFor(() => expect(held.posted).toBe(1), { timeout: 4000 })
    await waitFor(() => expect(held.read).toBeGreaterThan(0))
    expect(field).not.toHaveTextContent('not in this render')
  })

  // #1685 — a submit refused before it made a job leaves the previous render on show.
  // Its colours belong to the values it ran with, so the changed colour must not read
  // "not in this render": the page cannot know yet.
  it('says nothing about a changed colour whose render was refused before it started', async () => {
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('tab', { name: 'Colours' }))
    const hex = screen.getByRole('textbox', { name: 'Text' })
    const field = hex.closest('[data-param]')!
    await waitFor(() => expect(field).toHaveTextContent('extruder 2'))
    server.use(
      http.post('/api/v1/models/:slug/render', () =>
        HttpResponse.json(
          { title: 'Internal Server Error', status: 500, detail: 'the render could not be started' },
          { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    await user.tripleClick(hex)
    await user.paste('#00FF00')
    expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toHaveTextContent('the render could not be started')
    expect(field).not.toHaveTextContent('not in this render')
    expect(field).not.toHaveTextContent(/extruder \d/)
  })

  it('renders the defaults without being asked', async () => {
    render()
    await firstRender()
    expect(screen.getByTestId('bbox')).toHaveTextContent('64.1 × 37.2 × 6.8 mm')
  })

  it('renders and generates a model with no customizer parameters (#941)', async () => {
    server.use(
      http.get('/api/v1/models/:slug/schema', () =>
        HttpResponse.json({ ...keychainSchema, groups: [], parameters: [] }),
      ),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))
  })

  it('says the queue is full and renders anyway once the delay passes', async () => {
    server.use(
      http.post(
        '/api/v1/models/:slug/render',
        () =>
          HttpResponse.json(
            {
              type: 'about:blank',
              title: 'Service Unavailable',
              status: 503,
              detail: 'the render queue is full (16 jobs waiting for a worker); try again in 1 s',
              retry_after: 1,
            },
            { status: 503, headers: { 'Retry-After': '1' } },
          ),
        { once: true },
      ),
    )
    render()
    expect(await screen.findByTestId('render-busy', {}, { timeout: 4000 })).toHaveTextContent(
      'retried in 1 s',
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await firstRender()
    expect(screen.queryByTestId('render-busy')).not.toBeInTheDocument()
  })

  it("says the revision's source is still uploading, not that the queue is full (#1422)", async () => {
    server.use(
      http.post(
        '/api/v1/models/:slug/render',
        () =>
          HttpResponse.json(
            {
              type: 'about:blank',
              title: 'Service Unavailable',
              status: 503,
              detail: "the revision's snapshot is still uploading",
              retry_after: 1,
              code: 'snapshot_pending',
            },
            { status: 503, headers: { 'Retry-After': '1' } },
          ),
        { once: true },
      ),
    )
    render()
    const busy = await screen.findByTestId('render-busy', {}, { timeout: 4000 })
    expect(busy).toHaveTextContent("Uploading this revision's source; retrying in 1 s.")
    expect(busy).not.toHaveTextContent('queue is full')
    await firstRender()
    expect(screen.queryByTestId('render-busy')).not.toBeInTheDocument()
  })

  it('says it cannot reach the render service, not that the queue is full', async () => {
    server.use(
      http.post(
        '/api/v1/models/:slug/render',
        () =>
          HttpResponse.json(
            {
              type: 'https://scadbuddy.dev/problems/temporal-unavailable',
              title: 'Service Unavailable',
              status: 503,
              detail: 'Temporal is unavailable',
            },
            { status: 503, headers: { 'Retry-After': '1' } },
          ),
        { once: true },
      ),
    )
    render()
    const busy = await screen.findByTestId('render-busy', {}, { timeout: 4000 })
    expect(busy).toHaveTextContent('ScadBuddy cannot reach its render service; retrying in 1 s')
    expect(busy).not.toHaveTextContent('queue is full')
    await firstRender()
    expect(screen.queryByTestId('render-busy')).not.toBeInTheDocument()
  })

  it('does not invite a parameter change over a render the server refused (#367)', async () => {
    server.use(
      http.post(
        '/api/v1/models/:slug/render',
        () =>
          HttpResponse.json(
            {
              type: 'about:blank',
              title: 'Unprocessable Content',
              status: 422,
              detail: "parameter 'size' expects a number, got \"big\"",
            },
            { status: 422 },
          ),
      ),
    )
    render()
    expect(await screen.findByText(/expects a number/, {}, { timeout: 4000 })).toBeInTheDocument()
    // The viewer is told, so it drops its "Change a parameter to render." placeholder.
    expect(screen.getByTestId('preview-rejected')).toBeInTheDocument()
  })

  it('offers no "Try again" for a refusal no retry fixes, a 422 (review #1066 (13) 2)', async () => {
    server.use(
      http.post('/api/v1/models/:slug/render', () =>
        HttpResponse.json(
          { title: 'Unprocessable Content', status: 422, detail: 'width must be at most 100' },
          { status: 422 },
        ),
      ),
    )
    render()
    expect(await screen.findByRole('alert', {}, { timeout: 4000 })).toHaveTextContent('width must be at most 100')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('re-renders after a parameter change and updates the dimensions', async () => {
    const { user } = render()
    await firstRender()

    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Nova')

    await waitFor(() => expect(screen.getByTestId('bbox')).toHaveTextContent('46.7'), {
      timeout: 4000,
    })
  })

  it('shows the OpenSCAD log when a render fails', async () => {
    const { user } = render()
    await firstRender()

    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'boom')

    const log = await screen.findByTestId('render-log', {}, { timeout: 4000 })
    expect(log).toHaveTextContent('Compilation failed')
  })

  it('shows the log when a render is cancelled, same as a failure, with the backend\'s own wording', async () => {
    // Preview is mocked above (its own copy for `cancelled` vs `failed` is covered
    // by Preview.test.tsx); this only checks the mock job store and useRenderJob
    // wiring carry the cancellation through, with the same text the real backend's
    // `CANCELLED_ERROR` uses rather than an OpenSCAD-shaped failure message.
    const { user } = render()
    await firstRender()

    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'superseded')

    const log = await screen.findByTestId('render-log', {}, { timeout: 4000 })
    expect(log).toHaveTextContent(CANCELLED_ERROR)
    expect(log).not.toHaveTextContent('Compilation failed')
  })

  it('cancels a render in flight: Cancel withdraws its claim, and it settles cancelled (#4968)', async () => {
    const { user } = render()
    await firstRender()
    const held = holdRenders()
    const withdrawn: (string | null)[] = []
    server.use(
      http.post('/api/v1/jobs/:id/withdraw', ({ params, request }) => {
        withdrawn.push(request.headers.get('Idempotency-Key'))
        const job = heldJobs.get(String(params['id']))
        if (!job) return undefined
        job['status'] = 'cancelled'
        job['error'] = CANCELLED_ERROR
        job['log_tail'] = [CANCELLED_ERROR]
        return HttpResponse.json(job)
      }),
    )
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'slow')
    await waitFor(() => expect(held.posted).toBe(1), { timeout: 4000 })
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(await screen.findByTestId('render-log', {}, { timeout: 4000 })).toHaveTextContent(CANCELLED_ERROR)
    expect(withdrawn).toHaveLength(1)
    expect(withdrawn[0]).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  describe('links a render to its workflow in the Temporal UI (#1293)', () => {
    const link = () => screen.queryByRole('link', { name: 'Open workflow ↗' })

    it('on a failed render, under the deployment\'s namespace', async () => {
      setMockSettings({ ...mockSettings(), temporal_ui_url: 'https://temporal.example' })
      const { user } = render()
      await firstRender()

      const name = screen.getByRole('textbox', { name: 'Name on the tag' })
      await user.clear(name)
      await user.type(name, 'boom')

      await screen.findByTestId('render-log', {}, { timeout: 4000 })
      const href = (await screen.findByRole('link', { name: 'Open workflow ↗' })).getAttribute('href')
      expect(href).toMatch(/^https:\/\/temporal\.example\/namespaces\/default\/workflows\/render-[0-9a-f]+$/)
      expect(link()).toHaveAttribute('target', '_blank')
    })

    // #2116: the case the link is mainly for, a render that is stuck running.
    it('on a render still running, naming its workflow', async () => {
      setMockSettings({ ...mockSettings(), temporal_ui_url: 'https://temporal.example' })
      const { user } = render()
      await firstRender()
      expect(link()).not.toBeInTheDocument()

      const held = holdRenders()
      const name = screen.getByRole('textbox', { name: 'Name on the tag' })
      await user.clear(name)
      await user.type(name, 'stuck')
      await waitFor(() => expect(held.posted).toBeGreaterThan(0), { timeout: 4000 })

      await waitFor(() =>
        expect(link()).toHaveAttribute(
          'href',
          `https://temporal.example/namespaces/default/workflows/${held.workflowId}`,
        ),
      )
    })

    it('not once the render is done', async () => {
      setMockSettings({ ...mockSettings(), temporal_ui_url: 'https://temporal.example' })
      render()
      await firstRender()
      expect(link()).not.toBeInTheDocument()
    })

    it('not when Settings has no Temporal UI URL', async () => {
      const { user } = render()
      await firstRender()

      const name = screen.getByRole('textbox', { name: 'Name on the tag' })
      await user.clear(name)
      await user.type(name, 'boom')

      await screen.findByTestId('render-log', {}, { timeout: 4000 })
      expect(link()).not.toBeInTheDocument()
    })
  })

  it('disables Generate while a render is in flight', async () => {
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())

    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), '!')
    expect(screen.getByTestId('generate')).toBeDisabled()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled(), { timeout: 4000 })
  })

  it('offers both downloads for the saved output of an earlier visit, with no Generate (#10192)', async () => {
    const saves: string[] = []
    const downloads: string[] = []
    server.events.on('request:start', ({ request }) => {
      const path = new URL(request.url).pathname
      if (request.method === 'POST' && path.endsWith('/outputs')) saves.push(path)
      if (path.endsWith('.3mf')) downloads.push(path)
    })
    // A page that was just loaded: the mocks hold an output of the template's own values.
    const { user } = render()
    await firstRender()

    await waitFor(() => expect(screen.getByRole('button', { name: 'Download for printer' })).toBeEnabled(), {
      timeout: 5000,
    })
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeEnabled()
    expect(screen.getByText('Saved Reagan')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Download for printer' }))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Downloaded .*-printer\.3mf\.$/))
    await user.click(screen.getByRole('button', { name: 'Download 3MF' }))
    await waitFor(() => expect(downloads).toHaveLength(2))
    const saved = 'a'.repeat(32)
    expect(downloads).toEqual([
      `/api/v1/print/outputs/${saved}/printer-exports/${'e'.repeat(64)}/printer.3mf`,
      `/api/v1/outputs/${saved}/model.3mf`,
    ])
    expect(saves).toEqual([])

    // Changed, the values on screen are no longer that output's.
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), '!')
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Download for printer' })).toBeDisabled()
  })

  it('generates an output, then enables download and send', async () => {
    // No output of these values is saved yet.
    server.use(http.get('/api/v1/models/name-keychain/outputs', () => HttpResponse.json([])))
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())

    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Download for printer' })).toBeDisabled()
    await user.click(screen.getByTestId('generate'))

    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Send to Bambuddy' })).toBeEnabled()
  })

  it('shows the first output once it is saved, and names the others that failed', async () => {
    const summary = (index: number) => ({ index, name: `out ${index}`, bom: [], files: [] })
    setMockJobOutputs('name-keychain', [summary(0), summary(1)])
    let refuse = true
    const indexes: unknown[] = []
    server.use(
      http.post('/api/v1/models/name-keychain/outputs', async ({ request }) => {
        const body = (await request.clone().json()) as { index?: number }
        indexes.push(body.index)
        if (refuse && body.index === 1) {
          return HttpResponse.json(
            { title: 'Internal Server Error', status: 500, detail: 'the disk is full' },
            { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
          )
        }
        return undefined // the default handler saves it
      }),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))

    // The alert, not its announcement in the status region (#967).
    await waitFor(() => expect(screen.getByText(/^Saved /, { selector: '[role="alert"]' })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeEnabled()
    expect(
      await screen.findByText('Saved the first output; output 2 could not be saved: the disk is full', {
        selector: '[role="alert"]',
      }),
    ).toBeInTheDocument()
    // Generate again saves only the one that is missing.
    refuse = false
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(indexes).toEqual([undefined, 1, 1]))
    await waitFor(() => expect(screen.queryByText(/could not be saved/)).not.toBeInTheDocument())
  })

  it('retries only the missing outputs of a re-render Generate had to start', async () => {
    // The page's job did not render these inputs (a UI-state change): Generate renders
    // them, saves output 0 of that job, and output 1 fails. A retry saves only output 1.
    const summary = (index: number) => ({ index, name: `out ${index}`, bom: [], files: [] })
    setMockJobOutputs('name-keychain', [summary(0), summary(1)])
    let refuse = true
    let pageJob: unknown
    const posts: [unknown, unknown][] = []
    server.use(
      http.post('/api/v1/models/name-keychain/outputs', async ({ request }) => {
        const body = (await request.clone().json()) as { job_id?: string; index?: number }
        pageJob ??= body.job_id
        posts.push([body.job_id === pageJob ? 'page' : 'rerender', body.index])
        if (body.job_id === pageJob) {
          return HttpResponse.json(
            { title: 'Unprocessable Content', status: 422, detail: `inputs are not the ones job ${String(body.job_id)} rendered` },
            { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
          )
        }
        if (refuse && body.index === 1) {
          return HttpResponse.json(
            { title: 'Internal Server Error', status: 500, detail: 'the disk is full' },
            { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
          )
        }
        return undefined // the default handler saves it
      }),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    expect(
      await screen.findByText(
        'Saved the first output; output 2 could not be saved: the disk is full',
        { selector: '[role="alert"]' },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument()
    refuse = false
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(posts).toHaveLength(4))
    await waitFor(() => expect(screen.queryByText(/could not be saved/)).not.toBeInTheDocument())
    expect(posts).toEqual([
      ['page', undefined],
      ['rerender', undefined],
      ['rerender', 1],
      ['rerender', 1],
    ])
  })

  it('says to allow pop-ups when the download popup is blocked inside Bambuddy (#612)', async () => {
    const top = window.top
    Object.defineProperty(window, 'top', { value: {}, configurable: true })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    try {
      const { user } = render()
      await firstRender()
      await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
      await user.click(screen.getByTestId('generate'))
      await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

      await user.click(screen.getByRole('button', { name: 'Download 3MF' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/Allow pop-ups/)
    } finally {
      open.mockRestore()
      Object.defineProperty(window, 'top', { value: top, configurable: true })
    }
  })

  it('says the download window was closed when it goes before the file is ready (#612)', async () => {
    const top = window.top
    Object.defineProperty(window, 'top', { value: {}, configurable: true })
    // Open when the click asks for it, closed by the time the 3MF has been fetched.
    let checks = 0
    const popup = {
      get closed() {
        checks += 1
        return checks > 1
      },
      document: null,
      close: () => {},
    }
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    try {
      const { user } = render()
      await firstRender()
      await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
      await user.click(screen.getByTestId('generate'))
      await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

      await user.click(screen.getByRole('button', { name: 'Download 3MF' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/download window was closed/)
    } finally {
      open.mockRestore()
      Object.defineProperty(window, 'top', { value: top, configurable: true })
    }
  })

  it('sends a generated output to the library and links to it', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post('/api/v1/outputs/:id/send', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({
          library_file_id: 41,
          filename: 'name-keychain-reagan.3mf',
          bambuddy_url: 'https://bambuddy.test/library',
          edit_url: 'https://scad.test/edit/x',
        })
      }),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

    await user.click(screen.getByRole('button', { name: 'Send to Bambuddy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send to Bambuddy' })
    // #312: the send bar only uploads. Queueing is the Print dialog's job.
    expect(within(dialog).queryByRole('radio')).not.toBeInTheDocument()
    expect(within(dialog).queryByLabelText('Copies')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('Options')).not.toBeInTheDocument()
    expect(within(dialog).getByText(/use Print/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(within(dialog).getByText(/Added to the library/)).toBeInTheDocument())
    expect(bodies).toEqual([{ mode: 'library' }])
    expect(within(dialog).getByRole('button', { name: 'Open in library' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Open in queue' })).not.toBeInTheDocument()
    expect(within(dialog).getByText(/Bambuddy has the link back/)).toBeInTheDocument()
  })

  it('shows the refusal the server sent, and stays open to retry', async () => {
    server.use(
      http.post('/api/v1/outputs/:id/send', () =>
        HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/plate-does-not-fit',
            title: 'Conflict',
            status: 409,
            detail: 'the model is 200 mm across and does not fit the A1 mini plate',
          },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

    await user.click(screen.getByRole('button', { name: 'Send to Bambuddy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send to Bambuddy' })
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('A1 mini'))
    expect(within(dialog).getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('says when no link back to the parameters was attached', async () => {
    server.use(
      http.post('/api/v1/outputs/:id/send', () =>
        HttpResponse.json({
          library_file_id: 41,
          filename: 'name-keychain-reagan.3mf',
          bambuddy_url: 'https://bambuddy.test/library',
          edit_url: null,
        }),
      ),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

    await user.click(screen.getByRole('button', { name: 'Send to Bambuddy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send to Bambuddy' })
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    // A public URL is configured, so no link back means Bambuddy refused the note —
    // not that the feature was never switched on.
    await waitFor(() =>
      expect(within(dialog).getByText(/would not take the link/)).toBeInTheDocument(),
    )
  })

  it('says nothing about the link when no public URL is configured', async () => {
    server.use(
      http.get('/api/v1/settings', () =>
        HttpResponse.json({ ...settingsFixture, public_url: null }),
      ),
      http.post('/api/v1/outputs/:id/send', () =>
        HttpResponse.json({
          library_file_id: 41,
          filename: 'name-keychain-reagan.3mf',
          bambuddy_url: 'https://bambuddy.test/library',
          edit_url: null,
        }),
      ),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

    await user.click(screen.getByRole('button', { name: 'Send to Bambuddy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Send to Bambuddy' })
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(within(dialog).getByText(/Added to the library/)).toBeInTheDocument())
    expect(within(dialog).queryByText(/link back to these parameters/)).not.toBeInTheDocument()
  })

  it('reopens an earlier output with its parameters', async () => {
    render(`/m/name-keychain?from=${'c'.repeat(32)}`)
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Nova'),
    )
    expect(screen.getByText('reopened from Nova')).toBeInTheDocument()
  })

  it('acts on a reopened output once its render is on screen, without saving a duplicate (#2445)', async () => {
    const saves: string[] = []
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/outputs')) saves.push(request.url)
    })
    const { user } = render(`/m/name-keychain?from=${'c'.repeat(32)}`)
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Nova'),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeEnabled(), {
      timeout: 5000,
    })
    expect(screen.getByRole('button', { name: 'Send to Bambuddy' })).toBeEnabled()
    expect(saves).toEqual([])

    // Changed, the values on screen are no longer the output's.
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), '!')
    expect(screen.getByRole('button', { name: 'Download 3MF' })).toBeDisabled()
  })

  it('renders a pinned revision from its own schema, without restoring it', async () => {
    const seen = watchRequests()
    render(`/m/name-keychain?version=${versionIds.added}`)
    await firstRender()

    expect(screen.getByTestId('version-badge')).toHaveTextContent(
      `revision ${versionIds.added.slice(0, 7)}`,
    )
    expect(screen.getByRole('button', { name: 'Back to current' })).toBeInTheDocument()
    // The schema comes from the revision, never from the model's current source.
    expect(seen).toContain(`/api/v1/models/name-keychain/versions/${versionIds.added}/schema`)
    expect(seen).not.toContain('/api/v1/models/name-keychain/schema')
  })

  it('never renders a revision with the parameters of the one before it', async () => {
    const renders = watchRenders()
    const { user } = render(`/m/name-keychain?version=${versionIds.added}`)
    await firstRender()

    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Nova')
    await waitFor(() => expect(screen.getByTestId('bbox')).toHaveTextContent('46.7'), {
      timeout: 4000,
    })

    await user.click(screen.getByRole('button', { name: 'Back to current' }))
    // Re-query: the form unmounts while the current schema is fetched, so the
    // node captured above detaches and keeps its old value for ever.
    await waitFor(
      () => expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Reagan'),
      { timeout: 4000 },
    )
    await firstRender()

    // The revision's parameters must never be paired with another revision's id:
    // `version` changes the instant the URL does, the schema and the values a
    // fetch and a debounce later. An intermediate request holding both renders
    // the wrong thing, and 422s outright when the two schemas differ.
    const bodies = await Promise.all(renders)
    expect(bodies.length).toBeGreaterThan(1)
    // 'Nova' was only ever typed into the pinned revision, so no request may
    // carry it once the page is back on the model's current source.
    for (const body of bodies) {
      if (body.inputs.params['name'] === 'Nova') expect(body.version).toBe(versionIds.added)
    }
    // Two debounced renders and a schema refetch do not fit the default budget.
  }, 20000)

  it('renders a retyped number once, never the empty field as 0 (#1323)', async () => {
    const renders = watchRenders()
    const { user } = render()
    await firstRender()
    const before = renders.length

    await user.click(screen.getByRole('tab', { name: 'Plate' }))
    const padding = screen.getByRole('spinbutton', { name: 'Margin around the text' })
    await user.clear(padding)
    // Longer than the debounce: an empty field that committed 0 would render it now.
    await new Promise((resolve) => setTimeout(resolve, RENDER_DEBOUNCE_MS * 2))
    await user.type(padding, '-12')
    await waitFor(() => expect(renders.length).toBeGreaterThan(before), { timeout: 4000 })
    await new Promise((resolve) => setTimeout(resolve, RENDER_DEBOUNCE_MS * 2))

    const sent = (await Promise.all(renders.slice(before))).map((body) => body.inputs.params['padding'])
    expect(sent).toEqual([-12])
  }, 20000)

  it('flags a font family that is not installed on its field, and renders again once it is installed there (#1286)', async () => {
    const renders = watchRenders()
    const { user } = render()
    await firstRender()

    await user.click(screen.getByRole('tab', { name: 'Text' }))
    const typeface = screen.getByRole('combobox', { name: 'Typeface' })
    // All at once: typed a key at a time, every prefix would be a family too.
    fireEvent.change(typeface, { target: { value: 'Roboto:style=Bold' } })

    await waitFor(() => expect(typeface).toHaveAttribute('aria-invalid', 'true'), { timeout: 4000 })
    expect(typeface).toHaveAccessibleDescription(/Roboto is not installed/)
    const before = renders.length

    await user.click(screen.getByRole('button', { name: 'Install Roboto' }))

    await waitFor(() => expect(typeface).not.toHaveAttribute('aria-invalid'), { timeout: 4000 })
    // The field clears as the render starts; its request can land a moment after.
    await waitFor(() => expect(renders.length).toBeGreaterThan(before), { timeout: 4000 })
    expect(screen.queryByRole('button', { name: 'Install Roboto' })).not.toBeInTheDocument()
  }, 20000)

  it('flags an out-of-range number on its field and neither renders nor generates it (#921)', async () => {
    const renders = watchRenders()
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    const before = renders.length

    const size = screen.getByRole('spinbutton', { name: 'Text size value' })
    await user.clear(size)
    await user.type(size, '500{Enter}')

    expect(size).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('Text size must be between 6 and 28.')
    expect(screen.getByTestId('generate')).toBeDisabled()
    // Longer than the debounce: a render of 500 would have been asked for by now.
    await new Promise((resolve) => setTimeout(resolve, RENDER_DEBOUNCE_MS * 2))
    expect(renders.length).toBe(before)
    expect(screen.getByTestId('generate')).toBeDisabled()

    await user.clear(size)
    await user.type(size, '20')
    expect(screen.queryByText(/must be between/)).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled(), { timeout: 4000 })
    const sent = (await Promise.all(renders.slice(before))).map((body) => body.inputs.params['text_size'])
    expect(sent).not.toContain(500)
    expect(sent.at(-1)).toBe(20)
  }, 20000)

  // #2444 — the field that stops the render may be on another tab: the panel, the
  // preview, Generate and the tab itself all say why.
  it('says why nothing renders, wherever the out-of-range field is (#2444)', async () => {
    const { user } = render()
    await firstRender()
    const size = screen.getByRole('spinbutton', { name: 'Text size value' })
    const groups = screen.getByRole('tablist', { name: 'Parameter groups' })
    const home = within(groups).getByRole('tab', { selected: true })
    await user.clear(size)
    await user.type(size, '500{Enter}')

    const blocked = await screen.findByTestId('render-blocked')
    expect(blocked).toHaveTextContent('Not rendering: Text size must be between 6 and 28.')
    // The preview is told why (its wording: Preview.test.tsx), and keeps the last render.
    expect(screen.getByTestId('preview-blocked')).toHaveAttribute('data-reason', 'Text size must be between 6 and 28.')
    expect(screen.getByTestId('bbox')).toBeInTheDocument()
    expect(screen.getByTestId('generate')).toBeDisabled()
    expect(screen.getByTestId('generate-blocked')).toHaveTextContent('Fix Text size first')
    expect(screen.getByTestId('generate')).toHaveAccessibleDescription('Fix Text size first')
    expect(within(home).getByTestId('tab-flagged')).toBeInTheDocument()
    expect(home).toHaveAccessibleName(/a value to fix/)

    // From another tab, the notice is still there and leads back to the field.
    await user.click(within(groups).getByRole('tab', { name: 'Colours' }))
    expect(screen.queryByRole('spinbutton', { name: 'Text size value' })).not.toBeInTheDocument()
    expect(within(groups).getByRole('tab', { name: 'Colours' })).not.toHaveAccessibleName(/a value to fix/)
    await user.click(within(screen.getByTestId('render-blocked')).getByRole('button', { name: 'Show the field' }))
    expect(home).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('spinbutton', { name: 'Text size value' })).toHaveValue(500)

    const again = screen.getByRole('spinbutton', { name: 'Text size value' })
    await user.clear(again)
    await user.type(again, '20{Enter}')
    await waitFor(() => expect(screen.queryByTestId('render-blocked')).not.toBeInTheDocument())
    expect(screen.queryByTestId('preview-blocked')).not.toBeInTheDocument()
    expect(screen.queryByTestId('generate-blocked')).not.toBeInTheDocument()
    expect(screen.queryByTestId('tab-flagged')).not.toBeInTheDocument()
  }, 20000)

  // #1025 — the panel folds away for the preview, and the fold is remembered.
  it('folds the parameters away and remembers it (#1025)', async () => {
    const { user, unmount } = render()
    await firstRender()
    const size = screen.getByRole('spinbutton', { name: 'Text size value' })
    await user.clear(size)
    await user.type(size, '20{Enter}')

    await user.click(screen.getByRole('button', { name: 'Hide parameters' }))
    expect(screen.queryByRole('tablist', { name: 'Parameter groups' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Show parameters \(1 changed/ })).toBeInTheDocument()
    expect(window.localStorage.getItem(PARAMS_HIDDEN_KEY)).toBe('1')
    unmount()

    render()
    await firstRender()
    expect(await screen.findByRole('button', { name: /^Show parameters/ })).toBeInTheDocument()
    expect(screen.queryByRole('tablist', { name: 'Parameter groups' })).not.toBeInTheDocument()
    unmount()
    window.localStorage.removeItem(PARAMS_HIDDEN_KEY)
  }, 20000)

  // #1025 — a field the page leads to is shown, so the panel unfolds first.
  it('unfolds the parameters for "Show the field" (#1025)', async () => {
    window.localStorage.setItem(PARAMS_HIDDEN_KEY, '1')
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('button', { name: /^Show parameters/ }))
    const size = screen.getByRole('spinbutton', { name: 'Text size value' })
    await user.clear(size)
    await user.type(size, '500{Enter}')
    await screen.findByTestId('render-blocked')
    await user.click(screen.getByRole('button', { name: 'Hide parameters' }))

    await user.click(within(screen.getByTestId('render-blocked')).getByRole('button', { name: 'Show the field' }))
    expect(screen.getByRole('spinbutton', { name: 'Text size value' })).toHaveValue(500)
    expect(screen.getByRole('button', { name: 'Hide parameters' })).toBeInTheDocument()
    // #11076: the unfold is for this visit; the stored fold is the person's.
    expect(window.localStorage.getItem(PARAMS_HIDDEN_KEY)).toBe('1')
    window.localStorage.removeItem(PARAMS_HIDDEN_KEY)
  }, 20000)

  // #2464 — a submit that failed (a 503 during a deploy) leaves the previous job on show;
  // Generate must not save it for the new values, and the render is tried again on its own.
  it('keeps Generate off while the job on show is not of the current values, and retries the render (#2464)', async () => {
    let down = false
    server.use(
      http.post('/api/v1/models/:slug/render', () =>
        down ? new HttpResponse('upstream connect error', { status: 503 }) : undefined,
      ),
    )
    const renders = watchRenders()
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())

    down = true
    const before = renders.length
    const size = screen.getByRole('spinbutton', { name: 'Text size value' })
    await user.clear(size)
    await user.type(size, '20{Enter}')
    expect(await screen.findByText(/The server is not answering right now \(HTTP 503\)/, {}, { timeout: 4000 })).toBeInTheDocument()
    // The previous render is on screen, but it is not of 20: nothing to generate.
    expect(screen.getByTestId('bbox')).toBeInTheDocument()
    expect(screen.getByTestId('generate')).toBeDisabled()

    // Back up: the page sends it again by itself, and Generate comes back for 20.
    down = false
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled(), { timeout: 15_000 })
    const sent = (await Promise.all(renders.slice(before))).map((body) => body.inputs.params['text_size'])
    expect(sent.length).toBeGreaterThanOrEqual(2)
    expect(sent.at(-1)).toBe(20)
    expect(screen.queryByText(/not answering right now/)).not.toBeInTheDocument()
  }, 30000)

  it('flags a colour that is no colour on its field and neither renders nor generates it (#2357)', async () => {
    const renders = watchRenders()
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    const before = renders.length

    await user.click(screen.getByRole('tab', { name: 'Colours' }))
    const hex = screen.getByRole('textbox', { name: 'Text' })
    await user.tripleClick(hex)
    await user.keyboard('#RREEDD')
    await user.tab()

    expect(hex).toHaveValue('#RREEDD')
    expect(hex).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByTestId('generate')).toBeDisabled()
    await new Promise((resolve) => setTimeout(resolve, RENDER_DEBOUNCE_MS * 2))
    expect(renders.length).toBe(before)

    await user.tripleClick(hex)
    await user.keyboard('red')
    await user.tab()
    expect(hex).toHaveValue('#FF0000')
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled(), { timeout: 4000 })
    const sent = (await Promise.all(renders.slice(before))).map((body) => body.inputs.params['text_color'])
    expect(sent).not.toContain('#RREEDD')
    expect(sent.at(-1)).toBe('#FF0000')
  }, 20000)

  it('links to the versions panel', async () => {
    render()
    await firstRender()
    expect(screen.getByRole('link', { name: 'Versions' })).toHaveAttribute(
      'href',
      '/m/name-keychain/versions',
    )
  })

  it('re-reads the schema and re-renders once the model libraries change (#93)', async () => {
    const seen = watchRequests()
    const renders = watchRenders()
    const { user } = render()
    await firstRender()
    const schemaReads = () => seen.filter((path) => path.endsWith('/schema')).length
    const before = { schema: schemaReads(), renders: renders.length }

    await user.click(screen.getByRole('button', { name: 'Libraries' }))
    const bosl2 = await screen.findByRole('listitem', { name: 'BOSL2' })
    await user.click(within(bosl2).getByRole('button', { name: 'Add' }))
    await screen.findByRole('list', { name: 'Pinned libraries' })
    // Not under the open dialog: re-reading the schema re-mounts the page.
    expect(schemaReads()).toBe(before.schema)
    await user.click(screen.getByRole('button', { name: 'Done' }))

    await waitFor(() => expect(schemaReads()).toBe(before.schema + 1))
    await waitFor(() => expect(renders.length).toBe(before.renders + 1), { timeout: 4000 })
    await firstRender()
  })

  it("links the assistant sessions that changed the model, and the reopened output's (#931)", async () => {
    const id = 'e'.repeat(32)
    const at = '2026-10-03T12:00:00.000Z'
    const row = { action: 'created' as const, before: null, after: null, tool: 'save_output', at }
    setSessionResources('sess-model', [{ ...row, type: 'preset', id: 'p1', model: 'name-keychain' }], { title: 'Bigger name' })
    setSessionResources('sess-output', [{ ...row, type: 'output', id, model: 'name-keychain' }], { title: 'Saved it' })
    server.use(
      http.get('/api/v1/outputs/:id/edit', () =>
        HttpResponse.json({ output_id: id, slug: 'name-keychain', name: null, params: {}, model_version: 'v1', source: 'record' }),
      ),
    )
    const openSession = vi.fn()
    const { user } = renderPage(
      <AssistantOpenerContext.Provider value={{ openSession }}>
        <CustomizePage />
      </AssistantOpenerContext.Provider>,
      { route: `/m/name-keychain?from=${id}`, path: '/m/:slug' },
    )
    // Waited for by text, then found by role once: a role query re-run on every change
    // while the page loads costs ~0.2-0.45 s each in jsdom (a computed style per
    // element), which kept the menu from appearing within the 1 s wait (#1485).
    await screen.findByText('Changed by assistant (2)')
    await screen.findByText('Output changed by assistant (1)')
    expect(screen.getByRole('button', { name: 'Changed by assistant (2)' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Output changed by assistant (1)' }))
    await user.click(await screen.findByRole('option', { name: /Saved it/ }))
    expect(openSession).toHaveBeenCalledWith('sess-output')
  })

  it('uses the target EditPage already resolved rather than fetching it again', async () => {
    const id = 'c'.repeat(32)
    let calls = 0
    server.use(
      http.get('/api/v1/outputs/:outputId/edit', () => {
        calls += 1
        return HttpResponse.json({ title: 'Should not be called', status: 500 }, { status: 500 })
      }),
    )
    render(`/m/name-keychain?from=${id}`, {
      editTarget: {
        output_id: id,
        slug: 'name-keychain',
        name: 'Handed over',
        params: { name: 'Handed over' },
        model_version: null,
        source: 'record',
      },
    })
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Handed over'),
    )
    expect(calls).toBe(0)
  })

  it('still resolves the target when opened without it — a pasted link or a reload', async () => {
    const id = 'c'.repeat(32)
    render(`/m/name-keychain?from=${id}`)
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Nova'),
    )
  })

  it('sends a hand-typed link on to the model the output belongs to', async () => {
    // EditPage always builds the URL from the resolved slug, so only a typed or
    // bookmarked one can name the wrong model — and applying another model's
    // values to this schema silently is worse than moving to the right one.
    const id = 'c'.repeat(32)
    renderPage(
      <Routes>
        <Route
          path="/m/:slug"
          element={
            <>
              <Where />
              <CustomizePage />
            </>
          }
        />
      </Routes>,
      { route: `/m/some-other-model?from=${id}` },
    )
    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent(`/m/name-keychain?from=${id}`),
    )
  })

  it('never paints the schema defaults before a handed-over output\'s values', async () => {
    // The panel mounts with whatever `values` holds at that commit, so the value the
    // input carries when it first enters the DOM is the one the user would see.
    const id = 'c'.repeat(32)
    const first: string[] = []
    const observer = new MutationObserver(() => {
      const input = document.querySelector<HTMLInputElement>('input[type="text"]')
      if (input && first.length === 0) first.push(input.value)
    })
    observer.observe(document.body, { childList: true, subtree: true })

    render(`/m/name-keychain?from=${id}`, {
      editTarget: {
        output_id: id,
        slug: 'name-keychain',
        name: 'Handed over',
        params: { name: 'Handed over' },
        model_version: null,
        source: 'record',
      },
    })
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Handed over'),
    )
    observer.disconnect()
    expect(first).toEqual(['Handed over'])
  })

  it('does not open a blank customizer when the link is dead', async () => {
    // A pasted /m/{slug}?from={id} whose output and 3MF are both gone has to say so,
    // the way /edit/{id} does, rather than quietly showing a fresh model.
    const id = '0'.repeat(32)
    server.use(
      http.get('/api/v1/outputs/:outputId/edit', () =>
        HttpResponse.json({ title: 'Not found', status: 404 }, { status: 404 }),
      ),
    )
    renderPage(
      <Routes>
        <Route path="/m/:slug" element={<CustomizePage />} />
        <Route path="/edit/:outputId" element={<div data-testid="gone" />} />
      </Routes>,
      { route: `/m/name-keychain?from=${id}` },
    )
    expect(await screen.findByTestId('gone')).toBeInTheDocument()
  })

  it('hands an arranged output to /edit rather than opening it', async () => {
    // spec 2026-09-27 §7: an arranged output has no one set of inputs to reopen, and
    // /edit/{id} owns the page that says so.
    const id = 'f'.repeat(32)
    server.use(
      http.get('/api/v1/outputs/:outputId/edit', () =>
        HttpResponse.json({
          output_id: id,
          slug: 'name-keychain',
          name: 'Batch',
          params: {},
          inputs: {},
          model_version: null,
          source: 'record',
          arranged_from: ['a'.repeat(32)],
        }),
      ),
    )
    renderPage(
      <Routes>
        <Route path="/m/:slug" element={<CustomizePage />} />
        <Route path="/edit/:outputId" element={<div data-testid="arranged" />} />
      </Routes>,
      { route: `/m/name-keychain?from=${id}` },
    )
    expect(await screen.findByTestId('arranged')).toBeInTheDocument()
  })

  it('renders nothing for a page it is only passing through', async () => {
    // The hooks run before the redirects below them, so without a guard the wrong
    // model gets a real OpenSCAD job — one render-concurrency slot for nothing.
    const id = 'c'.repeat(32)
    const rendered: string[] = []
    server.use(
      // Slower than the debounce on purpose: that is the window in which the page
      // holds a slug it is about to leave, and the only one where this can go wrong.
      http.get('/api/v1/outputs/:outputId/edit', async () => {
        await delay(RENDER_DEBOUNCE_MS * 2)
        return HttpResponse.json({
          output_id: id,
          slug: 'name-keychain',
          name: 'Nova',
          params: { name: 'Nova' },
          model_version: null,
          source: 'record',
        })
      }),
      http.post('/api/v1/models/:slug/render', ({ params }) => {
        rendered.push(String(params.slug))
        return HttpResponse.json({ job_id: `job-${String(params.slug)}` }, { status: 202 })
      }),
    )
    renderPage(
      <Routes>
        <Route path="/m/:slug" element={<CustomizePage />} />
      </Routes>,
      { route: `/m/some-other-model?from=${id}` },
    )
    await new Promise((resolve) => setTimeout(resolve, RENDER_DEBOUNCE_MS * 4))
    // The model the link actually belongs to may render; the one in the URL may not.
    expect(rendered).not.toContain('some-other-model')
  })

  it('draws the default plate while no printer has been chosen (#81)', async () => {
    render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('plate')).toHaveTextContent('Default plate 256 × 256'))
    expect(screen.queryByTestId('plate-fit')).not.toBeInTheDocument()
  })

  it('follows the printer chosen in the print picker, and warns when the model does not fit (#81)', async () => {
    // A second printer, an A1 mini: choosing it in the print dialog switches plates.
    server.use(
      http.get('/api/v1/print/outputs/:id/choices', ({ request }) => {
        const asked = new URL(request.url).searchParams.get('printer_id')
        return HttpResponse.json({
          ...choicesView,
          printer_id: asked === null ? 1 : Number(asked),
          printers: [
            targets.printers![0]!,
            { id: 2, name: 'Mini', model: 'A1M', is_active: true, nozzle_count: 1 },
          ],
        } satisfies ChoicesView)
      }),
    )
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))

    // The dialog opens on the H2C.
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog', { name: 'Print' })
    await waitFor(() => expect(screen.getByTestId('plate')).toHaveTextContent('H2C 330 × 320'))
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    // 312.1 mm wide: on the 330 mm bed, but past the 300 mm both H2C nozzles reach.
    await user.click(screen.getByRole('tab', { name: 'Plate' }))
    const padding = screen.getByRole('spinbutton', { name: 'Margin around the text' })
    await user.clear(padding)
    await user.type(padding, '130')
    await waitFor(
      () =>
        expect(screen.getByTestId('plate-fit')).toHaveTextContent(
          'X is 12.1 mm over the H2C (312.1 of 300.0 mm)',
        ),
      { timeout: 4000 },
    )
    expect(screen.getByTestId('plate-fit')).not.toHaveTextContent(/Y is/)
    expect(screen.getByTestId('print')).toHaveTextContent('Too big on X')

    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('print')).toBeEnabled())
    await user.click(screen.getByTestId('print'))
    const again = await screen.findByRole('dialog', { name: 'Print' })
    await selectOption(user, await within(again).findByLabelText('Printer'), /^Mini/)

    await waitFor(() => expect(screen.getByTestId('plate')).toHaveTextContent('A1 mini 180 × 180'))
    expect(screen.getByTestId('plate-fit')).toHaveTextContent(/X is 132\.1 mm over the A1 mini/)
    expect(screen.getByTestId('plate-fit')).toHaveTextContent(/Y is 105\.2 mm over the A1 mini/)
    expect(screen.getByTestId('print')).toHaveTextContent('Too big on X, Y')
    // Two generates, two picker opens and a debounced re-render.
  }, 20000)

  it('bounds a `// plate` parameter by the plate in view, and the chosen printer widens it (#81)', async () => {
    server.use(
      http.get('/api/v1/models/:slug/schema', () =>
        HttpResponse.json({
          ...keychainSchema,
          parameters: (keychainSchema.parameters ?? []).map((p) =>
            p.name === 'padding' ? { ...p, plate_max: 'x' } : p,
          ),
        }),
      ),
    )
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('tab', { name: 'Plate' }))
    const padding = screen.getByRole('spinbutton', { name: 'Margin around the text' })
    // The default plate: 256 mm.
    await waitFor(() => expect(padding).toHaveAttribute('max', '256'))
    await user.clear(padding)
    await user.type(padding, '280')
    await waitFor(() => expect(screen.getByText('Margin around the text must be at most 256.')).toBeInTheDocument())
    expect(screen.getByTestId('generate')).toBeDisabled()

    await user.clear(padding)
    await user.type(padding, '6')
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByTestId('action-status')).toHaveTextContent(/^Generated /))
    // The print dialog opens on the H2C: 300 mm where both nozzles reach.
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog', { name: 'Print' })
    await waitFor(() => expect(screen.getByTestId('plate')).toHaveTextContent('H2C 330 × 320'))
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    const widened = screen.getByRole('spinbutton', { name: 'Margin around the text' })
    expect(widened).toHaveAttribute('max', '300')
    await user.clear(widened)
    await user.type(widened, '280')
    expect(screen.queryByText(/Margin around the text must be at most/)).not.toBeInTheDocument()
  }, 20000)

  it('warns of what the send would refuse even when every axis fits (#81)', async () => {
    // The server runs the send's own placement; a box inside the reachable area can
    // still leave no room for a multi-colour print's prime tower.
    const asked: URLSearchParams[] = []
    server.use(
      http.get('/api/v1/plate/fit', ({ request }) => {
        asked.push(new URL(request.url).searchParams)
        return HttpResponse.json({
          plate: {
            model: null,
            name: 'Default plate',
            size: [256, 256],
            height: 250,
            usable: { min_x: 0, min_y: 0, max_x: 256, max_y: 256 },
          },
          overshoots: [],
          problem:
            'the model is 64.1 x 37.2 mm, which leaves no room for the 24 x 24 mm prime tower',
        })
      }),
    )
    render()
    await firstRender()
    await waitFor(() =>
      expect(screen.getByTestId('plate-fit')).toHaveTextContent(/no room for the 24 x 24 mm prime tower/),
    )
    expect(screen.getByTestId('print')).toHaveTextContent('Does not fit')
    // Two colours, so the check is asked with the tower the send would add.
    expect(asked.at(-1)?.get('colours')).toBe('2')
    expect(asked.at(-1)?.get('x')).toBe('64.1')
  })

  it('checks a multi-plate render plate by plate, and names the plate that does not fit (#289)', async () => {
    const box = (x: number, y: number, z: number): BoundingBox => ({
      min: [0, 0, 0],
      max: [x, y, z],
      size: [x, y, z],
    })
    setMockPlates('name-keychain', [
      { index: 1, bbox_mm: box(244, 244, 8.5), colors: ['#111111', '#222222'] },
      { index: 2, bbox_mm: box(310, 248, 5.6), colors: ['#FFFFFF'] },
    ])
    const asked: URLSearchParams[] = []
    server.use(
      http.get('/api/v1/plate/fit', ({ request }) => {
        const search = new URL(request.url).searchParams
        asked.push(search)
        const x = Number(search.get('x'))
        return HttpResponse.json({
          plate: {
            model: null,
            name: 'Default plate',
            size: [256, 256],
            height: 250,
            usable: { min_x: 0, min_y: 0, max_x: 256, max_y: 256 },
          },
          overshoots: x > 256 ? [{ axis: 'X', size: x, limit: 256 }] : [],
          problem: null,
        })
      }),
    )
    render()
    await firstRender()
    await waitFor(() =>
      expect(screen.getByTestId('plate-fit')).toHaveTextContent(
        'Does not fit: plate 2: X is 54.0 mm over the default plate (310.0 of 256.0 mm).',
      ),
    )
    // Each plate with its own box and colours; never the preview's box of both.
    const checked = asked.map((search) => [search.get('x'), search.get('colours')])
    expect(checked).toContainEqual(['244', '2'])
    expect(checked).toContainEqual(['310', '1'])
    expect(checked.map(([x]) => x)).not.toContain('64.1')
    expect(screen.getByTestId('print')).toHaveTextContent('Too big on X')
    // The Print button's tooltip names the plate too, not only the banner.
    fireEvent.focus(screen.getByTestId('print'))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'plate 2: X is 54.0 mm over the default plate (310.0 of 256.0 mm)',
    )
  })

  it('counts changes against the model defaults', async () => {
    const { user } = render()
    await firstRender()
    expect(screen.getByText('Defaults')).toBeInTheDocument()

    await user.clear(screen.getByRole('textbox', { name: 'Name on the tag' }))
    expect(screen.getByText('1 changed from defaults')).toBeInTheDocument()
  })

  it('offers the write actions on a model of the user\'s own', async () => {
    render()
    expect(await screen.findByRole('link', { name: 'Edit source' })).toHaveAttribute(
      'href',
      '/m/name-keychain/source',
    )
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.queryByTestId('builtin-badge')).not.toBeInTheDocument()
  })

  it('says so when the model record fails to load, and a retry brings the write actions back', async () => {
    let fail = true
    server.use(
      http.get('/api/v1/models/:slug', () =>
        fail
          ? HttpResponse.json({ title: 'Data directory is unreadable', status: 500 }, { status: 500 })
          : undefined,
      ),
    )
    const { user } = render()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not load this model')
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Edit source' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit details' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('builtin-badge')).not.toBeInTheDocument()

    fail = false
    await user.click(within(alert).getByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('button', { name: 'Delete' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Edit source' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit details' })).toBeInTheDocument()
    expect(screen.queryByText(/Could not load this model/)).not.toBeInTheDocument()
  })

  it('offers no write action on a built-in template, and says why (#184)', async () => {
    render(`/m/${encodeURIComponent(BUILTIN_SLUG)}`)
    expect(await screen.findByTestId('builtin-badge')).toHaveTextContent(
      'Built-in template — read-only',
    )
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Edit source' })).not.toBeInTheDocument()
    // #179: its details are the image's too.
    expect(screen.queryByRole('button', { name: 'Edit details' })).not.toBeInTheDocument()
  })

  it('still customizes a built-in template, and links its read-only pages encoded (#184)', async () => {
    render(`/m/${encodeURIComponent(BUILTIN_SLUG)}`)
    await firstRender()
    expect(screen.getByRole('heading', { name: 'Keychain Template' })).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'View source' })).toHaveAttribute(
      'href',
      '/m/builtin%3Akeychain-template/source',
    )
    expect(screen.getByRole('link', { name: 'Versions' })).toHaveAttribute(
      'href',
      '/m/builtin%3Akeychain-template/versions',
    )
    expect(screen.getByRole('link', { name: /^History/ })).toHaveAttribute(
      'href',
      '/m/builtin%3Akeychain-template/history',
    )
  })

  it('duplicates a built-in from its header and opens the copy, linked to it (#159)', async () => {
    const { user } = render(`/m/${encodeURIComponent(BUILTIN_SLUG)}`)

    await user.click(await screen.findByRole('button', { name: 'Duplicate' }))
    const dialog = screen.getByRole('dialog', { name: 'Duplicate Keychain Template' })
    await user.click(within(dialog).getByRole('button', { name: 'Duplicate' }))

    expect(
      await screen.findByRole('heading', { name: 'Keychain Template copy' }),
    ).toBeInTheDocument()
    expect(await screen.findByTestId('duplicated-from')).toHaveTextContent(
      `Duplicated from ${BUILTIN_SLUG}`,
    )
    expect(screen.getByRole('link', { name: BUILTIN_SLUG })).toHaveAttribute(
      'href',
      '/m/builtin%3Akeychain-template',
    )
    // The copy is the user's: its write actions are back.
    expect(await screen.findByRole('link', { name: 'Edit source' })).toBeInTheDocument()
    expect(screen.queryByTestId('builtin-badge')).not.toBeInTheDocument()
    // #179: Edit details among them, opening on the copy's own details.
    await user.click(screen.getByRole('button', { name: 'Edit details' }))
    const details = screen.getByRole('dialog', { name: 'Edit details' })
    expect(await within(details).findByLabelText('Name')).toHaveValue('Keychain Template copy')
  })

  it('offers Duplicate on a model of the user\'s own too (#159)', async () => {
    render()
    expect(await screen.findByRole('button', { name: 'Duplicate' })).toBeInTheDocument()
    expect(screen.queryByTestId('duplicated-from')).not.toBeInTheDocument()
  })

  it('takes an upstream update from its header badge, re-reading the schema (#160)', async () => {
    await duplicateWithUpdate()
    const seen = watchRequests()
    const { user } = render(`/m/${COPY}`)

    await user.click(await screen.findByRole('button', { name: 'Update available' }))
    const dialog = screen.getByRole('dialog', { name: 'Update available' })
    await within(dialog).findByTestId('merge-result')
    const schemaReads = seen.filter((path) => path.endsWith(`/${COPY}/schema`)).length
    await user.click(within(dialog).getByRole('button', { name: 'Take update' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Update available' })).not.toBeInTheDocument(),
    )
    expect(await api.getSource(COPY)).toBe(theirs)
    // The merge changed the source, so the schema is read again.
    await waitFor(() =>
      expect(seen.filter((path) => path.endsWith(`/${COPY}/schema`)).length).toBe(schemaReads + 1),
    )
  })

  it('dismisses an update without re-reading the unchanged schema (#160)', async () => {
    await duplicateWithUpdate()
    const seen = watchRequests()
    const { user } = render(`/m/${COPY}`)

    await user.click(await screen.findByRole('button', { name: 'Update available' }))
    const dialog = screen.getByRole('dialog', { name: 'Update available' })
    await within(dialog).findByTestId('merge-result')
    const schemaReads = seen.filter((path) => path.endsWith(`/${COPY}/schema`)).length
    await user.click(within(dialog).getByRole('button', { name: 'Not now' }))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Update available' })).not.toBeInTheDocument(),
    )
    expect((await api.getModel(COPY)).upstream_state).toBe('dismissed')
    expect(seen.filter((path) => path.endsWith(`/${COPY}/schema`))).toHaveLength(schemaReads)
  })

  it('shows no update badge on a model that is not a duplicate (#160)', async () => {
    render()
    await screen.findByRole('button', { name: 'Duplicate' })
    expect(screen.queryByTestId('update-badge')).not.toBeInTheDocument()
    expect(screen.queryByTestId('upstream-gone')).not.toBeInTheDocument()
  })
})

describe('CustomizePage, live (#269)', () => {
  /** The source changed elsewhere: the name's default is now 'Agent'. */
  function changeSourceElsewhere() {
    server.use(
      http.get('/api/v1/models/name-keychain/schema', () =>
        HttpResponse.json({
          ...keychainSchema,
          parameters: (keychainSchema.parameters ?? []).map((p) =>
            p.name === 'name' ? { ...p, initial: 'Agent' } : p,
          ),
        }),
      ),
    )
    emitRealtime('source.changed', ['model:name-keychain'], { slug: 'name-keychain' })
  }

  it('follows a source change made elsewhere when nothing has been edited', async () => {
    render()
    await firstRender()
    changeSourceElsewhere()
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Agent'),
    )
  })

  it('keeps edited values and asks before reloading the parameters', async () => {
    const { user } = render()
    await firstRender()
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Mine')

    changeSourceElsewhere()
    expect(await screen.findByText(/source changed elsewhere/)).toBeInTheDocument()
    expect(name).toHaveValue('Mine')

    await user.click(screen.getByRole('button', { name: 'Reload parameters' }))
    await waitFor(() => expect(name).toHaveValue('Agent'))
    expect(screen.queryByText(/source changed elsewhere/)).not.toBeInTheDocument()
  })

  it('does not carry the banner to the copy Duplicate opens', async () => {
    const { user } = render()
    await firstRender()
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Mine')
    changeSourceElsewhere()
    await screen.findByText(/source changed elsewhere/)

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))
    const dialog = screen.getByRole('dialog', { name: /^Duplicate / })
    await user.click(within(dialog).getByRole('button', { name: 'Duplicate' }))
    await screen.findByTestId('duplicated-from')
    expect(screen.queryByText(/source changed elsewhere/)).not.toBeInTheDocument()
  })

  it('shows details edited elsewhere without a reload', async () => {
    render()
    await screen.findByRole('heading', { name: 'Name Keychain' })
    await api.updateModel('name-keychain', { name: 'Renamed Elsewhere' })
    emitRealtime('model.updated', ['model:name-keychain', 'models'], { slug: 'name-keychain' })
    expect(await screen.findByRole('heading', { name: 'Renamed Elsewhere' })).toBeInTheDocument()
  })
})

// jsdom has no Fullscreen API, so these run the fallback: the workspace covers the
// window. The API itself is exercised by the Playwright run.
describe('full screen', () => {
  it('shows the view alone, with the parameters in a flyout', async () => {
    const { user } = render()
    await firstRender()
    const generate = screen.getByTestId('generate')

    await user.click(screen.getByRole('button', { name: 'Full screen' }))
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument()
    // The parameters wait in the closed flyout, and the actions outside full screen.
    expect(screen.queryByRole('textbox', { name: 'Name on the tag' })).not.toBeInTheDocument()
    expect(generate).not.toBeVisible()

    const parameters = screen.getByRole('button', { name: 'Parameters' })
    expect(parameters).toHaveAttribute('aria-expanded', 'false')
    await user.click(parameters)
    expect(parameters).toHaveAttribute('aria-expanded', 'true')
    const close = screen.getByRole('button', { name: 'Close parameters' })
    expect(close).toHaveFocus()

    // A change made in the flyout renders like any other.
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Nova')
    await waitFor(() => expect(screen.getByTestId('bbox')).toHaveTextContent('46.7'), {
      timeout: 4000,
    })

    await user.click(close)
    expect(screen.queryByRole('textbox', { name: 'Name on the tag' })).not.toBeInTheDocument()
    expect(parameters).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Exit full screen' }))
    expect(screen.queryByRole('button', { name: 'Parameters' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close parameters' })).not.toBeInTheDocument()
    // Back in its column with the change, never remounted.
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Nova')
    expect(generate).toBeVisible()
  })

  it('takes the page around the view out of reach while full screen', async () => {
    const { user } = render()
    await firstRender()
    const versions = screen.getByRole('link', { name: 'Versions' })

    await user.click(screen.getByRole('button', { name: 'Full screen' }))
    // Covered, so Tab must not reach it and navigate away unseen.
    expect(versions.closest('[inert]')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Exit full screen' }).closest('[inert]')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Exit full screen' }))
    expect(versions.closest('[inert]')).toBeNull()
  })

  it('opens each full screen on the view alone', async () => {
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('button', { name: 'Full screen' }))
    await user.click(screen.getByRole('button', { name: 'Parameters' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Full screen' }))
    expect(screen.getByRole('button', { name: 'Parameters' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(screen.queryByRole('textbox', { name: 'Name on the tag' })).not.toBeInTheDocument()
  })

  it('lets Escape close the font picker in the flyout without leaving the stand-in', async () => {
    const { user } = render()
    await firstRender()
    await user.click(screen.getByRole('button', { name: 'Full screen' }))
    await user.click(screen.getByRole('button', { name: 'Parameters' }))
    await user.click(screen.getByRole('button', { name: 'Browse' }))
    expect(screen.getByRole('dialog', { name: 'Choose a font' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument()

    // With nothing else to take it, the next one leaves full screen.
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument()
  })
})

describe('CustomizePage, project file (#317)', () => {
  /**
   * The last send went to `projectId`, and this model was last filed there (#1660), so
   * both pickers open on it.
   */
  function withLastProject(projectId: number | null) {
    server.use(
      http.get('/api/v1/print/projects', () =>
        HttpResponse.json({ projects: projectViews, last_project_id: projectId }),
      ),
    )
    if (projectId !== null) setMockRemembered({ modelProjects: { 'name-keychain': { project_id: projectId } } })
  }

  /** The bodies of every request to a path ending in `suffix`, by method. */
  /** Bodies of the `method` requests whose path ends with `path` (a string) or matches it. */
  function watchBodies(method: string, path: string | RegExp): Promise<unknown>[] {
    const bodies: Promise<unknown>[] = []
    server.events.on('request:start', ({ request }) => {
      const pathname = new URL(request.url).pathname
      const matches = typeof path === 'string' ? pathname.endsWith(path) : path.test(pathname)
      if (request.method === method && matches) {
        bodies.push(request.clone().json())
      }
    })
    return bodies
  }

  function pagePicker(): HTMLElement {
    return screen.getByTestId('customize-project-select')
  }

  /** How many reads of the model's remembered projects have started, and been answered. */
  function rememberedReads(): { started: number; answered: number } {
    const reads = { started: 0, answered: 0 }
    const matches = (request: Request) =>
      request.method === 'GET' && new URL(request.url).pathname === '/api/v1/print/models/name-keychain/projects'
    const start = ({ request }: { request: Request }) => {
      if (matches(request)) reads.started += 1
    }
    const answer = ({ request }: { request: Request }) => {
      if (matches(request)) reads.answered += 1
    }
    server.events.on('request:start', start)
    server.events.on('response:mocked', answer)
    onTestFinished(() => {
      server.events.removeListener('request:start', start)
      server.events.removeListener('response:mocked', answer)
    })
    return reads
  }

  async function generate(user: ReturnType<typeof render>['user']) {
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(screen.getByText(/^Saved [0-9a-f]/)).toBeInTheDocument())
  }

  it('opens the picker on the last project', async () => {
    withLastProject(1)
    render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
  })

  it('files the generated output in the chosen project and links to it', async () => {
    withLastProject(1)
    const filed = watchBodies('POST', '/project-file')
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)

    const status = await screen.findByTestId('project-filed')
    expect(status).toHaveTextContent('Saved to Reagan Keychain')
    expect(within(status).getByRole('button', { name: 'Open in Bambuddy' })).toBeInTheDocument()
    expect(within(status).queryByRole('link')).not.toBeInTheDocument()
    expect(filed).toHaveLength(1)
    expect(await filed[0]).toEqual({ project_id: 1 })
  })

  it('links a file in ScadBuddy’s own library to the Library, not Bambuddy', async () => {
    // #4507 — a native folder's answer has no Bambuddy page.
    withLastProject(1)
    server.use(
      http.get('/api/v1/print/projects', () =>
        HttpResponse.json({
          projects: projectViews,
          folders: [
            { id: 3, name: 'Supplies', path: 'Supplies', parent_id: null },
            { id: 4, name: 'Storage', path: 'Supplies › Storage', parent_id: 3 },
          ],
          last_project_id: 1,
        }),
      ),
      http.post('/api/v1/outputs/:id/project-file', () =>
        HttpResponse.json({
          project_id: null,
          folder_id: 4,
          library_file_id: 1_000_000_002,
          filename: 'Keychain.3mf',
          created: true,
          bambuddy_url: null,
          edit_url: null,
        }),
      ),
    )
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)

    const status = await screen.findByTestId('project-filed')
    expect(within(status).queryByRole('button', { name: 'Open in Bambuddy' })).not.toBeInTheDocument()
    expect(status).toHaveTextContent('Saved to Reagan Keychain')
    // The folder it went into, deep-linked.
    expect(within(status).getByRole('link', { name: 'Reagan Keychain' })).toHaveAttribute(
      'href',
      '/library/Supplies/Storage',
    )
  })

  it('links a native file to itself when its folder is not among the destinations', async () => {
    // #4507 — a native folder's answer has no Bambuddy page.
    withLastProject(1)
    server.use(
      http.get('/api/v1/print/projects', () =>
        HttpResponse.json({
          projects: projectViews,
          // The folder the file went into (4) is not listed.
          folders: [{ id: 3, name: 'Supplies', path: 'Supplies', parent_id: null }],
          last_project_id: 1,
        }),
      ),
      http.post('/api/v1/outputs/:id/project-file', () =>
        HttpResponse.json({
          project_id: null,
          folder_id: 4,
          library_file_id: 1_000_000_002,
          filename: 'Keychain.3mf',
          created: true,
          bambuddy_url: null,
          edit_url: null,
        }),
      ),
    )
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)

    const status = await screen.findByTestId('project-filed')
    expect(within(status).queryByRole('button', { name: 'Open in Bambuddy' })).not.toBeInTheDocument()
    expect(status).toHaveTextContent('Saved to Reagan Keychain')
    // #4507 — the file itself, which the Library page resolves to its folder.
    expect(within(status).getByRole('link')).toHaveAttribute('href', '/library?file=1000000002')
  })

  it('uploads nothing on Generate with "No project", and leaves the default project alone', async () => {
    withLastProject(1)
    const filed = watchBodies('POST', '/project-file')
    // #3188 — the default project changes only in Settings, never as a picker's side effect.
    const defaults = watchBodies('PUT', /\/(settings|print\/projects\/last)$/)
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await chooseProject(user, pagePicker(), null)

    await generate(user)
    expect(filed).toHaveLength(0)
    expect(screen.queryByTestId('project-filed')).not.toBeInTheDocument()
    expect(defaults).toHaveLength(0)
  })

  it('keeps Print and the picker disabled until the project file is filed', async () => {
    withLastProject(1)
    let answer: (() => void) | undefined
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    server.use(
      http.post('/api/v1/outputs/:id/project-file', async () => {
        await answered
        return HttpResponse.json({
          project_id: 1,
          folder_id: 9,
          library_file_id: 41,
          filename: 'Keychain.3mf',
          created: true,
          bambuddy_url: 'http://bambuddy.local/projects/1',
        })
      }),
    )
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)

    // The print reuses the filed copy, and the file lands where the picker showed.
    expect(screen.getByTestId('print')).toBeDisabled()
    expect(pagePicker()).toBeDisabled()
    answer?.()
    await screen.findByTestId('project-filed')
    expect(screen.getByTestId('print')).toBeEnabled()
    expect(pagePicker()).toBeEnabled()
  })

  it('shares one choice with the print dialog', async () => {
    withLastProject(null)
    const reads = rememberedReads()
    const { user } = render()
    // The picker opens on '' before that read too, and its answer moves the picker.
    await waitFor(() => expect(reads.answered).toBeGreaterThan(0))
    await waitFor(() => expect(pickerValue(pagePicker())).toBe(''))
    await chooseProject(user, pagePicker(), 2)
    await generate(user)

    await waitFor(() => expect(screen.getByTestId('print')).toBeEnabled())
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog')
    // #768 — the project is an Advanced step in the dialog; the page's own picker is not.
    await user.click(await within(dialog).findByRole('switch', { name: 'Advanced' }))
    const dialogPicker = await within(dialog).findByTestId('project-select')
    expect(pickerValue(dialogPicker)).toBe('2')

    await chooseProject(user, dialogPicker, 1)
    expect(pickerValue(pagePicker())).toBe('1')
  })

  it('keeps a project created in the dialog while the default one is still the old one', async () => {
    // The list keeps answering with the old project as the default: a choice never
    // changes it (#3188).
    withLastProject(1)
    let listed = 0
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'GET' && new URL(request.url).pathname === '/api/v1/print/projects') {
        listed += 1
      }
    })
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)

    await waitFor(() => expect(screen.getByTestId('print')).toBeEnabled())
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog')
    // #768 — the project is an Advanced step in the dialog; the page's own picker is not.
    await user.click(await within(dialog).findByRole('switch', { name: 'Advanced' }))
    const dialogPicker = await within(dialog).findByTestId('project-select')
    await chooseProject(user, dialogPicker, 'new')
    await user.type(within(dialog).getByTestId('new-project-name'), 'Workshop Bins')
    await user.click(within(dialog).getByTestId('create-project'))

    await waitFor(() => expect(dialogPicker).toHaveTextContent(/Workshop Bins/))
    const created = pickerValue(dialogPicker)
    expect(created).not.toBe('1')
    expect(pickerValue(pagePicker())).toBe(created)
    // Neither picker snaps back to the remembered project on a later re-read.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(pickerValue(pagePicker())).toBe(created)
    expect(pickerValue(dialogPicker)).toBe(created)
    // One list for the page and the dialog, not one each.
    expect(listed).toBe(1)
  })

  it('prints with "No project" while the default project is another', async () => {
    withLastProject(1)
    // The default stays project 1 (#3188): the run alone must carry the choice.
    // The print run only: the dialog's analyzers also POST to `/analyzers/run` (#563).
    const ran = watchBodies('POST', /\/print\/outputs\/[^/]+\/run$/)
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await chooseProject(user, pagePicker(), null)
    await generate(user)

    await waitFor(() => expect(screen.getByTestId('print')).toBeEnabled())
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog')
    const print = await within(dialog).findByTestId('run-print')
    await waitFor(() => expect(print).toBeEnabled())
    await user.click(print)

    await waitFor(() => expect(ran).toHaveLength(1))
    expect(await ran[0]).toHaveProperty('project_id', null)
  })

  it('leaves project_id out of a run while the list is unknown (#1045)', async () => {
    // The server then files it under the remembered project, not "No project".
    server.use(
      http.get(
        '/api/v1/print/projects',
        () => new HttpResponse('upstream request timeout', { status: 504 }),
      ),
    )
    const ran = watchBodies('POST', /\/print\/outputs\/[^/]+\/run$/)
    const { user } = render()
    await generate(user)

    await waitFor(() => expect(screen.getByTestId('print')).toBeEnabled())
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog')
    const print = await within(dialog).findByTestId('run-print')
    await waitFor(() => expect(print).toBeEnabled())
    await user.click(print)

    await waitFor(() => expect(ran).toHaveLength(1))
    expect(await ran[0]).not.toHaveProperty('project_id')
  })

  // #1660 — the project each model and preset was last filed in.

  it('remembers the project Generate filed the model in', async () => {
    withLastProject(1)
    const remembered = watchBodies('PUT', '/print/models/name-keychain/project')
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)

    await waitFor(() => expect(remembered).toHaveLength(1))
    expect(await remembered[0]).toEqual({ preset_id: null, preset_name: null, project_id: 1 })
  })

  it('opens on the Settings default project when the model has none of its own', async () => {
    // The 2026-10-11 QA report filed an apple into a project chosen on another model;
    // since #3188 `last_project_id` is the Settings default, which no choice changes.
    server.use(
      http.get('/api/v1/print/projects', () => HttpResponse.json({ projects: projectViews, last_project_id: 1 })),
    )
    render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
  })

  it("opens on the model's remembered project over the last one", async () => {
    withLastProject(1)
    setMockRemembered({ modelProjects: { 'name-keychain': { project_id: 2 } } })
    render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('2'))
  })

  it("moves to a preset's remembered project when it is loaded, and back without one", async () => {
    withLastProject(1)
    setMockRemembered({
      modelProjects: {
        'name-keychain': { project_id: 1 },
        'name-keychain/template-tiny': { project_id: 2, preset_name: 'Tiny' },
      },
    })
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    const presets = screen.getByRole('combobox', { name: 'Preset' })
    await selectOption(user, presets, 'Tiny')
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('2'))
    await selectOption(user, presets, 'No preset')
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
  })

  it("opens a preset never filed on the model's project, without asking", async () => {
    withLastProject(null)
    setMockRemembered({ modelProjects: { 'name-keychain': { project_id: 2 } } })
    const filed = watchBodies('POST', '/project-file')
    const { user } = render()
    await firstRender()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('2'))
    await selectOption(user, screen.getByRole('combobox', { name: 'Preset' }), 'Tiny')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(pickerValue(pagePicker())).toBe('2')
    await generate(user)
    // The preset was never filed anywhere, so there is nothing to ask about.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await filed[0]).toEqual({ project_id: 2 })
  })

  it('asks before filing somewhere other than the remembered project', async () => {
    withLastProject(1)
    setMockRemembered({ modelProjects: { 'name-keychain': { project_id: 2 } } })
    const filed = watchBodies('POST', '/project-file')
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('2'))
    await chooseProject(user, pagePicker(), 1)
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())

    // Cancel saves nothing.
    await user.click(screen.getByTestId('generate'))
    const dialog = await screen.findByRole('alertdialog', { name: 'File in another project?' })
    expect(within(dialog).getByTestId('generate-project-confirm')).toHaveTextContent(
      'Name Keychain was last filed in Gridfinity Bins. File this in Reagan Keychain?',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(filed).toHaveLength(0)

    // "Use" files in the remembered project and moves the picker there.
    await user.click(screen.getByTestId('generate'))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Use Gridfinity Bins' }),
    )
    await screen.findByTestId('project-filed')
    expect(await filed[0]).toEqual({ project_id: 2 })
    expect(pickerValue(pagePicker())).toBe('2')
  })

  it('reads the remembered project again when another tab files the model', async () => {
    withLastProject(2)
    const reads = rememberedReads()
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('2'))
    setMockRemembered({ modelProjects: { 'name-keychain': { project_id: 1 } } })
    const before = reads.started
    // Emits until the page reads again: each read a signal starts drops the one in flight.
    await waitFor(() => {
      if (reads.started === before) emitRealtime('settings.changed', ['settings'], { section: 'model_project' })
      expect(reads.started).toBeGreaterThan(before)
    })
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    // The question is asked against the project now remembered, not the one read first.
    await chooseProject(user, pagePicker(), 2)
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    expect(
      within(await screen.findByRole('alertdialog')).getByTestId('generate-project-confirm'),
    ).toHaveTextContent('Name Keychain was last filed in Reagan Keychain. File this in Gridfinity Bins?')
  })

  it("names the print's project in Simple mode, and (change) opens its picker there (#3771)", async () => {
    withLastProject(1)
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('1'))
    await generate(user)
    await waitFor(() => expect(screen.getByTestId('print')).toBeEnabled())
    await user.click(screen.getByTestId('print'))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByTestId('print-filed-under')).toHaveTextContent(
      'Filed under: Reagan Keychain (change)',
    )
    await user.click(within(dialog).getByTestId('print-filed-under-change'))
    const dialogPicker = await within(dialog).findByTestId('project-select')
    await waitFor(() => expect(dialogPicker).toHaveFocus())
    // Only the switch changes the mode.
    expect(within(dialog).getByRole('switch', { name: 'Advanced' })).not.toBeChecked()
    expect(within(dialog).queryByTestId('print-filed-under')).not.toBeInTheDocument()
    await chooseProject(user, dialogPicker, null)
    expect(within(dialog).getByRole('switch', { name: 'Advanced' })).not.toBeChecked()

    // "No project" is named too, so a print filed nowhere is not a surprise either.
    await user.click(within(dialog).getByRole('switch', { name: 'Advanced' }))
    expect(await within(dialog).findByTestId('project-select')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('switch', { name: 'Advanced' }))
    expect(within(dialog).getByTestId('print-filed-under')).toHaveTextContent('Filed under: No project')
  })

  it('files in the chosen project when asked, which becomes the remembered one', async () => {
    withLastProject(1)
    setMockRemembered({ modelProjects: { 'name-keychain': { project_id: 2 } } })
    const filed = watchBodies('POST', '/project-file')
    const remembered = watchBodies('PUT', '/print/models/name-keychain/project')
    const { user } = render()
    await waitFor(() => expect(pickerValue(pagePicker())).toBe('2'))
    await chooseProject(user, pagePicker(), 1)
    await firstRender()
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled())
    await user.click(screen.getByTestId('generate'))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'File in Reagan Keychain' }),
    )
    await screen.findByTestId('project-filed')
    expect(await filed[0]).toEqual({ project_id: 1 })
    await waitFor(() => expect(remembered).toHaveLength(1))
    expect(await remembered[0]).toMatchObject({ project_id: 1 })
    expect(pickerValue(pagePicker())).toBe('1')

    // Now they match: no question.
    await user.click(screen.getByTestId('generate'))
    await waitFor(() => expect(filed).toHaveLength(2))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('template inputs (spec 2026-09-27 §4.3)', () => {
  it('reopens an output with its UI state and saves it again with the output', async () => {
    const outputId = 'c'.repeat(32)
    server.use(
      http.get(`/api/v1/outputs/${outputId}/edit`, () =>
        HttpResponse.json({
          output_id: outputId,
          slug: 'name-keychain',
          name: 'Tagged',
          params: { name: 'Kai' },
          inputs: { params: { name: 'Kai' }, tab: 'lid', v: 0 },
          model_version: null,
          source: 'record',
        }),
      ),
    )
    const bodies: unknown[] = []
    server.use(
      http.post('/api/v1/models/:slug/outputs', async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ ...fixtures.outputs[0], id: 'd'.repeat(32) }, { status: 201 })
      }),
    )
    const { user } = render(`/m/name-keychain?from=${outputId}`)
    // Looked up afresh on each try, never held (#3935): the page lays the action bar out
    // in one of two places (under a template's own UI, or beside the generated form), so
    // a Generate found before the page settles can be unmounted, and stays disabled.
    await waitFor(() => expect(screen.getByTestId('generate')).toBeEnabled(), { timeout: 5000 })
    await user.click(screen.getByTestId('generate'))
    await waitFor(() =>
      expect(bodies[0]).toMatchObject({ inputs: { params: { name: 'Kai' }, tab: 'lid', v: 0 } }),
    )
  })

  function reopenOld(migrate: () => Response) {
    const outputId = 'c'.repeat(32)
    const keychain = fixtures.models.find((m) => m.slug === 'name-keychain')
    server.use(
      http.get('/api/v1/models/name-keychain', () => HttpResponse.json({ ...keychain, inputs_version: 1 })),
      http.get(`/api/v1/outputs/${outputId}/edit`, () =>
        HttpResponse.json({
          output_id: outputId,
          slug: 'name-keychain',
          name: 'Old',
          params: { name: 'Kai' },
          inputs: { params: { name: 'Kai' }, v: 0 },
          model_version: null,
          source: 'record',
        }),
      ),
      http.post('/api/v1/models/name-keychain/inputs/migrate', migrate),
    )
    return render(`/m/name-keychain?from=${outputId}`)
  }

  it('brings an older output\'s inputs up to the template version before applying them', async () => {
    reopenOld(() =>
      HttpResponse.json({ inputs: { params: { name: 'Migrated' }, v: 1 }, from_version: 0, to_version: 1 }),
    )
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Migrated'),
    )
    expect(screen.queryByRole('textbox', { name: 'Saved inputs' })).not.toBeInTheDocument()
  })

  it('shows inputs it cannot migrate read-only and keeps the current values', async () => {
    reopenOld(() =>
      HttpResponse.json(
        { title: 'Unprocessable Content', status: 422, detail: 'defines no migrate' },
        { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    )
    expect(await screen.findByText(/could not be brought up to this template version: defines no migrate/)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Saved inputs' })).toHaveAttribute('readonly')
    // The schema default, as before the output was reopened.
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Reagan')
  })

  it("dismisses a preset's unmigrated inputs on Reset to defaults (#3074)", async () => {
    const keychain = fixtures.models.find((m) => m.slug === 'name-keychain')
    setMockPresets('name-keychain', [
      {
        id: 'e'.repeat(32),
        name: 'Old',
        description: '',
        tags: [],
        origin: 'mine',
        params: { name: 'Old' },
        inputs: { params: { name: 'Old' }, v: 0 },
        updated_at: '2026-09-20T10:00:00Z',
      },
    ])
    server.use(
      http.get('/api/v1/models/name-keychain', () => HttpResponse.json({ ...keychain, inputs_version: 1 })),
      http.post('/api/v1/models/name-keychain/inputs/migrate', () =>
        HttpResponse.json(
          { title: 'Unprocessable Content', status: 422, detail: 'defines no migrate' },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    const { user } = render('/m/name-keychain')
    const name = await screen.findByRole('textbox', { name: 'Name on the tag' })
    // Off the defaults, or Reset is disabled.
    await user.clear(name)
    await user.type(name, 'Edited')
    const select = screen.getByLabelText('Preset')
    await waitFor(() => expect(select).toBeEnabled())
    await selectOption(user, select, 'Old')
    await user.click(await screen.findByRole('button', { name: 'Replace my changes' }))
    expect(await screen.findByRole('textbox', { name: 'Saved inputs' })).toHaveAttribute('readonly')
    // A preset that cannot be migrated keeps the values on screen.
    expect(name).toHaveValue('Edited')

    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Saved inputs' })).toBeNull())
    expect(name).toHaveValue('Reagan')
  })

  it('migrates a preset from its stored inputs before cutting them to the schema', async () => {
    const keychain = fixtures.models.find((m) => m.slug === 'name-keychain')
    setMockPresets('name-keychain', [
      {
        id: 'e'.repeat(32),
        name: 'Renamed',
        description: '',
        tags: [],
        origin: 'mine',
        params: { old_name: 'x' },
        inputs: { params: { old_name: 'x' }, v: 0 },
        updated_at: '2026-09-20T10:00:00Z',
      },
    ])
    server.use(
      http.get('/api/v1/models/name-keychain', () => HttpResponse.json({ ...keychain, inputs_version: 1 })),
      // The template's migrate renames old_name to name.
      http.post('/api/v1/models/name-keychain/inputs/migrate', async ({ request }) => {
        const { inputs } = (await request.json()) as { inputs: { params: Record<string, unknown> } }
        const { old_name: oldName, ...rest } = inputs.params
        return HttpResponse.json({
          inputs: { params: { ...rest, name: oldName }, v: 1 },
          from_version: 0,
          to_version: 1,
        })
      }),
    )
    const { user } = render('/m/name-keychain')
    const select = await screen.findByLabelText('Preset')
    await waitFor(() => expect(select).toBeEnabled())
    await selectOption(user, select, 'Renamed')
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('x'),
    )
  })

  it('says a model that failed to load could not be loaded, not that it is gone (#1041)', async () => {
    let fail = true
    server.use(
      http.get('/api/v1/models/:slug/schema', () =>
        fail
          ? HttpResponse.json({ title: 'Gateway Timeout', status: 504, detail: 'injected 504' }, { status: 504 })
          : undefined,
      ),
    )
    const { user } = render()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('heading', { name: 'Could not load this model' })).toBeInTheDocument()
    expect(alert).toHaveTextContent('injected 504')
    expect(screen.queryByText('That model is not here')).not.toBeInTheDocument()

    fail = false
    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    await firstRender()
  })

  it('says a model that is not there is not there (#1041)', async () => {
    server.use(
      http.get('/api/v1/models/:slug/schema', () =>
        HttpResponse.json({ title: 'Not Found', status: 404, detail: 'no model named x' }, { status: 404 }),
      ),
    )
    render()
    expect(await screen.findByRole('heading', { name: 'That model is not here' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('says a version that is gone is gone, and opens the current one (#7314)', async () => {
    server.use(
      http.get('/api/v1/models/:slug/versions/:commit/schema', () =>
        HttpResponse.json({ title: 'Not Found', status: 404, detail: "no revision 'abc1234'" }, { status: 404 }),
      ),
    )
    const { user } = render('/m/name-keychain?version=abc1234')
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('heading', { name: 'That version is not here' })).toBeInTheDocument()
    await user.click(within(alert).getByRole('button', { name: 'Back to current' }))
    await firstRender()
    expect(screen.queryByTestId('version-badge')).not.toBeInTheDocument()
  })

  it('says a model that is gone is gone, whatever version the link names (#7314)', async () => {
    const gone = () =>
      HttpResponse.json({ title: 'Not Found', status: 404, detail: 'no model named x' }, { status: 404 })
    server.use(
      http.get('/api/v1/models/:slug/versions/:commit/schema', gone),
      // Later than the schema's answer: until it lands the page cannot know which is gone.
      http.get('/api/v1/models/:slug', async () => {
        await delay(50)
        return gone()
      }),
    )
    const { container } = render('/m/name-keychain?version=abc1234')
    const seen: string[] = []
    const watch = new MutationObserver(() => seen.push(container.textContent ?? ''))
    watch.observe(container, { childList: true, subtree: true, characterData: true })
    expect(await screen.findByRole('heading', { name: 'That model is not here' })).toBeInTheDocument()
    watch.disconnect()
    expect(seen.join('\n')).not.toContain('That version is not here')
  })
})
