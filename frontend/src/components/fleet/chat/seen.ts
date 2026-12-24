import { useCallback, useEffect, useState } from 'react'
import type { ChatChannel } from '../../../api/fleetChat'

/** The newest message this browser showed of each channel, by the channel's name. */
type Seen = Readonly<Record<string, number>>

export const SEEN_KEY = 'scadbuddy.fleet.chat.seen'

function load(): Seen | undefined {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? 'null')
    return raw && typeof raw === 'object' ? (raw as Seen) : undefined
  } catch {
    return undefined
  }
}

/**
 * What came in since the person last looked, on this browser alone. On its first visit nothing is new: every channel counts as
 * seen up to its newest message then.
 */
export function useSeen(channels: readonly ChatChannel[] | undefined) {
  const [seen, setSeen] = useState(load)
  const save = useCallback((next: Seen) => {
    setSeen(next)
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(next))
    } catch {
      // A browser that keeps nothing: it is then kept while the page is open.
    }
  }, [])
  useEffect(() => {
    if (!seen && channels) save(Object.fromEntries(channels.map((channel) => [channel.name, channel.last?.seq ?? 0])))
  }, [seen, channels, save])
  const look = useCallback(
    (name: string, seq: number) => {
      if (seen && (seen[name] ?? 0) < seq) save({ ...seen, [name]: seq })
    },
    [seen, save],
  )
  /** A channel this browser never saw is one made since: all of it is new. */
  const isNew = (channel: ChatChannel) => !!seen && !!channel.last && channel.last.seq > (seen[channel.name] ?? 0)
  return { seen, isNew, look }
}
