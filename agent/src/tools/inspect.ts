import { z } from 'zod'
import { binaryImage } from './binary.js'
import { ok } from './call.js'
import { CAMERA, cameraOf, cameraQuery, slug, VIEW, withQuery } from './common.js'
import { defineTool, json, ToolError, type Tool } from './registry.js'

// Looking at a model while authoring it (issue #252): the language server's
// parse errors as data, and one picture per colour of a render. Routes:
// backend/scadbuddy/api/lsp.py and backend/scadbuddy/api/jobs.py.

const jobId = z
  .string()
  .regex(/^[0-9a-f]{32}$/, 'must be a render job id: 32 lowercase hex digits, as render_model returns it')
  .describe('Render job id, as render_model returns it')

/** The backend's `X-ScadBuddy-Colours` (api/jobs.py COLOURS_HEADER), kept to `#RRGGBB` values. */
function coloursOf(header: string | null): string[] {
  return (header ?? '').split(',').filter((c) => /^#[0-9A-Fa-f]{6}$/.test(c))
}

export const inspectTools: Tool[] = [
  defineTool({
    name: 'get_lsp_diagnostics',
    label: 'Get editor diagnostics for source',
    description:
      "The editor's language server (openscad-lsp) on a source: parse errors with line and column ranges, " +
      "in milliseconds and without running OpenSCAD. Give `source` to check text you have not saved, or " +
      "only `slug` to check the model's saved source. With `slug` the source is opened in the model's " +
      "directory, so a leading `include` of a missing file is reported. It does not know OpenSCAD's own " +
      "errors (unknown modules, bad arguments): check_source and get_render_diagnostics do. " +
      '`available: false` means no language server is installed. A `file not found!` for a library the ' +
      "model does not pin carries `fix` ({kind: 'pin_library', name, url, ref, source}): pin it with " +
      "pin_library when `source` is 'catalogue', or with pin_library_from_url when it is 'installed' (#8638).",
    input: z.object({
      slug: slug.optional(),
      source: z.string().max(1_000_000).optional(),
    }),
    risk: 'read',
    source: "the language server's messages about a model's OpenSCAD source",
    routes: ['POST /api/v1/lsp/diagnostics'],
    handler: async ({ slug, source }, { backend }) => {
      if (source === undefined && slug === undefined) throw new ToolError('give `source`, `slug`, or both')
      const text =
        source ??
        (await ok(
          backend.GET('/api/v1/models/{slug}/source', { params: { path: { slug: slug! } }, parseAs: 'text' }),
          `get source of ${slug}`,
        ))
      return json(
        await ok(
          backend.POST('/api/v1/lsp/diagnostics', { body: { source: text, slug: slug ?? null } }),
          'get language-server diagnostics',
        ),
      )
    },
  }),

  defineTool({
    name: 'get_render_colours',
    label: 'See a render drawn once per colour',
    description:
      "A finished render drawn once per colour, as one PNG grid: on each tile that colour's parts are in " +
      'their colour and everything else is light grey, so you can see which colour goes where (a letter ' +
      'on the wrong extruder, a colour hidden inside another). The text names the tiles row by row, in ' +
      'extruder order. At most 16 colours. The camera arguments are get_render_view\'s, so a colour check ' +
      'can look from the same angle as a geometry check.',
    input: z.object({
      job_id: jobId,
      view: VIEW.default('iso'),
      size: z.number().int().min(64).max(512).optional().describe('Edge of each tile in pixels (256 by default)'),
      ...CAMERA,
    }),
    risk: 'read',
    routes: ['GET /api/v1/jobs/{job_id}/colours.png'],
    handler: async ({ job_id, view, size, ...camera }, ctx) => {
      const answered = await ctx.backend.GET('/api/v1/jobs/{job_id}/colours.png', {
        params: { path: { job_id }, query: { view, size, ...cameraQuery(camera) } },
        parseAs: 'stream',
      })
      const colours = coloursOf(answered.response.headers.get('x-scadbuddy-colours'))
      // The backend's own layout (render/thumbnail.py), not worked out again here (#750 review).
      const columns = Number(answered.response.headers.get('x-scadbuddy-colour-columns'))
      if (answered.response.ok && !(Number.isInteger(columns) && columns > 0)) {
        throw new ToolError(`the breakdown of ${job_id} came without its grid width`)
      }
      const legend = {
        tiles: colours.map((colour, index) => ({
          colour,
          extruder_order: index + 1,
          row: Math.floor(index / columns) + 1,
          column: (index % columns) + 1,
        })),
        view,
        ...(cameraOf(camera) ? { camera: cameraOf(camera) } : {}),
      }
      const drawn = await binaryImage(
        Promise.resolve(answered),
        `draw colours of ${job_id}`,
        ctx,
        {
          path: withQuery(`/api/v1/jobs/${job_id}/colours.png`, { view, size, ...cameraQuery(camera) }),
          name: `${job_id}-colours.png`,
          fallbackType: 'image/png',
        },
      )
      // The legend is the only way to read the grid, so it comes first whether the
      // image is inline or, too large for that, a workspace file (#750 review, #7745).
      return { ...drawn, content: [...json(legend).content, ...drawn.content] }
    },
  }),
]
