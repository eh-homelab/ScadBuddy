import { z } from 'zod'
import { ok } from './call.js'
import { answered, command } from './command.js'
import { page, PAGED, pageInput } from './pagination.js'
import { EscalationError, ESCALATION_ACTIONS } from '../flows/escalations.js'
import { parseRequestId } from '../gate/ids.js'
import { isUuid } from '../harness/stateDirs.js'
import { defineTool, idempotencyKey, json, text, ToolError, type Tool } from './registry.js'

// Flows (#1057, spec 2026-10-01 §7): a Python script over ScadBuddy's host functions,
// registered by name and run durably as a ProjectWorkflow. Routes:
// backend/scadbuddy/api/flows.py. Deleting a run is a person's (coverage.ts).

export const definitionId = z
  .string()
  .uuid()
  .describe('A flow version id, as register_flow, list_flows or list_flow_versions returns it')
const flowName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe("A flow's name")
const flowCommit = z
  .string()
  .regex(/^[0-9a-f]{7,40}$/)
  .describe("One of the flow's versions' commits, as list_flow_versions returns it")
const runId = z.string().uuid().describe('A flow run id, as start_flow_run returns it')
/** The backend's `OrderIds` (`flows/grants.py`); `test/flows.test.ts` checks both
 *  against the exported spec. */
export const ORDER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export const MAX_ORDERS = 256
export const grantRule = z
  .object({
    fn: z.enum(['queue_print', 'arrange', 'tool']),
    tool: z.string().optional().describe("For fn `tool`: the outward tool's name"),
    printers: z.array(z.number().int()).optional().describe('queue_print: printer ids it may use'),
    models: z.array(z.string()).optional().describe('queue_print, arrange: template slugs'),
    library_files: z.array(z.number().int()).optional().describe("queue_print: Bambuddy library file ids"),
    orders: z
      .union([z.array(z.string().regex(ORDER_ID)).min(1).max(MAX_ORDERS), z.literal('any')])
      .optional()
      .describe(
        "queue_print of a line item, tool: the orders the call may name (a print's source `order_id`, an order " +
          "tool's `order_id`), or \"any\" order; a run a trigger fired for an order gets that order only",
      ),
    max_prints: z.number().int().min(0).optional(),
    max_filament_g: z.number().min(0).optional(),
    max_calls: z.number().int().min(0).optional(),
    args: z
      .array(z.object({ path: z.string(), in: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).min(1).max(256) }))
      .optional()
      .describe("tool: JSON pointers into the call's arguments and the values each may hold"),
  })
  .strict()
const grantSpec = z
  .object({
    expires_at: z.string().datetime({ offset: true }).describe('ISO 8601 with its offset; at most 7 days ahead (24 h is the usual)'),
    sessions: z.boolean().default(false).describe('Whether it covers the outward calls of sessions the run starts'),
    ask_starter_session: z.boolean().default(true).describe('Whether calls outside it go to this session first'),
    rules: z.array(grantRule).max(32),
    answers: z
      .object({
        who: z
          .array(z.string().regex(/^(starter|sessions|token:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/))
          .min(1)
          .max(100),
      })
      .strict()
      .optional()
      .describe(
        "Who besides a person may answer the run's questions (#7471), as the setting flow_answerers: `starter` " +
          "(the session that started the run), `sessions` (any of the user's sessions), `token:<id>` (an MCP token " +
          "and its sessions). A question the script asks people_only stays a person's.",
      ),
  })
  .strict()
  .describe(
    "A proposed run grant: outward calls inside a rule's bounds would run without asking. An agent's grant is " +
      'only requested: it does nothing until the user approves it (maybe edited) on the run page.',
  )
const inputsSchema = z
  .record(z.string(), z.unknown())
  .describe(
    "The flow's typed inputs (#2483), a JSON Schema committed beside the script as inputs.json: " +
      '{"type": "object", "properties": {...}, "required": [...]}, each property a string, integer, number, ' +
      'boolean or array of one of them, with an optional `description`, `default` and its type\'s constraints ' +
      '(a string or integer may be an `enum`). A string may also be a code a person scans: `x-sb-widget` scan ' +
      "(`expects` {kinds, codes} limits it, as in {kinds: ['spool']}) or entity (with `kind` spool, location or " +
      'library_file); a scanned spool, place, type, item or kind then offers the flow with that input filled. ' +
      'An entity input is offered only to a scanned spool or place of its `kind`; a library_file one is never offered from a scan. ' +
      'The script reads them with `inputs()`, typed by it.',
  )
export const runInputs = z
  .record(z.string(), z.unknown())
  .describe(
    "The run's inputs by name, as the flow's `inputs_schema` (get_flow) declares them; one left out takes " +
      'its default. Refused (422 with `problems`) when they do not fit, or for a flow with no inputs schema.',
  )
// #3186: every save takes a commit message, and a flow has a display name and description.
const commitMessage = {
  message: z
    .string()
    .max(200)
    .optional()
    .describe("The commit's subject in the flow's history; a default saying what the save did when omitted"),
  body: z.string().max(10_000).optional().describe("The commit message's body: longer notes, kept as written"),
}
const flowDetails = {
  display_name: z
    .string()
    .max(120)
    .optional()
    .describe("Free text shown in place of the flow's name (which stays its id); an empty string clears it"),
  description: z.string().max(20_000).optional().describe('Markdown; an empty string clears it'),
}
const messageBody = ({ message, body }: { message?: string; body?: string }) =>
  message === undefined && body === undefined ? undefined : { message: message ?? null, body: body ?? null }

export const approvalTimeout = z
  .union([z.number().int().min(10).max(2_592_000), z.literal('never')])
  .describe('Seconds an outward host call waits for a person to approve it before it is denied, or "never"')

export const flowTools: Tool[] = [
  defineTool({
    name: 'register_flow',
    label: 'Register a flow',
    description:
      'Register a flow: a Python script that runs durably, for as long as it needs, over the host functions ' +
      '`sleep(seconds)`, `wait_for_human(question, timeout_s=None, people_only=False)` (returns {answer}; a long question is cut in the title and shown whole in the task; an empty question, or one over 4000 characters, raises ValueError), ' +
      '`prompt(title, schema, context=None, place=None, ui=None, timeout_s=None, people_only=False, assignee=None)` (a question with typed fields: ' +
      "`schema` declares them as `inputs_schema` does, and a string may have a `format` of email, date or date-time; " +
      'returns the answer as a dict by field: a field left out is its default, and with no default a boolean is False ' +
      'and any other None, so `required` must not name a boolean (a literal schema is checked at registration as the call checks it); raises ValueError for a schema, title, context, place, ui or timeout_s it does not take, where ' +
      "title, context and ui are limited in size and the refusal names the limit, and for an answer that does not fit its field's type), " +
      "a property may add `x-sb-widget` to draw a control: `scan` (a code; `expects` {kinds, codes} limits it, as in {kinds: ['spool']} or {codes: ['S-3']}), " +
      "`photo` or `file` (an attachment id), `entity` (with `kind` of library_file, location or spool), `weight` (grams) or `confirm` (a boolean); a scan, entity or photo field sends the answer by itself after a read that matches, once every required field is filled, and `x-sb-autosubmit` false waits for Send; " +
      "to have a person tap a spool's tag, ask with a `scan` field (the phone app reads the tag natively and sends by itself), not tool('nfc_read') followed by a 'Try again / Skip' prompt; " +
      "a `photo` or `file` field's upload is the task's unless it has `attach_to`: a fixed entity ('spool:<id>') or {field: '<name>'}, a scan field " +
      "(or an entity field of kind spool or location) of the same schema whose code names the entity; the upload then attaches to that entity, " +
      'with the optional `role` (such as label), the field also offers its photos to pick, and the answer is still the attachment id, ' +
      'shown later with an image block of that entity; ' +
      "a `context` item of one key may be a block: entity ('<kind>:<ref>'), text, image ({entity, attachment_id}), table ({columns, rows}), " +
      "checklist (a list of texts), expect ({weight_g, tolerance_g}), camera ({printer, start}), print_labels (1 to 30 of 'spool:<id or S-code>' " +
      "and 'location:<id or L-code>': a Print label button that prints them on the saved label queue) or write_tag ('location:<id or L-code>': " +
      "a Write tag button that writes that place's NFC tag from the person's phone); `place` is the code of the station that shows the task, " +
      "a location's code such as L-7 (l7 is stored as L-7); `assignee` names who the task is for and limits no one; " +
      'both with no limit unless `timeout_s` (at least 10 s; then a TimeoutError) sets one, and answered by a person; ' +
      "with people_only False the user's setting flow_answerers or the run's grant may also let an assistant answer, " +
      '`render(slug, params)` (returns {job_id, status, error}; status done, failed or cancelled), ' +
      '`save_output(slug, job_id, name)` (returns the output id), and two that wait for a person to approve them ' +
      'in ScadBuddy: `queue_print(source, request)` (source {output_id} or {file_id}; request is the print ' +
      "route's body, filament_plan (send ids: 'sb' with the ScadBuddy spool numbers reads return) and choices; returns {run_id, status, may_have_queued, error}) and " +
      "`arrange(request)` (the arrange route's body; returns {job_id, status, output_id, error}). " +
      '`agent(prompt, skills, result_schema, images=None)` starts a durable agent session as the run\'s starter and returns ' +
      'its answer (skills a list, maybe empty; with a JSON Schema the JSON value it answered, else its text; the schema cannot use pattern, patternProperties, propertyNames, format regex, $dynamicRef, $recursiveRef, or a $ref other than #, #/$defs/<name> or #/definitions/<name>), and ' +
      '`ask_session(session_id, message, images=None)` sends to a durable session the starter owns and returns its answer; ' +
      "a session's own outward calls wait for approval in its chat. `tool(name, args)` calls a tool as the " +
      "run's starter and returns its text (JSON, `{untrusted_data: {tool, source, content}}`, `content` the answer " +
      "already parsed when it is a JSON object or array, else its text): one of ScadBuddy's, or an enabled plugin's or http_request named " +
      '`<server>__<tool>` (e.g. `scadbuddy_http__http_request`); an outward one waits for approval. ' +
      '`tool_result(name, args)` returns {text, images}, each image a pointer {name, mediaType, bytes} kept with ' +
      'the run (never its bytes), which `agent` and `ask_session` send to a session as `images`, and a ' +
      'script may return (`agent_with_images` and `ask_session_with_images` are deprecated names for them); the ' +
      "run page shows the run's images. Results are " +
      'dicts; a refusal is an exception in ScadBuddy\'s words, and a denial a ToolApprovalDenied. The script ' +
      'is `import asyncio`, an `async def main()` that awaits host functions, and `asyncio.run(main())`; it may ' +
      'compute for at most a second between host calls. It is type-checked first: a 422 lists `problems` by line. ' +
      'Registering an existing `name` adds its next version, one version commit in its history (list_flow_versions), ' +
      'an unchanged script too; a version never changes. `approval_timeout` sets how long its runs wait for ' +
      'approvals (omit for the global setting). With `inputs_schema`, each run takes typed inputs, which the ' +
      "script reads with `inputs()` (a TypedDict `FlowInputs`, defaults filled in); a 422 lists the schema's " +
      'problems with `file` inputs.json. `trigger()` returns the event a flow trigger started the run on ' +
      "({kind: 'model.changed', slug, commit}, {kind: 'render.finished', slug, job_id}, or " +
      "{kind: 'print.finished' | 'print.failed', slug, run_id, output_id, printer}, " +
      "{kind: 'order.changed', order_id, status, customer_id}, " +
      "{kind: 'order_item.changed', order_id, item_id, status, attempt}, " +
      "{kind: 'print.blocked', block_id, run_id, slug, printer, printer_name, reason, detail, waiting, spools, since}, or " +
      "{kind: 'print.unblocked', block_id, run_id, slug, printer, reason, how}; narrow by `kind`). " +
      "For a kind with no typed class here, such as `spool.changed`, `bus_event()` returns {kind, facts}; " +
      "for `spool.changed`, facts holds spool_id, event_id and event_kind. `trigger()` returns None when no event started the run, and for a kind with no typed class, which `bus_event()` returns. " +
      '`message` and `body` name the version\'s commit; `display_name` and `description` set the flow\'s ' +
      'details (as update_flow_details does, in a commit of their own after the version\'s); a `details_error` ' +
      'in the answer means the version was saved but they were not: call update_flow_details, never register again. ' +
      'Registering a deleted name again starts it with no details (set them again); restore_flow_version on one ' +
      'of its versions instead brings back the ones it had then.',
    input: z.object({
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lower-case letters, digits and dashes'),
      script: z.string().min(1).max(65_536),
      approval_timeout: approvalTimeout.optional(),
      inputs_schema: inputsSchema.optional(),
      ...commitMessage,
      ...flowDetails,
    }),
    risk: 'write',
    routes: ['POST /api/v1/workflows'],
    handler: async (body, { backend }) =>
      json(await ok(backend.POST('/api/v1/workflows', { body }), `register flow ${body.name}`)),
  }),

  defineTool({
    name: 'check_flow_script',
    label: 'Check a flow script',
    description:
      'Type-check a flow script as register_flow would, without registering it: no version, no commit. ' +
      'Answers {problems}, each with its 1-based `line` (null for the whole script) and `message`; empty when ' +
      'register_flow would accept it. With `inputs_schema`, the schema is checked too (problems with `file` ' +
      'inputs.json) and `inputs()` is typed by it.',
    input: z.object({ script: z.string().min(1).max(65_536), inputs_schema: inputsSchema.optional() }),
    risk: 'read',
    routes: ['POST /api/v1/workflow-script/check'],
    handler: async (body, { backend }) =>
      json(await ok(backend.POST('/api/v1/workflow-script/check', { body }), 'check flow script')),
  }),

  defineTool({
    name: 'list_flows',
    label: 'List flows',
    description:
      'The registered flows, each at its newest version (no script; get_flow has it), with its ' +
      '`display_name` and `description` (null when unset: call it by its `name`). Archived and deleted ' +
      'flows only with `include_archived`, each with `archived_at`/`archived_by` or `deleted_at`/`deleted_by`.' +
      PAGED,
    input: z.object({
      include_archived: z.boolean().optional().describe('Also list archived and deleted flows'),
      ...pageInput,
    }),
    risk: 'read',
    routes: ['GET /api/v1/workflows'],
    handler: async ({ include_archived, ...args }, { backend }) => {
      const query = include_archived ? { archived: true } : {}
      const items = await ok(backend.GET('/api/v1/workflows', { params: { query } }), 'list flows')
      return json(page(items, { include_archived, ...args }, (item) => item.id, 'list_flows'))
    },
  }),

  defineTool({
    name: 'archive_flow',
    label: 'Archive a flow',
    description:
      'Archive a flow, every version of it: it leaves the Flows list (list_flows shows it with ' +
      '`include_archived`) and no run of it starts until unarchive_flow. Runs already started keep running, ' +
      'and finished runs keep their script. Reversible.',
    input: z.object({ name: flowName }),
    risk: 'write',
    routes: ['POST /api/v1/workflows/names/{name}/archive'],
    handler: async ({ name }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/workflows/names/{name}/archive', { params: { path: { name } } }),
          `archive flow ${name}`,
        ),
      ),
  }),

  defineTool({
    name: 'unarchive_flow',
    label: 'Unarchive a flow',
    description: 'Unarchive a flow: it is listed again, and its versions start again.',
    input: z.object({ name: flowName }),
    risk: 'write',
    routes: ['POST /api/v1/workflows/names/{name}/unarchive'],
    handler: async ({ name }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/workflows/names/{name}/unarchive', { params: { path: { name } } }),
          `unarchive flow ${name}`,
        ),
      ),
  }),

  defineTool({
    name: 'delete_flow',
    label: 'Delete a flow',
    description:
      "Delete a flow: one commit removing its script from the flows' git history, which keeps every version. " +
      'Nothing new starts; runs in progress keep running the version they started, and finished runs still ' +
      'show the script they ran. restore_flow_version on one of its versions (list_flow_versions) brings it ' +
      'back as its next version. Needs a human approval. `message` and `body` name the commit.',
    input: z.object({ name: flowName, ...commitMessage }),
    risk: 'outward',
    routes: ['DELETE /api/v1/workflows/names/{name}'],
    summarize: ({ name }) => `Delete the flow "${name}" (its history keeps every version)`,
    handler: async ({ name, ...message }, { backend }) =>
      json(
        await ok(
          backend.DELETE('/api/v1/workflows/names/{name}', {
            params: { path: { name } },
            body: messageBody(message),
          }),
          `delete flow ${name}`,
        ),
      ),
  }),

  defineTool({
    name: 'update_flow_details',
    label: "Edit a flow's name or description",
    description:
      "Edit a flow's display name (free text shown in place of its `name`, which stays its id) or its Markdown " +
      "description. Omitted fields are unchanged; an empty string clears one. One commit in the flow's history " +
      '(`message` and `body` name it), not a new version: every version shows the new details. Answers the ' +
      'details and the `commit` (null when nothing changed).',
    input: z.object({ name: flowName, ...flowDetails, ...commitMessage }),
    risk: 'write',
    routes: ['PATCH /api/v1/workflows/names/{name}'],
    handler: async ({ name, display_name, description, message, body }, { backend }) =>
      json(
        await ok(
          backend.PATCH('/api/v1/workflows/names/{name}', {
            params: { path: { name } },
            body: {
              display_name: display_name ?? null,
              description: description ?? null,
              message: message ?? null,
              body: body ?? null,
            },
          }),
          `update details of flow ${name}`,
        ),
      ),
  }),

  defineTool({
    name: 'get_flow',
    label: 'Read a flow',
    description: "One flow version, with its script and its flow's `display_name` and `description`.",
    input: z.object({ definition_id: definitionId }),
    risk: 'read',
    routes: ['GET /api/v1/workflows/{definition_id}'],
    handler: async ({ definition_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/workflows/{definition_id}', { params: { path: { definition_id } } }),
          `get flow ${definition_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'list_flow_versions',
    label: "List a flow's versions",
    description:
      "A flow's history, newest first, from git: each version's id, commit, version number, message (and body) and who " +
      'made it (a person, or an agent with its principal and session). Pass a version id to get_flow or ' +
      'start_flow_run.' +
      PAGED,
    input: z.object({ name: flowName, ...pageInput }),
    risk: 'read',
    routes: ['GET /api/v1/workflows/names/{name}/versions'],
    handler: async ({ name, ...args }, { backend }) => {
      const items = await ok(
        backend.GET('/api/v1/workflows/names/{name}/versions', {
          params: { path: { name }, query: { limit: 500 } },
        }),
        `list versions of flow ${name}`,
      )
      return json(page(items, { name, ...args }, (item) => item.commit, 'list_flow_versions'))
    },
  }),

  defineTool({
    name: 'get_flow_version_source',
    label: "Read a flow's script at a version",
    description: "A flow's script at one of its versions, by commit.",
    input: z.object({ name: flowName, commit: flowCommit }),
    risk: 'read',
    routes: ['GET /api/v1/workflows/names/{name}/versions/{commit}/source'],
    handler: async ({ name, commit }, { backend }) =>
      text(
        await ok(
          backend.GET('/api/v1/workflows/names/{name}/versions/{commit}/source', {
            params: { path: { name, commit } },
            parseAs: 'text',
          }),
          `get flow ${name}@${commit}`,
        ),
      ),
  }),

  defineTool({
    name: 'diff_flow_version',
    label: 'Compare a flow version with the last',
    description:
      "The unified diff of a flow's script at a version against the version before it, or against `base` " +
      '(another of its versions) when given.',
    input: z.object({ name: flowName, commit: flowCommit, base: flowCommit.optional() }),
    risk: 'read',
    routes: ['GET /api/v1/workflows/names/{name}/versions/{commit}/diff'],
    handler: async ({ name, commit, base }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/workflows/names/{name}/versions/{commit}/diff', {
            params: { path: { name, commit }, query: { base } },
          }),
          `diff flow ${name}@${commit}`,
        ),
      ),
  }),

  defineTool({
    name: 'restore_flow_version',
    label: 'Restore a flow version',
    description:
      "Restore a flow's script at one of its versions as its newest version: a new commit and version, " +
      'type-checked first, with that version\'s approval timeout (nothing is lost). Runs already started keep ' +
      "the version they ran. The flow's display name and description stay as they are, except for a deleted " +
      'flow, which comes back with the ones it had at that version, in the same commit; `message` and `body` ' +
      'name the commit.',
    input: z.object({ name: flowName, commit: flowCommit, ...commitMessage }),
    risk: 'write',
    routes: ['POST /api/v1/workflows/names/{name}/versions/{commit}/restore'],
    handler: async ({ name, commit, ...message }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/workflows/names/{name}/versions/{commit}/restore', {
            params: { path: { name, commit } },
            body: messageBody(message),
          }),
          `restore flow ${name}@${commit}`,
        ),
      ),
  }),

  defineTool({
    name: 'start_flow_run',
    label: 'Start a flow run',
    description:
      'Start a run of a flow version. Answered at once with the run id (status `starting`): follow it with ' +
      'get_flow_run. The script is checked again first (422 with `problems` if the host functions changed). ' +
      '`approval_timeout` overrides the flow\'s for this run. The run is recorded as started by this session. ' +
      '`grant` proposes what its outward calls may do without asking; it is requested, never approved, until ' +
      'the user approves it on the run page. The run starts at once, and its outward calls wait meanwhile. ' +
      '`inputs` are the run\'s typed inputs, recorded on the run; a Reset replays the same ones. ' +
      '`order_id` names the order the run is for, shown with the run and on the order. Called from a flow ' +
      "run's `tool(...)`, the new run is linked to that run (a child it does not wait on: follow it with " +
      "get_flow_run), and without `grant`, when that run's grant is in force, it gets that grant narrowed to " +
      '`order_id` when given (an existing order), requested for the user to approve, its limits as they are; ' +
      'when ScadBuddy itself passes it on, it is approved, each rule with a limit kept with `max_calls` 0 (it ' +
      'matches, and admits nothing). A run with no grant in force passes none on.',
    input: z.object({
      definition_id: definitionId,
      approval_timeout: approvalTimeout.optional(),
      grant: grantSpec.optional(),
      inputs: runInputs.optional(),
      order_id: z
        .string()
        .regex(ORDER_ID)
        .optional()
        .describe('The order the run is for'),
    }),
    risk: 'write',
    routes: ['POST /api/v1/workflows/{definition_id}/runs'],
    handler: async ({ definition_id, approval_timeout, grant, inputs, order_id }, ctx) => {
      // One key for this call, re-sent after an answer that never came, so a re-send reaches the same run.
      const headers = { 'Idempotency-Key': idempotencyKey(ctx) }
      const what = `start flow ${definition_id}`
      const sent = await answered(
        ctx,
        () =>
          ctx.backend.POST('/api/v1/workflows/{definition_id}/runs', {
            params: { path: { definition_id } },
            body:
              approval_timeout === undefined && grant === undefined && inputs === undefined && order_id === undefined
                ? null
                : {
                    ...(approval_timeout === undefined ? {} : { approval_timeout }),
                    ...(grant === undefined ? {} : { grant }),
                    ...(inputs === undefined ? {} : { inputs }),
                    ...(order_id === undefined ? {} : { order_id }),
                  },
            headers,
          }),
        what,
        ' It may have started anyway: check list_flow_runs before trying again.',
      )
      return json(await ok(Promise.resolve(sent), what))
    },
  }),

  defineTool({
    name: 'revoke_flow_grant',
    label: "Revoke a flow run's grant",
    description:
      "Revoke a flow run's grant, for a run this principal started: final, and the run goes on, its next " +
      'outward call waiting for a decision. Revoking only takes authority away; approving a grant is the ' +
      "user's alone.",
    input: z.object({ run_id: runId }),
    risk: 'write',
    routes: ['POST /api/v1/workflow-runs/{run_id}/grant/revoke'],
    handler: async ({ run_id }, { backend }) =>
      json(
        await ok(
          backend.POST('/api/v1/workflow-runs/{run_id}/grant/revoke', { params: { path: { run_id } } }),
          `revoke the grant of flow run ${run_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'list_flow_runs',
    label: 'List flow runs',
    description:
      'Flow runs, newest first: each with its status (running, waiting, succeeded, failed, terminated), steps ' +
      '(one per host call) and result. Filter by flow version or by the agent session that started them; the ' +
      '200 newest match.' +
      PAGED,
    input: z.object({
      definition_id: definitionId.optional(),
      session: z.string().min(1).max(64).optional(),
      ...pageInput,
    }),
    risk: 'read',
    routes: ['GET /api/v1/workflow-runs'],
    handler: async (args, { backend }) => {
      const query = { definition_id: args.definition_id, session: args.session, limit: 200 }
      const items = await ok(backend.GET('/api/v1/workflow-runs', { params: { query } }), 'list flow runs')
      return json(page(items, args, (item) => item.id, 'list_flow_runs'))
    },
  }),

  defineTool({
    name: 'get_flow_run',
    label: 'Read a flow run',
    description:
      'One flow run: its record, and `pending`, what it waits on now (a question for a person, or an approval). ' +
      'People approve on the Workflows page, never through a tool. A question whose `people_only` is false may be ' +
      "answered with answer_flow_question when the user's setting flow_answerers or the run's approved grant allows it. To go back to an " +
      'earlier point, see preview_flow_reset.',
    input: z.object({ run_id: runId }),
    risk: 'read',
    routes: ['GET /api/v1/workflow-runs/{run_id}'],
    handler: async ({ run_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/workflow-runs/{run_id}', { params: { path: { run_id } } }),
          `get flow run ${run_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'preview_flow_reset',
    label: 'Preview a flow run reset',
    description:
      'What resetting a flow run to an earlier point would send again: its outward calls (queue_print, arrange, an outward tool, an agent turn that made one) ' +
      'after `event_id`, a completed workflow task of the run\'s Temporal history after its script started ' +
      '(`valid`; get_flow_reset_points lists them). Every host call after the point runs again; answers and approvals after it are undone. ' +
      'Pass the answer\'s `as_of_event_id` and `workflow_run_id` to reset_flow_run.',
    input: z.object({ run_id: runId, event_id: z.number().int().min(1) }),
    risk: 'read',
    routes: ['GET /api/v1/workflow-runs/{run_id}/reset-preview'],
    handler: async ({ run_id, event_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/workflow-runs/{run_id}/reset-preview', {
            params: { path: { run_id }, query: { event_id } },
          }),
          `preview reset of flow run ${run_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'get_flow_reset_points',
    label: "List a flow run's reset points",
    description:
      'Every point a Reset of a flow run takes (`event_id`s of its current execution, oldest first), each with ' +
      '`first_step`, the seq of the first step a Reset there runs again or reopens (null: none). Preview one ' +
      'with preview_flow_reset before reset_flow_run.',
    input: z.object({ run_id: runId }),
    risk: 'read',
    routes: ['GET /api/v1/workflow-runs/{run_id}/reset-points'],
    handler: async ({ run_id }, { backend }) =>
      json(
        await ok(
          backend.GET('/api/v1/workflow-runs/{run_id}/reset-points', { params: { path: { run_id } } }),
          `reset points of flow run ${run_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'reset_flow_run',
    label: 'Reset a flow run',
    description:
      'Reset a flow run to `event_id` (Temporal Reset): it continues from there on the current code, and every ' +
      'host call after the point runs again, its outward ones as new prints or arranges. Refused (409, with the ' +
      'new preview) when outward calls landed after the preview\'s `as_of_event_id`, or another Reset replaced ' +
      'its `workflow_run_id`. Needs a human approval.',
    input: z.object({
      run_id: runId,
      event_id: z.number().int().min(1),
      as_of_event_id: z.number().int().min(0).describe('From preview_flow_reset'),
      workflow_run_id: z.string().min(1).max(64).describe('From preview_flow_reset'),
    }),
    risk: 'outward',
    routes: ['POST /api/v1/workflow-runs/{run_id}/reset'],
    summarize: ({ run_id, event_id }) => `Reset flow run ${run_id} to event ${event_id}`,
    handler: async ({ run_id, event_id, as_of_event_id, workflow_run_id }, ctx) =>
      json(
        await command(ctx, `reset flow run ${run_id}`, (headers) =>
          ctx.backend.POST('/api/v1/workflow-runs/{run_id}/reset', {
            params: { path: { run_id } },
            body: { event_id, as_of_event_id, workflow_run_id },
            headers,
          }),
        ),
      ),
  }),

  defineTool({
    name: 'answer_flow_question',
    label: "Answer a flow's question",
    description:
      "Answer a flow run's question (#7471): one with a `task` (a `prompt`, or a `wait_for_human` since #8062, " +
      "whose one field is `answer`) with an object of the task's fields, an older `wait_for_human` with no " +
      "`task` with a text (get_flow_run's `pending` names the call and its `task`). A text for a question with " +
      "a task is sent as its `answer` field. Allowed only when the user's " +
      "setting flow_answerers, or the run's approved grant (`answers`), names this session (or its MCP token) and " +
      'the question is not `people_only`; else a ' +
      '403 says why. The first answer wins: a later one is told that it was answered already. Not for flow runs.',
    input: z.object({
      run_id: runId,
      call_id: z.string().uuid().describe("The question's call id, from get_flow_run's `pending`"),
      answer: z
        .union([z.string().min(1).max(10_000), z.record(z.string(), z.unknown())])
        .describe("An object of the task's fields; a text for a wait_for_human with no task"),
    }),
    risk: 'outward',
    routes: ['POST /api/v1/workflow-runs/{run_id}/answer', 'GET /api/v1/tasks/{task_id}', 'POST /api/v1/tasks/{task_id}/answer'],
    summarize: ({ run_id, call_id }) => `Answer question ${call_id} of flow run ${run_id}`,
    handler: async ({ run_id, call_id, answer }, ctx) => {
      // A prompt's task, or a wait_for_human's since #8062: its id is the call's.
      const found = await ctx.backend.GET('/api/v1/tasks/{task_id}', { params: { path: { task_id: call_id } } })
      if (typeof answer === 'string' && found.response.status === 404) {
        // A wait_for_human from before #8062: it has no task, and takes a text.
        return json(
          await command(ctx, `answer flow run ${run_id}`, (headers) =>
            ctx.backend.POST('/api/v1/workflow-runs/{run_id}/answer', {
              params: { path: { run_id } },
              body: { call_id, answer },
              headers,
            }),
          ),
        )
      }
      // Only one of this run's.
      const task = await ok(Promise.resolve(found), `get task ${call_id}`)
      if (task.run_id !== run_id) throw new ToolError(`task ${call_id} is not a question of flow run ${run_id}`)
      return json(
        await command(ctx, `answer task ${call_id}`, (headers) =>
          ctx.backend.POST('/api/v1/tasks/{task_id}/answer', {
            params: { path: { task_id: call_id } },
            // A text is the answer of a wait_for_human's one field, as an agent sent it before #8062.
            body: { answer: typeof answer === 'string' ? { answer } : answer },
            headers,
          }),
        ),
      )
    },
  }),

  defineTool({
    name: 'escalation_respond',
    label: "Answer a flow run's escalation",
    description:
      "Answer a flow run's call that is outside the run's grant and waits for this session, because this session " +
      'started the run (#2482). `deny` stops it; `pass_up` sends it on to the person unchanged. Those two are ' +
      'the answers to every call. `narrow` is only for a `flow:` id (a run\'s own queue_print or arrange); a ' +
      '`durable:` id, a child session\'s call, refuses it. It replaces the request with a smaller one of the same ' +
      'call, fewer copies, plates or objects, which runs if the grant admits it and goes to the person as a ' +
      'proposal if not. Nothing here approves a call: only the person does. Works only in a turn of the session ' +
      'that started the run, while it waits there.',
    input: z.object({
      request_id: z.string().min(1).max(300).describe('The waiting call, as the escalation message names it'),
      action: z.enum(ESCALATION_ACTIONS),
      input: z.record(z.string(), z.unknown()).optional().describe('For `narrow`: the call\'s narrowed request'),
      reason: z.string().min(1).max(1000).optional().describe('Why, for the record and the person'),
    }),
    risk: 'write',
    routes: ['POST /api/v1/workflow-runs/{run_id}/escalations/{call_id}'],
    summarize: ({ request_id, action }) => `${action.replace('_', ' ')} ${request_id}`,
    handler: async ({ request_id, action, input, reason }, ctx) => {
      // The caller is the session this turn runs in (ctx.session, set by the session
      // manager or the session's workflow), never anything the call names.
      if (ctx.session === undefined || !isUuid(ctx.session)) {
        throw new ToolError('only a turn of the session that started the run answers for it')
      }
      const parsed = parseRequestId(request_id)
      if (parsed?.store === 'flow') {
        // A run's own call: the backend authorises it against the run's `started_by`
        // and the session's owner now, from the author headers ctx.backend carries.
        const path = { run_id: parsed.runId, call_id: parsed.callId }
        return json(
          await command(ctx, `${action} flow call ${request_id}`, (headers) =>
            ctx.backend.POST('/api/v1/workflow-runs/{run_id}/escalations/{call_id}', {
              params: { path },
              body: { action, ...(input === undefined ? {} : { input }), ...(reason === undefined ? {} : { reason }) },
              headers,
            }),
          ),
        )
      }
      if (!ctx.sessions) throw new ToolError('escalations are not set up in this process')
      try {
        return json(await ctx.sessions.escalations.respond({ principal: ctx.principal, session: ctx.session }, request_id, action, { reason }))
      } catch (err) {
        if (err instanceof EscalationError) throw new ToolError(err.message)
        throw err
      }
    },
  }),
]
