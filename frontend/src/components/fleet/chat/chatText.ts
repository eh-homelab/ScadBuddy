import type { ChatMessage, ChatSender } from '../../../api/fleetChat'
import { placeOf } from '../sessionList'

/**
 * #9465 — fleet chat's text, split for the Chat of the Fleet page and of a session's page. Every part is drawn as
 * text; a GitHub reference also gets a link to github.com. Nothing here makes HTML.
 */

/** A part of a message's text: plain text, or a GitHub reference with its URL. */
export type TextPart = { text: string; href?: undefined } | { text: string; href: string }

// owner/repo#123, as fleet chat's channel rule writes the owner and repo (fleetchat
// `RefChannelPattern`), in any case, and not inside a longer word or path.
const REFERENCE = /(?<![\w./-])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,9})(?![\w])/g

/** The issue or PR page of owner/repo#n. GitHub sends an issue URL of a PR on to the PR. */
const issueUrl = (owner: string, repo: string, n: string) => `https://github.com/${owner}/${repo}/issues/${n}`

/** The text, with each owner/repo#n reference a part of its own that links to GitHub. */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = []
  let at = 0
  for (const match of text.matchAll(REFERENCE)) {
    const start = match.index
    if (start > at) parts.push({ text: text.slice(at, start) })
    parts.push({ text: match[0], href: issueUrl(match[1]!, match[2]!, match[3]!) })
    at = start + match[0].length
  }
  if (at < text.length) parts.push({ text: text.slice(at) })
  return parts
}

const ISSUE_CHANNEL = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100})#([1-9][0-9]{0,9})$/
const RUN_CHANNEL = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100})\/runs\/([1-9][0-9]{0,19})$/

/** The GitHub page a channel named for an issue, PR or Actions run is about; null for a plain name. */
export function channelUrl(name: string): string | null {
  const issue = ISSUE_CHANNEL.exec(name)
  if (issue) return issueUrl(issue[1]!, issue[2]!, issue[3]!)
  const run = RUN_CHANNEL.exec(name)
  if (run) return `https://github.com/${run[1]}/${run[2]}/actions/runs/${run[3]}`
  return null
}

/** A channel's name, short: `scadbuddy #12` for an issue or PR, `scadbuddy run 77` for a run, else the name itself. */
export function channelLabel(name: string): string {
  const issue = ISSUE_CHANNEL.exec(name)
  if (issue) return `${issue[2]} #${issue[3]}`
  const run = RUN_CHANNEL.exec(name)
  return run ? `${run[2]} run ${run[3]}` : name
}

/** What a sender is called: its session's name, else its handle. A virtual one's handle is its name. */
export const senderName = (sender: ChatSender) => sender.name ?? sender.handle

/** The repository or folder the sender's session works in, or null. */
export const senderPlace = (sender: ChatSender) => placeOf(sender)

/** The sender's page, or null for a virtual one and for a session that no machine reported. */
export const senderPage = (sender: ChatSender) => (sender.session_id && (sender.name ?? sender.cwd ?? sender.git_remote) !== null ? `/fleet/sessions/${sender.session_id}` : null)

const dayOf = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()

/** The day of a time as the list marks it: "Today", "Yesterday", or its date. */
export function dayLabel(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const days = Math.round((dayOf(now) - dayOf(at)) / 86_400_000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return at.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })
}

/** The messages in seq order, oldest first, each seq once: `incoming` replaces a seq it shares. */
export function mergeMessages(shown: readonly ChatMessage[], incoming: readonly ChatMessage[]): ChatMessage[] {
  const bySeq = new Map(shown.map((message) => [message.seq, message]))
  for (const message of incoming) bySeq.set(message.seq, message)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/** How close two messages from one sender must be to share one header. */
export const RUN_GAP_MS = 5 * 60_000

const placeKey = (message: ChatMessage) => `${message.from.handle} ${message.channel ?? ''} ${message.to?.handle ?? ''}`

/** Whether `message` starts a new run: another sender, channel or recipient, or more than `RUN_GAP_MS` after `before`. */
export function startsRun(before: ChatMessage | undefined, message: ChatMessage): boolean {
  return !before || placeKey(before) !== placeKey(message) || Date.parse(message.sent_at) - Date.parse(before.sent_at) > RUN_GAP_MS
}
