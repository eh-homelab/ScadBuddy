import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ownerOf } from '../approvals/mcp.js'
import { fleetClient, type ActionInput, type FleetAction, type FleetMachine, type FleetMachines } from '../api/fleetSessions.js'
import { UNREDACTED, unredactedQuery } from './fleetReader.js'
import { defineTool, json, type Tool, ToolError, type ToolContext } from './registry.js'

// #9454, #11773: what the Fleet page lets a person do, as tools, through Go core
// (`tools/go/core/internal/fleet/assistant_actions.go`). Core holds each action as a pending action
// that shows a person the machine and the whole input, and runs it once a person approved it, as that
// person. That approval is the gate, so these tools park for no second one here (`approval: 'none'`),
// as device_call_confirm.
//
// A text (a prompt, a command, a message, a summary) stays out of the audit log: `withoutFleetText`
// gives its length and SHA-256.

/** core `SummaryMax`. */
const SUMMARY_MAX = 500
const MACHINE_ID = /^[0-9a-f]{64}$/

const SETTINGS = 'Settings › System › Administration'
export const NEEDS = `Needs the setting person_routes_also_allow to name \`delegated\` (${SETTINGS}).`

/** core's reasons, each with what the user can do. A reason not here is not named. */
const HINTS: Record<string, string> = {
  'assistant-not-allowed': ` The setting person_routes_also_allow must name \`delegated\` (${SETTINGS}); only a person changes it.`,
  'tmux-off': ` This action's fleet setting is off (the tool's description names it; ${SETTINGS}); only a person changes it.`,
  'tmux-not-allowed':
    ` The person who approved it did not register that machine: its own person must approve, or the setting fleet_tmux_any_person must be on (${SETTINGS}).`,
  'machine-offline': ' The machine is not live (fleet_machines): ask the user to turn it on or start fleetd there.',
  'unknown-machine': ' Read fleet_machines for the machines.',
  'unknown-session': ' Read fleet_sessions_list for the live sessions.',
  'unknown-shell': ' There is no such shell, or the person who approved it may not use it: only the person who opened it and the machine\'s person may.',
  'unknown-dir': " The directory is not one of the machine's `dirs` (fleet_machines).",
  'not-in-tmux': ' The session does not run in tmux: fleet_session_adopt brings a live one there.',
  'too-many-actions': ' Ask the user to decide the actions that wait.',
  'too-many-commands': ' The machine already holds as many commands as it may: try again in a few minutes.',
  'too-many-shells': ' Stop a shell that runs there first (fleet_shells_list, fleet_shell_stop).',
  'relay-off': ' The server does not relay live terminals.',
  'too-many-terminals': ' Close a terminal of the Fleet page first.',
  'continue-too-soon': ' Each target takes one continue a minute: confirm it again in a minute.',
  'fleetd-too-old': " The machine's fleetd has no recorded shells: update it.",
  'start-timeout': ' The machine did not start the shell in time, and it will not start later.',
  'asker-signed-out': ' Whoever asks for a shell, a command or a remote desktop must be signed in: a user in ScadBuddy, an MCP client with a token of its own.',
  'approver-not-asker': ' Only the person who asked for it may approve it.',
  'not-migrated': ' ScadBuddy still updates its database: try again in a minute.',
  'approval-mismatch': ' Pass the same input as in the call that asked.',
  'approval-not-a-person': ' A person must approve it in the ScadBuddy UI. Ask again without action_id.',
  'approver-signed-out': ' Whoever approved it was not signed in. Ask again without action_id.',
  'approval-denied': ' The user denied it. Do not ask again unless the user wants it.',
  'approval-expired': ' Ask again without action_id.',
  'approval-cancelled': '',
  'approval-revoked': '',
  'unknown-action': '',
  'desktops-off': ` Remote desktops are off (the setting fleet_desktops, ${SETTINGS}); only a person changes it.`,
  'desktops-unset': ' ScadBuddy runs no desktop service.',
  'desktops-unreachable': ' The desktop service did not answer: try again in a minute.',
  'no-desktop-open': ' The person who approved it has none open: ask the user to open one at /fleet/desktops on ScadBuddy, then ask again.',
  'unknown-desktop':
    ' It is closed, it is not one of the person who approved, or no fleet_desktop_look of yours showed it: ask for a new look.',
  'look-over': ' A look is approved for 10 minutes: ask for a new fleet_desktop_look.',
  'outside-desktop': ' Click inside the `width` and `height` that fleet_desktop_picture answers.',
  'text-refused': " That machine's keyboard has no key for some of the characters: leave them out.",
  'picture-too-large': " The user can choose the picture quality Light on the desktop's page.",
}

/** Why fleetd did not run a tmux command (fleetd `internal/tmuxcmd`), and core's own ends of one. */
const FAILED: Record<string, string> = {
  'no-tmux': 'tmux is not installed on the machine',
  'tmux-off': 'fleetd runs with --no-tmux there, or the setting went off',
  'tmux-not-allowed': 'the person who approved it may no longer command the machine',
  'no-claude': 'Claude Code was not found on the machine',
  'no-dir': 'the command named no directory',
  'outside-home': "the directory is gone, or is outside the home of fleetd's user",
  'name-taken': 'a tmux session of that name already runs',
  'tmux-failed': 'tmux refused it',
}

const NEXT: Record<string, string> = {
  pending_approval:
    'Nothing has happened. The user must approve it in the ScadBuddy UI (a pending action, which shows the machine and the ' +
    'whole input). Then call this tool again with this action_id and the same input. The approval ends after 10 minutes.',
  approved: 'Approved, not run: call the tool again with this action_id and the same input.',
  running: 'It runs. Read fleet_action_get in a few seconds.',
  unknown: 'It may or may not have run: read the fleet (fleet_sessions_list, fleet_shells_list) before you ask again.',
  expired: 'It ended with nothing done: no one approved it in time.',
  used: 'It was already used, and how it ended is no longer kept. To do it again, ask again without action_id.',
  denied: 'The user denied it. Nothing happened.',
}

/** What to do next with a tmux command of a done action, by the command's own state. */
const COMMAND_NEXT: Record<string, string> = {
  pending: "Queued: the machine's fleetd takes it at its next poll. Read fleet_action_get in a few seconds.",
  claimed: 'fleetd runs it. Read fleet_action_get in a few seconds.',
  expired: 'Nothing happened: the machine did not take it in time.',
  lost: 'fleetd took it and sent no result, so it may or may not have happened: read fleet_sessions_list before you ask again.',
}

type Answer<T> = { data?: T; error?: unknown; response: Response }

/** The route's answer, or a ToolError that names core's reason; core's own detail stays untrusted. */
export async function fleetOk<T>(pending: Promise<Answer<T>>, what: string): Promise<T> {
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

function nextOf(action: FleetAction): string | undefined {
  const { state, result } = action
  if (state !== 'done') return NEXT[state]
  if (result === null) return undefined
  if (action.tool === 'fleet_desktop_look') return 'Read each picture with fleet_desktop_picture and this action_id until `until`.'
  if (action.tool.startsWith('fleet_desktop_')) return 'Sent. fleet_desktop_picture shows what came of it, while your look holds.'
  const its = typeof result.state === 'string' ? result.state : ''
  if ('command_id' in result) {
    if (its === 'failed') {
      const why = typeof result.reason === 'string' ? FAILED[result.reason] : undefined
      return `The machine did not do it${why ? `: ${why}` : ''}.`
    }
    if (its !== 'done') return COMMAND_NEXT[its]
    if (typeof result.new_session_id === 'string') return `The session runs: /fleet/sessions/${result.new_session_id} on ScadBuddy opens it.`
    if (action.tool === 'fleet_session_start' || action.tool === 'fleet_session_copy') {
      return 'Claude Code started in tmux. Its session id (new_session_id) follows once the machine reports it: read fleet_action_get in a few seconds.'
    }
    return undefined
  }
  if (action.tool === 'fleet_command_run' && its !== 'ended') {
    return its === 'running'
      ? 'The command runs. Read fleet_action_get for its output so far and, once it ended, its exit code. fleet_shell_stop stops it.'
      : 'The machine has not been heard from about it for a while: read fleet_action_get later.'
  }
  if (action.tool === 'fleet_machine_rescan' && result.pending === true) return 'Read fleet_action_get in a minute: the machine has not checked yet.'
  if (action.tool === 'fleet_shell_open') return 'A person uses it on the Fleet page (/fleet on ScadBuddy). fleet_shell_stop stops it.'
  return undefined
}

function shown(action: FleetAction) {
  const next = nextOf(action)
  return {
    status: action.state,
    action_id: action.action_id,
    ...(action.expires_at ? { approval_ends_at: action.expires_at } : {}),
    ...(action.result ? { result: action.result } : {}),
    ...(next ? { next } : {}),
  }
}

/** The inputs that hold a person's or the assistant's own words. */
const TEXTS = ['prompt', 'text', 'command']

/** A fleet tool's input as the audit log keeps it: each text's length and SHA-256, never the text. */
export function withoutFleetText(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (!tool.replace(/^mcp__.*?__/, '').startsWith('fleet_')) return input
  return Object.fromEntries(
    Object.entries(input).flatMap(([name, value]): [string, unknown][] => {
      if (!TEXTS.includes(name) || value === undefined) return [[name, value]]
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return [
        [`${name}_length`, [...text].length],
        [`${name}_sha256`, createHash('sha256').update(text, 'utf8').digest('hex')],
      ]
    }),
  )
}

const SOURCE = "the fleet's registry, as each machine's fleetd reported it"

const MACHINE = z.string().min(1).max(255).describe("The machine's `machine_id` or its exact `hostname` (fleet_machines)")
const DIR = z.string().min(1).max(4096).describe("One of the machine's `dirs` (fleet_machines), exactly")
const SESSION = z.string().uuid().describe('The `session_id` (fleet_sessions_list)')
const STOP_WORK = z.boolean().optional().describe('True also stops the work that runs in it; else a session that works is left alone')
export const text = (max: number, what: string) =>
  z.string().min(1).max(max).describe(`${what} No control character but a new line and a tab, and no invisible one. The approver reads all of it`)
export const chars = (value: string) => `${[...value].length} characters`

const ACTION_ID = z.string().uuid().optional().describe('The `action_id` of the call that asked, once the user approved it')

/**
 * Refuses a call that is not a direct MCP caller's. A call from an assistant session runs as the session's
 * owner, but another browser caller may have written the turn (sessions/protocol.ts `sameOwner`), and a
 * flow's has no asker either, so no one can say who asks for the shell or the remote desktop, or reads what it shows.
 */
export function direct(ctx: ToolContext): void {
  if (!isDirect(ctx)) {
    throw new ToolError(
      'an assistant session cannot use shells, commands or remote desktops of the fleet: its calls do not say who wrote the turn. ' +
        'Use an MCP client with a token of its own, or the Fleet page',
    )
  }
}
const isDirect = (ctx: ToolContext): boolean =>
  ctx.gate === undefined && ctx.session === undefined && ctx.flowTurn === undefined && ctx.principal.kind !== 'flow'
const DIRECT_TOOLS = [
  'fleet_shell_open', 'fleet_command_run', 'fleet_shell_stop',
  'fleet_desktop_look', 'fleet_desktop_type', 'fleet_desktop_press', 'fleet_desktop_click',
]
export const DIRECT = 'Only for a direct MCP caller, not from an assistant session.'

type ActionSpec<S extends z.ZodRawShape> = {
  name: string
  label: string
  /** What it does and which settings it needs, before the text every action shares. */
  does: string
  input: S
  body: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<ActionInput>
  title: (args: z.infer<z.ZodObject<S>>) => string
  /** The line in the log, with no text. */
  line: (args: z.infer<z.ZodObject<S>>) => string
}

/** An action core holds until a person approved it: called to ask, then again with `action_id`. */
export function action<S extends z.ZodRawShape>(spec: ActionSpec<S>): Tool {
  type Args = z.infer<z.ZodObject<S>>
  return defineTool({
    name: spec.name,
    label: spec.label,
    description:
      `${spec.does} ${DIRECT_TOOLS.includes(spec.name) ? `${DIRECT} ` : ''}A person must approve it: the first call does nothing and answers \`status: pending_approval\` with ` +
      '`action_id`; the pending action in the ScadBuddy UI shows the machine and the whole input. Once the user approved it, call ' +
      'again with `action_id` and the same input. That does it once (the same call again answers the same action), as the person ' +
      `who approved it, who must be one who may do it on the Fleet page. fleet_action_get reads the outcome. ${NEEDS}`,
    input: z.object({ ...spec.input, action_id: ACTION_ID }),
    risk: 'outward',
    // Core's pending action is the approval (above).
    approval: 'none',
    source: SOURCE,
    routes: [],
    title: (args) => spec.title(args as Args),
    summarize: (args) => spec.line(args as Args),
    handler: async (args, ctx) => {
      if (DIRECT_TOOLS.includes(spec.name)) direct(ctx)
      const id = (args as { action_id?: string }).action_id
      const body = { ...(await spec.body(args as Args, ctx)), tool: spec.name, asked_by: ownerOf(ctx.principal) }
      const client = fleetClient(ctx.backend)
      if (id === undefined) {
        const asked = client.POST('/api/v1/internal/crud/agent/fleet/actions', { body, signal: ctx.signal })
        return json(shown(await fleetOk(asked, `ask for ${spec.name}`)))
      }
      const answer = await client.POST('/api/v1/internal/crud/agent/fleet/actions/{id}/confirm', {
        params: { path: { id } },
        body,
        signal: ctx.signal,
      })
      if ((answer.error as { reason?: unknown } | undefined)?.reason === 'approval-pending') {
        return json({ status: 'pending_approval', action_id: id, next: `Not approved yet. ${NEXT.pending_approval}` })
      }
      return json(shown(await fleetOk(Promise.resolve(answer), spec.name)))
    },
  })
}

const LIST = {
  machine: MACHINE.optional(),
  limit: z.number().int().min(1).max(200).optional().describe('At most this many (50)'),
}
const listQuery = async ({ machine, limit }: { machine?: string | undefined; limit?: number | undefined }, ctx: ToolContext) => ({
  ...(machine === undefined ? {} : { machine_id: await machineId(machine, ctx) }),
  ...(limit === undefined ? {} : { limit }),
})
const onHost = async ({ machine, session_id }: { machine: string; session_id: string }, ctx: ToolContext) => ({
  machine_id: await machineId(machine, ctx),
  session_id,
})
const reopen = async (args: { machine: string; session_id: string; stop_work?: boolean | undefined }, ctx: ToolContext) => ({
  ...(await onHost(args, ctx)),
  ...(args.stop_work === undefined ? {} : { stop_work: args.stop_work }),
})

export const fleetSessionTools = [
  defineTool({
    name: 'fleet_machines',
    label: "List the fleet's machines",
    description:
      "The fleet's machines (each runs fleetd): `machine_id`, `hostname`, `os`, `last_seen`, `live` (it reported in the last " +
      '10 minutes) and `dirs`, the directories a new session, shell or command may start in: those its sessions ran in, newest ' +
      `first. \`spawn\` is whether the setting fleet_tmux_spawn lets fleet_session_start work. ${NEEDS}`,
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (_input, ctx) => json(await machinesOf(ctx)),
  }),
  defineTool({
    name: 'fleet_sessions_list',
    label: "List the fleet's live sessions",
    description:
      "The fleet's live Claude Code sessions, the last seen first: `session_id`, `name`, machine, directory, branch, `status`, " +
      '`in_tmux` (fleet_session_send needs it) and `uploads`, how many of its files ScadBuddy has and still waits for ' +
      `(fleet_session_refresh sends them). No transcript. \`more\` says that there are others. ${NEEDS}`,
    input: z.object(LIST),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (args, ctx) => {
      const read = fleetClient(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/sessions', {
        params: { query: await listQuery(args, ctx) },
        signal: ctx.signal,
      })
      return json(await fleetOk(read, "list the fleet's sessions"))
    },
  }),
  defineTool({
    name: 'fleet_shells_list',
    label: "List the fleet's recorded shells",
    description:
      'The recorded shells and commands that your own approved actions opened on fleet machines (for a person signed in, every shell the Fleet page shows them), the newest first: `shell_id`, `kind` (shell or command), machine, ' +
      `directory, \`state\`, times and \`exit_code\`. Neither the command nor the output is here. ${DIRECT} ${NEEDS}`,
    input: z.object(LIST),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async (args, ctx) => {
      direct(ctx)
      const { kind, id } = ownerOf(ctx.principal)
      const read = fleetClient(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/shells', {
        params: { query: { ...(await listQuery(args, ctx)), asked_by_kind: kind, asked_by_id: id } },
        signal: ctx.signal,
      })
      return json(await fleetOk(read, "list the fleet's shells"))
    },
  }),
  action({
    name: 'fleet_session_start',
    label: 'Start a session on a fleet machine',
    does:
      "Start a new Claude Code session on a fleet machine, in a tmux session, in one of the machine's `dirs` (fleet_machines), " +
      'with an optional first prompt. It runs code on that machine. Needs the setting fleet_tmux_spawn on.',
    input: { machine: MACHINE, dir: DIR, prompt: text(8000, "Claude Code's first message there.").optional() },
    body: async ({ machine, dir, prompt }, ctx) => ({
      machine_id: await machineId(machine, ctx),
      dir,
      ...(prompt === undefined ? {} : { text: prompt }),
    }),
    title: ({ machine }) => `Start a session on ${machine}`,
    line: ({ machine, dir, prompt }) =>
      `Start Claude Code on ${machine} in ${dir}${prompt === undefined ? '' : `, with a prompt of ${chars(prompt)}`}`,
  }),
  action({
    name: 'fleet_session_send',
    label: 'Send a text to a fleet session',
    does: 'Type a text into a live Claude Code session that runs in tmux, and send it, as its user would. Needs the setting fleet_tmux_send on.',
    input: { machine: MACHINE, session_id: SESSION, text: text(8000, 'What to type.') },
    body: async (args, ctx) => ({ ...(await onHost(args, ctx)), text: args.text }),
    title: ({ machine }) => `Send a text to a session on ${machine}`,
    line: (args) => `Send ${chars(args.text)} to session ${args.session_id} on ${args.machine}`,
  }),
  action({
    name: 'fleet_session_adopt',
    label: 'Bring a fleet session into tmux',
    does:
      'Bring a live session that runs outside tmux into tmux, where it takes texts and a live terminal: fleetd ends it and resumes ' +
      'it there. Needs the settings fleet_tmux_spawn and fleet_tmux_send on.',
    input: { machine: MACHINE, session_id: SESSION, stop_work: STOP_WORK },
    body: reopen,
    title: ({ machine }) => `Bring a session on ${machine} into tmux`,
    line: ({ machine, session_id }) => `Bring session ${session_id} on ${machine} into tmux`,
  }),
  action({
    name: 'fleet_session_restart',
    label: 'Restart a fleet session',
    does: 'Restart a session in tmux, live or ended: its conversation goes on. Needs the settings fleet_tmux_spawn and fleet_tmux_send on.',
    input: { machine: MACHINE, session_id: SESSION, stop_work: STOP_WORK },
    body: reopen,
    title: ({ machine }) => `Restart a session on ${machine}`,
    line: ({ machine, session_id }) => `Restart session ${session_id} on ${machine}`,
  }),
  action({
    name: 'fleet_session_copy',
    label: 'Open a copy of a fleet session',
    does:
      "Open a copy of a session's conversation as a new session in tmux on the same machine; the session itself goes on. Needs the " +
      'settings fleet_tmux_spawn and fleet_tmux_send on.',
    input: { machine: MACHINE, session_id: SESSION },
    body: onHost,
    title: ({ machine }) => `Copy a session on ${machine}`,
    line: ({ machine, session_id }) => `Open a copy of session ${session_id} on ${machine}`,
  }),
  action({
    name: 'fleet_continue',
    label: 'Tell fleet sessions to continue',
    does:
      'Tell every live session of the fleet (`all`), of one machine, or one session a text through fleet chat: the default says that ' +
      'the login may have changed and to go on. Give exactly one of `all`, `machine` and `session_id`. Each target takes one a minute.',
    input: {
      all: z.literal(true).optional().describe('Every live session of the fleet'),
      machine: MACHINE.optional(),
      session_id: SESSION.optional(),
      text: text(4000, 'What to tell them, in place of the default.').optional(),
    },
    body: async ({ all, machine, session_id, text: told }, ctx) => ({
      ...(all === undefined ? {} : { all }),
      ...(machine === undefined ? {} : { machine_id: await machineId(machine, ctx) }),
      ...(session_id === undefined ? {} : { session_id }),
      ...(told === undefined ? {} : { text: told }),
    }),
    title: ({ machine, session_id }) => `Tell ${machine ?? (session_id ? 'a session' : 'the fleet')} to continue`,
    line: ({ machine, session_id, text: told }) =>
      `Tell ${machine ? `the sessions on ${machine}` : session_id ? `session ${session_id}` : 'every live session'} ` +
      (told === undefined ? 'the default text' : chars(told)),
  }),
  action({
    name: 'fleet_machine_rescan',
    label: "Check a fleet machine's logins again",
    does: "Ask a machine's fleetd to look for its Claude logins again and report them. It shows no login.",
    input: { machine: MACHINE },
    body: async ({ machine }, ctx) => ({ machine_id: await machineId(machine, ctx) }),
    title: ({ machine }) => `Rescan ${machine}`,
    line: ({ machine }) => `Check the Claude logins of ${machine} again`,
  }),
  action({
    name: 'fleet_session_refresh',
    label: "Refresh a fleet session's files",
    does: "Have a session's machine send the session's transcripts and files that ScadBuddy does not have yet.",
    input: { machine: MACHINE, session_id: SESSION },
    body: onHost,
    title: ({ machine }) => `Refresh a session's files on ${machine}`,
    line: ({ machine, session_id }) => `Send the files of session ${session_id} from ${machine}`,
  }),
  action({
    name: 'fleet_session_archive',
    label: 'Archive a fleet session',
    does: 'Archive an ended session, or take one out of the archive with `archived: false`. Its files stay in ScadBuddy.',
    input: { machine: MACHINE, session_id: SESSION, archived: z.boolean().describe('True archives it; false takes it out of the archive') },
    body: async (args, ctx) => ({ ...(await onHost(args, ctx)), archived: args.archived }),
    title: ({ archived }) => (archived ? 'Archive a session' : 'Unarchive a session'),
    line: ({ machine, session_id, archived }) => `${archived ? 'Archive' : 'Unarchive'} session ${session_id} on ${machine}`,
  }),
  action({
    name: 'fleet_session_summary',
    label: "Set a fleet session's summary",
    does: "Set the summary the Fleet page shows for a session, or clear it with no `text`. The person who approves must be signed in themselves.",
    input: { session_id: SESSION, text: text(SUMMARY_MAX, 'The summary.').optional() },
    body: async ({ session_id, text: summary }) => ({ session_id, ...(summary === undefined ? {} : { text: summary }) }),
    title: () => "Set a session's summary",
    line: ({ session_id, text: summary }) =>
      summary === undefined ? `Clear the summary of session ${session_id}` : `Set the summary of session ${session_id} (${chars(summary)})`,
  }),
  action({
    name: 'fleet_shell_open',
    label: 'Open a shell on a fleet machine',
    does:
      'Open a recorded login shell on a fleet machine for the person who approves it, who then types in it on the Fleet page; no tool ' +
      'types into it. To run something yourself, use fleet_command_run. That person must be signed in themselves. Needs the setting ' +
      'fleet_tmux_shell on.',
    input: { machine: MACHINE, dir: DIR.optional().describe("One of the machine's `dirs`, exactly; left out, the home directory") },
    body: async ({ machine, dir }, ctx) => ({ machine_id: await machineId(machine, ctx), ...(dir === undefined ? {} : { dir }) }),
    title: ({ machine }) => `Open a shell on ${machine}`,
    line: ({ machine, dir }) => `Open a shell on ${machine} in ${dir ?? 'the home directory'}`,
  }),
  action({
    name: 'fleet_command_run',
    label: 'Run a command on a fleet machine',
    does:
      "Run one shell command on a fleet machine, in one of the machine's `dirs`, as the user its fleetd runs as. Each command is " +
      'approved on its own. It runs in a recorded shell: fleet_action_get then gives the end of its output, with the credentials it ' +
      'knows by their shape redacted, and its `exit_code`. The person who approves must be signed in themselves. Needs the setting fleet_tmux_shell on.',
    input: { machine: MACHINE, dir: DIR, command: text(8000, 'The whole command, as a shell takes it.') },
    body: async ({ machine, dir, command }, ctx) => ({ machine_id: await machineId(machine, ctx), dir, text: command }),
    title: ({ machine }) => `Run a command on ${machine}`,
    line: ({ machine, dir, command }) => `Run a command of ${chars(command)} on ${machine} in ${dir}`,
  }),
  action({
    name: 'fleet_shell_stop',
    label: 'Stop a shell on a fleet machine',
    does: 'Stop a recorded shell or command and all that runs in it. Its recording stays. The person who approves must be signed in themselves.',
    input: { shell_id: z.string().uuid().describe('The `shell_id` (fleet_shells_list, or the result of fleet_command_run)') },
    body: async ({ shell_id }) => ({ shell_id }),
    title: () => 'Stop a shell',
    line: ({ shell_id }) => `Stop shell ${shell_id}`,
  }),
  defineTool({
    name: 'fleet_action_get',
    label: "Read a fleet action's outcome",
    description:
      'Where a fleet action of yours stands, by its `action_id`: `status` is pending_approval, approved, denied, expired, cancelled ' +
      'or revoked before it runs; then running, done, unknown (it may or may not have run) or used (long over). `result` is what it did as it stands ' +
      'now: a tmux command with its own `state` (pending, claimed, done, failed with a `reason`, expired or lost) and ' +
      '`new_session_id`, a shell with its `state` and `exit_code`, and for fleet_command_run `output`, the end of what it wrote ' +
      '(`output_cut`: there was more), its credentials `[redacted]` unless `unredacted` asks for them. It does nothing itself.',
    input: z.object({ action_id: z.string().uuid().describe("The action's `action_id`"), unredacted: UNREDACTED }),
    risk: 'read',
    summarize: ({ action_id, unredacted }) =>
      `Show the output of fleet action ${action_id}${unredacted === true ? ', with its credentials,' : ''} to the client that asks`,
    source: 'the fleet, and for a command what it wrote on the machine',
    routes: [],
    handler: async ({ action_id, unredacted }, ctx) => {
      const { kind, id } = ownerOf(ctx.principal)
      const read = fleetClient(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/actions/{id}', {
        params: { path: { id: action_id }, query: { asked_by_kind: kind, asked_by_id: id, ...unredactedQuery(unredacted, ctx), ...(isDirect(ctx) ? {} : { no_output: true as const }) } },
        signal: ctx.signal,
      })
      const action = await fleetOk(read, 'read the action')
      if (DIRECT_TOOLS.includes(action.tool)) direct(ctx)
      return json(shown(action))
    },
  }),
]
