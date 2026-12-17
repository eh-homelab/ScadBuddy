/* ScadBuddy's push service worker (#815 §3): shows a pending request (an approval, a question or an
 * attention request) pushed by the agent
 * (agent/src/notify/dispatcher.ts) when no ScadBuddy tab is in view, closed tabs included.
 * Registered by src/agent/webPush.ts under the scope /push-sw/, so it controls no page and
 * never stands in the way of the app's own fetches (or msw's worker in the mocked build).
 *
 * A push carries at least {request_id, session_id, reason} and nothing the conversation said, so
 * the notification names the reason only; a click opens ScadBuddy at that request's session, or,
 * for a flow grant or an agent's pairing request (#6399), at the Activity page's "Needs you".
 * A flow task (#9889) also carries task_id, run_id and, for a schema of one confirm button,
 * confirm_field and confirm_label: the button answers the task from here with the person's
 * session (`answerTask`: sent once more after a network error or a 5xx), and any other click,
 * or an answer that is refused or still fails, opens the task's run page. A task with a camera
 * block (#9925) carries its still as still_printer_id and still_name, a blob that ScadBuddy's own
 * recorders made: the notification shows it as its image, read from the API by its URL.
 * Titles mirror src/agent/attentionNotifications.ts `noticeTitle`. */

const TITLES = {
  tab_disconnected: 'The assistant lost its ScadBuddy tab',
  question: 'The assistant has a question',
  blocked: 'The assistant is blocked',
  approval: 'The assistant needs your approval',
  grant: 'A flow asks for a grant',
  pairing: 'An agent asks to use ScadBuddy',
  task: 'A flow asks you',
}
/** What to do, by reason (the agent's notify/dispatcher.ts `noticeBody`). */
const BODIES = {
  approval: 'Open ScadBuddy to decide it.',
  grant: 'Open ScadBuddy to decide it.',
  pairing: 'Open ScadBuddy to decide it.',
}
/** The reasons answered on Activity's "Needs you" (src/lib/needsYou.ts `NEEDS_YOU_PATH`), not in a session. */
const NEEDS_YOU = { grant: true, pairing: true }
const NEEDS_YOU_PATH = '/activity#needs-you'
const CONFIRM_ACTION = 'confirm'
/** The task's camera still as a notification image's URL, or null (core's GET …/camera/stills/{name}). */
function stillOf(data) {
  if (data.reason !== 'task' || typeof data.still_printer_id !== 'string' || typeof data.still_name !== 'string') return null
  if (!data.still_printer_id || !data.still_name) return null
  const path = `/api/v1/printers/${encodeURIComponent(data.still_printer_id)}/camera/stills/${encodeURIComponent(data.still_name)}`
  return new URL(path, self.location.origin).href
}
/** The page a pushed notice opens in this app, or null for a session (frontend `lib/needsYou.ts` `taskPath`). */
function hrefOf(data) {
  if (data.reason === 'task') {
    return typeof data.run_id === 'string' ? `/workflows/runs/${encodeURIComponent(data.run_id)}` : NEEDS_YOU_PATH
  }
  return NEEDS_YOU[data.reason] === true ? NEEDS_YOU_PATH : null
}

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = {}
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      // A tab in view shows it in the badge and the panel, and raises its own while hidden.
      if (windows.some((w) => w.visibilityState === 'visible')) return
      const id = typeof data.request_id === 'string' ? data.request_id : undefined
      const confirm = data.reason === 'task' && typeof data.task_id === 'string' && typeof data.confirm_field === 'string' && typeof data.confirm_label === 'string'
      const still = stillOf(data)
      await self.registration.showNotification(TITLES[data.reason] || 'The assistant needs you', {
        body: BODIES[data.reason] || 'Open ScadBuddy to answer it.',
        icon: '/logo-512.png',
        ...(still ? { image: still } : {}),
        // One per request: a page's own notification for it (same tag) replaces this, and the reverse.
        ...(id ? { tag: id } : {}),
        ...(confirm ? { actions: [{ action: CONFIRM_ACTION, title: data.confirm_label }] } : {}),
        data: {
          sessionId: typeof data.session_id === 'string' ? data.session_id : null,
          href: hrefOf(data),
          ...(confirm ? { taskId: data.task_id, confirmField: data.confirm_field } : {}),
        },
      })
    })(),
  )
})

/**
 * Answers the task as the signed-in person; true when the API took it (a 2xx). A redirect (a
 * sign-in page) is a failure, never a 200 taken for the answer. A network error or a 5xx is
 * sent once more under the same Idempotency-Key, so an answer the API took is not taken twice.
 */
async function answerTask(taskId, field) {
  const key = crypto.randomUUID()
  const send = () =>
    fetch(`/api/v1/tasks/${encodeURIComponent(taskId)}/answer`, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-scadbuddy-request': '1' },
      body: JSON.stringify({ answer: { [field]: true } }),
    })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await send()
      if (response.ok) return true
      if (response.status < 500) return false
    } catch {
      // A network error, or a redirect refused: tried once more.
    }
  }
  return false
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const info = event.notification.data || {}
  const sessionId = info.sessionId
  const href = typeof info.href === 'string' ? info.href : null
  event.waitUntil(
    (async () => {
      // A refused or lost answer opens the task, so the person can answer it by hand.
      if (event.action === CONFIRM_ACTION && info.taskId && info.confirmField && (await answerTask(info.taskId, info.confirmField))) return
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const tab = windows.find((w) => new URL(w.url).origin === self.location.origin)
      if (href) {
        if (tab) {
          // The worker controls no page, so it cannot navigate one: the page itself goes there.
          await tab.focus()
          tab.postMessage({ type: 'scadbuddy.openSession', sessionId: null, href })
          return
        }
        await self.clients.openWindow(new URL(href, self.location.origin).href)
        return
      }
      if (tab) {
        await tab.focus()
        tab.postMessage({ type: 'scadbuddy.openSession', sessionId })
        return
      }
      const url = new URL('/', self.location.origin)
      if (sessionId) url.searchParams.set('assistant-session', sessionId)
      await self.clients.openWindow(url.href)
    })(),
  )
})
