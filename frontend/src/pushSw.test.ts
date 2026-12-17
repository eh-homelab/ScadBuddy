import { describe, expect, it, vi } from 'vitest'
import source from '../public/push-sw.js?raw'

// #9889: the push service worker (public/push-sw.js) shows a flow task's confirm button and
// answers the task from the worker with the person's session.

type Listener = (event: unknown) => void

function boot(fetchResult: () => Promise<{ ok: boolean; status?: number }>) {
  const listeners = new Map<string, Listener>()
  const shown: { title: string; options: Record<string, unknown> }[] = []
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
        shown.push({ title, options })
        return Promise.resolve()
      },
    },
  }
  const fetcher = (url: string, init: RequestInit) => {
    fetches.push({ url, init })
    return fetchResult()
  }
  new Function('self', 'fetch', 'crypto', 'URL', source)(self, fetcher, { randomUUID: () => 'uuid-1' }, URL)
  const run = async (name: string, event: Record<string, unknown>) => {
    let work: Promise<unknown> = Promise.resolve()
    listeners.get(name)!({ ...event, waitUntil: (p: Promise<unknown>) => (work = p) })
    await work
  }
  return { run, shown, opened, posted, fetches, tab, setWindows: (w: unknown[]) => (windows = w) }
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
})
