import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatMessage, ChatPage } from '../../../api/fleetChat'
import { mergeMessages } from './chatText'

/** How often an open chat is read again while the tab is shown: no stream that reaches the browser carries fleet chat. */
export const CHAT_POLL_MS = 10_000

const asError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

/** Runs `read` at once, every `CHAT_POLL_MS` while the tab is shown, and when the window gets the focus, until `key` changes. A run aborts the one before it. */
function useReadAgain(key: string, read: (signal: AbortSignal) => void) {
  const latest = useRef(read)
  useEffect(() => {
    latest.current = read
  })
  useEffect(() => {
    let running: AbortController | undefined
    const run = () => {
      running?.abort()
      running = new AbortController()
      latest.current(running.signal)
    }
    run()
    const timer = setInterval(() => {
      if (!document.hidden) run()
    }, CHAT_POLL_MS)
    window.addEventListener('focus', run)
    return () => {
      running?.abort()
      clearInterval(timer)
      window.removeEventListener('focus', run)
    }
  }, [key])
}

/** What `read` answers, read again as an open chat is. A failed read keeps the last answer. */
export function useChatRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>): { data?: T; error?: Error } {
  const [shown, setShown] = useState<{ key: string; data?: T; error?: Error }>({ key })
  useReadAgain(key, (signal) => {
    read(signal).then(
      (data) => {
        if (!signal.aborted) setShown({ key, data })
      },
      (cause: unknown) => {
        if (!signal.aborted) setShown((was) => ({ key, data: was.key === key ? was.data : undefined, error: asError(cause) }))
      },
    )
  })
  return shown.key === key ? shown : {}
}

interface Feed {
  key: string
  /** Oldest first. */
  messages?: ChatMessage[]
  more?: boolean
  error?: Error
}

/** The feed with its newest page laid over it. */
function withNewest(feed: Feed, page: ChatPage): Feed {
  const newestShown = feed.messages?.at(-1)?.seq ?? 0
  const oldestRead = page.messages.at(-1)?.seq
  // More arrived than one page holds: the page does not reach what is shown, so it replaces it rather than leave a gap.
  if (!feed.messages || (page.more && oldestRead !== undefined && oldestRead > newestShown)) return { key: feed.key, messages: mergeMessages([], page.messages), more: page.more }
  return { key: feed.key, messages: mergeMessages(feed.messages, page.messages), more: feed.more }
}

/**
 * The messages of one chat, `key` its name: the newest page, read again as `useReadAgain` says, and the older ones
 * that `older` lays under it. A failed read keeps what is on screen.
 */
export function useChatFeed(key: string, read: (before: number | undefined, signal: AbortSignal) => Promise<ChatPage>) {
  const [kept, setFeed] = useState<Feed>({ key })
  const feed: Feed = kept.key === key ? kept : { key }
  const [paging, setPaging] = useState<string>()
  const failed = (cause: unknown) => setFeed((was) => ({ ...(was.key === key ? was : { key }), error: asError(cause) }))

  useReadAgain(key, (signal) => {
    read(undefined, signal).then(
      (page) => {
        if (!signal.aborted) setFeed((was) => withNewest(was.key === key ? was : { key }, page))
      },
      (cause: unknown) => {
        if (!signal.aborted) failed(cause)
      },
    )
  })

  const life = useRef<AbortController>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    life.current = controller
    return () => controller.abort()
  }, [key])
  const oldest = feed.messages?.[0]?.seq
  const older = useCallback(() => {
    const signal = life.current?.signal
    if (oldest === undefined || !signal) return
    setPaging(key)
    read(oldest, signal)
      .then(
        (page) => {
          // A refresh that replaced the feed meanwhile shows no message this page reaches: drop it.
          if (!signal.aborted)
            setFeed((was) => (was.key !== key || was.messages?.[0]?.seq !== oldest ? was : { key, messages: mergeMessages(was.messages, page.messages), more: page.more }))
        },
        (cause: unknown) => {
          if (!signal.aborted) setFeed((was) => (was.key === key ? { ...was, error: asError(cause) } : was))
        },
      )
      .finally(() => setPaging((now) => (now === key && !signal.aborted ? undefined : now)))
  }, [key, oldest, read])

  return { ...feed, older, paging: paging === key }
}
