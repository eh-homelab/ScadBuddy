import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ExternalLinkIcon } from 'lucide-react'
import { FleetAbsentError, readChannelMessages, readChannels, type FleetChannel, type FleetMessage, type FleetSession } from '../../api/fleet'
import { channelUrl, isHandle, mergeMessages, startsRun, textParts } from './chatText'
import { PageLoading } from '../PageState'
import { Spinner } from '../ui/spinner'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * #9465 — the Fleet page's Chat: fleet chat's channels and a channel's messages, read from the
 * fleet server (`api/fleet.ts` `readChannels`, `readChannelMessages`) as a person, so no
 * session's cursor moves. It reads again each time the page reads the fleet (`readAt`: "Reload list"
 * and the page's poll) and when the window gets the focus: no stream that reaches the browser
 * carries fleet chat. Every text is drawn as text; a sender whose handle the registry knows
 * links to its session page (`/fleet/sessions/:id`), and an owner/repo#n reference to GitHub.
 */
export function FleetChat({ sessions, readAt }: { sessions: readonly FleetSession[]; readAt: number | undefined }) {
  const chat = useChat(readAt)
  const byHandle = new Map(sessions.flatMap((session) => (session.handle ? [[session.handle, session.session_id] as const] : [])))

  return (
    <section aria-labelledby="fleet-chat" className="flex flex-col gap-3">
      <h2 id="fleet-chat" className="font-medium">
        Chat
      </h2>
      {chat.absent ? (
        <p role="status" className="text-muted-foreground">
          This fleet server does not serve its chat yet.
        </p>
      ) : chat.channels === undefined ? (
        chat.channelsError ? (
          <p role="alert" className="text-warn">
            Could not read the channels: {chat.channelsError.message}
          </p>
        ) : (
          <PageLoading label="Loading the channels" rows={2} />
        )
      ) : chat.channels.length === 0 ? (
        <p className="text-muted-foreground">No session has joined a channel yet. A channel shows here once a session joins it with fleet_join.</p>
      ) : (
        <>
          {chat.channelsError && (
            <p role="alert" className="text-warn">
              Could not read the channels again: {chat.channelsError.message}
            </p>
          )}
          <div className="grid min-h-0 overflow-hidden rounded-lg border border-line md:h-[34rem] md:grid-cols-[minmax(12rem,16rem)_1fr]">
            <ChannelList channels={chat.channels} selected={chat.selected} onSelect={chat.select} />
            {chat.selected !== null && (
              <MessagePane
                key={chat.selected}
                channel={chat.channels.find((channel) => channel.name === chat.selected)}
                name={chat.selected}
                view={chat.view}
                onOlder={chat.older}
                byHandle={byHandle}
              />
            )}
          </div>
        </>
      )}
    </section>
  )
}

function ChannelList({ channels, selected, onSelect }: { channels: readonly FleetChannel[]; selected: string | null; onSelect: (name: string) => void }) {
  return (
    <ul aria-label="Channels" className="flex max-h-56 flex-col overflow-y-auto border-b border-line md:max-h-none md:border-r md:border-b-0">
      {channels.map((channel) => {
        const pressed = channel.name === selected
        return (
          <li key={channel.name}>
            <button
              type="button"
              aria-pressed={pressed}
              onClick={() => onSelect(channel.name)}
              className={cn(
                'flex w-full min-w-0 flex-col items-start gap-0.5 border-l-2 px-3 py-2 text-left outline-none focus-visible:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset',
                pressed ? 'border-l-primary bg-surface-2' : 'border-l-transparent hover:bg-surface-2/60',
              )}
            >
              <span className="w-full truncate font-mono text-[0.8125rem]">{channel.name}</span>
              <span className="text-xs text-muted-foreground">
                {channel.members.length} {channel.members.length === 1 ? 'member' : 'members'}
                {channel.last_sent_at ? `, ${timeAgo(channel.last_sent_at)}` : ', no messages'}
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function MessagePane({
  channel,
  name,
  view,
  onOlder,
  byHandle,
}: {
  channel: FleetChannel | undefined
  name: string
  view: ChannelView | undefined
  onOlder: () => void
  byHandle: ReadonlyMap<string, string>
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const below = useRef<number | null>(null)
  const url = channelUrl(name)
  const messages = view?.messages
  const loading = view ? view.reads > 0 : true

  // Newest at the bottom: a first page or a new message keeps the pane on the newest one, unless
  // the person scrolled up; an older page keeps the message they were reading in place.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !messages) return
    if (below.current === null) el.scrollTop = el.scrollHeight
    else el.scrollTop = el.scrollHeight - el.clientHeight - below.current
  }, [messages])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    below.current = gap < 24 ? null : gap
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line px-4 py-2.5">
        <h3 className="min-w-0 font-mono text-[0.8125rem] font-medium break-all">
          {url ? (
            <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:underline">
              {name}
              <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="sr-only">(opens GitHub)</span>
            </a>
          ) : (
            name
          )}
        </h3>
        {channel && channel.members.length > 0 && (
          <p className="min-w-0 text-xs text-muted-foreground">
            Members:{' '}
            {channel.members.map((handle, index) => (
              <span key={handle}>
                {index > 0 && ', '}
                <Sender from={handle} sessionId={byHandle.get(handle)} />
              </span>
            ))}
          </p>
        )}
      </div>
      <div ref={scroller} onScroll={onScroll} className="max-h-[28rem] min-h-40 flex-1 overflow-y-auto px-4 py-3 md:max-h-none" aria-busy={loading}>
        {view?.more && (
          <div className="pb-3">
            <Button type="button" variant="outline" size="sm" onClick={onOlder} disabled={loading} aria-busy={loading}>
              {loading ? <Spinner /> : 'Show older messages'}
            </Button>
          </div>
        )}
        {view?.error && (
          <p role="alert" className="pb-3 text-warn">
            Could not read the messages: {view.error.message}
          </p>
        )}
        {messages === undefined ? (
          !view?.error && <PageLoading label="Loading the messages" rows={2} />
        ) : messages.length === 0 ? (
          <p className="text-muted-foreground">No message in this channel yet.</p>
        ) : (
          <ol aria-label={`Messages in ${name}, oldest first`} className="flex flex-col">
            {messages.map((message, index) => (
              <MessageRow key={message.seq} message={message} first={startsRun(messages[index - 1], message)} byHandle={byHandle} />
            ))}
          </ol>
        )}
      </div>
    </div>
  )
}

function MessageRow({ message, first, byHandle }: { message: FleetMessage; first: boolean; byHandle: ReadonlyMap<string, string> }) {
  return (
    <li className={cn('flex flex-col gap-0.5', first ? 'pt-3 first:pt-0' : 'pt-1')}>
      {first ? (
        <div className="flex items-baseline gap-2 text-sm">
          <span className="font-medium">
            <Sender from={message.from} sessionId={byHandle.get(message.from)} />
          </span>
          <time dateTime={message.sent_at} title={formatFullTime(Date.parse(message.sent_at))} className="text-xs text-muted-foreground">
            {timeAgo(message.sent_at)}
          </time>
        </div>
      ) : (
        <span className="sr-only">
          {message.from}, {timeAgo(message.sent_at)}
        </span>
      )}
      <p className="text-sm break-words whitespace-pre-wrap">
        {textParts(message.text).map((part, index) =>
          part.href ? (
            <a key={index} href={part.href} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-4">
              {part.text}
            </a>
          ) : (
            <span key={index}>{part.text}</span>
          ),
        )}
      </p>
    </li>
  )
}

/** A sender: a link to its session page where the registry knows the handle, else its name. */
function Sender({ from, sessionId }: { from: string; sessionId: string | undefined }) {
  if (sessionId) {
    return (
      <Link to={`/fleet/sessions/${sessionId}`} className="font-mono text-primary underline-offset-4 hover:underline" title="Open this session">
        {from}
      </Link>
    )
  }
  return <span className={isHandle(from) ? 'font-mono' : 'italic'}>{from}</span>
}

/** One channel's messages as read: oldest first, whether older ones remain, and the reads in flight. */
interface ChannelView {
  messages?: FleetMessage[]
  more: boolean
  reads: number
  error?: Error
}

/**
 * The Chat's reads. A refresh reads the channels and the newest page of the channel shown, and
 * lays that page over the messages already read; "Show older messages" reads the page below
 * the oldest, and lays it under them only while that oldest is still the first one shown. A
 * refresh aborts the refresh before it, and a newest-page read (a refresh's or a channel pick's)
 * aborts the newest-page read before it. A failed read keeps what is on screen. An unmount aborts
 * every read, and an answer that comes after it lays no messages: a read must not outlive the page.
 */
function useChat(readAt: number | undefined) {
  const [channels, setChannels] = useState<FleetChannel[]>()
  const [channelsError, setChannelsError] = useState<Error>()
  const [absent, setAbsent] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [views, setViews] = useState<ReadonlyMap<string, ChannelView>>(new Map())
  const selectedRef = useRef<string | null>(null)
  const viewsRef = useRef(views)
  useEffect(() => {
    viewsRef.current = views
  }, [views])
  const refreshing = useRef<AbortController | null>(null)
  const readingNewest = useRef<AbortController | null>(null)
  // The reads of this mount: aborted when it unmounts. A read keeps the signal it started with,
  // so a StrictMode remount gives new reads a new controller and the old answers stay dropped.
  // Made on the first read that comes before the effect, never on each render.
  const life = useRef<AbortController | null>(null)
  const lifeSignal = useCallback(() => (life.current ??= new AbortController()).signal, [])
  useEffect(() => {
    // Keeps a controller a read made before this effect, so the unmount aborts that read too.
    const controller = life.current && !life.current.signal.aborted ? life.current : new AbortController()
    life.current = controller
    return () => controller.abort()
  }, [])

  const patch = useCallback((name: string, change: (view: ChannelView) => ChannelView) => {
    setViews((shown) => new Map(shown).set(name, change(shown.get(name) ?? { more: false, reads: 0 })))
  }, [])
  const started = useCallback((name: string) => patch(name, (view) => ({ ...view, reads: view.reads + 1 })), [patch])
  // Every read that started ends here, aborted or not, so no read leaves the channel busy.
  const ended = useCallback((name: string) => patch(name, (view) => ({ ...view, reads: Math.max(0, view.reads - 1) })), [patch])

  const readNewest = useCallback(
    async (name: string, signal: AbortSignal) => {
      started(name)
      try {
        const page = await readChannelMessages(name, {}, signal)
        if (signal.aborted) return
        patch(name, (view) => {
          const newestShown = view.messages?.at(-1)?.seq ?? 0
          const oldestRead = page.messages.at(-1)?.seq
          // More arrived than one page holds: the page does not reach what is shown, so it
          // replaces it rather than leave a gap.
          if (!view.messages || (page.more && oldestRead !== undefined && oldestRead > newestShown)) {
            return { ...view, messages: mergeMessages([], page.messages), more: page.more, error: undefined }
          }
          // The older pages already read keep their own "more".
          return { ...view, messages: mergeMessages(view.messages, page.messages), error: undefined }
        })
      } catch (cause) {
        if (signal.aborted) return
        patch(name, (view) => ({ ...view, error: cause instanceof Error ? cause : new Error(String(cause)) }))
      } finally {
        ended(name)
      }
    },
    [patch, started, ended],
  )

  // Only the last newest-page read lays its page: a pick and a refresh can read the same channel.
  const readNewestOnly = useCallback(
    (name: string, signal: AbortSignal) => {
      readingNewest.current?.abort()
      const controller = new AbortController()
      readingNewest.current = controller
      void readNewest(name, AbortSignal.any([signal, controller.signal]))
    },
    [readNewest],
  )

  const refresh = useCallback(async () => {
    refreshing.current?.abort()
    const controller = new AbortController()
    refreshing.current = controller
    const signal = AbortSignal.any([lifeSignal(), controller.signal])
    try {
      const { channels: list } = await readChannels(signal)
      if (signal.aborted) return
      setChannels(list)
      setChannelsError(undefined)
      setAbsent(false)
      const shown = selectedRef.current ?? list[0]?.name ?? null
      if (shown !== selectedRef.current) {
        selectedRef.current = shown
        setSelected(shown)
      }
      if (shown !== null) readNewestOnly(shown, signal)
    } catch (cause) {
      if (signal.aborted) return
      if (cause instanceof FleetAbsentError) setAbsent(true)
      else setChannelsError(cause instanceof Error ? cause : new Error(String(cause)))
    }
  }, [readNewestOnly, lifeSignal])

  useEffect(() => {
    void refresh()
  }, [refresh, readAt])

  useEffect(() => {
    const onFocus = () => void refresh()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const select = useCallback(
    (name: string) => {
      selectedRef.current = name
      setSelected(name)
      readNewestOnly(name, lifeSignal())
    },
    [readNewestOnly, lifeSignal],
  )

  const older = useCallback(() => {
    const name = selectedRef.current
    const oldest = name ? viewsRef.current.get(name)?.messages?.[0] : undefined
    if (!name || !oldest) return
    const signal = lifeSignal()
    started(name)
    readChannelMessages(name, { before: oldest.seq }, signal)
      .then((page) => {
        if (signal.aborted) return
        // A refresh that replaced the view meanwhile shows no message the page reaches: drop it.
        patch(name, (view) =>
          view.messages?.[0]?.seq !== oldest.seq ? view : { ...view, messages: mergeMessages(view.messages, page.messages), more: page.more, error: undefined },
        )
      })
      .catch((cause: unknown) => {
        if (!signal.aborted) patch(name, (view) => ({ ...view, error: cause instanceof Error ? cause : new Error(String(cause)) }))
      })
      .finally(() => ended(name))
  }, [patch, lifeSignal, started, ended])

  return { channels, channelsError, absent, selected, view: selected === null ? undefined : views.get(selected), select, older }
}
