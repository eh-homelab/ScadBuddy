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
 * recorders made, and still_url, its signed URL (#10852): the notification shows it as its image,
 * read from the API by that URL (`stillOf`).
 * Titles mirror src/agent/attentionNotifications.ts `noticeTitle`.
 * A flow task's notification leaves once the task is not open (#9926): each push first reads
 * every other shown task's state (`GET /api/v1/tasks/{id}`) and closes the ones answered,
 * cancelled, expired or ended elsewhere (a read that fails leaves the notification as it is),
 * and an open tab closes it when the task leaves its "Needs you" (`src/agent/webPush.ts`
 * `closePushedNotices`); a page inside Bambuddy's frame closes none. A confirm the API took shows
 * "Answered" for ANSWERED_SHOW_MS, or less: the answer takes the task off an open tab's list, and
 * that tab closes the notice under the same tag.
 * A spool that waits for an answer (#11632: an unknown spool, a dry box's question, a spool offered
 * for a dry box) opens its own window on "Needs you" (`reviewPath`). An offer carries offer_id and
 * accept_label: its button puts the spool in the box (`acceptOffer`), with the write the window
 * makes, and the notice that says so has an Undo (`undoAccept`). An offer that no longer holds
 * moves nothing, and the notice says that. A push also closes each shown spool notification whose
 * spool no longer waits (`closeAnsweredSpools`). */

const TITLES = {
  tab_disconnected: 'The assistant lost its ScadBuddy tab',
  question: 'The assistant has a question',
  blocked: 'The assistant is blocked',
  approval: 'The assistant needs your approval',
  grant: 'A flow asks for a grant',
  pairing: 'An agent asks to use ScadBuddy',
  task: 'A flow asks you',
  unknown_spool: 'An unknown spool is loaded',
  home_return: 'A dry box waits for a spool',
  spool_offer: 'A spool may go into a dry box',
}
/** What to do, by reason (the agent's notify/dispatcher.ts `noticeBody`). */
const BODIES = {
  approval: 'Open ScadBuddy to decide it.',
  grant: 'Open ScadBuddy to decide it.',
  pairing: 'Open ScadBuddy to decide it.',
  unknown_spool: 'Open ScadBuddy to say which spool it is.',
  home_return: 'Open ScadBuddy to say which spool goes in.',
}
/** The reasons answered on Activity's "Needs you" (src/lib/needsYou.ts `NEEDS_YOU_PATH`), not in a session. */
const NEEDS_YOU = { grant: true, pairing: true }
const NEEDS_YOU_PATH = '/activity#needs-you'
/** The spools' reasons (#11632), each answered in its own window on "Needs you". */
const SPOOLS = { unknown_spool: true, home_return: true, spool_offer: true }
/** "Needs you" with the request open (src/lib/needsYou.ts `reviewPath`). */
const reviewPath = (id) => `/activity?review=${encodeURIComponent(id)}#needs-you`
const FILAMENT = '/api/v1/filament'
const ACCEPT_ACTION = 'accept'
const UNDO_ACTION = 'undo'
const OFFER_TAG = 'spool-offer:'
/** Not the offer's own tag: an open tab closes that one as the offer leaves its list. */
const ACCEPTED_TAG = 'spool-accepted:'
const CONFIRM_ACTION = 'confirm'
const TASK_TAG = 'task:'
/** How long the "Answered" notice of a confirm stays before the worker closes it. */
const ANSWERED_SHOW_MS = 4000
/** The path of a still's signed URL (core's `internal/stillurl` `Path`), checked before the URL is used. */
const SIGNED_STILL = /^\/api\/v1\/printers\/[^/]+\/camera\/stills\/[^/]+\/signed$/
/**
 * The task's camera still as a notification image's URL, or null. The push's `still_url` is the
 * still's signed URL (#10852), which loads with no session: whether the browser sends its cookies
 * with a notification image's fetch is not known. Only one on this origin, on the signed route,
 * is taken. With none (an agent or API from before it, or one with no KEK), the session route
 * GET …/camera/stills/{name} is the image.
 */
function stillOf(data) {
  if (data.reason !== 'task' || typeof data.still_printer_id !== 'string' || typeof data.still_name !== 'string') return null
  if (!data.still_printer_id || !data.still_name) return null
  if (typeof data.still_url === 'string' && data.still_url) {
    try {
      const signed = new URL(data.still_url, self.location.origin)
      if (signed.origin === self.location.origin && SIGNED_STILL.test(signed.pathname)) return signed.href
    } catch {
      // Not a URL: the session route below.
    }
  }
  const path = `/api/v1/printers/${encodeURIComponent(data.still_printer_id)}/camera/stills/${encodeURIComponent(data.still_name)}`
  return new URL(path, self.location.origin).href
}
/** The page a pushed notice opens in this app, or null for a session (frontend `lib/needsYou.ts` `taskPath`). */
function hrefOf(data) {
  if (data.reason === 'task') {
    return typeof data.run_id === 'string' ? `/workflows/runs/${encodeURIComponent(data.run_id)}` : NEEDS_YOU_PATH
  }
  if (SPOOLS[data.reason] === true && typeof data.request_id === 'string') return reviewPath(data.request_id)
  return NEEDS_YOU[data.reason] === true ? NEEDS_YOU_PATH : null
}

/** One call with the person's session: `{ status, body }`, or null when it did not get an answer. A redirect (a sign-in page) is none. */
async function call(path, body) {
  try {
    const response = await fetch(path, {
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      credentials: 'include',
      redirect: 'error',
      headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), 'x-scadbuddy-request': '1' },
    })
    return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) }
  } catch {
    return null
  }
}

/**
 * Moves a spool from the place it was read in, only into an empty box: what the page's window
 * sends (src/api/filament.ts `moveSpool`). 'done', 'refused' (it is somewhere else now, or the
 * box is not empty) or 'failed'. A lost answer or a 5xx is sent once more: a spool that is in
 * `to` by then was moved by the first try.
 */
async function moveSpool(id, from, to, more) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await call(`${FILAMENT}/spools/${encodeURIComponent(id)}/move`, { location_id: to, if_occupied: 'refuse', expected_location_id: from, ...more })
    if (answer?.ok) return 'done'
    if (attempt > 0 && answer?.status === 409 && answer.body?.code === 'move_stale' && answer.body.location_id === to && !answer.body.archived) return 'done'
    if (answer && answer.status < 500) return answer.status === 409 || answer.status === 404 ? 'refused' : 'failed'
  }
  return 'failed'
}

/** The offers that stand, or null when they could not be read. */
async function spoolOffers() {
  const answer = await call(`${FILAMENT}/spool-offers`)
  return answer?.ok && Array.isArray(answer.body?.offers) ? answer.body.offers : null
}

/** A spool notice of this worker's own, which a click opens "Needs you" from. */
async function sayOfSpool(tag, title, body, more) {
  await self.registration.showNotification(title, { body, icon: '/logo-512.png', tag, ...more, data: { href: NEEDS_YOU_PATH, ...more?.data } })
}

/**
 * Puts an offer's spool in its dry box, as the window's answer does
 * (src/components/filament/HomeReturnDialog.tsx `put`), and offers to undo it. An offer that no
 * longer stands, or a spool or box that changed since, moves nothing and says so. False when
 * ScadBuddy could not be asked: the person answers by hand.
 */
async function acceptOffer(offerId) {
  const offers = await spoolOffers()
  if (!offers) return false
  const tag = `${ACCEPTED_TAG}${offerId}`
  const stale = () => sayOfSpool(tag, 'Nothing was moved', 'That suggestion no longer holds. Open ScadBuddy to see what waits for you.')
  const offer = offers.find((one) => one.id === offerId && one.box)
  if (!offer) {
    await stale()
    return true
  }
  const read = await call(`${FILAMENT}/spools/${encodeURIComponent(offer.spool.id)}`)
  if (!read?.ok || !read.body) return false
  const from = read.body.location_id ?? null
  const home = read.body.home_location_id ?? null
  // A move into the spool's own home answers its prompt; the server refuses that for another box.
  const moved = await moveSpool(offer.spool.id, from, offer.box.id, home === offer.box.id ? { answers: offer.spool.id } : {})
  if (moved === 'failed') return false
  if (moved === 'refused') {
    await stale()
    return true
  }
  await sayOfSpool(tag, `${offer.spool.code} is in ${offer.box.name}`, 'ScadBuddy put it there.', {
    actions: [{ action: UNDO_ACTION, title: 'Undo' }],
    data: { undo: { spool: offer.spool.id, code: offer.spool.code, box: offer.box.id, from, home, asked: read.body.home_asked_at != null } },
  })
  return true
}

/** Takes an accepted offer back, as the page's undo does (src/lib/undo.ts `undoSteps`): the spool leaves the box, and its question opens again. */
async function undoAccept(tag, undo) {
  let done = await moveSpool(undo.spool, undo.box, undo.from, { restores_home: undo.home })
  if (done === 'done' && undo.asked && undo.from === null) done = await moveSpool(undo.spool, null, null, { reopens: undo.spool })
  if (done === 'done') await sayOfSpool(tag, 'Undone', `${undo.code} is where it was.`)
  else await sayOfSpool(tag, 'The undo stopped', `Open ScadBuddy to check where ${undo.code} is.`)
}

/** The ids of what waits, by the tag its notifications have; a list that could not be read is left out. */
const SPOOL_LISTS = [
  [OFFER_TAG, async () => (await spoolOffers())?.map((offer) => offer.id)],
  ['unknown_spool:', async () => {
    const answer = await call(`${FILAMENT}/unknown-trays`)
    return answer?.ok && Array.isArray(answer.body?.trays) ? answer.body.trays.map((tray) => tray.id) : undefined
  }],
  ['home-return:', async () => {
    // An offered spool asks nothing else (src/lib/needsYou.ts `needsYouItems`). Core lists an
    // unknown tray's offer while that tray is unknown (tools/go/core/internal/spooloffers `holds`).
    const [answer, offers] = await Promise.all([call(`${FILAMENT}/spools?awaiting_home=true`), spoolOffers()])
    if (!answer?.ok || !Array.isArray(answer.body) || !offers) return undefined
    const offered = new Set(offers.map((offer) => offer.spool.id))
    return answer.body.map((spool) => spool.id).filter((id) => !offered.has(id))
  }],
]

/** Closes each shown spool notification but `keep` whose spool no longer waits (#11632). */
async function closeAnsweredSpools(keep) {
  const shown = await self.registration.getNotifications()
  await Promise.all(
    SPOOL_LISTS.map(async ([prefix, read]) => {
      const mine = shown.filter((n) => typeof n.tag === 'string' && n.tag.startsWith(prefix) && n.tag !== keep)
      const ids = mine.length > 0 ? await read() : undefined
      if (ids) for (const n of mine) if (!ids.includes(n.tag.slice(prefix.length))) n.close()
    }),
  )
}

/**
 * Whether the task is still open: false once the API says another state or no such task (404),
 * null when it could not be read (a network error, a sign-in redirect, another status).
 */
async function taskOpen(taskId) {
  try {
    const response = await fetch(`/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      credentials: 'include',
      redirect: 'error',
      headers: { accept: 'application/json', 'x-scadbuddy-request': '1' },
    })
    if (response.status === 404) return false
    if (!response.ok) return null
    const body = await response.json()
    return typeof body?.state === 'string' ? body.state === 'open' : null
  } catch {
    return null
  }
}

/** Closes each shown task notification but `keep` whose task is no longer open. */
async function closeEndedTasks(keep) {
  const shown = await self.registration.getNotifications()
  await Promise.all(
    shown
      .filter((n) => typeof n.tag === 'string' && n.tag.startsWith(TASK_TAG) && n.tag !== keep)
      .map(async (n) => {
        if ((await taskOpen(n.tag.slice(TASK_TAG.length))) === false) n.close()
      }),
  )
}

/** Says a confirm was taken, under the task's tag, then closes the notice after ANSWERED_SHOW_MS. An open tab may close it sooner. */
async function showAnswered(taskId, label) {
  const tag = `${TASK_TAG}${taskId}`
  await self.registration.showNotification('Answered', { body: label || 'Your answer was sent.', icon: '/logo-512.png', tag })
  await new Promise((resolve) => setTimeout(resolve, ANSWERED_SHOW_MS))
  for (const n of await self.registration.getNotifications({ tag })) n.close()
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
      const id = typeof data.request_id === 'string' ? data.request_id : undefined
      await Promise.all([closeEndedTasks(id), closeAnsweredSpools(id)])
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      // A tab in view shows it in the badge and the panel, and raises its own while hidden.
      if (windows.some((w) => w.visibilityState === 'visible')) return
      const confirm = data.reason === 'task' && typeof data.task_id === 'string' && typeof data.confirm_field === 'string' && typeof data.confirm_label === 'string'
      const accept = data.reason === 'spool_offer' && typeof data.offer_id === 'string' && typeof data.accept_label === 'string'
      const still = stillOf(data)
      await self.registration.showNotification(TITLES[data.reason] || 'The assistant needs you', {
        body: BODIES[data.reason] || 'Open ScadBuddy to answer it.',
        icon: '/logo-512.png',
        ...(still ? { image: still } : {}),
        // One per request: a page's own notification for it (same tag) replaces this, and the reverse.
        ...(id ? { tag: id } : {}),
        ...(confirm ? { actions: [{ action: CONFIRM_ACTION, title: data.confirm_label }] } : {}),
        ...(accept ? { actions: [{ action: ACCEPT_ACTION, title: data.accept_label }] } : {}),
        data: {
          sessionId: typeof data.session_id === 'string' ? data.session_id : null,
          href: hrefOf(data),
          ...(confirm ? { taskId: data.task_id, confirmField: data.confirm_field, confirmLabel: data.confirm_label } : {}),
          ...(accept ? { offerId: data.offer_id } : {}),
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
      if (event.action === CONFIRM_ACTION && info.taskId && info.confirmField && (await answerTask(info.taskId, info.confirmField))) {
        await showAnswered(info.taskId, info.confirmLabel)
        return
      }
      if (event.action === ACCEPT_ACTION && info.offerId && (await acceptOffer(info.offerId))) return
      if (event.action === UNDO_ACTION && info.undo) {
        await undoAccept(event.notification.tag, info.undo)
        return
      }
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const tab = windows.find((w) => {
        const url = new URL(w.url)
        // Not the assistant's own window (#11491, src/components/assistant/popout.ts `POPOUT_PATH`):
        // the page it came from takes the message, and brings that window forward itself.
        return url.origin === self.location.origin && url.pathname !== '/assistant'
      })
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
