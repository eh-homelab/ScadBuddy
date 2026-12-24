import { useCallback, useEffect, useReducer, useRef } from 'react'
import {
  clientMessage,
  parseServerEvent,
  type AttachmentRef,
  type ClientMessage,
  type PageContext,
  type SessionBrowserInput,
  type TagScanRef,
} from './protocol'
import { TAB_ID } from '../tabId'
import { answerBody, decisionBody, respond, type RespondBody, type RespondError } from '../respond'
import { messageTraceparent, traceAction } from '../../lib/traceAction'
import { chatReducer, initialChatState, type ChatState, type SessionPatch } from './state'
import type { ChatTransport, ChatTransportFactory } from './transport'

/** The respond route acts as the browser user (agent `routes/approvals.ts` BROWSER_USER). */
const YOU = { kind: 'browser', id: 'browser', label: 'You' } as const

/**
 * A settled refusal (#815: 404 stale, 409 no longer pending, 410 expired) ends the card
 * with its reason rather than leaving it at "Sending…" until a resolve frame that may
 * not come, or re-arming buttons that can only be refused again. A 409 carries the
 * agent's own `reason` (answered, cancelled, timed out…); a card never guesses one (#1400).
 */
function closed(err: RespondError): { closed?: string } {
  if (!err.settled) return {}
  if (err.status === 404) return { closed: 'the assistant no longer has it waiting' }
  if (err.status === 410) return { closed: 'it expired before your response arrived' }
  return { closed: err.reason ?? 'it is no longer waiting for a response' }
}

/**
 * The respond route's id for a card: a classic card's id is its row's, so it takes its
 * store's prefix; a durable session's card already carries its whole request id
 * (`durable:…`, agent src/gate/ids.ts).
 */
export const requestIdOf = (kind: 'approval' | 'question', id: string): string =>
  id.startsWith('durable:') ? id : `${kind}:${id}`

/**
 * A response as the user action `assistant.respond` (#1384): its POST is the span's
 * child, so it carries the span's `traceparent` as other API calls do, where the socket
 * frame it replaced carried `messageTraceparent()`.
 */
const tracedRespond = (requestId: string, body: RespondBody) =>
  traceAction('assistant.respond', { 'scadbuddy.respond_kind': body.kind }, () => respond(requestId, body))

const NOT_SENT = 'The assistant is unreachable and too much is waiting to be sent; try again once it reconnects.'
const QUEUED = 'The assistant is unreachable; your message will be sent once it reconnects.'
const QUEUED_STOP = 'The assistant is unreachable; your stop goes first when it reconnects.'
const QUEUED_TAKE_OVER = 'The assistant is unreachable; your take-over will be sent once it reconnects.'
const QUEUED_QUEUE_CHANGE = 'The assistant is unreachable; your change to the queued message will be sent once it reconnects.'

/** What a message carries beside its words: uploaded images and tag scans, each sent only when there is one. */
export interface Attached {
  images?: AttachmentRef[]
  tagScans?: TagScanRef[]
}

export interface AgentChat {
  state: ChatState
  /** Sends a user turn to the active session, or starts a new one. */
  /**
   * `attached`: the pasted, dropped or attached images for the model, uploaded first (#1866,
   * #1941), and the tag scans the person attached, by read id (#7905).
   */
  /**
   * `browser` (#7027) goes only with a message that starts a new chat; empty, the agent's defaults apply.
   * True when the message went or the transport holds it for the reconnect; false when it did not go
   * (no text, no transport, or the transport refused it).
   */
  send: (text: string, context: PageContext, attached?: Attached, browser?: SessionBrowserInput) => boolean
  /** Answers an approval. Nothing outward proceeds until this is called (§8.2). */
  decide: (sessionId: string, approvalId: string, approve: boolean) => void
  /** #940 — answers the agent's question: one answer per question, in order. */
  answer: (sessionId: string, questionId: string, answers: string[]) => void
  interrupt: (sessionId: string) => void
  /** #6386 — removes a queued message before it starts; false when it was not sent. */
  removeQueued: (sessionId: string, id: string) => boolean
  /** #6386 — gives a queued message new words before it starts; false when they were not sent. */
  editQueued: (sessionId: string, id: string, text: string) => boolean
  /** Take over a session another principal controls (§6 handoff). */
  takeOver: (sessionId: string) => void
  /** Open a session to watch it live; null starts a fresh chat on the next send. */
  select: (sessionId: string | null) => void
  /** #792 — what a session route answered (a fork, a rename, done), shown at once. */
  patch: (patch: SessionPatch) => void
}

/**
 * Binds a transport to the stream reducer. One transport per mount. `tabId` is the tab whose
 * page the chat is about (`ChatPage`, chat/page.ts); null pairs its messages with none.
 */
export function useAgentChat(factory: ChatTransportFactory, tabId: string | null = TAB_ID): AgentChat {
  const [state, dispatch] = useReducer(chatReducer, initialChatState)
  const transport = useRef<ChatTransport | null>(null)
  // The reducer's view, for callbacks that must not re-create on every delta.
  const latest = useRef(state)
  /** A first turn is held by the transport for the reconnect, so its `awaitingStart` survives a failed attempt. */
  const startQueued = useRef(false)
  /** The transport has a connection open now (between onOpen and onClose). */
  const live = useRef(false)
  /** Cards whose response is in flight, so a second click before the re-render cannot POST again (#1403). */
  const responding = useRef(new Set<string>())
  useEffect(() => {
    latest.current = state
  }, [state])
  /** Read by onOpen, so that a change of tab does not make a new connection. */
  const tab = useRef(tabId)
  /** The tab this connection said last. */
  const bound = useRef<string | null>(null)
  /** The tab changed while a first turn waited for its session: attached again once that is named. */
  const repair = useRef(false)

  /** Attaches the session on screen from its start: `select` clears the feed the replay fills. */
  const reattach = useCallback((sessionId: string) => {
    repair.current = false
    dispatch({ type: 'select', sessionId })
    transport.current?.send(clientMessage({ type: 'session.attach', sessionId }))
  }, [])

  useEffect(() => {
    tab.current = tabId
    if (tabId === null || !live.current || tabId === bound.current) return
    // #11491 — the page of a chat in its own window was reloaded, which is a new tab to the
    // agent. `tab.bind` pairs only what is sent after it: attaching again moves the session on
    // screen from the tab that is gone, so a turn under way finds the page again.
    bound.current = tabId
    transport.current?.send(clientMessage({ type: 'tab.bind', tabId }))
    const active = latest.current.activeId
    if (active) reattach(active)
    else repair.current = latest.current.awaitingStart
  }, [tabId, reattach])
  useEffect(() => {
    if (state.activeId && repair.current && live.current) reattach(state.activeId)
  }, [state.activeId, reattach])

  useEffect(() => {
    const t = factory()
    let open = true
    transport.current = t
    t.connect({
      onOpen: () => {
        if (!open) return
        // The new connection follows nothing yet, so attach the session on screen
        // (attach replays it, and `select` clears it first). `select` sends no attach
        // while disconnected, so this is the only one: a second would replay again
        // onto the feed and double every reply.
        live.current = true
        // First, so the attach below and every message after it pair with this tab (#254).
        bound.current = tab.current
        repair.current = false
        if (tab.current !== null) t.send(clientMessage({ type: 'tab.bind', tabId: tab.current }))
        const active = latest.current.activeId
        if (active) {
          dispatch({ type: 'select', sessionId: active })
          t.send(clientMessage({ type: 'session.attach', sessionId: active }))
        }
        // What was queued goes out right after this, so from here a drop loses it again.
        startQueued.current = false
        dispatch({ type: 'connected' })
      },
      onFrame: (frame) => {
        if (!open) return
        const parsed = parseServerEvent(frame)
        if (parsed.ok) dispatch({ type: 'server', event: parsed.value })
        else dispatch({ type: 'protocol-error', message: parsed.error })
      },
      onClose: (reason) => {
        live.current = false
        if (open) dispatch({ type: 'disconnected', reason, keepStart: startQueued.current })
      },
    })
    // `connected` comes from onOpen only: the real socket is not open until its
    // handshake completes, and may close first.
    return () => {
      open = false
      live.current = false
      transport.current = null
      t.close()
    }
  }, [factory])

  const send = useCallback((text: string, context: PageContext, attached?: Attached, browser?: SessionBrowserInput): boolean => {
    const trimmed = text.trim()
    if (!trimmed || !transport.current) return false
    const activeId = latest.current.activeId
    if (!activeId) dispatch({ type: 'started-new' })
    const traceparent = messageTraceparent()
    const result = transport.current.send(
      clientMessage({
        type: 'user.message',
        ...(activeId ? { sessionId: activeId } : {}),
        text: trimmed,
        context,
        ...(attached?.images?.length ? { images: attached.images } : {}),
        ...(attached?.tagScans?.length ? { tagScans: attached.tagScans } : {}),
        ...(!activeId && browser && Object.keys(browser).length ? { browser } : {}),
        ...(traceparent ? { traceparent } : {}),
      }),
    )
    // Like a decision, a message held for the reconnect is shown as such (the
    // composer has cleared); `connected` clears the notice when it goes out.
    if (result === 'refused') dispatch({ type: 'not-sent', message: NOT_SENT })
    else if (result === 'queued') {
      // A failed reconnect attempt before it goes out must not stop the wait for its session.
      if (!activeId) startQueued.current = true
      dispatch({ type: 'queued', message: QUEUED })
    }
    return result !== 'refused'
  }, [])

  /** The card, if it is still pending and has no response in flight; claims it for one. */
  const claim = useCallback((sessionId: string, kind: 'approval' | 'question', id: string) => {
    const item = latest.current.sessions[sessionId]?.items.find((i) => i.kind === kind && i.id === id)
    if ((item?.kind !== 'approval' && item?.kind !== 'question') || item.state !== 'pending') return undefined
    if (responding.current.has(`${kind}:${id}`)) return undefined
    responding.current.add(`${kind}:${id}`)
    return item
  }, [])
  const release = (kind: 'approval' | 'question', id: string) => responding.current.delete(`${kind}:${id}`)

  const decide = useCallback((sessionId: string, approvalId: string, approve: boolean) => {
    if (!claim(sessionId, 'approval', approvalId)) return
    // Shown as `sent` until the server's approval.resolved confirms it; a refused one
    // goes back to pending, buttons live, with the agent's reason (#815).
    dispatch({ type: 'decided', sessionId, approvalId })
    tracedRespond(requestIdOf('approval', approvalId), decisionBody(approve))
      .then(
        (outcome) => dispatch({ type: 'responded', sessionId, id: approvalId, outcome, by: YOU }),
        (err: RespondError) =>
          dispatch({ type: 'respond-failed', sessionId, id: approvalId, message: `Your decision was not taken: ${err.message}`, ...closed(err) }),
      )
      .finally(() => release('approval', approvalId))
  }, [claim])

  const answer = useCallback((sessionId: string, questionId: string, answers: string[]) => {
    const item = claim(sessionId, 'question', questionId)
    if (item?.kind !== 'question') return
    dispatch({ type: 'answered', sessionId, questionId })
    tracedRespond(requestIdOf('question', questionId), answerBody(item.questions, answers, item.attention !== undefined))
      .then(
        (outcome) => dispatch({ type: 'responded', sessionId, id: questionId, outcome, answers, by: YOU }),
        (err: RespondError) =>
          dispatch({ type: 'respond-failed', sessionId, id: questionId, message: `Your answer was not taken: ${err.message}`, ...closed(err) }),
      )
      .finally(() => release('question', questionId))
  }, [claim])

  /** Sends a control frame, saying so when it is refused or held for the reconnect. */
  /** Sends a control frame; false when the transport refused it (the notice says so). */
  const control = useCallback((message: ClientMessage, queued: string): boolean => {
    const result = transport.current?.send(message)
    if (result === 'refused') dispatch({ type: 'not-sent', message: NOT_SENT })
    else if (result === 'queued') dispatch({ type: 'queued', message: queued })
    return result !== 'refused'
  }, [])

  const interrupt = useCallback(
    (sessionId: string) => control(clientMessage({ type: 'session.interrupt', sessionId }), QUEUED_STOP),
    [control],
  )

  const takeOver = useCallback(
    (sessionId: string) => control(clientMessage({ type: 'session.handoff', sessionId }), QUEUED_TAKE_OVER),
    [control],
  )

  const removeQueued = useCallback(
    (sessionId: string, id: string) => control(clientMessage({ type: 'queue.remove', sessionId, id }), QUEUED_QUEUE_CHANGE),
    [control],
  )

  const editQueued = useCallback(
    (sessionId: string, id: string, text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return false
      return control(clientMessage({ type: 'queue.edit', sessionId, id, text: trimmed }), QUEUED_QUEUE_CHANGE)
    },
    [control],
  )

  const select = useCallback((sessionId: string | null) => {
    repair.current = false
    dispatch({ type: 'select', sessionId })
    // Offline, the reconnect's onOpen attaches whatever is on screen then.
    if (sessionId && live.current) transport.current?.send(clientMessage({ type: 'session.attach', sessionId }))
  }, [])

  const patch = useCallback((p: SessionPatch) => dispatch({ type: 'session-patched', patch: p }), [])

  return { state, send, decide, answer, interrupt, removeQueued, editQueued, takeOver, select, patch }
}
