import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { ChevronDownIcon, UsersIcon } from 'lucide-react'
import { ApiError } from '../../../api/client'
import { readChatChannels, readChatMembers, readChatMessages, type ChatChannel, type ChatMember, type ChatPageOptions, type ChatSender } from '../../../api/fleetChat'
import { plural } from '../../../lib/format'
import { PageLoading } from '../../PageState'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { ChannelItem, ChatFrame } from './ChatList'
import { ChatPane, Sender } from './ChatPane'
import { channelLabel, channelUrl } from './chatText'
import { useSeen } from './seen'
import { useChatRead } from './useChatFeed'

/** A channel with no message for this long folds away with the other quiet ones. */
export const QUIET_MS = 7 * 86_400_000

/** The channels, with when they were read, which is what a quiet one is measured against. */
const readNow = async (signal: AbortSignal) => ({ ...(await readChatChannels(signal)), at: Date.now() })

/**
 * #9465, #11663 — the Fleet page's Chat: fleet chat's channels, from core (`api/fleetChat.ts`), as a person reads
 * them, so no session's cursor moves. The channels in use come first, each with its last message and a dot while the person has not
 * seen it; the quiet ones fold under one line. A sender shows by its session's name and links to its page. The channel
 * open is in the address (`channel`). Every text is drawn as text.
 */
export function FleetChat() {
  const [params, setParams] = useSearchParams()
  const { data, error } = useChatRead('channels', readNow)
  const channels = data?.channels
  const { seen, isNew, look } = useSeen(channels)
  const asked = params.get('channel')
  // With none asked for, the newest channel opens, and stays open when another gets a message.
  const [first, setFirst] = useState<string>()
  if (first === undefined && channels?.[0]) setFirst(channels[0].name)
  const open = (name: string | null) =>
    setParams(
      (now) => {
        const next = new URLSearchParams(now)
        if (name) next.set('channel', name)
        else next.delete('channel')
        return next
      },
      { replace: true },
    )

  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return <p className="text-muted-foreground">Sign in to ScadBuddy yourself to read the chat of your sessions.</p>
  if (error instanceof ApiError && error.status === 404) return <p className="text-muted-foreground">This server does not serve the fleet chat yet.</p>
  if (!channels)
    return error ? (
      <p role="alert" className="text-warn">
        Could not read the channels: {error.message}
      </p>
    ) : (
      <PageLoading label="Loading the channels" rows={3} />
    )
  if (channels.length === 0) return <p className="text-muted-foreground">No session has joined a channel yet. A channel shows here once a session joins it with fleet_join.</p>

  const busy = channels.filter((channel) => channel.last && data.at - Date.parse(channel.last.sent_at) < QUIET_MS)
  const quiet = channels.filter((channel) => !busy.includes(channel))
  const shown = channels.find((channel) => channel.name === asked) ?? channels.find((channel) => channel.name === first) ?? channels[0]!
  const item = (channel: ChatChannel) => (
    <ChannelItem key={channel.name} channel={channel} unseen={channel !== shown && isNew(channel)} pressed={channel === shown} onClick={() => open(channel.name)} />
  )

  return (
    <>
      {error && (
        <p role="alert" className="text-warn">
          Could not read the channels again: {error.message}
        </p>
      )}
      <ChatFrame
        open={asked === shown.name}
        list={
          <>
            {busy.length > 0 && (
              <ul aria-label="Channels" className="flex flex-col">
                {busy.map(item)}
              </ul>
            )}
            {quiet.length > 0 && (
              <Collapsible defaultOpen={busy.length === 0 || quiet.includes(shown)}>
                <CollapsibleTrigger className="group flex w-full items-center gap-1.5 px-3.5 py-2.5 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
                  <ChevronDownIcon aria-hidden="true" className="size-3.5 -rotate-90 transition-transform group-data-[state=open]:rotate-0 motion-reduce:transition-none" />
                  {plural(quiet.length, 'quiet channel', 'quiet channels')}
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <ul aria-label="Quiet channels" className="flex flex-col">
                    {quiet.map(item)}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            )}
          </>
        }
      >
        {seen && <ChannelPane key={shown.name} channel={shown} seenBefore={seen[shown.name]} look={look} onBack={() => open(null)} />}
      </ChatFrame>
    </>
  )
}

function ChannelPane({ channel, seenBefore, look, onBack }: { channel: ChatChannel; seenBefore: number | undefined; look: (name: string, seq: number) => void; onBack: () => void }) {
  const { name } = channel
  const [newAfter] = useState(seenBefore)
  const [only, setOnly] = useState<ChatSender | null>(null)
  const from = only?.session_id ?? null
  const read = useCallback((options: ChatPageOptions, signal: AbortSignal) => readChatMessages(name, from, options, signal), [name, from])
  const onNewest = useCallback((seq: number) => look(name, seq), [look, name])
  return (
    <ChatPane
      chat={`${name} ${from ?? ''}`}
      title={channelLabel(name)}
      url={channelUrl(name)}
      read={read}
      empty="No message in this channel yet."
      newAfter={newAfter}
      only={only && { sender: only, clear: () => setOnly(null) }}
      onOnly={setOnly}
      onNewest={onNewest}
      onBack={onBack}
    >
      <Members channel={channel} />
    </ChatPane>
  )
}

/** How many sessions are in the channel, and on a press which. */
export function Members({ channel }: { channel: ChatChannel }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="xs" className="text-muted-foreground">
          <UsersIcon aria-hidden="true" />
          {plural(channel.members, 'member', 'members')}, {channel.running} running
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80">
        <PopoverTitle>Members</PopoverTitle>
        <MemberList channel={channel.name} />
      </PopoverContent>
    </Popover>
  )
}

function MemberList({ channel }: { channel: string }) {
  const [members, setMembers] = useState<ChatMember[]>()
  const [error, setError] = useState<Error>()
  useEffect(() => {
    const controller = new AbortController()
    readChatMembers(channel, controller.signal).then(
      (answer) => setMembers(answer.members),
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause : new Error(String(cause)))
      },
    )
    return () => controller.abort()
  }, [channel])
  if (error)
    return (
      <p role="alert" className="text-warn">
        Could not read the members: {error.message}
      </p>
    )
  if (!members) return <PageLoading label="Loading the members" rows={2} />
  if (members.length === 0) return <p className="text-muted-foreground">No session is in this channel now.</p>
  return (
    <ul aria-label="Members" className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
      {members.map((member) => (
        <li key={member.handle} className="flex items-baseline gap-2">
          <span aria-hidden="true" className={cn('size-2 shrink-0 self-center rounded-full', member.running ? 'bg-ok' : 'border border-faint')} />
          <Sender sender={member} />
          <span className="sr-only">{member.running ? 'running' : 'not running'}</span>
        </li>
      ))}
    </ul>
  )
}
