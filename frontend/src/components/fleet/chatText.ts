import type { FleetMessage } from '../../api/fleet'

/**
 * #9465 — fleet chat's text, split for the Fleet page's Chat view. Every part is drawn as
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

/** A session's handle: 8 lower-case hex characters. Any other sender is a virtual one. */
export const isHandle = (from: string) => /^[0-9a-f]{8}$/.test(from)

/** The messages in seq order, oldest first, each seq once: `incoming` replaces a seq it shares. */
export function mergeMessages(shown: readonly FleetMessage[], incoming: readonly FleetMessage[]): FleetMessage[] {
  const bySeq = new Map(shown.map((message) => [message.seq, message]))
  for (const message of incoming) bySeq.set(message.seq, message)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/** How close two messages from one sender must be to share one header. */
export const RUN_GAP_MS = 5 * 60_000

/** Whether `message` starts a new run: another sender, or more than `RUN_GAP_MS` after `before`. */
export function startsRun(before: FleetMessage | undefined, message: FleetMessage): boolean {
  return !before || before.from !== message.from || Date.parse(message.sent_at) - Date.parse(before.sent_at) > RUN_GAP_MS
}

/** The id of a session's row on the Fleet page. */
export const sessionAnchor = (sessionId: string) => `fleet-session-${sessionId}`
