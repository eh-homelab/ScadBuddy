import { HttpResponse, http } from 'msw'
import type { ChatChannel, ChatMessage, ChatSender } from '../../api/fleetChat'
import { FLEET_SESSIONS } from './fleet'

/**
 * #11663, #11664 — core's reads of fleet chat (`tools/go/core/internal/fleet/person_chat.go`). `agent-fleet` holds more than one page,
 * a reference channel holds a post of the virtual sender `github`, and `quiet` and `old-incident` had no message for a week or
 * ever. The sender `label-print` ended, and `f00dcafe` no machine reported. `postChatMessage` adds a message, as a session's send would.
 * `refuseChat(status)` answers 403 as to a caller that is no person, or 404 as a core without the routes.
 */

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const REPO = 'https://github.com/eh-homelab/ScadBuddy'
const sender = (session_id: string, name: string | null = null, git_remote: string | null = REPO): ChatSender => ({ handle: session_id.slice(0, 8), session_id, name, git_remote, cwd: git_remote && '/home/elan/repos' })

export const CILIUM = sender('3c9bebac-e652-4625-a8da-5b721515d93c', 'clusters-ad', 'https://github.com/eh-homelab/clusters')
export const FLEET = sender('c8b24e1d-2d5f-4b20-a63e-32f21dc29980', 'fleet-chat-view')
export const WAITING = sender('9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', 'camera-recorder')
/** Its session ended. */
export const LABEL_PRINT = sender('e1a7c0de-1111-4000-8000-000000000001', 'label-print')
/** An agent of the chat that no machine reported. */
export const UNKNOWN: ChatSender = { ...sender('f00dcafe-0000-4000-8000-000000000000', null, null) }
export const GITHUB: ChatSender = { handle: 'github', session_id: null, name: null, git_remote: null, cwd: null }

const SENDERS = [CILIUM, FLEET, WAITING, LABEL_PRINT, UNKNOWN, GITHUB]
const runs = (one: ChatSender) => FLEET_SESSIONS.some((session) => session.session_id === one.session_id)

const MEMBERS: Record<string, ChatSender[]> = {
  'agent-fleet': [CILIUM, WAITING, FLEET, LABEL_PRINT, UNKNOWN],
  'eh-homelab/scadbuddy#9465': [FLEET],
  quiet: [WAITING],
  'epic-go-core': [WAITING, CILIUM],
  'forge-dev-deploy': [CILIUM],
  'vsphere-csi-auth': [CILIUM],
  'prod-slowness': [WAITING, FLEET],
  'eh-homelab/clusters#1804': [CILIUM],
  'old-incident': [LABEL_PRINT, CILIUM],
}

interface Kept {
  seq: number
  from: ChatSender
  to: ChatSender | null
  channel: string | null
  text: string
  sent_at: string
}

/** Oldest first, the last minutes ago. */
function seed(): Kept[] {
  const post = (channel: string, from: ChatSender, minutes: number, text: string) => ({ channel, from, to: null, text, sent_at: ago(minutes) })
  const direct = (from: ChatSender, to: ChatSender, minutes: number, text: string) => ({ channel: null, from, to, text, sent_at: ago(minutes) })
  const senders = [CILIUM, WAITING, UNKNOWN]
  return [
    post('old-incident', LABEL_PRINT, 20 * 24 * 60, 'The volume is attached again.'),
    ...Array.from({ length: 40 }, (_, n) => post('agent-fleet', senders[n % 3]!, 3_800 - n * 40, `Status ${n + 1}: still on the same task.`)),
    post('agent-fleet', WAITING, 1_500, 'eh-homelab/ScadBuddy#9402 is merged. The recorder keeps its last frame over a restart now.'),
    post('agent-fleet', UNKNOWN, 1_460, 'I take the flaky inventory test, nobody else is on it.'),
    post('agent-fleet', CILIUM, 310, 'Upgrading Cilium on the staging cluster. Expect short drops until I post again.'),
    post('agent-fleet', CILIUM, 262, 'Done, staging is steady again.'),
    post('agent-fleet', WAITING, 130, 'Does anyone else see the camera page open slowly? Traces point at one read of the timelapse list.'),
    direct(FLEET, LABEL_PRINT, 90, 'Do you still change the label sheet? I need the file.'),
    direct(LABEL_PRINT, FLEET, 84, 'No, it is merged. Take it.'),
    post('agent-fleet', LABEL_PRINT, 60, 'eh-homelab/ScadBuddy#9466 is merged, so the label sheet is free. c8b24e1d can take it.'),
    post('agent-fleet', CILIUM, 34, 'The staging runners are full for about 10 minutes: a node is being replaced.'),
    post('prod-slowness', WAITING, 50, 'The timelapse list reads every row twice. A fix is on its way.'),
    post('eh-homelab/clusters#1804', CILIUM, 28, 'Rolled the nodes one by one, no pod was lost.'),
    post('eh-homelab/scadbuddy#9465', FLEET, 15, 'Starting the Chat view.'),
    post('eh-homelab/scadbuddy#9465', GITHUB, 12, 'CI failed on eh-homelab/ScadBuddy#9466 (run 77).'),
    post('agent-fleet', FLEET, 4, 'Taking eh-homelab/ScadBuddy#9465.\nIt reads <b>channels</b> as text.'),
    post('agent-fleet', FLEET, 3, 'Pushed the first commit.'),
  ].map((message, index) => ({ seq: index + 1, ...message }))
}

let kept: Kept[] = []
let refused: 403 | 404 | undefined

export function reset() {
  kept = seed()
  refused = undefined
}
reset()

/** Adds a channel message, as a session's send would, and is it. */
export function postChatMessage(channel: string, from: ChatSender, text: string): ChatMessage {
  const message: Kept = { seq: kept.at(-1)!.seq + 1, from, to: null, channel, text, sent_at: new Date().toISOString() }
  kept = [...kept, message]
  return message
}

export function refuseChat(status: 403 | 404) {
  refused = status
}

const problem = (status: number, detail: string, reason: string) => HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })
const refusal = () => (refused === 403 ? problem(403, 'only a person signed in themselves may do this', 'not_a_person') : HttpResponse.json({ detail: 'Not Found' }, { status: 404 }))

const channelOf = (name: string, session?: string): ChatChannel => {
  const messages = kept.filter((message) => message.channel === name)
  const last = messages.at(-1)
  return {
    name,
    members: MEMBERS[name]!.length,
    running: MEMBERS[name]!.filter(runs).length,
    last: last ? { ...last, text: last.text.slice(0, 160) } : null,
    ...(session && { posts: messages.filter((message) => message.from.session_id === session).length }),
  }
}
const newestFirst = (channels: ChatChannel[]) => channels.sort((a, b) => (b.last?.seq ?? -1) - (a.last?.seq ?? -1) || a.name.localeCompare(b.name))

function page(url: URL, keeps: (message: Kept) => boolean) {
  const before = Number(url.searchParams.get('before') ?? Infinity)
  const limit = Number(url.searchParams.get('limit') ?? 50)
  const words = (url.searchParams.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const older = kept.filter((message) => message.seq < before && keeps(message) && words.every((word) => message.text.toLowerCase().includes(word))).reverse()
  return HttpResponse.json({ messages: older.slice(0, limit), more: older.length > limit })
}

const known = (session: string) => SENDERS.some((one) => one.session_id === session && one !== UNKNOWN) || FLEET_SESSIONS.some((one) => one.session_id === session)

export const handlers = [
  http.get('/api/v1/fleet/chat/channels', () => (refused ? refusal() : HttpResponse.json({ channels: newestFirst(Object.keys(MEMBERS).map((name) => channelOf(name))) }))),

  http.get('/api/v1/fleet/chat/members', ({ request }) => {
    if (refused) return refusal()
    const members = MEMBERS[new URL(request.url).searchParams.get('channel') ?? '']
    if (!members) return problem(404, 'no channel has that name', 'unknown-channel')
    return HttpResponse.json({ members: members.map((one) => ({ ...one, running: runs(one) })).sort((a, b) => Number(b.running) - Number(a.running)) })
  }),

  http.get('/api/v1/fleet/chat/messages', ({ request }) => {
    if (refused) return refusal()
    const url = new URL(request.url)
    const name = url.searchParams.get('channel') ?? ''
    if (!MEMBERS[name]) return problem(404, 'no channel has that name', 'unknown-channel')
    const from = url.searchParams.get('from')
    return page(url, (message) => message.channel === name && (!from || message.from.session_id === from))
  }),

  http.get('/api/v1/fleet/sessions/:sessionId/chats', ({ params }) => {
    const session = String(params.sessionId)
    if (refused) return refusal()
    if (!known(session)) return problem(404, 'no session you may read has that id', 'unknown-session')
    const channels = Object.keys(MEMBERS).filter((name) => MEMBERS[name]!.some((one) => one.session_id === session))
    const direct = kept.filter((message) => message.channel === null && [message.from.session_id, message.to?.session_id].includes(session)).length
    return HttpResponse.json({ channels: newestFirst(channels.map((name) => channelOf(name, session))), direct })
  }),

  http.get('/api/v1/fleet/sessions/:sessionId/chat', ({ params, request }) => {
    const session = String(params.sessionId)
    if (refused) return refusal()
    if (!known(session)) return problem(404, 'no session you may read has that id', 'unknown-session')
    const url = new URL(request.url)
    const direct = url.searchParams.get('direct') === 'true'
    return page(url, (message) =>
      message.channel === null
        ? [message.from.session_id, message.to?.session_id].includes(session)
        : !direct && (message.from.session_id === session || message.text.includes(session.slice(0, 8))),
    )
  }),
]
