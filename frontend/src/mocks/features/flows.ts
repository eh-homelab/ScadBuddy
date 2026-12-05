import { HttpResponse, http } from 'msw'
import type {
  FlowDefinition,
  FlowGrantSpec,
  FlowGrantView,
  FlowHostInterface,
  FlowScriptProblem,
  FlowPending,
  FlowQueueEntry,
  FlowResetPoints,
  FlowResetPreview,
  FlowRun,
  FlowRunView,
  FlowState,
  FlowStep,
} from '../../api/types'
import { changeFlowTrigger, requestedTriggers } from './flowTriggers'
import { onTaskAnswered, PROMPT_TASK_ID, taskQuestion } from './tasks'
import { announceNeedsYou, emitRealtime } from '../realtime'
// A cycle (`purchasing.ts` imports `tasks.ts`, which reaches it back): only inside functions.
import { invoiceImportAnswered, invoiceImportStarted, type ImportRun } from './purchasing'

/**
 * #1057 — flow runs (backend `api/flows.py`): the list, one run's view, and a person's
 * answer and decision. An answer or decision to a call no longer waiting is the
 * backend's 409 `stale-entry`. Every answer, decision, start, reset and delete is kept,
 * with its `Idempotency-Key`, for tests (`flowRequests`).
 *
 * #2350 — the registered flows (`GET /workflows`, newest of each name; `GET /workflows/{id}`;
 * #2503's `GET /workflows/names/{name}/versions`), a run started
 * from one, a run forgotten, and its reset points, preview and Reset. A step's reset
 * point is its `history_length + 1`, which runs it and every later step again; one more
 * after the last ended step runs none again.
 *
 * #2481 — a run's grant: in the run's view, started with one from the browser (approved
 * as sent), and a person's approve (as requested, or the edited spec), decline and
 * revoke; a second decision is the backend's 409 `flow-grant-state`. `run-ask` (an
 * agent's start) carries a requested grant and `run-done` an approved one with uses.
 *
 * #2487 — the editor: Save (`POST /workflows`, a new version), the check that stores
 * nothing, the host functions it completes, a version's source by commit, and Restore.
 * The check here is a stand-in for the server's: a call to a name that is not a host
 * function, or `sleep` given a string, is a problem on its line.
 *
 * #2483 — typed inputs: `coasters` declares an inputs schema (`COASTER_INPUTS`). A start
 * checks its `inputs` as the backend does, roughly (required, a number's bounds, no
 * unknown input; a 422 `flow-inputs` otherwise), fills in the defaults and records them
 * on the run. A flow without a schema refuses any input. Save and the check take
 * `inputs_schema`; one whose `type` is not `object` is a problem in `inputs.json`.
 *
 * #2485 — a flow archived (`POST /workflows/names/{name}/archive`, `unarchive`) or deleted
 * (`DELETE /workflows/names/{name}`): hidden from `GET /workflows` unless `?archived=true`,
 * and its starts refused (409 `flow-archived`, `flow-deleted`). A new version brings a
 * deleted flow back; its versions and their scripts stay readable throughout.
 *
 * #7364 — `run-prompt` waits on a prompt: its task is `tasks.ts`'s, and an answer to it
 * moves the run on.
 *
 * #8774 — the built-in `invoice-import` flow is registered, as the inventory component
 * registers it at the API's start. What its run does is `purchasing.ts`'s
 * (`invoiceImportStarted`, `invoiceImportAnswered`).
 */

const at = (minutes: number) => new Date(Date.UTC(2026, 9, 10, 9, minutes)).toISOString()
const STALE = 'https://scadbuddy.dev/problems/stale-entry'

function step(seq: number, fn: string, status: FlowStep['status'], ended = true): FlowStep {
  return {
    seq,
    fn,
    call_id: `call-${seq}`,
    status,
    outward: fn === 'queue_print',
    started_at: at(seq),
    ended_at: ended ? at(seq + 1) : null,
    history_length: 10 * seq,
    ended_history_length: ended ? 10 * seq + 5 : null,
  }
}

const SWAP_SCRIPT = `async def main():
    # Render the box, then ask before swapping the colour.
    await render("box", {"width": 20})
    answer = await wait_for_human("Swap to pink?", 600)
    return answer["answer"]
`

function definition(id: string, name: string, version: number, script: string, minutes: number): FlowDefinition {
  return {
    id,
    name,
    version,
    commit: `c0ffee${version}`.padEnd(40, '0'),
    approval_timeout_s: null,
    created_by: { kind: 'agent', principal: 'p', session: 'sess-1' },
    created_at: at(minutes),
    script,
  }
}

export const COASTER_INPUTS = {
  type: 'object',
  properties: {
    slug: { type: 'string', title: 'Template', description: 'The template to render' },
    copies: { type: 'integer', title: 'Copies', minimum: 1, maximum: 12, default: 2 },
    colour: { type: 'string', title: 'Colour', enum: ['red', 'blue'], default: 'red' },
    dry_run: { type: 'boolean', title: 'Dry run', default: false },
    plates: { type: 'array', title: 'Plates', items: { type: 'integer' }, default: [1] },
  },
  required: ['slug'],
}

const COASTER_SCRIPT = `async def main():
    i = await inputs()
    for plate in i["plates"]:
        await render(i["slug"], {"plate": plate, "colour": i["colour"]})
    return i["copies"]
`

/** #9833 — inputs that take a scanned spool: a scan of one offers `weigh-spool`, its weight still to type. */
export const WEIGH_INPUTS = {
  type: 'object',
  properties: {
    spool: { type: 'string', title: 'Spool', 'x-sb-widget': 'scan', expects: { kinds: ['spool'] } },
    grams: { type: 'number', title: 'Weight (g)', minimum: 0 },
  },
  required: ['spool', 'grams'],
}

/** #9833 — inputs that take a scanned place and nothing else: a scan of one starts `count-shelf` at a tap. */
export const SHELF_INPUTS = {
  type: 'object',
  properties: { shelf: { type: 'string', title: 'Shelf', 'x-sb-widget': 'entity', kind: 'location' } },
  required: ['shelf'],
}

/** #8774 — the built-in `invoice-import` flow's inputs (`backend/scadbuddy/inventory/invoice_import_flow.py` `INPUTS_SCHEMA`). */
export const INVOICE_IMPORT_INPUTS = {
  type: 'object',
  properties: {
    invoice_id: { type: 'string', title: 'Invoice', description: "The draft invoice's id", minLength: 36, maxLength: 36 },
    // #8778: the receive mode.
    receive: { type: 'boolean', title: 'Receive by RFID', default: false },
  },
  required: ['invoice_id'],
  additionalProperties: false,
}

/** The id of the built-in `invoice-import` flow's one version. */
export const INVOICE_IMPORT_FLOW_ID = 'def-invoice-import'
const INVOICE_IMPORT = 'invoice-import'

function defaultDefinitions(): FlowDefinition[] {
  return [
    {
      ...definition(INVOICE_IMPORT_FLOW_ID, 'invoice-import', 1, 'async def main():\n    return await inputs()\n', 0),
      created_by: { kind: 'builtin', name: 'invoice-import' },
      inputs_schema: INVOICE_IMPORT_INPUTS,
    },
    { ...definition('def-coasters', 'coasters', 1, COASTER_SCRIPT, 0), inputs_schema: COASTER_INPUTS },
    {
      ...definition('def-weigh', 'weigh-spool', 1, 'async def main():\n    i = await inputs()\n    return i["grams"]\n', 2),
      inputs_schema: WEIGH_INPUTS,
    },
    {
      ...definition('def-count-shelf', 'count-shelf', 1, 'async def main():\n    i = await inputs()\n    return i["shelf"]\n', 2),
      inputs_schema: SHELF_INPUTS,
    },
    definition('def-swap', 'swap', 1, SWAP_SCRIPT, 0),
    definition('def-plates-1', 'plates', 1, 'async def main():\n    return 1\n', 0),
    {
      ...definition('def-plates-2', 'plates', 2, 'async def main():\n    await queue_print({"output_id": "o1"}, PLAN)\n', 1),
      created_by: { kind: 'browser' },
    },
  ]
}

function run(id: string, fields: Partial<FlowRun>): FlowRun {
  return {
    id,
    definition_id: 'def-swap',
    version: 1,
    name: 'swap',
    status: 'running',
    waiting_on: [],
    steps: [],
    result: null,
    result_value: null,
    result_truncated: false,
    approval_timeout_s: 0,
    workflow_id: `flow-${id}`,
    workflow_run_id: `wr-${id}`,
    started_by: { kind: 'browser' },
    created_at: at(0),
    updated_at: at(0),
    ...fields,
  }
}

function defaults(): FlowRun[] {
  return [
    run('run-ask', {
      status: 'waiting',
      steps: [step(1, 'render', 'succeeded'), step(2, 'wait_for_human', 'running', false)],
      waiting_on: [{ call_id: 'call-2', kind: 'answer', fn: 'wait_for_human', prompt: 'Swap to pink?', since: at(2), proposed: false, hops: [] }],
      started_by: { kind: 'agent', principal: 'p', session: 'sess-1' },
      created_at: at(3),
    }),
    run('run-print', {
      definition_id: 'def-plates-2',
      name: 'plates',
      version: 2,
      status: 'waiting',
      steps: [step(1, 'queue_print', 'running', false)],
      waiting_on: [{ call_id: 'call-1', kind: 'approval', fn: 'queue_print', since: at(1), hop: 'person', proposed: false, hops: [] }],
      created_at: at(2),
    }),
    run('run-done', {
      status: 'succeeded',
      steps: [step(1, 'render', 'succeeded'), step(2, 'queue_print', 'succeeded'), step(3, 'sleep', 'succeeded')],
      result: 'result: 7',
      result_value: 7,
      created_at: at(1),
    }),
    // #2482: a run started from a session, one call at its starter session and one
    // narrowed by it, waiting at the person as a proposal.
    run('run-escalated', {
      status: 'waiting',
      steps: [
        { ...step(1, 'queue_print', 'running', false), call_id: 'call-parent' },
        { ...step(2, 'arrange', 'running', false), call_id: 'call-narrowed' },
      ],
      waiting_on: [
        {
          call_id: 'call-parent',
          kind: 'approval',
          fn: 'queue_print',
          since: at(1),
          hop: 'parent',
          hop_until: at(11),
          reason: 'print limit reached',
          proposed: false,
          hops: [{ hop: 'parent', action: 'parked', actor: 'flow', at: at(1), reason: 'print limit reached' }],
        },
        {
          call_id: 'call-narrowed',
          kind: 'approval',
          fn: 'arrange',
          since: at(2),
          hop: 'person',
          reason: 'no rule admits it',
          proposed: true,
          hops: [
            { hop: 'parent', action: 'parked', actor: 'flow', at: at(2), reason: 'no rule admits it' },
            { hop: 'parent', action: 'narrow', actor: 'session:sess-escalated', at: at(3), reason: 'no rule admits it' },
            { hop: 'person', action: 'pass_up', actor: 'system', at: at(3) },
          ],
        },
      ],
      started_by: { kind: 'agent', principal: 'p', session: 'sess-escalated' },
      created_at: at(4),
    }),
    // #2483: a run of a flow with inputs, recorded with its defaults filled in.
    run('run-coasters', {
      definition_id: 'def-coasters',
      name: 'coasters',
      status: 'succeeded',
      steps: [step(1, 'render', 'succeeded')],
      result: 'result: 2',
      result_value: 2,
      inputs: { slug: 'coaster', copies: 2, colour: 'red', dry_run: false, plates: [1] },
      created_at: at(0),
    }),
    // #7364: a run that waits on a typed question.
    run('run-prompt', {
      status: 'waiting',
      steps: [step(1, 'render', 'succeeded'), { ...step(2, 'prompt', 'running', false), call_id: PROMPT_TASK_ID }],
      waiting_on: [
        {
          call_id: PROMPT_TASK_ID,
          kind: 'answer',
          fn: 'prompt',
          prompt: 'Where do we send the pickup note?',
          since: at(2),
          proposed: false,
          hops: [],
        },
      ],
      created_at: at(0),
    }),
  ]
}

const HOUR = 3_600_000
const GRANT_STATE = 'https://scadbuddy.dev/problems/flow-grant-state'

function grant(id: string, fields: Partial<FlowGrantView>): FlowGrantView {
  return {
    id,
    status: 'approved',
    spec: { expires_at: new Date(Date.now() + 24 * HOUR).toISOString(), sessions: false, ask_starter_session: true, rules: [] },
    used: {},
    requested_by: { kind: 'browser' },
    approved_by: 'browser',
    approved_at: at(0),
    revoked_by: null,
    revoked_at: null,
    expires_at: null,
    created_at: at(0),
    in_force: true,
    expired: false,
    uses: [],
    released: [],
    ...fields,
  }
}

function defaultGrants(): Map<string, FlowGrantView> {
  const expires = new Date(Date.now() + 24 * HOUR).toISOString()
  return new Map([
    [
      'run-ask',
      grant('grant-ask', {
        status: 'requested',
        spec: {
          expires_at: expires,
          sessions: false,
          ask_starter_session: true,
          rules: [{ fn: 'queue_print', printers: [1], models: ['name-keychain'], max_prints: 12, max_calls: 12 }],
        },
        requested_by: { kind: 'agent', principal: 'p', session: 'sess-1' },
        approved_by: null,
        approved_at: null,
        in_force: false,
      }),
    ],
    [
      'run-done',
      grant('grant-done', {
        spec: {
          expires_at: expires,
          sessions: true,
          ask_starter_session: true,
          rules: [
            { fn: 'queue_print', printers: [1, 2], max_prints: 4, max_filament_g: 200 },
            { fn: 'tool', tool: 'send_to_bambuddy', max_calls: 2 },
          ],
        },
        expires_at: expires,
        used: { '0': { prints: 1, filament_g: 12.5, calls: 1 } },
        uses: [
          {
            request_id: 'req-1',
            fn: 'queue_print',
            tool: null,
            rule_index: 0,
            prints: 1,
            filament_g: 12.5,
            session_id: null,
            created_at: at(2),
          },
        ],
      }),
    ],
  ])
}

let runs = defaults()
let grants = defaultGrants()
let definitions = defaultDefinitions()
let started = 0
/** #2485: each archived or deleted flow's state, by name. */
const states = new Map<string, FlowState>()
/** #3186: each flow's display name and description (`<name>/flow.json`), by name. */
const details = new Map<string, { display_name: string | null; description: string | null }>()
/** #3186: each version's commit message and body, by version id; a default without one. */
const messages = new Map<string, { message: string; body: string | null }>()
/** Runs whose next Reset is refused: outward calls landed since the preview. */
const moved = new Set<string>()
/** Runs whose view says the workflow did not answer (`live: false`). */
const offline = new Set<string>()
/** #4445: each parked call's line from ScadBuddy's records and its bound hash, by `<run>:<call>`. */
const summaries = new Map<string, { summary: string; bound_hash: string }>()
/** Runs that exist only as an accepted start (`starting`, no row yet). */
const starting = new Set<string>()
let requests: { path: string; key: string | null; body: Record<string, unknown> }[] = []
/** #2482: each run's child sessions' calls, as the agent's queue read lists them. */
const children = new Map<string, Extract<FlowQueueEntry, { source: 'child' }>[]>()
function defaultChildren(): void {
  children.set('run-escalated', [
    {
      source: 'child',
      id: 'durable:sess-child:wr-child:toolu_1',
      kind: 'approval',
      session_id: 'sess-child',
      tool: 'print_output',
      summary: 'print box on printer 5',
      input_hash: 'a'.repeat(64),
      hop: 'person',
      hop_until: null,
      reason: 'printer 5 is not in the grant',
      hops: [
        { hop: 'parent', action: 'parked', actor: 'flow', at: at(2), reason: 'printer 5 is not in the grant' },
        { hop: 'parent', action: 'pass_up', actor: 'session:sess-escalated', at: at(3) },
      ],
      created_at: at(2),
      expires_at: at(60),
      expiring: false,
      step: { seq: 3, fn: 'ask_session' },
      reasoning: 'Printer 5 is idle, so I will print the box there.',
    },
  ])
}
defaultChildren()

/** Tests: a run's child sessions' calls as the mock lists them now (#2482). */
export function childEntries(id: string): Extract<FlowQueueEntry, { source: 'child' }>[] {
  return children.get(id) ?? []
}

/** Tests: a run's child sessions' calls in its queue (#2482). */
export function setFlowRunChildren(id: string, next: Extract<FlowQueueEntry, { source: 'child' }>[]): void {
  children.set(id, next)
}

/**
 * Tests: the line the view gives a run's parked call (#4445: a print's registry printer) and
 * the hash an approval must send back; an approval with another is refused 409, as the
 * backend refuses one whose printer was re-linked since the card showed it.
 */
export function setFlowPendingSummary(id: string, callId: string, summary: string, boundHash: string): void {
  summaries.set(`${id}:${callId}`, { summary, bound_hash: boundHash })
}

/** #2477: each run's images, as the view lists them. */
const images = new Map<string, FlowRunView['images']>()
/** #7471 — who answered each run's questions. */
const answered = new Map<string, FlowRunView['answers']>()

/** Tests: who answered run `id`'s questions (#7471). */
export function setFlowAnswers(id: string, answers: FlowRunView['answers']): void {
  answered.set(id, answers)
}
/** One grey pixel, what every image route answers. */
const PIXEL = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGO4AAAA0gDR29kOtwAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))

export function reset(): void {
  runs = defaults()
  grants = defaultGrants()
  definitions = defaultDefinitions()
  started = 0
  moved.clear()
  offline.clear()
  starting.clear()
  summaries.clear()
  images.clear()
  answered.clear()
  children.clear()
  defaultChildren()
  states.clear()
  details.clear()
  messages.clear()
  requests = []
}

/** Tests: a flow's display name and description (#3186). */
export function setFlowDetails(name: string, next: { display_name?: string | null; description?: string | null }): void {
  details.set(name, { display_name: next.display_name ?? null, description: next.description ?? null })
}

/** A flow's details as every read of it carries them. */
function detailsOf(name: string): { display_name: string | null; description: string | null } {
  return details.get(name) ?? { display_name: null, description: null }
}

/** #3186: a save's commit message and body, kept for the version it made. */
function remember(id: string, body: Record<string, unknown>): void {
  const message = typeof body['message'] === 'string' && body['message'].trim() ? body['message'] : null
  if (message) messages.set(id, { message, body: typeof body['body'] === 'string' && body['body'] ? body['body'] : null })
}

/** Tests: a flow archived or deleted, as `GET /workflows?archived=true` lists it. */
export function setFlowState(state: Pick<FlowState, 'name'> & Partial<FlowState>): void {
  states.set(state.name, { ...stateOf(state.name), ...state })
}

/** A version's archive and delete fields, from its flow's state. */
function flags(name: string): Pick<FlowState, 'archived_at' | 'archived_by' | 'deleted_at' | 'deleted_by'> {
  const state = states.get(name)
  return {
    archived_at: state?.archived_at ?? null,
    archived_by: state?.archived_by ?? null,
    deleted_at: state?.deleted_at ?? null,
    deleted_by: state?.deleted_by ?? null,
  }
}

const hidden = (name: string) => Boolean(states.get(name)?.archived_at || states.get(name)?.deleted_at)

function stateOf(name: string): FlowState {
  return states.get(name) ?? { name, archived_at: null, archived_by: null, deleted_at: null, deleted_by: null, deleted_commit: null }
}

function conflict(type: string, detail: string) {
  return HttpResponse.json(
    { type: `https://scadbuddy.dev/problems/${type}`, title: 'Conflict', status: 409, detail },
    { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

/** Tests: the images a run's tool calls returned. */
export function setFlowRunImages(id: string, next: FlowRunView['images']): void {
  images.set(id, next)
}

/** Tests: the runs listed (newest first) and viewed. */
export function setFlowRuns(next: FlowRun[]): void {
  runs = next
}

/** Tests: a run whose live status is unavailable, or one only just started. */
export function setFlowRunOffline(id: string): void {
  offline.add(id)
}
export function setFlowRunStarting(id: string): void {
  starting.add(id)
}

/**
 * #6399 — tests that count only the assistant's requests (its badge, the tab title): no grant
 * waits for a person, neither `run-ask`'s nor `trig-render`'s standing grant.
 */
export function clearFlowGrantRequests(): void {
  grants.delete('run-ask')
  changeFlowTrigger('trig-render', { grant: null })
  announceNeedsYou('flow_grants')
}

/** Tests: a run's grant, as its view shows it; null for none. */
export function setFlowRunGrant(id: string, next: FlowGrantView | null): void {
  if (next) grants.set(id, next)
  else grants.delete(id)
  announceNeedsYou('flow_grants')
}

/** Tests: the registered flow versions. */
export function setFlowDefinitions(next: FlowDefinition[]): void {
  definitions = next
}

/** Tests: the run's next Reset finds outward calls added since its preview (409). */
export function moveFlowRunPastPreview(id: string): void {
  moved.add(id)
}

/** Tests: the run moved on, so what its page shows is no longer waiting. */
export function moveFlowRunOn(id: string): void {
  const found = runs.find((r) => r.id === id)
  if (found) found.waiting_on = []
}

/** A run moves on (its status, what it waits on, its result), as its workflow writes it; its followers hear of it. */
function changeRun(id: string, fields: Partial<FlowRun>): void {
  const found = runs.find((r) => r.id === id)
  if (!found) return
  Object.assign(found, fields, { updated_at: new Date().toISOString() })
  emitRealtime('flow_run.changed', ['workflow-runs', `workflow-run:${id}`], { run_id: id })
}

/** #8774 — a run of the built-in `invoice-import` flow, handed to the purchasing mock, which plays its script. */
function importRun(found: FlowRun): ImportRun {
  return { id: found.id, inputs: found.inputs, change: (fields) => changeRun(found.id, fields) }
}

/** Tests: every answer and decision sent, in order. */
export function flowRequests(): readonly { path: string; key: string | null; body: Record<string, unknown> }[] {
  return requests
}

function view(id: string): FlowRunView | undefined {
  if (starting.has(id)) {
    return { id, status: 'starting', definition_id: 'def-swap', version: 1, name: 'swap', run: null, pending: [], live: false, images: [], answers: [] }
  }
  const found = runs.find((r) => r.id === id)
  if (!found) return undefined
  const pending: FlowPending[] = found.waiting_on.map(({ call_id, kind, fn, prompt, since, hop, hop_until, reason, proposed, hops, people_only }) => ({
    call_id,
    kind,
    fn,
    prompt,
    since,
    hop,
    hop_until,
    reason,
    proposed,
    hops,
    summary: summaries.get(`${id}:${call_id}`)?.summary ?? null,
    bound_hash: summaries.get(`${id}:${call_id}`)?.bound_hash ?? null,
    task: taskQuestion(call_id),
    // #7471: only a script's false opens a question to another answerer.
    people_only: people_only !== false,
  }))
  return {
    id,
    status: found.status,
    definition_id: found.definition_id,
    version: found.version,
    name: found.name,
    display_name: detailsOf(found.name).display_name,
    run: { ...found, display_name: detailsOf(found.name).display_name },
    pending,
    // As the API: an ended run is not read live.
    live: !offline.has(id) && !['succeeded', 'failed', 'terminated'].includes(found.status),
    images: images.get(id) ?? [],
    grant: grants.get(id) ?? null,
    answers: answered.get(id) ?? [],
  }
}

/** A grant route: 404 without a grant, 409 once it is decided (or revoked), else `change`. */
function decideGrant(allowed: (found: FlowGrantView) => boolean, change: (found: FlowGrantView, body: Record<string, unknown>) => void) {
  return async ({ request, params }: { request: Request; params: Record<string, string | readonly string[] | undefined> }) => {
    const body = await keep(request)
    const found = grants.get(String(params['id']))
    if (!found) return notFound('This run has no grant.')
    if (!allowed(found) || found.revoked_at) {
      const state = found.revoked_at ? 'revoked' : found.status
      return HttpResponse.json(
        {
          type: GRANT_STATE,
          title: 'Conflict',
          status: 409,
          detail: `The run's grant is ${state}: a grant is decided once, and revoking it is final.`,
        },
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      )
    }
    change(found, body)
    announceNeedsYou('flow_grants')
    return HttpResponse.json(found)
  }
}

/** The call leaves what the run waits on, and the run moves on. */
function resolve(id: string, callId: string): boolean {
  const found = runs.find((r) => r.id === id)
  if (!found?.waiting_on.some((w) => w.call_id === callId)) return false
  found.waiting_on = found.waiting_on.filter((w) => w.call_id !== callId)
  if (found.waiting_on.length === 0) found.status = 'running'
  return true
}

onTaskAnswered((task) => {
  if (task.run_id === null || !resolve(task.run_id, task.id)) return
  const found = runs.find((r) => r.id === task.run_id)
  if (found?.name === INVOICE_IMPORT) void invoiceImportAnswered(importRun(found), task.answer)
})

/** #4445: backend flows/operations.py PRINTER_CHANGED. */
const PRINTER_CHANGED = 'https://scadbuddy.dev/problems/flow-printer-changed'

function respond(outcome: (body: Record<string, unknown>) => string) {
  return async ({ request, params }: { request: Request; params: Record<string, string | readonly string[] | undefined> }) => {
    const id = String(params['id'])
    const body = (await request.json()) as Record<string, unknown>
    requests.push({ path: new URL(request.url).pathname, key: request.headers.get('Idempotency-Key'), body })
    const bound = summaries.get(`${id}:${String(body['call_id'])}`)?.bound_hash
    if (bound !== undefined && body['approved'] && body['bound_hash'] !== bound) {
      return HttpResponse.json(
        { type: PRINTER_CHANGED, title: 'Conflict', status: 409, detail: 'The printer this call prints on is not the one you were shown. Reload it.' },
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      )
    }
    if (!resolve(id, String(body['call_id']))) {
      return HttpResponse.json(
        { type: STALE, title: 'Conflict', status: 409, detail: 'That question or approval is no longer waiting: the run moved on. Reload it.' },
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      )
    }
    return HttpResponse.json({ run_id: id, call_id: body['call_id'], outcome: outcome(body) })
  }
}

/** A version's commit, as the history route lists it. */
const commitOf = (d: FlowDefinition) => `c0ffee${d.version}`.padEnd(40, '0')

export const FLOW_HOST_FUNCTIONS: FlowHostInterface = {
  functions: [
    {
      name: 'sleep',
      signature: 'async def sleep(seconds: float) -> None',
      parameters: ['seconds'],
      doc: 'Wait `seconds` seconds, durably (a Temporal timer).',
    },
    {
      name: 'wait_for_human',
      signature: 'async def wait_for_human(question: str, timeout_s: int | None=...) -> HumanAnswer',
      parameters: ['question', 'timeout_s'],
      doc: 'Ask a person `question` and wait for the answer, with no limit unless `timeout_s` (at least 10 seconds) sets one.',
    },
    {
      name: 'prompt',
      signature:
        'async def prompt(title: str, schema: dict[str, Any], context: list[dict[str, Any]] | None=..., place: str | None=..., ui: str | None=..., timeout_s: int | None=...) -> dict[str, Any]',
      parameters: ['title', 'schema', 'context', 'place', 'ui', 'timeout_s'],
      doc: 'Ask a person the question `title` and wait for a typed answer.',
    },
    {
      name: 'render',
      signature: 'async def render(slug: str, params: dict[str, Any]) -> RenderResult',
      parameters: ['slug', 'params'],
      doc: 'Render template `slug` with `params` and wait until it settles.',
    },
    {
      name: 'queue_print',
      signature: 'async def queue_print(source: dict[str, Any], request: dict[str, Any]) -> PrintOutcome',
      parameters: ['source', 'request'],
      doc: 'Once a person approves it, slice and queue `source` with `request`.',
    },
    {
      name: 'tool',
      signature: 'async def tool(name: str, args: dict[str, Any]) -> str',
      parameters: ['name', 'args'],
      doc: "Call ScadBuddy's agent tool `name` with `args`; returns its text.",
    },
  ],
  types: [
    { name: 'HumanAnswer', source: 'class HumanAnswer(TypedDict):\n    answer: str' },
    { name: 'RenderResult', source: 'class RenderResult(TypedDict):\n    job_id: str\n    status: str' },
  ],
  tools: [
    { name: 'list_models', tier: 'read' },
    { name: 'send_to_bambuddy', tier: 'outward' },
  ],
}

const CALLABLE = new Set([
  ...FLOW_HOST_FUNCTIONS.functions.map((f) => f.name),
  'inputs',
  'main',
  'print',
  'len',
  'range',
])

/** The stand-in schema check: only that it is an object schema. */
function checkInputsSchema(schema: unknown): FlowScriptProblem[] {
  if (schema == null) return []
  const type = (schema as Record<string, unknown>)['type']
  return type === 'object' ? [] : [{ line: null, message: 'the top level must be {"type": "object"}', file: 'inputs.json' }]
}

type Prop = { type?: string; default?: unknown; minimum?: number; maximum?: number }

/** The stand-in for `resolve_inputs`: the run's inputs with defaults filled in, or its problems. */
function resolveInputs(
  schema: FlowDefinition['inputs_schema'],
  given: Record<string, unknown> | undefined,
): { inputs: Record<string, unknown> | null; problems: string[] } {
  if (!schema) {
    return given && Object.keys(given).length > 0
      ? { inputs: null, problems: ['this flow takes no inputs'] }
      : { inputs: null, problems: [] }
  }
  const properties = (schema['properties'] ?? {}) as Record<string, Prop>
  const required = (schema['required'] ?? []) as string[]
  const values: Record<string, unknown> = { ...given }
  const problems: string[] = []
  for (const name of Object.keys(values)) {
    if (!(name in properties)) problems.push(`inputs: Additional properties are not allowed ('${name}' was unexpected)`)
  }
  for (const [name, prop] of Object.entries(properties)) {
    if (!(name in values) && 'default' in prop) values[name] = prop.default
    if (!(name in values)) {
      if (required.includes(name)) problems.push(`inputs: '${name}' is a required property`)
      else values[name] = null
      continue
    }
    const value = values[name]
    if (typeof value === 'number' && prop.maximum !== undefined && value > prop.maximum) {
      problems.push(`${name}: ${value} is greater than the maximum of ${prop.maximum}`)
    }
    if (typeof value === 'number' && prop.minimum !== undefined && value < prop.minimum) {
      problems.push(`${name}: ${value} is less than the minimum of ${prop.minimum}`)
    }
  }
  return problems.length > 0 ? { inputs: null, problems } : { inputs: values, problems }
}

/** The stand-in check: each line's calls to names nothing defines, and `sleep('…')`. */
export function checkFlowScript(script: string): FlowScriptProblem[] {
  if (new TextEncoder().encode(script).length > 65_536) return [{ line: null, message: 'script is over 64 KiB' }]
  const problems: FlowScriptProblem[] = []
  script.split('\n').forEach((text, i) => {
    if (/^\s*(async\s+)?def\s/.test(text)) return
    for (const [, called] of text.matchAll(/(?<![\w.])([a-z_]\w*)\(/g)) {
      if (called && !CALLABLE.has(called)) {
        problems.push({ line: i + 1, message: `error[unresolved-reference]: Name \`${called}\` used when not defined` })
      }
    }
    if (/\bsleep\(\s*["']/.test(text)) {
      problems.push({ line: i + 1, message: 'error[invalid-argument-type]: Argument to function `sleep` is incorrect' })
    }
  })
  return problems
}

function scriptProblems(problems: FlowScriptProblem[], detail: string) {
  return HttpResponse.json(
    { type: 'https://scadbuddy.dev/problems/flow-script', title: 'Unprocessable Content', status: 422, detail, problems },
    { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

/** A new version of `name`, numbered after its last, as the git history numbers it. */
function addVersion(
  name: string,
  script: string,
  approval: number | null,
  inputsSchema: FlowDefinition['inputs_schema'] = null,
): FlowDefinition {
  const version = (newestFirst(name)[0]?.version ?? 0) + 1
  const created: FlowDefinition = {
    ...definition(`def-${name}-${version}`, name, version, script, 40 + version),
    approval_timeout_s: approval,
    inputs_schema: inputsSchema,
    created_by: { kind: 'browser' },
  }
  definitions = [...definitions, created]
  // A new version brings a deleted flow back.
  const state = states.get(name)
  if (state) states.set(name, { ...state, deleted_at: null, deleted_by: null, deleted_commit: null })
  return { ...created, ...flags(name) }
}

/** A display name or description given: an empty string clears it. Whether either changed. */
function changeDetails(name: string, body: { display_name?: string | null; description?: string | null }): boolean {
  const was = detailsOf(name)
  const field = (given: string | null | undefined, kept: string | null) =>
    given === undefined || given === null ? kept : given.trim() || null
  const now = { display_name: field(body.display_name, was.display_name), description: field(body.description, was.description) }
  if (now.display_name === was.display_name && now.description === was.description) return false
  details.set(name, now)
  return true
}

const newestFirst = (name: string) =>
  definitions.filter((d) => d.name === name).sort((a, b) => b.version - a.version)

const AS_OF = 100

function points(found: FlowRun): FlowResetPoints {
  const ended = found.steps.filter((s) => s.ended_history_length != null)
  const last = ended[ended.length - 1]
  return {
    workflow_run_id: found.workflow_run_id,
    as_of_event_id: AS_OF,
    points: [
      ...found.steps.map((s) => ({ event_id: s.history_length + 1, first_step: s.seq })),
      ...(last ? [{ event_id: (last.ended_history_length ?? 0) + 2, first_step: null }] : []),
    ],
  }
}

function preview(found: FlowRun, eventId: number): FlowResetPreview {
  const point = points(found).points.find((p) => p.event_id === eventId)
  const first = point?.first_step ?? Infinity
  return {
    event_id: eventId,
    workflow_run_id: found.workflow_run_id,
    as_of_event_id: moved.has(found.id) ? AS_OF + 10 : AS_OF,
    valid: point !== undefined,
    calls: found.steps
      .filter((s) => s.outward && s.seq >= first)
      .map((s) => ({ fn: s.fn, call_id: s.call_id, scheduled_event_id: s.history_length + 2 })),
  }
}

const notFound = (detail: string) => HttpResponse.json({ title: 'Not Found', status: 404, detail }, { status: 404 })

async function keep(request: Request): Promise<Record<string, unknown>> {
  const text = request.method === 'DELETE' ? '' : await request.text()
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  requests.push({ path: new URL(request.url).pathname, key: request.headers.get('Idempotency-Key'), body })
  return body
}

export const handlers = [
  // #6399 — the grants waiting for a person (backend `api/flow_triggers.py`
  // `list_flow_grant_requests`): requested run grants of runs not ended, and the triggers'.
  http.get('/api/v1/flow-grant-requests', () => {
    const ended = new Set(['succeeded', 'failed', 'terminated'])
    const asked = runs
      .map((r) => ({ run: r, grant: grants.get(r.id) }))
      .filter(({ run: r, grant: g }) => g?.status === 'requested' && !g.revoked_at && !ended.has(r.status))
      .map(({ run: r, grant: g }) => ({
        run_id: r.id,
        run_status: r.status,
        name: r.name,
        display_name: detailsOf(r.name).display_name ?? null,
        started_by: r.started_by,
        grant: g!,
      }))
    const triggers = requestedTriggers()
    return HttpResponse.json({ runs: asked, triggers, runs_total: asked.length, triggers_total: triggers.length })
  }),
  // As `FlowStates.newest`: each name's newest version only, by name; archived and
  // deleted flows only with `?archived=true`.
  http.get('/api/v1/workflows', ({ request }) => {
    const all = new URL(request.url).searchParams.get('archived') === 'true'
    return HttpResponse.json(
      [...new Set(definitions.map((d) => d.name))]
        .filter((name) => all || !hidden(name))
        .sort()
        .map((name) => {
          const { script: _script, ...summary } = newestFirst(name)[0]!
          return { ...summary, ...detailsOf(name), ...flags(name) }
        }),
    )
  }),
  http.post('/api/v1/workflows/names/:name/archive', async ({ request, params }) => {
    await keep(request)
    const name = String(params['name'])
    if (newestFirst(name).length === 0) return notFound('No such flow.')
    const state = stateOf(name)
    if (!state.archived_at) states.set(name, { ...state, archived_at: at(50), archived_by: { kind: 'browser' } })
    return HttpResponse.json(stateOf(name))
  }),
  http.post('/api/v1/workflows/names/:name/unarchive', async ({ request, params }) => {
    await keep(request)
    const name = String(params['name'])
    if (newestFirst(name).length === 0) return notFound('No such flow.')
    states.set(name, { ...stateOf(name), archived_at: null, archived_by: null })
    return HttpResponse.json(stateOf(name))
  }),
  http.delete('/api/v1/workflows/names/:name', async ({ request, params }) => {
    await keep(request)
    const name = String(params['name'])
    if (newestFirst(name).length === 0) return notFound('No such flow.')
    const state = stateOf(name)
    if (!state.deleted_at) {
      states.set(name, { ...state, deleted_at: at(51), deleted_by: { kind: 'browser' }, deleted_commit: 'de1e7e'.padEnd(40, '0') })
    }
    return HttpResponse.json(stateOf(name))
  }),
  http.get('/api/v1/workflows/names/:name/versions', ({ params }) => {
    const versions = newestFirst(String(params['name']))
    if (versions.length === 0) return notFound('No such flow.')
    return HttpResponse.json(
      versions.map((d, i) => ({
        id: d.id,
        commit: commitOf(d),
        short: `c0ffee${d.version}`,
        version: d.version,
        message: messages.get(d.id)?.message ?? `flow ${d.name} v${d.version}`,
        body: messages.get(d.id)?.body ?? null,
        created_by: d.created_by,
        created_at: d.created_at,
        current: i === 0,
      })),
    )
  }),
  http.post('/api/v1/workflows', async ({ request }) => {
    const body = (await keep(request)) as {
      name: string
      script: string
      approval_timeout?: number | 'never' | null
      inputs_schema?: FlowDefinition['inputs_schema']
      display_name?: string | null
      description?: string | null
    }
    const problems = [...checkInputsSchema(body.inputs_schema), ...checkFlowScript(body.script)]
    if (problems.length > 0) return scriptProblems(problems, 'The script does not type-check.')
    const timeout = body.approval_timeout === 'never' ? 0 : (body.approval_timeout ?? null)
    const created = addVersion(body.name, body.script, timeout, body.inputs_schema ?? null)
    remember(created.id, body)
    changeDetails(body.name, body)
    return HttpResponse.json({ ...created, ...detailsOf(body.name) }, { status: 201 })
  }),
  // #3186: as `FlowHistory.set_details`: an omitted field stays, an empty one clears.
  http.patch('/api/v1/workflows/names/:name', async ({ request, params }) => {
    const body = (await keep(request)) as { display_name?: string | null; description?: string | null }
    const name = String(params['name'])
    if (newestFirst(name).length === 0) return notFound('No such flow.')
    if (stateOf(name).deleted_at) return conflict('flow-deleted', 'This flow was deleted. Restore one of its versions first.')
    const changed = changeDetails(name, body)
    return HttpResponse.json({ name, ...detailsOf(name), commit: changed ? 'de7a115'.padEnd(40, '0') : null })
  }),
  http.post('/api/v1/workflow-script/check', async ({ request }) => {
    const { script, inputs_schema } = (await request.json()) as { script: string; inputs_schema?: unknown }
    return HttpResponse.json({ problems: [...checkInputsSchema(inputs_schema), ...checkFlowScript(script)] })
  }),
  http.get('/api/v1/workflow-script/host-functions', () => HttpResponse.json(FLOW_HOST_FUNCTIONS)),
  http.post('/api/v1/workflow-script/host-functions', async ({ request }) => {
    const { inputs_schema } = (await request.json()) as { inputs_schema?: unknown }
    if (inputs_schema == null || checkInputsSchema(inputs_schema).length > 0) return HttpResponse.json(FLOW_HOST_FUNCTIONS)
    return HttpResponse.json({
      ...FLOW_HOST_FUNCTIONS,
      functions: [
        ...FLOW_HOST_FUNCTIONS.functions,
        {
          name: 'inputs',
          signature: 'async def inputs() -> FlowInputs',
          parameters: [],
          doc: "This run's inputs, as the flow's inputs.json declares them, defaults filled in.",
        },
      ],
      types: [...FLOW_HOST_FUNCTIONS.types, { name: 'FlowInputs', source: 'class FlowInputs(TypedDict):\n    ...' }],
    })
  }),
  http.get('/api/v1/workflows/names/:name/versions/:commit/source', ({ params }) => {
    const found = newestFirst(String(params['name'])).find((d) => commitOf(d) === params['commit'])
    return found
      ? new HttpResponse(found.script, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
      : notFound('No such version of this flow.')
  }),
  http.post('/api/v1/workflows/names/:name/versions/:commit/restore', async ({ request, params }) => {
    const body = await keep(request)
    const found = newestFirst(String(params['name'])).find((d) => commitOf(d) === params['commit'])
    if (!found) return notFound('No such version of this flow.')
    const problems = checkFlowScript(found.script)
    if (problems.length > 0) return scriptProblems(problems, 'That version no longer type-checks.')
    const restored = addVersion(found.name, found.script, found.approval_timeout_s ?? null, found.inputs_schema ?? null)
    remember(restored.id, body)
    return HttpResponse.json({ ...restored, ...detailsOf(found.name) }, { status: 201 })
  }),
  http.get('/api/v1/workflows/:id', ({ params }) => {
    const found = definitions.find((d) => d.id === params['id'])
    return found ? HttpResponse.json({ ...found, ...detailsOf(found.name), ...flags(found.name) }) : notFound('No such flow.')
  }),
  http.post('/api/v1/workflows/:id/runs', async ({ request, params }) => {
    const body = await keep(request)
    const found = definitions.find((d) => d.id === params['id'])
    if (!found) return notFound('No such flow.')
    if (states.get(found.name)?.deleted_at) {
      return conflict('flow-deleted', 'This flow was deleted. Restore one of its versions to run it.')
    }
    if (states.get(found.name)?.archived_at) return conflict('flow-archived', 'This flow is archived. Unarchive it to run it.')
    const { inputs, problems } = resolveInputs(found.inputs_schema, body['inputs'] as Record<string, unknown> | undefined)
    if (problems.length > 0) {
      return HttpResponse.json(
        {
          type: 'https://scadbuddy.dev/problems/flow-inputs',
          title: 'Unprocessable Content',
          status: 422,
          detail: `The run's inputs do not fit the flow's inputs schema: ${problems.join('; ')}`,
          problems,
        },
        { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
      )
    }
    started += 1
    const id = `run-new-${started}`
    const sent = (body['grant'] as FlowGrantSpec | undefined) ?? null
    if (sent) grants.set(id, grant(`grant-new-${started}`, { spec: sent, expires_at: sent.expires_at, approved_at: at(30), created_at: at(30) }))
    runs = [
      run(id, {
        definition_id: found.id,
        name: found.name,
        version: found.version,
        status: 'running',
        created_at: at(30),
        inputs,
      }),
      ...runs,
    ]
    if (found.name === INVOICE_IMPORT) invoiceImportStarted(importRun(runs[0]!))
    return HttpResponse.json({ id, status: 'starting', repeated: false }, { status: 202 })
  }),
  http.delete('/api/v1/workflow-runs/:id', async ({ request, params }) => {
    await keep(request)
    const before = runs.length
    runs = runs.filter((r) => r.id !== params['id'])
    return runs.length < before ? new HttpResponse(null, { status: 204 }) : notFound('No such flow run.')
  }),
  http.get('/api/v1/workflow-runs/:id/reset-points', ({ params }) => {
    const found = runs.find((r) => r.id === params['id'])
    return found ? HttpResponse.json(points(found)) : notFound('No such flow run.')
  }),
  http.get('/api/v1/workflow-runs/:id/reset-preview', ({ request, params }) => {
    const found = runs.find((r) => r.id === params['id'])
    const eventId = Number(new URL(request.url).searchParams.get('event_id'))
    return found ? HttpResponse.json(preview(found, eventId)) : notFound('No such flow run.')
  }),
  http.post('/api/v1/workflow-runs/:id/reset', async ({ request, params }) => {
    const body = await keep(request)
    const found = runs.find((r) => r.id === params['id'])
    if (!found) return notFound('No such flow run.')
    const eventId = Number(body['event_id'])
    if (moved.has(found.id)) {
      const next = preview(found, eventId)
      moved.delete(found.id)
      return HttpResponse.json(
        {
          type: 'https://scadbuddy.dev/problems/flow-reset-changed',
          title: 'Conflict',
          status: 409,
          detail: 'The run made more outward calls since that preview; check the new one.',
          preview: next,
        },
        { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
      )
    }
    const first = points(found).points.find((p) => p.event_id === eventId)?.first_step ?? Infinity
    found.steps = found.steps.filter((s) => s.seq < first)
    found.status = 'running'
    found.result = null
    found.result_value = null
    found.workflow_run_id = `${found.workflow_run_id}-reset`
    return HttpResponse.json({ run_id: found.id, workflow_run_id: found.workflow_run_id, event_id: eventId })
  }),
  http.get('/api/v1/workflow-runs', ({ request }) => {
    const query = new URL(request.url).searchParams
    const session = query.get('session')
    // #4252: the runs an order is for.
    const order = query.get('order_id')
    const definition = query.get('definition_id')
    const listed = runs.filter(
      (r) => (!session || r.started_by['session'] === session) && (!order || r.order_id === order) && (!definition || r.definition_id === definition),
    )
    // As the API's list: no run's `result_value` (`flows/store.py` `_RUN_LISTED`).
    return HttpResponse.json(listed.map((r) => ({ ...r, result_value: null, display_name: detailsOf(r.name).display_name })))
  }),
  http.get('/api/v1/workflow-runs/:id', ({ params }) => {
    const found = view(String(params['id']))
    return found
      ? HttpResponse.json(found)
      : HttpResponse.json({ title: 'Not Found', status: 404, detail: 'No such flow run.' }, { status: 404 })
  }),
  http.get('/api/v1/workflow-runs/:id/images/:name', ({ params }) =>
    (images.get(String(params['id'])) ?? []).some((i) => i.name === params['name'])
      ? new HttpResponse(PIXEL, { headers: { 'Content-Type': 'image/png' } })
      : HttpResponse.json({ title: 'Not Found', status: 404, detail: 'No such image.' }, { status: 404 }),
  ),
  http.post(
    '/api/v1/workflow-runs/:id/grant/approve',
    decideGrant(
      (found) => found.status === 'requested',
      (found, body) => {
        const spec = (body['spec'] as FlowGrantSpec | undefined) ?? found.spec
        Object.assign(found, {
          status: 'approved',
          spec,
          approved_by: 'browser',
          approved_at: new Date().toISOString(),
          expires_at: spec.expires_at,
          in_force: true,
        })
      },
    ),
  ),
  http.post(
    '/api/v1/workflow-runs/:id/grant/decline',
    decideGrant(
      (found) => found.status === 'requested',
      (found) => Object.assign(found, { status: 'declined' }),
    ),
  ),
  http.post(
    '/api/v1/workflow-runs/:id/grant/revoke',
    decideGrant(
      (found) => found.status !== 'declined',
      (found) => Object.assign(found, { revoked_by: 'browser', revoked_at: new Date().toISOString(), in_force: false }),
    ),
  ),
  http.post('/api/v1/workflow-runs/:id/answer', respond(() => 'answered')),
  http.post('/api/v1/workflow-runs/:id/decide', respond((body) => (body['approved'] ? 'approved' : 'denied'))),
  // #2482: the agent's read of a run's one queue (agent src/flows/queue.ts).
  http.get('/api/v1/ai/flow-runs/:id/queue', ({ params }) => {
    const found = runs.find((r) => r.id === params['id'])
    if (!found) return HttpResponse.json({ detail: `no flow run ${String(params['id'])}` }, { status: 404 })
    const own: FlowQueueEntry[] = found.waiting_on.map((w) => {
      const s = found.steps.find((x) => x.call_id === w.call_id)
      return {
        source: 'flow',
        id: `flow:${found.id}:${found.workflow_run_id}:${w.call_id}`,
        kind: w.kind,
        call_id: w.call_id,
        fn: w.fn,
        prompt: w.prompt ?? null,
        since: w.since ?? null,
        hop: w.hop ?? null,
        hop_until: w.hop_until ?? null,
        reason: w.reason ?? null,
        proposed: w.proposed ?? false,
        hops: w.hops ?? [],
        step: s ? { seq: s.seq, fn: s.fn } : null,
      }
    })
    const session = 'session' in found.started_by ? found.started_by.session : undefined
    return HttpResponse.json({
      run_id: found.id,
      name: found.name,
      status: found.status,
      starter_session: typeof session === 'string' ? session : null,
      entries: [...own, ...(children.get(found.id) ?? [])],
    })
  }),
  // #2482: a parent's proposal beside the call it narrows, for the person only.
  http.get('/api/v1/workflow-runs/:id/proposals/:callId', ({ params }) => {
    const found = runs.find((r) => r.id === params['id'])
    const entry = found?.waiting_on.find((w) => w.call_id === params['callId'] && w.proposed)
    if (!entry) return HttpResponse.json({ detail: 'No such proposal.' }, { status: 404 })
    return HttpResponse.json({
      call_id: entry.call_id,
      fn: entry.fn,
      tool: null,
      original: { request: { objects: [{ output_id: 'a', count: 3 }, { output_id: 'b' }], goal: 'fewest_plates' } },
      proposed: { request: { objects: [{ output_id: 'a', count: 2 }], goal: 'fewest_plates' } },
      proposal_hash: 'f'.repeat(64),
      proposed_by: 'session:sess-escalated',
    })
  }),
]
