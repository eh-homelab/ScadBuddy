import { useCallback, useEffect, useRef, useState } from 'react'
import { inputURL, pictureURL, type DesktopFrame, type DesktopInput } from '../../../api/fleetDesktops'

/**
 * #11899 — an open remote desktop: its input socket, which also says its size and why it ended, and
 * which picture to show. A lost socket comes back by itself; the desktop goes on in the service.
 *
 * The picture is an MJPEG stream in an `<img>`, which a car that blocks video still shows. An `<img>`
 * says nothing when its stream stops and keeps the last frame, so a new stream is asked for with each
 * new socket and every {@link RENEW_MS}. The one on screen stays until the next one shows a frame.
 */

export const RENEW_MS = 60_000
/** How long a new stream has to show a frame before another one is asked for. */
export const FRAME_WAIT_MS = 15_000
const RETRY_MS = [250, 1_000, 2_000, 4_000]
/** How many sockets in a row may fail to open before the page says so. It goes on trying. */
const QUIET_FAILURES = 2
/** Reasons that a new socket mends: the front door's proof of who asks runs out every few minutes. */
const AGAIN = new Set(['signed-out', 'desktops-unreachable'])
const AGAIN_MAX = 4

export type DesktopNow =
  | { state: 'connecting' }
  | { state: 'open' }
  /** The socket is away; `said` once it has been for a while. */
  | { state: 'reconnecting'; said: boolean }
  | { state: 'ended'; reason: string }

export function useDesktop(id: string) {
  const [now, setNow] = useState<DesktopNow>({ state: 'connecting' })
  const [size, setSize] = useState<{ width: number; height: number }>()
  /** How many characters of the last text the machine's keyboard has no key for. */
  const [refused, setRefused] = useState(0)
  const [asked, setAsked] = useState(1)
  const [shown, setShown] = useState(0)
  const socket = useRef<WebSocket>(undefined)

  useEffect(() => {
    let over = false
    let failures = 0
    let again = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const connect = () => {
      const ws = new WebSocket(inputURL(id))
      socket.current = ws
      let told = false
      /** The desktop's end, from its last message or, where that got lost, from the close. */
      const end = (reason: string) => {
        if (told) return
        told = true
        if (AGAIN.has(reason) && again++ < AGAIN_MAX) return
        over = true
        setNow({ state: 'ended', reason })
        ws.close()
      }
      ws.onmessage = ({ data }) => {
        const frame = readFrame(data)
        if (over || !frame) return
        if (frame.type === 'text-refused') setRefused(frame.missing)
        else if (frame.state === 'open') {
          failures = again = 0
          setSize({ width: frame.width, height: frame.height })
          setNow({ state: 'open' })
        } else end(frame.reason)
      }
      ws.onopen = () => {
        if (!over) setAsked((n) => n + 1)
      }
      ws.onclose = ({ code, reason }) => {
        if (!over && code === 1000 && reason) end(reason)
        if (over) return
        socket.current = undefined
        const wait = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]
        failures++
        setNow({ state: 'reconnecting', said: failures > QUIET_FAILURES })
        timer = setTimeout(connect, wait)
      }
    }
    connect()
    return () => {
      over = true
      clearTimeout(timer)
      socket.current?.close()
      socket.current = undefined
    }
  }, [id])

  // The next stream, sooner while the one asked for shows nothing.
  const waiting = asked !== shown
  const live = now.state !== 'ended'
  useEffect(() => {
    if (!live) return
    const timer = setTimeout(() => setAsked((n) => n + 1), waiting ? FRAME_WAIT_MS : RENEW_MS)
    return () => clearTimeout(timer)
  }, [asked, waiting, live])

  const send = useCallback((...events: DesktopInput[]): boolean => {
    const ws = socket.current
    if (ws?.readyState !== WebSocket.OPEN) return false
    for (const event of events) ws.send(JSON.stringify(event))
    return true
  }, [])

  /** The streams to draw, the oldest first: the one on screen, and the one that will take its place. */
  const pictures = (shown === 0 || shown === asked ? [asked] : [shown, asked]).map((n) => ({ n, src: pictureURL(id, n), showing: n === shown }))
  const framed = useCallback((n: number) => setShown((was) => Math.max(was, n)), [])

  return { now, size, refused, clearRefused: useCallback(() => setRefused(0), []), pictures: live ? pictures : pictures.slice(0, 1), framed, send }
}

function readFrame(data: unknown): DesktopFrame | undefined {
  try {
    const frame = JSON.parse(String(data)) as DesktopFrame
    return frame.type === 'state' || frame.type === 'text-refused' ? frame : undefined
  } catch {
    return undefined
  }
}
