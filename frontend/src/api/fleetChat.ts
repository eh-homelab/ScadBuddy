/**
 * #11663, #11664 — fleet chat as a person reads it, from core (`tools/go/core/internal/fleet/person_chat.go`):
 * the channels, a channel's members and messages (class `person`), and what concerns one session, its direct
 * messages among it, by the rule of its transcript. A sender comes with the name its session has, also once that
 * ended. It reads as no agent, so no session's cursor moves. Python serves none of it, so it is not in
 * `schema.d.ts`. Message text is any session's (or GitHub's): render it as text, never as HTML.
 */
import { request } from './client'

/** A session by its handle, or a virtual sender (`github`, `rotator`), which has no `session_id`. */
export interface ChatSender {
  handle: string
  session_id: string | null
  /** Null when no machine reported the session, or it has no name. */
  name: string | null
  git_remote: string | null
  cwd: string | null
}

export interface ChatMessage {
  seq: number
  from: ChatSender
  sent_at: string
  text: string
  /** Null on a direct message, which has a `to`. */
  channel: string | null
  to: ChatSender | null
}

export interface ChatChannel {
  name: string
  members: number
  /** How many of the members run now. */
  running: number
  /** The newest message, its text cut short; null when the channel has none. */
  last: ChatMessage | null
  /** How many of its messages the session sent, in a session's read. */
  posts?: number
}

export interface ChatMember extends ChatSender {
  running: boolean
}

/** A page of messages, the newest first, and whether older ones remain. */
export interface ChatPage {
  messages: ChatMessage[]
  more: boolean
}

export interface ChatPageOptions {
  before?: number
  /** Only the messages that hold every word of it. */
  q?: string
}

/** How many messages a page asks for. */
export const CHAT_PAGE = 50

function queryOf(options: ChatPageOptions, more: Record<string, string | undefined> = {}) {
  const query = new URLSearchParams({ limit: String(CHAT_PAGE) })
  for (const [key, value] of Object.entries({ ...more, q: options.q, before: options.before?.toString() })) if (value) query.set(key, value)
  return query
}

const sessionPath = (sessionId: string) => `/fleet/sessions/${encodeURIComponent(sessionId)}`

/** Every channel, the one with the newest message first. */
export const readChatChannels = (signal?: AbortSignal) => request<{ channels: ChatChannel[] }>('/fleet/chat/channels', { signal })

/** Who is in the channel, the ones that run first. */
export const readChatMembers = (channel: string, signal?: AbortSignal) =>
  request<{ members: ChatMember[] }>(`/fleet/chat/members?${new URLSearchParams({ channel })}`, { signal })

/** A channel's messages, of one session with `from`. */
export const readChatMessages = (channel: string, from: string | null, options: ChatPageOptions, signal?: AbortSignal) =>
  request<ChatPage>(`/fleet/chat/messages?${queryOf(options, { channel, from: from ?? undefined })}`, { signal })

/** The channels the session is in, or posted in, and how many direct messages it sent or got. */
export const readSessionChats = (sessionId: string, signal?: AbortSignal) =>
  request<{ channels: ChatChannel[]; direct: number }>(`${sessionPath(sessionId)}/chats`, { signal })

/** What the session sent, what was sent to it and the posts that name it; or its direct messages alone. */
export const readSessionChat = (sessionId: string, direct: boolean, options: ChatPageOptions, signal?: AbortSignal) =>
  request<ChatPage>(`${sessionPath(sessionId)}/chat?${queryOf(options, { direct: direct ? 'true' : undefined })}`, { signal })
