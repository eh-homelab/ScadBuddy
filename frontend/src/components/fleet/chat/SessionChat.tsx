import { useCallback, useState } from 'react'
import { useSearchParams } from 'react-router'
import { readChatMessages, readSessionChat, readSessionChats, type ChatChannel, type ChatPageOptions, type ChatSender } from '../../../api/fleetChat'
import { plural } from '../../../lib/format'
import { PageLoading } from '../../PageState'
import { Button } from '@/components/ui/button'
import { ChannelItem, ChatFrame, ChatItem } from './ChatList'
import { ChatPane } from './ChatPane'
import { channelLabel, channelUrl } from './chatText'
import { Members } from './FleetChat'
import { useChatRead } from './useChatFeed'

/** The address's `chat` for the session's direct messages; no channel's name holds an `@`. */
const DIRECT = '@direct'

/**
 * #11664 — a session's page's Chat: what concerns the session in one timeline (what it posted, what was sent to it, and
 * the posts that name it), its direct messages, and each channel it is in, whole, with its own posts marked. What is open is in the
 * address (`chat`). The reads are core's (`api/fleetChat.ts`), by the rule of the session's transcript.
 */
export function SessionChat({ sessionId }: { sessionId: string }) {
  const [params, setParams] = useSearchParams()
  const { data, error } = useChatRead(sessionId, useCallback((signal: AbortSignal) => readSessionChats(sessionId, signal), [sessionId]))
  // On a phone the list and the chat take turns, and the timeline is what opens.
  const [listed, setListed] = useState(false)
  const asked = params.get('chat')
  const open = (chat: string | null) => {
    setListed(false)
    setParams(
      (now) => {
        const next = new URLSearchParams(now)
        if (chat) next.set('chat', chat)
        else next.delete('chat')
        return next
      },
      { replace: true },
    )
  }
  if (!data)
    return error ? (
      <p role="alert" className="text-warn">
        Could not read the session’s chats: {error.message}
      </p>
    ) : (
      <PageLoading label="Loading the session’s chats" rows={3} />
    )
  if (data.channels.length === 0 && data.direct === 0) return <p className="text-muted-foreground">This session has not used fleet chat: it is in no channel, and sent or got no message.</p>

  const channel = data.channels.find((each) => each.name === asked)
  const direct = asked === DIRECT
  const back = () => setListed(true)
  return (
    <div className="flex h-[min(44rem,calc(100dvh-10rem))] min-h-80 flex-col">
      <ChatFrame
        open={!listed}
        list={
          <ul aria-label="Chats of this session" className="flex flex-col">
            <ChatItem label="About this session" note="Its posts, and the ones to it or naming it" pressed={!channel && !direct} onClick={() => open(null)} />
            {data.direct > 0 && <ChatItem label="Direct messages" note={plural(data.direct, 'message', 'messages')} pressed={direct} onClick={() => open(DIRECT)} />}
            {data.channels.map((each) => (
              <ChannelItem
                key={each.name}
                channel={each}
                note={each.posts ? `${plural(each.posts, 'post', 'posts')} of this session` : 'No post of this session'}
                pressed={each === channel}
                onClick={() => open(each.name)}
              />
            ))}
          </ul>
        }
      >
        {channel ? (
          <SessionChannel key={channel.name} sessionId={sessionId} channel={channel} onBack={back} />
        ) : (
          <About key={direct ? DIRECT : ''} sessionId={sessionId} direct={direct} onBack={back} />
        )}
      </ChatFrame>
    </div>
  )
}

function About({ sessionId, direct, onBack }: { sessionId: string; direct: boolean; onBack: () => void }) {
  const read = useCallback((options: ChatPageOptions, signal: AbortSignal) => readSessionChat(sessionId, direct, options, signal), [sessionId, direct])
  return (
    <ChatPane
      chat={direct ? DIRECT : ''}
      title={direct ? 'Direct messages' : 'About this session'}
      read={read}
      empty={direct ? 'No direct message yet.' : 'It posted nothing yet, and no message names it.'}
      mixed={!direct}
      own={sessionId}
      onBack={onBack}
    />
  )
}

function SessionChannel({ sessionId, channel, onBack }: { sessionId: string; channel: ChatChannel; onBack: () => void }) {
  const { name } = channel
  const [only, setOnly] = useState<ChatSender | null>(null)
  const [mine, setMine] = useState(false)
  const from = mine ? sessionId : (only?.session_id ?? null)
  const read = useCallback((options: ChatPageOptions, signal: AbortSignal) => readChatMessages(name, from, options, signal), [name, from])
  return (
    <ChatPane
      chat={`${name} ${from ?? ''}`}
      title={channelLabel(name)}
      url={channelUrl(name)}
      read={read}
      empty={mine ? 'This session posted nothing here.' : 'No message in this channel yet.'}
      own={sessionId}
      only={only && !mine ? { sender: only, clear: () => setOnly(null) } : null}
      onOnly={mine ? undefined : setOnly}
      onBack={onBack}
    >
      <Button type="button" variant={mine ? 'secondary' : 'ghost'} size="xs" aria-pressed={mine} onClick={() => setMine(!mine)} className={mine ? undefined : 'text-muted-foreground'}>
        Only this session
      </Button>
      <Members channel={channel} />
    </ChatPane>
  )
}
