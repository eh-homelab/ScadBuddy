import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ownerOf } from '../approvals/mcp.js'
import { fleetClient, type FleetMachine, type FleetMachines, type FleetStart } from '../api/fleetSessions.js'
import { defineTool, json, ToolError, type ToolContext } from './registry.js'

// #9454: the assistant starts Claude Code on a fleet machine through Go core
// (`tools/go/core/internal/fleet/assistant_start.go`). Core holds the start as a pending action
// that shows a person the hostname, the directory and the whole prompt, and queues the command only
// once a person approved it, for that person. That approval is the gate, so the tool parks for no
// second one here (`approval: 'none'`), as device_call_confirm.
//
// The prompt stays out of the audit log: `withoutFleetPrompt` gives its length and SHA-256.

export const FLEET_START_TOOL = 'fleet_session_start'

/** core `sendTextMax`. */
const PROMPT_MAX = 8000
const MACHINE_ID = /^[0-9a-f]{64}$/

const SETTINGS = 'Settings › System › Administration'

/** core's reasons, each with what the user can do. A reason not here is not named. */
const HINTS: Record<string, string> = {
  'assistant-not-allowed': ` The setting person_routes_also_allow must name \`delegated\` (${SETTINGS}); only a person changes it.`,
  'tmux-off': ` The setting fleet_tmux_spawn is off (${SETTINGS}); only a person changes it.`,
  'tmux-not-allowed':
    ` The person who approved it did not register that machine: its own person must approve, or the setting fleet_tmux_any_person must be on (${SETTINGS}).`,
  'machine-offline': ' The machine is not live (fleet_machines): ask the user to turn it on or start fleetd there.',
  'unknown-machine': ' Read fleet_machines for the machines.',
  'unknown-dir': " The directory is not one of the machine's `dirs` (fleet_machines).",
  'too-many-starts': ' Ask the user to decide the starts that wait.',
  'too-many-commands': ' The machine already holds as many commands as it may: try again in a few minutes.',
  'approval-mismatch': ' Pass the same machine, dir and prompt as in the call that asked.',
  'approval-not-a-person': ' A person must approve it in the ScadBuddy UI. Ask again without start_id.',
  'approver-signed-out': ' Whoever approved it was not signed in. Ask again without start_id.',
  'approval-denied': ' The user denied it. Do not ask again unless the user wants it.',
  'approval-expired': ' Ask again without start_id.',
  'approval-cancelled': '',
  'approval-revoked': '',
  'unknown-start': '',
}

/** Why fleetd did not start it (fleetd `internal/tmuxcmd`), and core's own ends of a command. */
const FAILED: Record<string, string> = {
  'no-tmux': 'tmux is not installed on the machine',
  'tmux-off': 'fleetd runs with --no-tmux there, or the setting went off',
  'tmux-not-allowed': 'the person who approved it may no longer command the machine',
  'no-claude': 'Claude Code was not found on the machine',
  'no-dir': 'the command named no directory',
  'outside-home': "the directory is gone, or is outside the home of fleetd's user",
  'name-taken': 'a tmux session of that name already runs',
  'tmux-failed': 'tmux refused to start the session',
}

const NEXT: Record<string, string> = {
  pending_approval:
    'Nothing has started. The user must approve it in the ScadBuddy UI (a pending action, which shows the machine, the ' +
    'directory and the whole prompt). Then call fleet_session_start again with this start_id and the same machine, dir and ' +
    'prompt. The approval ends after 10 minutes.',
  approved: 'Approved, not started: call fleet_session_start with this start_id and the same machine, dir and prompt.',
  pending: "Queued: the machine's fleetd takes it at its next poll. Read fleet_session_start_get in a few seconds.",
  claimed: 'fleetd is starting it. Read fleet_session_start_get in a few seconds.',
  expired: 'It ended with nothing started: no one approved it in time, or the machine did not take it.',
  lost: 'fleetd took it and sent no result, so it may or may not have started: read the Fleet page before you ask again.',
  denied: 'The user denied it. Nothing started.',
}

type Answer<T> = { data?: T; error?: unknown; response: Response }

/** The route's answer, or a ToolError that names core's reason; core's own detail stays untrusted. */
async function fleetOk<T>(pending: Promise<Answer<T>>, what: string): Promise<T> {
  const { data, error, response } = await pending
  if (response.ok) return data as T
  const problem = (typeof error === 'object' && error !== null ? error : {}) as { reason?: unknown; detail?: unknown }
  const reason = typeof problem.reason === 'string' && Object.hasOwn(HINTS, problem.reason) ? problem.reason : undefined
  if (response.status === 404 && reason === undefined) {
    throw new ToolError(`${what} failed (HTTP 404): this server does not serve it (core area fleet-logins)`, 404)
  }
  const detail = typeof problem.detail === 'string' ? problem.detail : problem.detail === undefined ? undefined : JSON.stringify(problem.detail)
  throw new ToolError(
    `${what} failed (HTTP ${response.status}${reason ? `, ${reason}` : ''}).${reason ? HINTS[reason] : ''}`,
    response.status,
    detail,
    reason,
  )
}

const machinesOf = (ctx: ToolContext): Promise<FleetMachines> =>
  fleetOk(fleetClient(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/machines', { signal: ctx.signal }), "list the fleet's machines")

/** The id of `machine`, an id or a hostname that names one machine. */
async function machineId(machine: string, ctx: ToolContext): Promise<string> {
  if (MACHINE_ID.test(machine)) return machine
  const named = (await machinesOf(ctx)).machines.filter((m: FleetMachine) => m.hostname === machine)
  if (named.length === 1) return named[0]!.machine_id
  throw new ToolError(
    named.length === 0
      ? 'no fleet machine has that hostname: read fleet_machines'
      : `more than one machine has that hostname: pass one's machine_id (${named.map((m) => m.machine_id).join(', ')})`,
  )
}

function shown(start: FleetStart) {
  const { command } = start
  const failed = start.state === 'failed'
  const why = command?.reason ? FAILED[command.reason] : undefined
  const next =
    start.state === 'done'
      ? start.session_id
        ? `The session runs: /fleet/sessions/${start.session_id} on ScadBuddy opens it.`
        : 'Claude Code started in tmux. Its session id follows once the machine reports it: read fleet_session_start_get in a few seconds.'
      : failed
        ? `Nothing started${why ? `: ${why}` : ''}.`
        : NEXT[start.state]
  return {
    status: start.state,
    start_id: start.start_id,
    ...(start.expires_at ? { approval_ends_at: start.expires_at } : {}),
    ...(command
      ? {
          command_id: command.id,
          machine_id: command.machine_id,
          dir: command.dir,
          tmux_session: command.tmux_session,
          ...(command.reason ? { reason: command.reason } : {}),
        }
      : {}),
    session_id: start.session_id,
    ...(next ? { next } : {}),
  }
}

/** The tool's input as the audit log keeps it: the prompt's length and SHA-256, never the prompt. */
export function withoutFleetPrompt(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if ((tool !== FLEET_START_TOOL && !tool.endsWith(`__${FLEET_START_TOOL}`)) || input.prompt === undefined) return input
  const { prompt, ...rest } = input
  const text = typeof prompt === 'string' ? prompt : JSON.stringify(prompt)
  return { ...rest, prompt_length: [...text].length, prompt_sha256: createHash('sha256').update(text, 'utf8').digest('hex') }
}

const SOURCE = "the fleet's registry, as each machine's fleetd reported it"

export const fleetSessionTools = [
  defineTool({
    name: 'fleet_machines',
    label: "List the fleet's machines",
    description:
      "The fleet's machines (each runs fleetd): `machine_id`, `hostname`, `os`, `last_seen`, `live` (it reported in the last " +
      '10 minutes) and `dirs`, the directories a new session may start in: those its sessions ran in, newest first. `spawn` is ' +
      `whether the setting fleet_tmux_spawn lets fleet_session_start work. Needs the setting person_routes_also_allow to name \`delegated\` (${SETTINGS}).`,
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (_input, ctx) => json(await machinesOf(ctx)),
  }),
  defineTool({
    name: FLEET_START_TOOL,
    label: 'Start a session on a fleet machine',
    description:
      "Start a new Claude Code session on a fleet machine, in a tmux session, in one of the machine's `dirs` (fleet_machines), " +
      'with an optional first prompt. It runs code on that machine, so a person must approve it: the first call starts nothing and ' +
      'answers `status: pending_approval` with `start_id`; the pending action in the ScadBuddy UI shows the hostname, the directory ' +
      'and the whole prompt. Once the user approved it, call again with `start_id` and the same machine, dir and prompt. That ' +
      'queues the start once (the same call again answers the same command) and answers `command_id`, `tmux_session` and `status`; ' +
      'read fleet_session_start_get for the outcome and the session id. It acts for the person who approved it, who must have ' +
      'registered the machine unless the setting fleet_tmux_any_person is on. Needs the settings fleet_tmux_spawn on and ' +
      `person_routes_also_allow with \`delegated\` (${SETTINGS}).`,
    input: z.object({
      machine: z.string().min(1).max(255).describe("The machine's `machine_id` or its exact `hostname` (fleet_machines)"),
      dir: z.string().min(1).max(4096).describe("One of the machine's `dirs`, exactly"),
      prompt: z
        .string()
        .min(1)
        .max(PROMPT_MAX)
        .optional()
        .describe("Claude Code's first message there. No control character but a new line and a tab, and no invisible one. The approver reads all of it"),
      start_id: z.string().uuid().optional().describe('The `start_id` of the call that asked, once the user approved it'),
    }),
    risk: 'outward',
    // Core's pending action is the approval (above).
    approval: 'none',
    source: SOURCE,
    routes: [],
    title: ({ machine }) => `Start a session on ${machine}`,
    summarize: ({ machine, dir, prompt }) =>
      `Start Claude Code on ${machine} in ${dir}${prompt === undefined ? '' : `, with a prompt of ${[...prompt].length} characters`}`,
    handler: async ({ machine, dir, prompt, start_id }, ctx) => {
      const body = {
        machine_id: await machineId(machine, ctx),
        dir,
        ...(prompt === undefined ? {} : { prompt }),
        asked_by: ownerOf(ctx.principal),
      }
      const client = fleetClient(ctx.backend)
      if (start_id === undefined) {
        const asked = client.POST('/api/v1/internal/crud/agent/fleet/session-starts', { body, signal: ctx.signal })
        return json(shown(await fleetOk(asked, 'ask to start the session')))
      }
      const answer = await client.POST('/api/v1/internal/crud/agent/fleet/session-starts/{id}/confirm', {
        params: { path: { id: start_id } },
        body,
        signal: ctx.signal,
      })
      if ((answer.error as { reason?: unknown } | undefined)?.reason === 'approval-pending') {
        return json({ status: 'pending_approval', start_id, session_id: null, next: `Not approved yet. ${NEXT.pending_approval}` })
      }
      return json(shown(await fleetOk(Promise.resolve(answer), 'start the session')))
    },
  }),
  defineTool({
    name: 'fleet_session_start_get',
    label: "Read a session start's outcome",
    description:
      'Where a fleet_session_start of yours stands, by its `start_id`: `status` is pending_approval, approved, denied, expired, ' +
      'then the command\'s: pending (queued), claimed (fleetd runs it), done, failed (with `reason`) or lost. `tmux_session` names ' +
      'the tmux session, and `session_id` the Claude Code session once the machine reported it (seconds after done). It starts nothing.',
    input: z.object({ start_id: z.string().uuid().describe("fleet_session_start's `start_id`") }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ start_id }, ctx) => {
      const { kind, id } = ownerOf(ctx.principal)
      const read = fleetClient(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/session-starts/{id}', {
        params: { path: { id: start_id }, query: { asked_by_kind: kind, asked_by_id: id } },
        signal: ctx.signal,
      })
      return json(shown(await fleetOk(read, 'read the start')))
    },
  }),
]
