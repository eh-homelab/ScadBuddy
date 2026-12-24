import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Router, createPath, type Location, type Navigator, type To } from 'react-router'
import { useAiAvailability } from '../../agent/chat/availability'
import { ApprovalsWaitingContext, RunsWaitingContext, useAttention, type PendingApproval } from '../../agent/attention'
import { ChatPageContext, type ChatPage } from '../../agent/chat/page'
import type { ChatTransportFactory } from '../../agent/chat/transport'
import { useLoadAppLinks } from '../../lib/appLinks'
import { useLoadBambuddyLinks } from '../../lib/bambuddyLinks'
import { useLoadDisplayUnit } from '../../lib/loadDisplayUnit'
import { useLatest } from '../../lib/useLatest'
import { APP_TITLE } from '../../lib/usePageTitle'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SignInRequired } from '../auth/SignInRequired'
import { Toasts } from '../ui/Toasts'
import type { OpenRequest } from './AssistantChat'
import { AssistantPanel } from './AssistantPanel'
import { copyHandover, type ChatHandover } from './handover'
import { reloaded } from './panelMemory'
import { rememberWindowSize, type AssistantHost } from './popout'

/** How often the page this chat came from is looked for: a reload gives it a new host. */
export const HOST_POLL_MS = 1000
/** How long a page may be without its host, as while it reloads, before the chat says so. */
export const HOST_WAIT_MS = 10_000

/** The page's window; null once it is closed, or for a window nothing opened. */
function openerWindow(): Window | null {
  const opener = window.opener as Window | null
  return opener && !opener.closed ? opener : null
}

function readHost(): AssistantHost | null {
  try {
    return openerWindow()?.__scadbuddyAssistantHost ?? null
  } catch {
    // The tab went to another site: it is out of reach, and no page of ScadBuddy's.
    return null
  }
}

/** The page's host, followed through its reloads, and whether the page is gone for good. */
function useHost(): { host: AssistantHost | null; gone: boolean } {
  const [host, setHost] = useState(readHost)
  const [gone, setGone] = useState(() => host === null && openerWindow() === null)
  useEffect(() => {
    let missingSince: number | null = null
    const look = () => {
      const now = readHost()
      setHost(now)
      if (now) missingSince = null
      else missingSince ??= Date.now()
      setGone(missingSince !== null && (openerWindow() === null || Date.now() - missingSince >= HOST_WAIT_MS))
    }
    look()
    const timer = setInterval(look, HOST_POLL_MS)
    return () => clearInterval(timer)
  }, [])
  return { host, gone }
}

/** With no page to follow, the window's own address, which names none. */
const ownLocation = (): Location => ({ pathname: window.location.pathname, search: '', hash: '', state: null, key: 'default' })

/** The page's address, as the panel's router gives it; the last one known while there is no page. */
function useHostLocation(host: AssistantHost | null): Location {
  const [location, setLocation] = useState<Location>(() => host?.location() ?? ownLocation())
  useEffect(() => {
    if (!host) return
    const read = () => setLocation(host.location())
    read()
    const stop = host.subscribe(read)
    // A closing window runs no cleanup, and the page would hold on to it by this listener.
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [host])
  return location
}

/**
 * #11491 — the assistant's chat in a window of its own (`popout.ts`): the same panel, over a
 * router whose address is the page's it came from. So what the chat reads of the page (the
 * model it names, the prompts it suggests) follows that page, and a link in the chat is
 * followed there.
 */
export function AssistantWindow({ assistantTransport }: { assistantTransport?: ChatTransportFactory }) {
  const { host, gone } = useHost()
  const location = useHostLocation(host)
  const latestHost = useLatest(host)
  const navigator = useMemo<Navigator>(() => {
    const follow = (to: To, options: { replace?: boolean; state?: unknown }) => {
      const path = typeof to === 'string' ? to : createPath(to)
      if (latestHost.current) {
        latestHost.current.navigate(path, options)
        openerWindow()?.focus()
      } else window.open(path, '_blank')
    }
    return {
      createHref: (to) => (typeof to === 'string' ? to : createPath(to)),
      push: (to, state: unknown) => follow(to, { state }),
      replace: (to, state: unknown) => follow(to, { replace: true, state }),
      // The chat has no history of its own.
      go: () => {},
    }
  }, [latestHost])
  return (
    <Router location={location} navigator={navigator}>
      <TooltipProvider>
        <WindowChat host={host} gone={gone} assistantTransport={assistantTransport} />
      </TooltipProvider>
    </Router>
  )
}

const NO_APPROVALS: readonly PendingApproval[] = []

interface ChatProps {
  host: AssistantHost | null
  gone: boolean
  assistantTransport?: ChatTransportFactory | undefined
}

function WindowChat({ host, gone, assistantTransport }: ChatProps) {
  useLoadDisplayUnit()
  useLoadBambuddyLinks()
  useLoadAppLinks()
  const ai = useAiAvailability()
  // As the shell's: once up, the chat rides out an outage, and goes only when the assistant is off.
  const [started, setStarted] = useState(false)
  if (ai.available && !started) setStarted(true)
  const off = ai.state === 'not_configured' || ai.chat === 'refused'
  const shown = ai.available || (started && !off)
  const attention = useAttention(shown)
  const unattached = attention.counts?.unattached ?? NO_APPROVALS
  const refresh = attention.refresh
  const approvals = useMemo(() => ({ approvals: unattached, refresh }), [unattached, refresh])

  // Taken once, at load: from then on this window's chat is the one that counts.
  const [initial] = useState<ChatHandover | null>(() => {
    const chat = host?.chat() ?? null
    return chat && copyHandover(chat)
  })
  const [wasReloaded] = useState(reloaded)
  const [openRequest, setOpenRequest] = useState<OpenRequest | null>(null)
  const openHandled = useCallback(() => setOpenRequest(null), [])

  useEffect(() => {
    host?.attach(window, { openSession: (sessionId) => setOpenRequest({ sessionId }) })
  }, [host])

  // A close, or a reload, leaves the chat with the page: what was typed is not lost.
  const read = useRef<(() => ChatHandover) | null>(null)
  const keepReader = useCallback((next: (() => ChatHandover) | null) => {
    read.current = next
  }, [])
  const latestHost = useLatest(host)
  useEffect(() => {
    const size = () => rememberWindowSize({ width: window.innerWidth, height: window.innerHeight })
    const leave = () => {
      size()
      const chat = read.current?.()
      if (chat) latestHost.current?.keep(window, chat)
    }
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [latestHost])

  const popIn = useCallback(
    (chat: ChatHandover) => {
      host?.popIn(window, chat)
      window.close()
    },
    [host],
  )
  const [title, setTitle] = useState<string | null>(null)
  useEffect(() => {
    document.title = `${title ?? 'Assistant'} · ${APP_TITLE}`
  }, [title])
  const placement = useMemo(
    () => ({ where: 'window' as const, move: host ? popIn : undefined, onReader: keepReader, onTitle: setTitle }),
    [host, popIn, keepReader],
  )
  const page = useMemo<ChatPage>(
    () => ({
      tabId: host?.tabId ?? null,
      view: () => {
        // Asked for now, not the host found at the last look: a page reloaded since then has
        // another one, or none yet, and the old one would describe a page that is gone.
        const now = readHost()
        // Copied: what the page's components report about themselves are that window's objects.
        return now ? (JSON.parse(JSON.stringify(now.view())) as ReturnType<AssistantHost['view']>) : undefined
      },
    }),
    [host],
  )

  return (
    <RunsWaitingContext.Provider value={attention.counts?.runs ?? null}>
      <ApprovalsWaitingContext.Provider value={approvals}>
        <ChatPageContext.Provider value={page}>
          <main aria-label="Assistant" className="relative flex h-full min-h-0 flex-col bg-card text-card-foreground">
            {gone && (
              <p role="status" className="shrink-0 border-b border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                The ScadBuddy page this chat came from is closed. The chat still works, but the assistant can&apos;t see or
                use a page, and links open in a new tab.
              </p>
            )}
            <div className="min-h-0 flex-1">
              {shown ? (
                <AssistantPanel
                  focusKey={0}
                  factory={assistantTransport}
                  openRequest={openRequest}
                  onOpenHandled={openHandled}
                  reloaded={wasReloaded && initial === null}
                  placement={placement}
                  initial={initial}
                />
              ) : (
                <p role="status" className="p-3 text-sm text-muted-foreground">
                  {ai.state === undefined || ai.state === 'checking' ? 'Loading the assistant…' : 'The assistant is not available right now.'}
                </p>
              )}
            </div>
            <SignInRequired />
            <Toasts />
          </main>
        </ChatPageContext.Provider>
      </ApprovalsWaitingContext.Provider>
    </RunsWaitingContext.Provider>
  )
}
