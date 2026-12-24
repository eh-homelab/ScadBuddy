import { useEffect, useRef } from 'react'
import { closePushedNotices } from './webPush'
import type { AttentionNotice } from './attention'

/**
 * #815 §3 — an OS notification for each request waiting on the person (an approval, a question
 * or an attention request, a `tab_disconnected` wait among them) that opens while this page is hidden, from the badge's own read (`useAttention`'s
 * `notices`). Nothing is shown while the page is visible: the badge and the panel say it there.
 * Permission is asked only from a click (`requestAttentionNotifications`,
 * `components/assistant/NotificationsOffer.tsx`), never on load. A click on a notification
 * focuses this tab and opens the request's session in the panel.
 *
 * #6399: the shell adds the requests no session holds (`lib/needsYou.ts` `needsYouNotices`: a
 * flow run's or a trigger's requested grant, an agent asking to pair with a tab), each with the
 * `href` a click opens: the Activity page's "Needs you". #10852: a flow task's notice shows its
 * camera still as its image, the one its push shows (`useTaskStills`); a still that comes after
 * the notice replaces it under the same tag.
 *
 * Only an open tab can notify from here; with every tab closed, Web Push does (`webPush.ts`,
 * `public/push-sw.js`). Each notification is tagged with its request id, so several ScadBuddy
 * tabs, and the push worker, raising the same request replace one another rather than stacking.
 */

export type NotificationsState = NotificationPermission | 'unsupported'

/** What the browser says about notifications for this origin. */
export function attentionNotificationsState(): NotificationsState {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
}

/** Asks for the permission; call it only from a click, which browsers require. */
export async function requestAttentionNotifications(): Promise<NotificationsState> {
  if (typeof Notification === 'undefined') return 'unsupported'
  return Notification.requestPermission()
}

/** A notification's title by reason (the agent's `harness/attention.ts` reasons). */
export function noticeTitle(reason: string): string {
  switch (reason) {
    case 'tab_disconnected':
      return 'The assistant lost its ScadBuddy tab'
    case 'question':
      return 'The assistant has a question'
    case 'blocked':
      return 'The assistant is blocked'
    case 'approval':
      return 'The assistant needs your approval'
    // #6399 — requests no session holds: a flow's grant, an agent asking to pair with a tab.
    case 'grant':
      return 'A flow asks for a grant'
    case 'pairing':
      return 'An agent asks to use ScadBuddy'
    // #7143 — a loaded tray no spool is linked to.
    case 'unknown_spool':
      return 'An unknown spool is loaded'
    // #7167 — a spool came out of its tray, and its home dry box waits for the next spool.
    case 'home_return':
      return 'A dry box waits for a spool'
    // #11554 — a spool came out of a slot as another left its dry box for one.
    case 'spool_offer':
      return 'A spool may go into a dry box'
    // #8683 — a native print run waits for a spool to be loaded into its printer.
    case 'spool_wait':
      return 'A print waits for a spool'
    // #9889 — a flow opened a task with `notify`.
    case 'task':
      return 'A flow asks you'
    // #10216 — a saved output's background mesh check found something.
    case 'mesh_check':
      return 'A mesh check found something'
    // #9037 — a label queue or printer has a condition a person must act on.
    case 'label_printer':
      return 'A label printer needs you'
    default:
      return 'The assistant needs you'
  }
}

/** #8527 — the title of a request a flow run's call parked: it names the flow, not the assistant,
 * with `noticeTitle`'s wording for each reason (#10694). */
export function flowNoticeTitle(flow: string, reason: string): string {
  switch (reason) {
    case 'approval':
      return `Flow ${flow} needs your approval`
    case 'question':
      return `Flow ${flow} has a question`
    case 'blocked':
      return `Flow ${flow} is blocked`
    case 'tab_disconnected':
      return `Flow ${flow} lost its ScadBuddy tab`
    default:
      return `Flow ${flow} needs you`
  }
}

/** A notice's title: the flow's for a flow run's request, else the reason's. */
export const titleOf = (notice: Pick<AttentionNotice, 'reason' | 'flow'>): string =>
  notice.flow ? flowNoticeTitle(notice.flow, notice.reason) : noticeTitle(notice.reason)

/** The most of a message a notification's body carries. */
export const NOTICE_BODY_MAX = 200

const bodyOf = (message: string) => (message.length > NOTICE_BODY_MAX ? `${message.slice(0, NOTICE_BODY_MAX - 1)}…` : message)

/**
 * Raises the notice's notification and keeps it, with the image it shows, in `shown` and
 * `images`; false where the browser has no constructor.
 */
function raise(
  notice: AttentionNotice,
  shown: Map<string, Notification>,
  images: Map<string, string | undefined>,
  open: { readonly current: (sessionId: string | null, href?: string) => void },
): boolean {
  // `image` is the spec's, which the DOM types leave out.
  const options: NotificationOptions & { image?: string } = { body: bodyOf(notice.message), tag: notice.id }
  if (notice.image) options.image = notice.image
  let notification: Notification
  try {
    notification = new Notification(titleOf(notice), options)
  } catch {
    // Android's Chrome has no constructor (only a service worker's showNotification).
    return false
  }
  notification.onclick = () => {
    window.focus()
    notification.close()
    if (notice.href) open.current(notice.sessionId, notice.href)
    else open.current(notice.sessionId)
  }
  shown.set(notice.id, notification)
  images.set(notice.id, notice.image)
  return true
}

/**
 * Raises a notification for each notice first seen while the page is hidden, and closes it
 * once its request is no longer listed or the page is shown again. A request that leaves the
 * list also closes the push worker's notification under its tag (`webPush.ts` `closePushedNotices`). `notices` is null while
 * unknown (no read has answered), which changes nothing. The first answer is taken as
 * already seen, so a reload does not announce what was waiting before it.
 */
export function useAttentionNotifications(
  notices: readonly AttentionNotice[] | null,
  enabled: boolean,
  /** A click: the request's session, or (#6399) the page a request no session holds is answered on. */
  onOpen: (sessionId: string | null, href?: string) => void,
): void {
  const seen = useRef<Set<string> | null>(null)
  const shown = useRef(new Map<string, Notification>())
  /** The image each shown notification was raised with. */
  const images = useRef(new Map<string, string | undefined>())
  const open = useRef(onOpen)
  useEffect(() => {
    open.current = onOpen
  }, [onOpen])

  useEffect(() => {
    if (!enabled) {
      seen.current = null
      return
    }
    if (notices === null) return
    const ids = new Set(notices.map((n) => n.id))
    for (const [id, notification] of shown.current) {
      if (!ids.has(id)) {
        notification.close()
        shown.current.delete(id)
        images.current.delete(id)
      }
    }
    const before = seen.current
    seen.current = ids
    if (before === null) return
    const gone = [...before].filter((id) => !ids.has(id))
    if (gone.length > 0) void closePushedNotices(gone)
    if (document.visibilityState !== 'hidden' || attentionNotificationsState() !== 'granted') return
    for (const notice of notices) {
      if (before.has(notice.id)) {
        // #10852 — a shown task notice whose camera still came after it is raised again with the
        // still: the same tag replaces it.
        if (shown.current.has(notice.id) && notice.image && images.current.get(notice.id) !== notice.image) {
          if (!raise(notice, shown.current, images.current, open)) return
        }
        continue
      }
      if (!raise(notice, shown.current, images.current, open)) return
    }
  }, [notices, enabled])

  useEffect(() => {
    const live = shown.current
    const kept = images.current
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      for (const notification of live.values()) notification.close()
      live.clear()
      kept.clear()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      for (const notification of live.values()) notification.close()
      live.clear()
    }
  }, [])
}
