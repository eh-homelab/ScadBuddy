import { describe, expect, it, vi } from 'vitest'
import source from '../public/push-sw.js?raw'
import { POPOUT_PATH } from './components/assistant/popout'

// #9889: the push service worker (public/push-sw.js) shows a flow task's confirm button and
// answers the task from the worker with the person's session.

type Listener = (event: unknown) => void

type FetchResult = { ok: boolean; status?: number; json?: () => Promise<unknown> }
type Shown = { title: string; options: Record<string, unknown>; tag: string | undefined; close: () => void; closed: boolean }

function boot(fetchResult: (url: string) => Promise<FetchResult>) {
  const listeners = new Map<string, Listener>()
  const shown: Shown[] = []
  const delays: number[] = []
  const opened: string[] = []
  const posted: unknown[] = []
  const fetches: { url: string; init: RequestInit }[] = []
  const tab = { url: 'https://sb.example/', focus: vi.fn(), postMessage: (m: unknown) => posted.push(m) }
  let windows: unknown[] = []
  const self = {
    location: { origin: 'https://sb.example' },
    skipWaiting: () => {},
    addEventListener: (name: string, fn: Listener) => listeners.set(name, fn),
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve(windows),
      openWindow: (url: string) => {
        opened.push(url)
        return Promise.resolve()
      },
    },
    registration: {
      showNotification: (title: string, options: Record<string, unknown>) => {
        const tag = options['tag'] as string | undefined
        // A notification with a tag replaces the one shown under it.
        for (const n of shown) if (tag !== undefined && n.tag === tag) n.closed = true
        const n: Shown = { title, options, tag, closed: false, close: () => (n.closed = true) }
        shown.push(n)
        return Promise.resolve()
      },
      getNotifications: (filter?: { tag?: string }) =>
        Promise.resolve(shown.filter((n) => !n.closed && (filter?.tag === undefined || n.tag === filter.tag))),
    },
  }
  const fetcher = (url: string, init: RequestInit) => {
    fetches.push({ url, init })
    return fetchResult(url)
  }
  const timer = (fn: () => void, ms: number) => {
    delays.push(ms)
    fn()
  }
  new Function('self', 'fetch', 'crypto', 'URL', 'setTimeout', source)(self, fetcher, { randomUUID: () => 'uuid-1' }, URL, timer)
  const run = async (name: string, event: Record<string, unknown>) => {
    let work: Promise<unknown> = Promise.resolve()
    listeners.get(name)!({ ...event, waitUntil: (p: Promise<unknown>) => (work = p) })
    await work
  }
  return { run, shown, delays, opened, posted, fetches, tab, setWindows: (w: unknown[]) => (windows = w) }
}

const push = (data: unknown) => ({ data: { json: () => data } })
const task = { request_id: 'task:k1', session_id: null, reason: 'task', task_id: 'k1', run_id: 'r 1', confirm_field: 'cleared', confirm_label: 'Plate is clear' }

describe('the push service worker and a flow task', () => {
  it('shows the confirm field as an action button', async () => {
    const sw = boot(() => Promise.resolve({ ok: true }))
    await sw.run('push', push(task))
    expect(sw.shown).toHaveLength(1)
    expect(sw.shown[0]!.title).toBe('A flow asks you')
    expect(sw.shown[0]!.options['actions']).toEqual([{ action: 'confirm', title: 'Plate is clear' }])
    expect(sw.shown[0]!.options['tag']).toBe('task:k1')
    await sw.run('push', push({ ...task, confirm_field: undefined, confirm_label: undefined }))
    expect(sw.shown[1]!.options['actions']).toBeUndefined()
  })

  it('the confirm action answers the task', async () => {
    const sw = boot(() => Promise.resolve({ ok: true }))
    await sw.run('push', push(task))
    const notification = { close: vi.fn(), data: sw.shown[0]!.options['data'] }
    await sw.run('notificationclick', { notification, action: 'confirm' })
    expect(sw.fetches).toHaveLength(1)
    expect(sw.fetches[0]!.url).toBe('/api/v1/tasks/k1/answer')
    expect(sw.fetches[0]!.init).toMatchObject({
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'uuid-1', 'x-scadbuddy-request': '1' },
      body: JSON.stringify({ answer: { cleared: true } }),
    })
    expect(sw.opened).toEqual([])
  })

  it('sends a lost or 5xx answer once more under the same key, and a refusal never', async () => {
    const answers = [() => Promise.reject(new TypeError('offline')), () => Promise.resolve({ ok: true, status: 202 })]
    const sw = boot(() => answers.shift()!())
    await sw.run('push', push(task))
    await sw.run('notificationclick', { notification: { close: vi.fn(), data: sw.shown[0]!.options['data'] }, action: 'confirm' })
    expect(sw.fetches).toHaveLength(2)
    expect(sw.fetches.map((f) => (f.init.headers as Record<string, string>)['idempotency-key'])).toEqual(['uuid-1', 'uuid-1'])
    expect(sw.opened).toEqual([])
    const refused = boot(() => Promise.resolve({ ok: false, status: 409 }))
    await refused.run('push', push(task))
    await refused.run('notificationclick', { notification: { close: vi.fn(), data: refused.shown[0]!.options['data'] }, action: 'confirm' })
    expect(refused.fetches).toHaveLength(1)
    expect(refused.opened).toEqual(['https://sb.example/workflows/runs/r%201'])
  })

  it('opens the task when the answer fails, or for any other click', async () => {
    const failures = [
      () => Promise.resolve({ ok: false, status: 409 }),
      () => Promise.resolve({ ok: false, status: 503 }),
      () => Promise.reject(new TypeError('offline')),
    ]
    for (const result of failures) {
      const sw = boot(result)
      await sw.run('push', push(task))
      const notification = { close: vi.fn(), data: sw.shown[0]!.options['data'] }
      await sw.run('notificationclick', { notification, action: 'confirm' })
      expect(sw.opened).toEqual(['https://sb.example/workflows/runs/r%201'])
    }
    const sw = boot(() => Promise.resolve({ ok: true }))
    await sw.run('push', push(task))
    sw.setWindows([sw.tab])
    await sw.run('notificationclick', { notification: { close: vi.fn(), data: sw.shown[0]!.options['data'] }, action: '' })
    expect(sw.fetches).toEqual([])
    expect(sw.posted).toEqual([{ type: 'scadbuddy.openSession', sessionId: null, href: '/workflows/runs/r%201' }])
  })

  it("shows a task's camera still as the notification's image (#9925)", async () => {
    const name = `camera_still-${'a'.repeat(64)}`
    const sw = boot(() => Promise.resolve({ ok: true }))
    await sw.run('push', push({ ...task, still_printer_id: 'p 1', still_name: name, still_media_type: 'image/jpeg' }))
    expect(sw.shown[0]!.options['image']).toBe(`https://sb.example/api/v1/printers/p%201/camera/stills/${name}`)
    const plain = boot(() => Promise.resolve({ ok: true }))
    await plain.run('push', push(task))
    expect(plain.shown[0]!.options).not.toHaveProperty('image')
  })

  it('a click goes to a page, never to the assistant’s own window (#11491)', async () => {
    const sw = boot(() => Promise.resolve({ ok: true }))
    await sw.run('push', push({ request_id: 'approval:a1', session_id: 's1', reason: 'approval' }))
    const click = () => sw.run('notificationclick', { notification: { close: vi.fn(), data: sw.shown[0]!.options['data'] }, action: '' })
    const chat = { url: `https://sb.example${POPOUT_PATH}`, focus: vi.fn(), postMessage: vi.fn() }
    sw.setWindows([chat, sw.tab])
    await click()
    expect(sw.posted).toEqual([{ type: 'scadbuddy.openSession', sessionId: 's1' }])
    // Its page closed, the window alone is no page to go to: a new tab is.
    sw.setWindows([chat])
    await click()
    expect(sw.opened).toEqual(['https://sb.example/?assistant-session=s1'])
    expect(chat.postMessage).not.toHaveBeenCalled()
  })

  it("shows a task's camera still by its signed URL, which needs no session (#10852)", async () => {
    const name = `camera_still-${'a'.repeat(64)}`
    const signed = `/api/v1/printers/p1/camera/stills/${name}/signed?expires=1795001200&signature=${'0'.repeat(64)}`
    const still = { still_printer_id: 'p1', still_name: name, still_media_type: 'image/jpeg' }
    const sw = boot(() => Promise.resolve({ ok: true }))
    await sw.run('push', push({ ...task, ...still, still_url: signed }))
    expect(sw.shown[0]!.options['image']).toBe(`https://sb.example${signed}`)
    // Another origin's URL, or another route's, is not taken: the session route is the image.
    for (const url of [`https://evil.example${signed}`, '/api/v1/tasks/k1', '//evil.example/x/signed']) {
      const other = boot(() => Promise.resolve({ ok: true }))
      await other.run('push', push({ ...task, ...still, still_url: url }))
      expect(other.shown[0]!.options['image']).toBe(`https://sb.example/api/v1/printers/p1/camera/stills/${name}`)
    }
  })

  it('a push closes the shown task notifications whose task is no longer open (#9926)', async () => {
    const states: Record<string, () => Promise<FetchResult>> = {
      '/api/v1/tasks/done': () => Promise.resolve({ ok: true, json: () => Promise.resolve({ state: 'answered' }) }),
      '/api/v1/tasks/gone': () => Promise.resolve({ ok: false, status: 404 }),
      '/api/v1/tasks/open': () => Promise.resolve({ ok: true, json: () => Promise.resolve({ state: 'open' }) }),
      '/api/v1/tasks/unread': () => Promise.reject(new TypeError('offline')),
    }
    const sw = boot((url) => (states[url] ?? (() => Promise.resolve({ ok: true })))())
    for (const id of ['done', 'gone', 'open', 'unread']) await sw.run('push', push({ ...task, request_id: `task:${id}`, task_id: id }))
    await sw.run('push', push({ request_id: 'approval:a1', session_id: 's1', reason: 'approval' }))
    const left = sw.shown.filter((n) => !n.closed).map((n) => n.tag)
    expect(left).toEqual(['task:open', 'task:unread', 'approval:a1'])
    expect(sw.fetches.every((f) => f.init.credentials === 'include' && f.init.redirect === 'error')).toBe(true)
  })

  it('a push with a tab in view still closes an ended task', async () => {
    const sw = boot(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ state: 'cancelled' }) }))
    await sw.run('push', push(task))
    sw.setWindows([{ ...sw.tab, visibilityState: 'visible' }])
    await sw.run('push', push({ ...task, request_id: 'task:k2', task_id: 'k2' }))
    expect(sw.shown.map((n) => n.closed)).toEqual([true])
  })

  it('says Answered after a confirm the API took, then closes it (#9926)', async () => {
    const sw = boot(() => Promise.resolve({ ok: true, status: 202 }))
    await sw.run('push', push(task))
    await sw.run('notificationclick', { notification: { close: vi.fn(), data: sw.shown[0]!.options['data'] }, action: 'confirm' })
    const answered = sw.shown[1]!
    expect(answered.title).toBe('Answered')
    expect(answered.options).toMatchObject({ body: 'Plate is clear', tag: 'task:k1' })
    expect(sw.delays).toEqual([4000])
    expect(answered.closed).toBe(true)
    const refused = boot(() => Promise.resolve({ ok: false, status: 409 }))
    await refused.run('push', push(task))
    await refused.run('notificationclick', { notification: { close: vi.fn(), data: refused.shown[0]!.options['data'] }, action: 'confirm' })
    expect(refused.shown.map((n) => n.title)).toEqual(['A flow asks you'])
  })
})
