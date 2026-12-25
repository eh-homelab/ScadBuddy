import type { ReactNode } from 'react'
import type { ChatChannel } from '../../../api/fleetChat'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { cn } from '@/lib/utils'
import { channelLabel, senderName } from './chatText'

/** The list of chats beside the pane; on a phone it gives way to the chat that is open. */
export function ChatFrame({ list, open, children }: { list: ReactNode; open: boolean; children: ReactNode }) {
  return (
    <div className="grid min-h-0 flex-1 overflow-hidden rounded-lg border border-line md:grid-cols-[minmax(13rem,18rem)_1fr]">
      <div className={cn('min-h-0 overflow-y-auto md:block md:border-r md:border-line', open && 'hidden')}>{list}</div>
      <div className={cn('min-h-0 min-w-0 flex-col md:flex', open ? 'flex' : 'hidden')}>{children}</div>
    </div>
  )
}

/** One chat of the list: its name, its last message, when that came, and a dot while the person has not seen it. */
export function ChatItem({
  label,
  title,
  note,
  preview,
  at,
  unseen = false,
  pressed,
  onClick,
}: {
  label: string
  title?: string
  note?: string
  preview?: string
  at?: string
  unseen?: boolean
  pressed: boolean
  onClick: () => void
}) {
  return (
    <li>
      <button
        type="button"
        aria-pressed={pressed}
        title={title}
        onClick={onClick}
        className={cn(
          'flex w-full min-w-0 flex-col gap-0.5 border-l-2 px-3 py-2 text-left outline-none focus-visible:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset',
          pressed ? 'border-l-primary bg-surface-2' : 'border-l-transparent hover:bg-surface-2/60',
        )}
      >
        <span className="flex w-full items-baseline gap-2">
          <span className={cn('min-w-0 flex-1 truncate text-sm', unseen ? 'font-semibold' : 'font-medium')}>{label}</span>{' '}
          {unseen && (
            <span className="size-2 shrink-0 self-center rounded-full bg-needs">
              <span className="sr-only">New messages</span>
            </span>
          )}{' '}
          {at && (
            <span className="shrink-0 text-xs text-muted-foreground" title={formatFullTime(Date.parse(at))}>
              {timeAgo(at)}
            </span>
          )}
        </span>{' '}
        {(preview || note) && <span className="w-full truncate text-xs text-muted-foreground">{preview ?? note}</span>}
      </button>
    </li>
  )
}

export function ChannelItem({ channel, note, ...rest }: { channel: ChatChannel; note?: string; unseen?: boolean; pressed: boolean; onClick: () => void }) {
  const label = channelLabel(channel.name)
  return (
    <ChatItem
      label={label}
      title={label === channel.name ? undefined : channel.name}
      preview={note ?? (channel.last ? `${senderName(channel.last.from)}: ${channel.last.text}` : 'No messages')}
      at={channel.last?.sent_at}
      {...rest}
    />
  )
}
