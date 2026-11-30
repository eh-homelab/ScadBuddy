import { z } from 'zod'
import { ok } from './call.js'
import { ACCEPTING_MS, command } from './command.js'
import { outputId, slug } from './common.js'
import { acquireRenderSlot, releaseWhenSettled, renderDeadline, waitForJob } from './customizer.js'
import { primeTowerChoice, slotChoice } from './print.js'
import { defineTool, json, type Tool, ToolError } from './registry.js'

// Arrange (#1864, spec 2026-09-27 §7): objects from saved outputs of any template,
// and Bambuddy library files (#1863: any 3MF or STL), laid out together on shared plates
// for a goal, then saved as one output. Route: backend/scadbuddy/api/outputs.py
// `arrange_outputs`.

const arrangeObject = z
  .object({
    output_id: outputId.optional(),
    library_file_id: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "A Bambuddy library file's `id` (a 3MF or STL), in place of output_id",
      ),
    part: z
      .string()
      .min(1)
      .optional()
      .describe("A `manifest` entry's `part` (get_output) of an output; omit for every object of the source"),
    count: z
      .number()
      .int()
      .min(0)
      .max(500)
      .optional()
      .describe('Copies (of each object, with part omitted); omit for the count the source has'),
    group: z.string().max(100).optional().describe('With goal keep_together: objects of one group share a plate'),
    recolour: z
      .record(z.string().regex(/^#[0-9A-Fa-f]{6}$/), z.string().regex(/^#[0-9A-Fa-f]{6}$/))
      .optional()
      .describe(
        "These copies print in other colours (#3637): each of the object's own colours named here prints in " +
          'the colour it maps to, as a filament slot of its own. Name the same object twice, once with ' +
          'recolour, for the same model in two colourings on one plate. `{}` is its own colours; omit to keep ' +
          "an arranged output's entry as it is. A part an output holds in two colourings is picked by these " +
          'colours; matching neither, the first entry is taken (its count, with count omitted) and recoloured',
      ),
  })
  .refine((o) => (o.output_id === undefined) !== (o.library_file_id === undefined), {
    message: 'name one source: output_id or library_file_id',
  })

const goal = z.enum(['fewest_plates', 'fewest_swaps', 'by_colour', 'keep_together'])

/** The arrange's refusals the agent acts on differently, by their problem `code`. */
type ArrangeProblem = { code?: string; output_ids?: string[]; library_file_ids?: number[] }

export const arrangeTools: Tool[] = [
  defineTool({
    name: 'arrange',
    label: 'Arrange objects on plates as a new output',
    description:
      'Lay objects out again on shared plates, with no re-render, and save the result as a new output. ' +
      'Sources mix freely: outputs of any template (`output_id`), and Bambuddy library files ' +
      '(`library_file_id`): one ScadBuddy uploaded stands for its output, any other 3MF or STL is read ' +
      'from the file (each build item an object, with its count). Each object is one ' +
      "`part` of an output's manifest, or the whole source with part omitted; objects naming the same thing " +
      'twice (an output and its library file, say) are placed twice. `goal` picks the layout; ' +
      '`printer_id` packs for that printer\'s plate (omit for the configured one); `filament_plan` is the ' +
      "same spool-per-slot plan print_output takes, slots numbered by `colours` (omit for the first source's " +
      "colours, then any the others add, and any colour a recolour brings; a colour no copy prints in, a part " +
      "left out or a colour every copy swaps away, is left out and the plan's slots follow their colours; a " +
      "planned spool whose colour is left out is named in the result's warnings). " +
      "The result is filed under `slug`, one of the outputs' templates " +
      "(omit for the first object's); with a library file ScadBuddy did not make among them, it may be any template, and with library files alone it is required. Waits for the job; if it outlasts the wait, the still-running job " +
      'is returned: poll it with get_render_job, then save_output under its slug. An output saved before ' +
      'Arrange existed is refused: the user re-renders it from Arrange in History. A part painted in ' +
      'Bambu Studio keeps its painting; a sliced library file, or one painted in PrusaSlicer, cannot be arranged. ' +
      'A library file past a read budget (objects, visits, triangles or paint digits) is refused naming it; ' +
      '`read_budget` raises that budget for this arrange alone, up to its ceiling, when the user asks for it.',
    input: z.object({
      objects: z.array(arrangeObject).min(1).max(200),
      goal: goal.default('fewest_plates'),
      printer_id: z.number().int().optional(),
      printer: z
        .string()
        .uuid()
        .optional()
        .describe(
          "A registry printer's `id` (list_printers, get_printers_now): packs for its plate, read from the " +
            "registry; beside `printer_id` it must link that Bambuddy printer. A row only the LAN reaches is " +
            'named by this alone.',
        ),
      filament_plan: z
        .object({ slots: z.array(slotChoice), force_colour_match: z.boolean().default(true) })
        .optional(),
      colours: z.array(z.string().regex(/^#[0-9A-Fa-f]{6}$/)).max(32).optional(),
      name: z.string().max(200).optional(),
      slug: slug
        .optional()
        .describe("The template the result is filed under: one of the outputs', or any with a library file ScadBuddy did not make; required with library files alone"),
      // The ceilings are backend/scadbuddy/core/config.py's READ_MAX_*_CEILING: the
      // generated schema carries no bounds, so they are repeated here. Triangles have
      // none, and 0 is no limit.
      read_budget: z
        .object({
          max_objects: z.number().int().min(1).max(2000),
          max_visits: z.number().int().min(1).max(200_000),
          max_triangles: z
            .number()
            .int()
            .min(0)
            .describe('Only lowers the Settings limit; 0 (no limit) applies only where Settings has none'),
          max_paint_digits: z.number().int().min(1).max(50_000_000),
          max_paint_code_digits: z.number().int().min(1).max(1_000_000),
        })
        .partial()
        .optional()
        .describe('What reading each library file may spend, for this arrange only; omitted, the Settings values'),
      prime_tower: primeTowerChoice.describe(
        "The print's prime tower (#3770), as print_output takes it. `enabled: false` packs with no room kept for " +
          'a tower and writes the file with none, so more fits; a print of it with no prime_tower of its own ' +
          'prints no tower, and one that turns the tower on needs room for it. Omit to keep room for one on each ' +
          'plate with more than one colour. `no_sparse_layers` is stated in the file, and each plate keeps the ' +
          "slicer's \"No sparse layers\" keep-out round its tower (#6735), so fewer parts fit on a plate.",
      ),
    }),
    risk: 'write',
    bambuddyScope: ['Read Status'],
    routes: ['POST /api/v1/outputs/arrange'],
    summarize: ({ objects, goal }) =>
      `Arrange ${objects.length} object${objects.length === 1 ? '' : 's'} (${goal.replaceAll('_', ' ')}) and save the result`,
    // Its own wait for the render, after the backend has accepted it.
    waitsMs: (_, ctx) => ACCEPTING_MS + ctx.renderWaitMs,
    handler: async (
      { objects, goal, printer_id, printer, filament_plan, colours, name, slug, read_budget, prime_tower },
      ctx,
    ) => {
      // A job on the render queue: under the same per-principal bounds as render_model,
      // its slot held until the job settles, past this call when it is handed back running.
      const deadline = renderDeadline(ctx)
      const release = await acquireRenderSlot(ctx, deadline)
      let submitted: string | undefined
      let lastJob: { status: Awaited<ReturnType<typeof waitForJob>>['status'] } | undefined
      try {
        const sent = await ctx.backend.POST('/api/v1/outputs/arrange', {
          body: {
            objects,
            goal,
            printer_id: printer_id ?? null,
            printer: printer ?? null,
            filament_plan: filament_plan ? { ...filament_plan, ids: 'sb' as const } : null,
            colours: colours ?? null,
            name: name ?? null,
            slug: slug ?? null,
            read_budget: read_budget ?? null,
            ...(prime_tower === undefined ? {} : { prime_tower }),
          },
          signal: ctx.signal,
        })
        const problem = (sent.error ?? {}) as ArrangeProblem
        if (problem.code === 'needs_backfill') {
          throw new ToolError(
            `not arranged: ${(problem.output_ids ?? []).join(', ')} were saved before Arrange existed, so ` +
              'nothing records their objects. Ask the user to open Arrange on them in History, which offers ' +
              'to re-render them first, or leave them out.',
          )
        }
        if (problem.code === 'library_file_not_arrangeable') {
          throw new ToolError(
            `not arranged: library file(s) ${(problem.library_file_ids ?? []).join(', ')} cannot be arranged ` +
              `(${(sent.error as { detail?: string }).detail ?? 'their objects could not be read'}). Leave them out.`,
          )
        }
        const started = await ok(Promise.resolve(sent), 'arrange')
        submitted = started.id
        await ctx.progress(0, undefined, `arrange queued as ${started.id}`)
        const job = await waitForJob(ctx, started.id, deadline)
        lastJob = job
        if (job.status === 'failed' || job.status === 'cancelled') {
          throw new ToolError(`the arrange was ${job.status}${job.error ? `: ${job.error}` : ''}`)
        }
        if (job.status !== 'done') {
          return json({
            job_id: job.id,
            slug: job.slug,
            status: job.status,
            note: 'still arranging; poll get_render_job with this job_id, then save_output under this slug',
          })
        }
        const output = await command(ctx, `save arranged output of ${job.id}`, (headers) =>
          ctx.backend.POST('/api/v1/models/{slug}/outputs', {
            params: { path: { slug: job.slug } },
            body: { job_id: job.id, name: name ?? null },
            headers,
          }),
        )
        // What the arrange left out of the request (a planned spool no copy prints in) is said.
        const warnings = job.warnings ?? []
        return json({
          job_id: job.id,
          slug: job.slug,
          plates: Math.max(1, (job.plates ?? []).length),
          output,
          ...(warnings.length > 0 ? { warnings } : {}),
        })
      } finally {
        releaseWhenSettled(ctx, submitted, lastJob, release)
      }
    },
  }),
]
