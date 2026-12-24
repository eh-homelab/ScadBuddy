import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { ArrowLeftIcon, ArrowRightIcon, ExternalLinkIcon, FilterIcon, SearchIcon, XIcon } from 'lucide-react'
import type { ChatMessage, ChatPage, ChatPageOptions, ChatSender } from '../../../api/fleetChat'
import { formatFullTime } from '../../../lib/format'
import { useDebounced } from '../../../lib/useDebounced'
import { PageLoading } from '../../PageState'
import { Spinner } from '../../ui/spinner'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { cn } from '@/lib/utils'
import { channelLabel, dayLabel, senderName, senderPage, senderPlace, startsRun, textParts } from './chatText'
import { useChatFeed } from './useChatFeed'

const SEARCH_MS = 250

/** Whose messages a pane is narrowed to. */
export interface OnlyFrom {
  sender: ChatSender
  clear: () => void
}

/**
 * One chat (#11663): its messages from the oldest read to the newest, by day, with a search in it. It opens at the newest, and
 * stays there unless the person scrolled up. The channel shows on each run of messages where `mixed` holds more than one.
 */
export function ChatPane({
  chat,
  title,
  url,
  read,
  empty,
  mixed = false,
  own,
  newAfter,
  only,
  onOnly,
  onNewest,
  onBack,
  children,
}: {
  /** What is read, by name: another one starts afresh. */
  chat: string
  title: string
  /** The GitHub page the channel is about. */
  url?: string | null
  read: (options: ChatPageOptions, signal: AbortSignal) => Promise<ChatPage>
  empty: string
  mixed?: boolean
  /** The session whose own messages are marked. */
  own?: string
  /** The newest message seen before this visit: a line says what came in since. */
  newAfter?: number
  only?: OnlyFrom | null
  /** Narrows the pane to one session's messages; left out, the pane offers it not. */
  onOnly?: (sender: ChatSender) => void
  onNewest?: (seq: number) => void
  /** Back to the list of chats, on a phone. */
  onBack: () => void
  children?: ReactNode
}) {
  const [text, setText] = useState('')
  const words = text.trim()
  const searched = useDebounced(words, SEARCH_MS)
  const feed = useChatFeed(
    `${chat} ${searched}`,
    useCallback((before: number | undefined, signal: AbortSignal) => read({ before, q: searched }, signal), [read, searched]),
  )
  const { messages, error } = feed
  const scroller = useRef<HTMLDivElement>(null)
  const below = useRef<number | null>(null)

  // Newest at the bottom: a first page or a new message keeps the pane on the newest one, unless
  // the person scrolled up; an older page keeps the message they were reading in place.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !messages) return
    el.scrollTop = below.current === null ? el.scrollHeight : el.scrollHeight - el.clientHeight - below.current
  }, [messages])
  // On a phone the pane is hidden while the list shows: it has no height to scroll then, and nobody sees its messages.
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      setVisible(entry!.contentRect.height > 0)
      if (below.current === null) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const newest = searched || only || !visible ? undefined : messages?.at(-1)?.seq
  useEffect(() => {
    if (newest !== undefined) onNewest?.(newest)
  }, [newest, onNewest])

  const onScroll = () => {
    const el = scroller.current
    if (!el?.clientHeight) return
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    below.current = gap < 24 ? null : gap
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Back to the chats" onClick={onBack} className="-ml-2 hidden phone:inline-flex">
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
        <h3 className="min-w-0 font-medium break-words">
          {url ? (
            <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:underline">
              {title}
              <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="sr-only">(opens GitHub)</span>
            </a>
          ) : (
            title
          )}
        </h3>
        {children}
        {only && (
          <span className="flex min-w-0 items-center gap-1 rounded-sb bg-muted py-0.5 pr-0.5 pl-2 text-xs">
            <span className="truncate">Only {senderName(only.sender)}</span>
            <Button type="button" variant="ghost" size="icon-xs" aria-label="Show every session’s messages" onClick={only.clear}>
              <XIcon aria-hidden="true" />
            </Button>
          </span>
        )}
        <InputGroup className="ml-auto w-56 phone:w-full">
          <InputGroupAddon>
            <SearchIcon aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={`Search ${title}`}
            placeholder="Search the messages"
            value={text}
            onChange={(event) => {
              below.current = null
              setText(event.target.value)
            }}
          />
        </InputGroup>
      </div>
      <div ref={scroller} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto px-4 py-3" aria-busy={messages === undefined && !error}>
        {feed.more && messages && messages.length > 0 && (
          <div className="flex justify-center pb-3">
            <Button type="button" variant="outline" size="sm" onClick={feed.older} disabled={feed.paging} aria-busy={feed.paging}>
              {feed.paging ? <Spinner /> : 'Show older messages'}
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="pb-3 text-warn">
            Could not read the messages: {error.message}
          </p>
        )}
        {messages === undefined ? (
          !error && <PageLoading label="Loading the messages" rows={3} />
        ) : messages.length === 0 ? (
          <p className="text-muted-foreground">{searched ? `No message here holds “${searched}”.` : empty}</p>
        ) : (
          <ol aria-label={`Messages in ${title}, oldest first`} className="flex flex-col">
            {messages.map((message, index) => {
              const before = messages[index - 1]
              const day = dayLabel(message.sent_at)
              const newDay = !before || dayLabel(before.sent_at) !== day
              const firstNew = newAfter !== undefined && before !== undefined && before.seq <= newAfter && message.seq > newAfter
              return (
                <MessageRow
                  key={message.seq}
                  message={message}
                  day={newDay ? day : undefined}
                  firstNew={firstNew}
                  first={newDay || firstNew || startsRun(before, message)}
                  mixed={mixed}
                  own={own !== undefined && message.from.session_id === own}
                  onOnly={only ? undefined : onOnly}
                />
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}

function Line({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('flex items-center gap-3 pt-4 text-xs font-medium text-muted-foreground before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line', className)}>
      {children}
    </div>
  )
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

function MessageRow({
  message,
  day,
  firstNew,
  first,
  mixed,
  own,
  onOnly,
}: {
  message: ChatMessage
  day: string | undefined
  firstNew: boolean
  first: boolean
  mixed: boolean
  own: boolean
  onOnly: ((sender: ChatSender) => void) | undefined
}) {
  const { from, to, channel } = message
  const at = (
    <time dateTime={message.sent_at} title={formatFullTime(Date.parse(message.sent_at))} className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {clock(message.sent_at)}
    </time>
  )
  return (
    <li className="flex flex-col">
      {day && <Line>{day}</Line>}
      {firstNew && <Line className="text-needs before:bg-needs/40 after:bg-needs/40">New</Line>}
      <div className={cn('flex flex-col gap-0.5 border-l-2 pl-3', first ? 'mt-3' : 'pt-1', own ? 'border-l-primary' : 'border-l-transparent')}>
        {first ? (
          <div className="group flex min-h-6 flex-wrap items-baseline gap-x-2 text-sm">
            <Sender sender={from} />
            {to && (
              <>
                <ArrowRightIcon aria-label="to" className="size-3 self-center text-muted-foreground" />
                <Sender sender={to} />
              </>
            )}
            {mixed && channel && <span className="rounded-sb border border-line px-1.5 text-xs text-muted-foreground">{channelLabel(channel)}</span>}
            {at}
            {onOnly && from.session_id && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Show only the messages of ${senderName(from)}`}
                title="Only this session’s messages"
                onClick={() => onOnly(from)}
                className="self-center text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 phone:opacity-100"
              >
                <FilterIcon aria-hidden="true" />
              </Button>
            )}
          </div>
        ) : (
          <span className="sr-only">
            {senderName(from)}, {clock(message.sent_at)}
          </span>
        )}
        <p className="max-w-[75ch] text-sm break-words whitespace-pre-wrap">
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
      </div>
    </li>
  )
}

/** Who sent it: the session's name, where it works and its handle, a link to its page where the registry knows it. */
export function Sender({ sender }: { sender: ChatSender }) {
  const name = senderName(sender)
  const page = senderPage(sender)
  const place = senderPlace(sender)
  const tone = cn('font-medium break-words', !sender.name && sender.session_id && 'font-mono text-[0.8125rem]')
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      {page ? (
        <Link to={page} className={cn(tone, 'underline-offset-4 hover:underline')} title="Open this session">
          {name}
        </Link>
      ) : (
        <span className={tone}>{name}</span>
      )}
      {(place || sender.name) && (
        <span className="text-xs text-muted-foreground">
          {place}
          {sender.name && <span className="pl-1.5 font-mono phone:hidden">{sender.handle}</span>}
        </span>
      )}
    </span>
  )
}
