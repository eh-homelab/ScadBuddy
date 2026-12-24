import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, type Location } from 'react-router'
import { bridge } from '../../agent/bridge'
import type { BridgeView } from '../../agent/chat/pageContext'
import { TAB_ID } from '../../agent/tabId'
import { toast } from '../../lib/toast'
import { useLatest } from '../../lib/useLatest'
import { copyHandover, type ChatHandover } from './handover'

/**
 * #11491 — the assistant's chat in a window of its own ("Pop out"), and back ("Pop in").
 *
 * The window is a page of its own (`AssistantWindow`, at {@link POPOUT_PATH}) rather than the
 * panel's DOM moved into a blank one: Radix's menus, tooltips and focus handling, and the
 * page's own shortcuts, all read the global `document`, which is the opener's there.
 *
 * It stays the chat of the tab it came from. That tab puts an {@link AssistantHost} on its
 * `window`, and the chat's window, same-origin with it, reads it through `window.opener`: the
 * page's route and view go with each message, the browser tools drive that tab, and a link
 * followed in the chat opens there. A reload of the tab gives it a new host, which the window
 * finds by itself (`AssistantWindow` looks again each second).
 */

/** Where the chat's own window is served: the app's page, which `main.tsx` renders the window for. */
export const POPOUT_PATH = '/assistant'

/** What the chat's window offers the tab it came from. */
export interface PopoutWindow {
  /** #931 — a page asked for one session: the chat shows it. */
  openSession(id: string): void
}

/** What the tab offers the chat's window. Each call names the window, as an earlier one may still be closing. */
export interface AssistantHost {
  readonly tabId: string
  location(): Location
  /** Called at each navigation of the tab. */
  subscribe(listener: () => void): () => void
  view(): BridgeView
  navigate(to: string, options: { replace?: boolean; state?: unknown }): void
  /** The chat to show, as it was handed over or as the window last kept it. */
  chat(): ChatHandover | null
  /** The window is up and showing the chat. */
  attach(win: Window, popout: PopoutWindow): void
  /** The window is going (a reload or a close): the chat as it leaves it. */
  keep(win: Window, chat: ChatHandover): void
  /** Pop in: the panel takes the chat, and the window closes. */
  popIn(win: Window, chat: ChatHandover): void
}

declare global {
  interface Window {
    __scadbuddyAssistantHost?: AssistantHost
  }
}

const SIZE_KEY = 'scadbuddy.assistant.window'
const FIRST_SIZE = { width: 480, height: 760 }
/** Browsers hold a pop-up to about 100 px a side; less than this is no chat. */
const MIN_SIDE = 280

interface Size {
  width: number
  height: number
}

export function readWindowSize(): Size {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SIZE_KEY) ?? 'null')
    const { width, height } = (saved ?? {}) as Partial<Size>
    if (typeof width === 'number' && typeof height === 'number' && width >= MIN_SIDE && height >= MIN_SIDE) return { width, height }
  } catch {
    // Nothing remembered, or not by this app.
  }
  return FIRST_SIZE
}

export function rememberWindowSize({ width, height }: Size): void {
  if (width < MIN_SIDE || height < MIN_SIDE) return
  try {
    window.localStorage.setItem(SIZE_KEY, JSON.stringify({ width, height }))
  } catch {
    // Nothing is remembered; the window keeps its size while it is open.
  }
}

/** `window.open`'s features: the remembered size, at this window's right edge, where the panel was. */
function features(): string {
  const { width, height } = readWindowSize()
  const left = Math.max(0, Math.round(window.screenX + window.outerWidth - width))
  const top = Math.max(0, Math.round(window.screenY + 80))
  return `popup,width=${width},height=${height},left=${left},top=${top}`
}

/** How often an open chat window is looked at: nothing tells its opener that it was closed. */
const CLOSED_POLL_MS = 500

export interface AssistantPopout {
  /** The chat is in its own window. */
  open: boolean
  /** The chat a panel mounted now takes up: the one its window left. */
  chat: ChatHandover | null
  /** Opens the window with `chat`; false, and a toast that says why, when the browser blocked it. */
  popOut: (chat: ChatHandover) => boolean
  /** Brings the window forward, on `sessionId` if given; false when there is none. */
  show: (sessionId?: string) => boolean
  /** Drops the kept chat: the assistant was switched off. */
  forget: () => void
}

interface Handlers {
  /** The chat comes back to the panel. */
  onPopIn: () => void
  /** A window has the chat, the one a reload of this tab left open included. */
  onAttach: () => void
}

/** The tab's side: the host on `window`, and the chat's window while there is one. */
export function useAssistantPopout(handlers: Handlers): AssistantPopout {
  const location = useLocation()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [chat, setChat] = useState<ChatHandover | null>(null)
  const latest = useLatest({ location, navigate, chat, handlers })
  const current = useRef<{ win: Window; popout: PopoutWindow | null } | null>(null)
  const listeners = useRef(new Set<() => void>())
  /** A session asked for while the window was still loading, opened once it is up. */
  const asked = useRef<string | null>(null)

  useEffect(() => {
    for (const listener of listeners.current) {
      try {
        listener()
      } catch {
        // The window went without a word; the poll below finds it closed.
        listeners.current.delete(listener)
      }
    }
  }, [location])

  useEffect(() => {
    const isCurrent = (win: Window) => current.current?.win === win
    const host: AssistantHost = {
      tabId: TAB_ID,
      location: () => latest.current.location,
      subscribe: (listener) => {
        const all = listeners.current
        all.add(listener)
        return () => all.delete(listener)
      },
      view: () => {
        const { tools, dialogs, page } = bridge.snapshot()
        return { tools, dialogs, page }
      },
      navigate: (to, options) => void latest.current.navigate(to, options),
      chat: () => latest.current.chat,
      attach: (win, popout) => {
        current.current = { win, popout }
        setOpen(true)
        if (asked.current !== null) popout.openSession(asked.current)
        asked.current = null
        latest.current.handlers.onAttach()
      },
      keep: (win, kept) => {
        if (isCurrent(win)) setChat(copyHandover(kept))
      },
      popIn: (win, returned) => {
        if (!isCurrent(win)) return
        current.current = null
        setChat(copyHandover(returned))
        setOpen(false)
        window.focus()
        latest.current.handlers.onPopIn()
      },
    }
    window.__scadbuddyAssistantHost = host
    return () => {
      if (window.__scadbuddyAssistantHost === host) delete window.__scadbuddyAssistantHost
    }
  }, [latest])

  // Closed by the person: the chat is closed, as the panel's own Close does it, and kept for
  // the next time the panel opens.
  useEffect(() => {
    if (!open) return
    const timer = setInterval(() => {
      if (!current.current?.win.closed) return
      current.current = null
      setOpen(false)
    }, CLOSED_POLL_MS)
    return () => clearInterval(timer)
  }, [open])

  const popOut = useCallback((leaving: ChatHandover): boolean => {
    let win: Window | null = null
    try {
      win = window.open(POPOUT_PATH, `scadbuddy-assistant-${TAB_ID}`, features())
    } catch {
      // Refused outright: as blocked.
    }
    // Some blockers answer a window that is already closed.
    if (!win || win.closed) {
      toast({
        title: 'The browser blocked the assistant’s window',
        detail: 'Allow pop-ups for ScadBuddy, then press Pop out again.',
        key: 'assistant-popout-blocked',
      })
      return false
    }
    current.current = { win, popout: null }
    asked.current = null
    setChat(leaving)
    setOpen(true)
    return true
  }, [])

  const show = useCallback((sessionId?: string): boolean => {
    const now = current.current
    if (!now || now.win.closed) return false
    if (sessionId !== undefined) {
      if (now.popout) now.popout.openSession(sessionId)
      else asked.current = sessionId
    }
    now.win.focus()
    return true
  }, [])

  const forget = useCallback(() => setChat(null), [])

  return useMemo(() => ({ open, chat, popOut, show, forget }), [open, chat, popOut, show, forget])
}
