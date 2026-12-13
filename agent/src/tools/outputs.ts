import { z } from 'zod'
import { ok } from './call.js'
import type { components } from '../api/schema.js'
import { command, isRunning, type OperationRunning } from './command.js'
import { binary, binaryImage } from './binary.js'
import { CAMERA, cameraQuery, outputId, slug, VIEW, VIEW_SIZE, withQuery } from './common.js'
import { blob, defineTool, json, type Tool, ToolError } from './registry.js'
import { backendPage, compositeKey, page, PAGED, pageInput, totalCount } from './pagination.js'
import { meshCheckOf } from './meshChecks.js'
import { getPlates, sourceOf, withSource } from './print.js'
import { FROM_WORKSPACE_ONLY, uploadInit, withSent, workspaceFile, workspacePathInput, workspaceShaInput } from './workspaceUploads.js'

// Outputs & plates (issue #251): list and get outputs, their plates and plate
// images, plate fit, and the 3MF. Routes: backend/scadbuddy/api/{outputs,plates}.py.

/** #6371: the lists leave out the outputs the storefront slice run saved, as the backend does. */
const includeStorefront = z
  .boolean()
  .optional()
  .describe(
    "Also list the outputs the storefront's slice run saved to price a visitor's variant (`source` `storefront`, named " +
      '"Storefront: …"). Left out by default.',
  )

/** The query parameter, sent only when asked: omitted, the backend leaves them out. */
function storefrontQuery(include: boolean | undefined): { include_storefront?: boolean } {
  return include ? { include_storefront: true } : {}
}

export const outputTools: Tool[] = [
  defineTool({
    name: 'list_outputs',
    label: "List a model's outputs",
    description:
      "A model's saved outputs (finished renders kept as 3MFs), newest first. The storefront's own outputs are left out " +
      'unless `include_storefront`.' +
      PAGED,
    input: z.object({ slug, include_storefront: includeStorefront, ...pageInput }),
    risk: 'read',
    routes: ['GET /api/v1/models/{slug}/outputs'],
    // The backend pages (#843): it builds only this page's output details.
    handler: async ({ slug, include_storefront, ...args }, { backend }) =>
      json(
        await backendPage({ slug, include_storefront, ...args }, (o: { id: string }) => o.id, 'list_outputs', async (window) => {
          const query = { ...storefrontQuery(include_storefront), ...window }
          const pending = backend.GET('/api/v1/models/{slug}/outputs', { params: { path: { slug }, query } })
          return { items: await ok(pending, `list outputs of ${slug}`), total: totalCount((await pending).response) }
        }),
      ),
  }),

  defineTool({
    name: 'list_recent_outputs',
    label: "List every model's recent outputs",
    description:
      "Recent renders (#4777): every model's saved outputs, newest first, as list_outputs gives one model's. " +
      'Filters: `from` and `to` (ISO times: saved at or after `from`, before `to`), `slug` (models), `tag` (a ' +
      "model's catalogue tag; outputs have none), `q` (text in the output's name or in its parameters that differ " +
      'from the template\'s defaults, written `name=value`), and `ordered` (`yes`: only outputs an order item names; ' +
      '`no`: only the others). The outputs the storefront\'s slice run saved are left out unless `include_storefront`. ' +
      'Use it to find outputs to add to an order (order_item_add with `items`).' +
      PAGED,
    input: z.object({
      from: z.string().datetime({ offset: true }).optional().describe('Only outputs saved at or after this time'),
      to: z.string().datetime({ offset: true }).optional().describe('Only outputs saved before this time'),
      slug: z.array(slug).max(100).optional().describe("Only these models' outputs"),
      tag: z.string().min(1).max(200).optional(),
      q: z.string().min(1).max(256).optional(),
      ordered: z.enum(['yes', 'no']).optional(),
      include_storefront: includeStorefront,
      ...pageInput,
    }),
    risk: 'read',
    routes: ['GET /api/v1/outputs'],
    handler: async (args, { backend }) =>
      json(
        await backendPage(args, (o: { id: string }) => o.id, 'list_recent_outputs', async (window) => {
          const { from, to, slug: slugs, tag, q, ordered, include_storefront } = args
          const pending = backend.GET('/api/v1/outputs', {
            params: { query: { from, to, slug: slugs, tag, q, ordered, ...storefrontQuery(include_storefront), ...window } },
          })
          return { items: await ok(pending, 'list recent outputs'), total: totalCount((await pending).response) }
        }),
      ),
  }),

  defineTool({
    name: 'save_output',
    label: 'Keep a render as an output',
    description:
      'Keep a finished render job as an output. render_model does this itself with `save_output: true`. ' +
      "`index` picks which of a pipeline job's outputs (0, the first, by default).",
    input: z.object({ slug, job_id: z.string().min(1), name: z.string().optional(), index: z.number().int().min(0).optional() }),
    risk: 'write',
    routes: ['POST /api/v1/models/{slug}/outputs'],
    handler: async ({ slug, job_id, name, index }, ctx) =>
      json(
        await command(ctx, `save output of ${job_id}`, (headers) =>
          ctx.backend.POST('/api/v1/models/{slug}/outputs', {
            params: { path: { slug } },
            body: { job_id, name: name ?? null, ...(index === undefined ? {} : { index }) },
            headers,
          }),
        ),
      ),
  }),

  defineTool({
    name: 'get_output',
    label: "Read an output's details",
    description: "One output's detail: parameters, model version, parts, colours, plates, and where it was sent or printed. " +
      '`layout_plates` lists each plate of an arranged or multi-plate output (index, bounding box, colours) ' +
      'without reading the 3MF; `plates` is what the last print queued. `mesh_check` is the background check of the ' +
      "output's mesh (#10216): `state` `pending` while it runs, then `clean`, `open` or `dismissed` with its `findings` " +
      '(holes, loose pieces, a part off the bed, a place that starts in mid-air, pieces too small to print), or `failed`.',
    input: z.object({ output_id: outputId }),
    risk: 'read',
    routes: ['GET /api/v1/outputs/{output_id}', 'GET /api/v1/render-checks/{output_id}'],
    handler: async ({ output_id }, ctx) => {
      const output = await ok(ctx.backend.GET('/api/v1/outputs/{output_id}', { params: { path: { output_id } } }), `get output ${output_id}`)
      return json({ ...output, mesh_check: await meshCheckOf(ctx, output_id) })
    },
  }),

  defineTool({
    name: 'get_output_edit_target',
    label: 'See what re-opening an output loads',
    description: 'What re-opening an output in the customizer loads: its model, revision and parameters.',
    input: z.object({ output_id: outputId }),
    risk: 'read',
    routes: ['GET /api/v1/outputs/{output_id}/edit'],
    handler: async ({ output_id }, { backend }) =>
      json(
        await ok(backend.GET('/api/v1/outputs/{output_id}/edit', { params: { path: { output_id } } }), `resolve edit of ${output_id}`),
      ),
  }),

  defineTool({
    name: 'delete_output',
    label: 'Delete an output',
    description: 'Delete an output and its 3MF. Irreversible, so it needs a human approval.',
    input: z.object({ output_id: outputId }),
    risk: 'outward',
    routes: ['DELETE /api/v1/outputs/{output_id}'],
    summarize: ({ output_id }) => `Delete output ${output_id} and its 3MF`,
    handler: async ({ output_id }, ctx) => {
      // Its model, read first: once deleted the output can no longer say (#1071). A read
      // that fails leaves it unnamed; the delete answers for whether the output exists.
      const { data } = await ctx.backend
        .GET('/api/v1/outputs/{output_id}', { params: { path: { output_id } }, signal: ctx.signal })
        .catch(() => ({ data: undefined }))
      await command(ctx, `delete output ${output_id}`, (headers) =>
        ctx.backend.DELETE('/api/v1/outputs/{output_id}', { params: { path: { output_id } }, headers }),
      )
      return json({ deleted: output_id, slug: data?.slug ?? null })
    },
  }),

  defineTool({
    name: 'rename_output',
    label: 'Rename an output',
    description: "Give an output a name (History and downloads show it), or clear it with an empty name.",
    input: z.object({
      output_id: outputId,
      name: z.string().max(200).describe('The new name; empty clears it'),
    }),
    risk: 'write',
    routes: ['PATCH /api/v1/outputs/{output_id}'],
    title: ({ output_id }) => `Rename output ${output_id}`,
    handler: async ({ output_id, name }, ctx) => {
      const answer = await command(ctx, `rename output ${output_id}`, (headers) =>
        ctx.backend.PATCH('/api/v1/outputs/{output_id}', { params: { path: { output_id } }, body: { name }, headers }),
      )
      return json(answer)
    },
  }),

  defineTool({
    name: 'download_3mf',
    label: "Download an output's 3MF",
    description:
      "An output's multi-colour 3MF (model/3mf), or a Bambuddy library file as the library holds it " +
      '(`library_file_id`: what a print of it slices, a 3MF or an STL), embedded as a base64 resource; when it ' +
      'is too large to inline, a link to fetch it instead. With `for_printer` (an output only), the output as ' +
      'a Bambu Studio project for one printer instead of the saved file: laid out for that printer as a print ' +
      "of it is, each colour on the spool the print dialog opens on (the model's remembered spool, else the " +
      "colour match), and the whole printer, process and filament presets with the model's remembered process " +
      'overrides in the file, so Bambu Studio opens it ready to slice with no preset installed. The printer is ' +
      '`printer` or `printer_id`, else the default printer in Settings. It fails as a print of those choices ' +
      'would (a colour with no spool, a layout that does not fit); nothing is sent, sliced or printed. The ' +
      'project is made as an operation, which takes minutes for a large model: when the answer is a running ' +
      'operation, follow it with get_operation until its `status` is `succeeded`, then call this tool again ' +
      "with `for_printer` and `export_sha256` (the `sha256` of the operation's `result`) to read the file. " +
      'Do not start it again meanwhile.',
    input: withSource({
      for_printer: z
        .boolean()
        .optional()
        .describe('The Bambu Studio project for a printer, with its presets packaged; the saved file by default'),
      printer_id: z.number().int().optional().describe('With `for_printer`: a Bambuddy printer'),
      printer: z
        .string()
        .uuid()
        .optional()
        .describe("With `for_printer`: a registry printer's `id` (list_printers)"),
      export_sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe(
          "With `for_printer`: read the project a finished export made, by the `sha256` of its operation's " +
            '`result`. Nothing is made again.',
        ),
    }),
    risk: 'read',
    // A library file is read from Bambuddy; an output's saved file never is. The project
    // for a printer reads what the print dialog reads (get_print_choices' scopes).
    bambuddyScope: ['Read Status', 'Manage Library'],
    routes: [
      'GET /api/v1/outputs/{output_id}/model.3mf',
      'POST /api/v1/print/outputs/{output_id}/printer-export',
      'GET /api/v1/print/outputs/{output_id}/printer-exports/{sha256}/printer.3mf',
      'GET /api/v1/print/library/{file_id}/file',
    ],
    handler: async (args, ctx) => {
      const source = sourceOf(args)
      const { for_printer, printer, printer_id, export_sha256 } = args
      if (!for_printer && (printer !== undefined || printer_id !== undefined || export_sha256 !== undefined)) {
        throw new ToolError('`printer`, `printer_id` and `export_sha256` need `for_printer`.')
      }
      if (for_printer) {
        if (source.kind === 'library') throw new ToolError('`for_printer` takes an output, not a library file.')
        if (export_sha256 !== undefined && (printer !== undefined || printer_id !== undefined)) {
            throw new ToolError(
              '`export_sha256` reads a project that is made already, for the printer its export named: ' +
                'leave out `printer` and `printer_id`, or leave out `export_sha256` to make one for that printer.',
            )
        }
        const output_id = source.id
        // #10194: the project is made as an operation, so no request stays open while a
        // large file is laid out. A finished one is read by its sha256.
        let sha256 = export_sha256
        let name = `${output_id}-printer.3mf`
        if (sha256 === undefined) {
          const what = `make the printer project of ${output_id}`
          const made = (await command(ctx, what, (headers) =>
            ctx.backend.POST('/api/v1/print/outputs/{output_id}/printer-export', {
              params: { path: { output_id } },
              body: { ...(printer === undefined ? {} : { printer }), ...(printer_id === undefined ? {} : { printer_id }) },
              headers,
              signal: ctx.signal,
            }),
          )) as components['schemas']['PrinterExport'] | OperationRunning
          if (isRunning(made)) {
            return json({
              ...made,
              next:
                `${what} is still running. Follow it with get_operation until its status is succeeded, then ` +
                "call download_3mf again with for_printer and export_sha256 set to the sha256 of the operation's " +
                'result. Do not start it again.',
            })
          }
          sha256 = made.sha256
          name = made.name
        }
        const path = `/api/v1/print/outputs/${output_id}/printer-exports/${sha256}/printer.3mf`
        return binary(
          ctx.backend.GET('/api/v1/print/outputs/{output_id}/printer-exports/{sha256}/printer.3mf', {
            params: { path: { output_id, sha256 } },
            parseAs: 'stream',
          }),
          `download the printer project of ${output_id}`,
          ctx,
          { path, name, fallbackType: 'model/3mf' },
          (bytes, mimeType) => blob(`scadbuddy://print/outputs/${output_id}/printer.3mf`, bytes, mimeType),
        )
      }
      if (source.kind === 'library') {
        const id = source.id
        return binary(
          ctx.backend.GET('/api/v1/print/library/{file_id}/file', { params: { path: { file_id: id } }, parseAs: 'stream' }),
          `download library file ${id}`,
          ctx,
          { path: `/api/v1/print/library/${id}/file`, name: `library-${id}`, fallbackType: 'application/octet-stream' },
          (bytes, mimeType) => blob(`scadbuddy://print/library/${id}/file`, bytes, mimeType),
        )
      }
      const output_id = source.id
      return binary(
        ctx.backend.GET('/api/v1/outputs/{output_id}/model.3mf', { params: { path: { output_id } }, parseAs: 'stream' }),
        `download 3MF of ${output_id}`,
        ctx,
        { path: `/api/v1/outputs/${output_id}/model.3mf`, name: `${output_id}.3mf`, fallbackType: 'model/3mf' },
        (bytes, mimeType) => blob(`scadbuddy://outputs/${output_id}/model.3mf`, bytes, mimeType),
      )
    },
  }),

  defineTool({
    name: 'get_output_preview',
    label: "Get an output's 3D preview",
    description:
      "An output's preview mesh, or with `plate` (from 1) one plate of its 3MF where the file places it; or " +
      'one plate of a Bambuddy library file (`library_file_id`) read from the 3MF a print of it slices. A binary ' +
      'glTF (model/gltf-binary), embedded as a base64 resource; when it is too large to inline, a link to fetch it ' +
      'instead.',
    input: withSource({
      plate: z.number().int().min(1).optional().describe("One plate; an output's whole preview, or a library file's plate 1, by default"),
    }),
    risk: 'read',
    bambuddyScope: ['Manage Library'],
    routes: ['GET /api/v1/outputs/{output_id}/preview.glb', 'GET /api/v1/print/library/{file_id}/preview.glb'],
    handler: async ({ plate, ...rest }, ctx) => {
      const source = sourceOf(rest)
      if (source.kind === 'library') {
        // A library file's preview is always one plate, 1 by default: one name per mesh.
        const id = source.id
        const libraryPlate = plate ?? 1
        return binary(
          ctx.backend.GET('/api/v1/print/library/{file_id}/preview.glb', {
            params: { path: { file_id: id }, query: { plate: libraryPlate } },
            parseAs: 'stream',
          }),
          `get preview of library file ${id}`,
          ctx,
          {
            path: `/api/v1/print/library/${id}/preview.glb?plate=${libraryPlate}`,
            name: `library-${id}-plate-${libraryPlate}.glb`,
            fallbackType: 'model/gltf-binary',
          },
          (bytes, mimeType) => blob(`scadbuddy://print/library/${id}/preview.glb?plate=${libraryPlate}`, bytes, mimeType),
        )
      }
      const query = plate === undefined ? '' : `?plate=${plate}`
      const plateName = plate === undefined ? '' : `-plate-${plate}`
      const output_id = source.id
      return binary(
        ctx.backend.GET('/api/v1/outputs/{output_id}/preview.glb', {
          params: { path: { output_id }, query: { plate } },
          parseAs: 'stream',
        }),
        `get preview of ${output_id}`,
        ctx,
        {
          path: `/api/v1/outputs/${output_id}/preview.glb${query}`,
          name: `${output_id}${plateName}.glb`,
          fallbackType: 'model/gltf-binary',
        },
        (bytes, mimeType) => blob(`scadbuddy://outputs/${output_id}/preview.glb${query}`, bytes, mimeType),
      )
    },
  }),

  defineTool({
    name: 'get_output_plates',
    label: "List an output's plates",
    description:
      "The plates in an output's 3MF: objects, colours and slots per plate. For a Bambuddy library file " +
      '(`library_file_id`), the plates Bambuddy reads from it (index and name), what print_output takes as ' +
      '`plate_id`; empty when it reads none, which prints as plate 1.',
    input: withSource({}),
    risk: 'read',
    bambuddyScope: ['Manage Library'],
    routes: ['GET /api/v1/outputs/{output_id}/plates', 'GET /api/v1/print/library/{file_id}/plates'],
    handler: async (args, ctx) => json(await getPlates(ctx, sourceOf(args))),
  }),

  defineTool({
    name: 'get_output_view',
    label: 'See an output from a named view',
    description:
      "A saved output's preview mesh drawn from a named view (iso, front, back, left, right, top, bottom) as " +
      'a shaded PNG. The camera arguments are get_render_view\'s.',
    input: z.object({ output_id: outputId, view: VIEW, size: VIEW_SIZE, ...CAMERA }),
    risk: 'read',
    routes: ['GET /api/v1/outputs/{output_id}/views/{view}.png'],
    handler: async ({ output_id, view, size, ...camera }, ctx) =>
      binaryImage(
        ctx.backend.GET('/api/v1/outputs/{output_id}/views/{view}.png', {
          params: { path: { output_id, view }, query: { size, ...cameraQuery(camera) } },
          parseAs: 'stream',
        }),
        `draw ${view} view of ${output_id}`,
        ctx,
        {
          path: withQuery(`/api/v1/outputs/${output_id}/views/${view}.png`, { size, ...cameraQuery(camera) }),
          name: `${output_id}-${view}.png`,
          fallbackType: 'image/png',
        },
      ),
  }),

  defineTool({
    name: 'get_output_image',
    label: "See an output's picture",
    description:
      "An output's thumbnail, or with `plate` the cover image of that plate (1-based), as a PNG.",
    input: z.object({ output_id: outputId, plate: z.number().int().min(1).optional() }),
    risk: 'read',
    routes: ['GET /api/v1/outputs/{output_id}/thumbnail', 'GET /api/v1/outputs/{output_id}/plates/{index}/thumbnail'],
    title: ({ output_id, plate }) => `Get the picture of output ${output_id}${plate ? `, plate ${plate}` : ''}`,
    handler: async ({ output_id, plate }, ctx) =>
      plate === undefined
        ? binaryImage(
            ctx.backend.GET('/api/v1/outputs/{output_id}/thumbnail', { params: { path: { output_id } }, parseAs: 'stream' }),
            `get thumbnail of ${output_id}`,
            ctx,
            { path: `/api/v1/outputs/${output_id}/thumbnail`, name: `${output_id}-thumbnail.png`, fallbackType: 'image/png' },
          )
        : binaryImage(
            ctx.backend.GET('/api/v1/outputs/{output_id}/plates/{index}/thumbnail', {
              params: { path: { output_id, index: plate } },
              parseAs: 'stream',
            }),
            `get plate ${plate} image of ${output_id}`,
            ctx,
            {
              path: `/api/v1/outputs/${output_id}/plates/${plate}/thumbnail`,
              name: `${output_id}-plate-${plate}.png`,
              fallbackType: 'image/png',
            },
          ),
  }),

  defineTool({
    name: 'set_output_thumbnail',
    label: "Set an output's thumbnail",
    description:
      "Replace an output's thumbnail (the picture its card and the print dialog show) with a PNG, e.g. a render " +
      'view you saved with workspace_save or a screenshot.' +
      FROM_WORKSPACE_ONLY,
    input: z
      .object({
        output_id: outputId,
        workspace_path: workspacePathInput,
        workspace_sha256: workspaceShaInput,
      })
      .strict(),
    risk: 'write',
    routes: ['PUT /api/v1/outputs/{output_id}/thumbnail'],
    title: ({ output_id }) => `Set the picture of output ${output_id}`,
    handler: async ({ output_id, workspace_path, workspace_sha256 }, ctx) => {
      const info = await workspaceFile(ctx, { path: workspace_path, sha256: workspace_sha256 }, 'set_output_thumbnail')
      const answer = await command(ctx, `set thumbnail of ${output_id}`, (headers) =>
        ctx.backend.PUT('/api/v1/outputs/{output_id}/thumbnail', {
          params: { path: { output_id } },
          body: { file: 'thumbnail.png' },
          ...uploadInit(ctx, info, { name: 'file', filename: 'thumbnail.png', type: 'image/png' }, headers),
        }),
      )
      return json(withSent(answer ?? { status: 'set', output_id }, info))
    },
  }),

  defineTool({
    name: 'analyze_geometry',
    label: "Measure an output's printability",
    description:
      "Printability measurements of an output's closed per-colour solids: open and non-manifold edges with " +
      'their locations, bounding box, bed contact, height-to-base ratio, overhang area by angle, and ' +
      'estimates of the thinnest wall and smallest feature (mm, Z up, model coordinates). bed_gaps lists each ' +
      'part that starts above the bed by less than a layer or reaches below it; floating_starts the layer ' +
      "islands with nothing under them (place, height, area; `kind` `seam` is one colour's start that holds only to the colour beside it, with `part` and `beside`; `floating_skipped` says why when the check did not run); " +
      'loose_pieces the specks in each part too small to print (#10166). weak_joints lists ' +
      'level sections under a quarter of the wider of the sections 2 mm below and above, with at least 1 cm³ above, where ' +
      "layer lines snap (a carrot's neck); each carries `suggestion`, an edit_scene split_at_plane edit that " +
      'cuts there with a peg sized to the section (`joint` null where no peg fits). `suggestion.object` names the scene object only for an un-arranged ' +
      "mesh-model render whose output records a revision; otherwise name the object yourself (get_scene).",
    input: z.object({ output_id: outputId }),
    risk: 'read',
    routes: ['GET /api/v1/outputs/{output_id}/geometry'],
    handler: async ({ output_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/outputs/{output_id}/geometry', { params: { path: { output_id } } }),
          `analyze geometry of ${output_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'list_plates',
    label: 'List build plates',
    description: 'The build plates ScadBuddy knows, by printer model, and the configured default.' + PAGED,
    input: z.object({ ...pageInput }),
    risk: 'read',
    routes: ['GET /api/v1/plates'],
    handler: async (args, { backend }) => {
      const { default: fallback, plates } = await ok(backend.GET('/api/v1/plates'), 'list plates')
      const { items, ...rest } = page(plates, args, (p) => compositeKey(p.model, p.name), 'list_plates')
      return json({ default: fallback, plates: items, ...rest })
    },
  }),

  defineTool({
    name: 'get_plate',
    label: 'Read a build plate',
    description: "The build plate for a printer model (e.g. \"X1C\"), or the configured default's.",
    input: z.object({ model: z.string().optional() }),
    risk: 'read',
    routes: ['GET /api/v1/plate'],
    handler: async ({ model }, { backend }) =>
      json(await ok(backend.GET('/api/v1/plate', { params: { query: { model } } }), 'get plate')),
  }),

  defineTool({
    name: 'check_plate_fit',
    label: 'Check that a part fits a plate',
    description:
      'Whether a part of the given size in mm (e.g. a render\'s bbox_mm.size) fits a printer\'s plate, and by ' +
      'how much it overshoots if not.',
    input: z.object({
      x: z.number().positive(),
      y: z.number().positive(),
      z: z.number().positive(),
      model: z.string().optional().describe('Printer model; the configured default when omitted'),
      colours: z.number().int().min(1).optional(),
    }),
    risk: 'read',
    routes: ['GET /api/v1/plate/fit'],
    handler: async ({ x, y, z: height, model, colours }, { backend }) =>
      json(await ok(backend.GET('/api/v1/plate/fit', { params: { query: { x, y, z: height, model, colours } } }), 'check plate fit')),
  }),
]
