import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionNotice } from './attention'
import {
  NOTICE_BODY_MAX,
  attentionNotificationsState,
  flowNoticeTitle,
  noticeTitle,
  titleOf,
  requestAttentionNotifications,
  useAttentionNotifications,
} from './attentionNotifications'

/** A stand-in for the browser's Notification, which jsdom lacks. */
class FakeNotification {
  static permission: NotificationPermission = 'granted'
  static requestPermission = vi.fn(async () => FakeNotification.permission)
  static made: FakeNotification[] = []
  onclick: (() => void) | null = null
  closed = false
  readonly title: string
  readonly options: NotificationOptions
  constructor(title: string, options: NotificationOptions) {
    this.title = title
    this.options = options
    FakeNotification.made.push(this)
  }
  close() {
    this.closed = true
  }
}

let visibility: DocumentVisibilityState = 'hidden'

beforeEach(() => {
  FakeNotification.permission = 'granted'
  FakeNotification.made = []
  FakeNotification.requestPermission.mockClear()
  vi.stubGlobal('Notification', FakeNotification)
  visibility = 'hidden'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const tab: AttentionNotice = { id: 'question:q1', sessionId: 'sess-1', reason: 'tab_disconnected', message: 'The ScadBuddy tab closed; reopen it?' }
const blocked: AttentionNotice = { id: 'question:q2', sessionId: null, reason: 'blocked', message: 'Need a font' }

function setup(enabled = true) {
  const onOpen = vi.fn()
  const hook = renderHook(({ notices, on }: { notices: readonly AttentionNotice[] | null; on: boolean }) => useAttentionNotifications(notices, on, onOpen), {
    initialProps: { notices: null as readonly AttentionNotice[] | null, on: enabled },
  })
  return { ...hook, onOpen }
}

describe('useAttentionNotifications', () => {
  it("closes the push worker's notification of a request that left the list (#9926)", async () => {
    const closed: string[] = []
    const getNotifications = vi.fn(async ({ tag }: { tag: string }) => [{ close: () => closed.push(tag) }])
    const getRegistration = vi.fn(async () => ({ getNotifications }))
    vi.stubGlobal('PushManager', class {})
    Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration }, configurable: true })
    try {
      const { rerender } = setup()
      rerender({ notices: [tab, blocked], on: true })
      rerender({ notices: [blocked], on: true })
      await vi.waitFor(() => expect(closed).toEqual(['question:q1']))
      expect(getRegistration).toHaveBeenCalledWith('/push-sw/')
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })

  it('notifies an attention request that opens while the page is hidden, and a click opens its session', () => {
    const { rerender, onOpen } = setup()
    rerender({ notices: [], on: true })
    expect(FakeNotification.made).toHaveLength(0)
    rerender({ notices: [tab], on: true })
    expect(FakeNotification.made).toHaveLength(1)
    const n = FakeNotification.made[0]!
    expect(n.title).toBe('The assistant lost its ScadBuddy tab')
    expect(n.options).toEqual({ body: tab.message, tag: 'question:q1' })
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    n.onclick?.()
    expect(focus).toHaveBeenCalled()
    expect(n.closed).toBe(true)
    expect(onOpen).toHaveBeenCalledWith('sess-1')
  })

  it('notifies each request once, and not again for one already announced', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [tab], on: true })
    rerender({ notices: [tab], on: true })
    rerender({ notices: [tab, blocked], on: true })
    expect(FakeNotification.made.map((n) => n.options.tag)).toEqual(['question:q1', 'question:q2'])
  })

  it('does not announce what was already waiting at the first read (a reload)', () => {
    const { rerender } = setup()
    rerender({ notices: [tab], on: true })
    expect(FakeNotification.made).toHaveLength(0)
    rerender({ notices: [tab, blocked], on: true })
    expect(FakeNotification.made.map((n) => n.options.tag)).toEqual(['question:q2'])
  })

  it('shows nothing while the page is visible, and does not announce that request later', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    visibility = 'visible'
    rerender({ notices: [tab], on: true })
    visibility = 'hidden'
    rerender({ notices: [tab], on: true })
    expect(FakeNotification.made).toHaveLength(0)
  })

  it('shows nothing without the permission', () => {
    FakeNotification.permission = 'default'
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [tab], on: true })
    expect(FakeNotification.made).toHaveLength(0)
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled()
  })

  it("closes no push worker's notification when off (embedded) (#10953)", async () => {
    const getRegistration = vi.fn(async () => ({ getNotifications: vi.fn(async () => []) }))
    vi.stubGlobal('PushManager', class {})
    Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration }, configurable: true })
    try {
      const { rerender } = setup(false)
      rerender({ notices: [tab, blocked], on: false })
      rerender({ notices: [blocked], on: false })
      rerender({ notices: [], on: false })
      await Promise.resolve()
      expect(getRegistration).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
  })

  it('shows nothing when off (embedded, or the assistant gone)', () => {
    const { rerender } = setup(false)
    rerender({ notices: [], on: false })
    rerender({ notices: [tab], on: false })
    expect(FakeNotification.made).toHaveLength(0)
  })

  it('closes a notification once its request is answered, or the page is shown again', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [tab, blocked], on: true })
    const first = FakeNotification.made[0]!
    const second = FakeNotification.made[1]!
    rerender({ notices: [blocked], on: true })
    expect(first.closed).toBe(true)
    expect(second.closed).toBe(false)
    visibility = 'visible'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(second.closed).toBe(true)
  })

  it('opens the panel without a session for a request the agent placed in none', () => {
    const { rerender, onOpen } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [blocked], on: true })
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    FakeNotification.made[0]!.onclick?.()
    expect(onOpen).toHaveBeenCalledWith(null)
  })

  it('raises a flow grant request and opens where it is answered (#6399)', () => {
    const { rerender, onOpen } = setup()
    rerender({ notices: [], on: true })
    const grant: AttentionNotice = { id: 'run-grant:r1', sessionId: null, reason: 'grant', message: 'Coaster asks for a grant', href: '/activity#needs-you' }
    rerender({ notices: [grant], on: true })
    const made = FakeNotification.made[0]!
    expect(made.title).toBe('A flow asks for a grant')
    expect(made.options.tag).toBe('run-grant:r1')
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    made.onclick?.()
    expect(onOpen).toHaveBeenCalledWith(null, '/activity#needs-you')
  })

  it('cuts a long message to the body limit', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [{ ...blocked, message: 'x'.repeat(500) }], on: true })
    expect(FakeNotification.made[0]!.options.body).toHaveLength(NOTICE_BODY_MAX)
  })
})

describe('permission', () => {
  it('is unsupported without the API, and asks only when called', async () => {
    expect(attentionNotificationsState()).toBe('granted')
    FakeNotification.permission = 'default'
    expect(await requestAttentionNotifications()).toBe('default')
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
    expect(attentionNotificationsState()).toBe('unsupported')
    expect(await requestAttentionNotifications()).toBe('unsupported')
  })

  it('titles each reason', () => {
    expect(noticeTitle('question')).toBe('The assistant has a question')
    expect(noticeTitle('blocked')).toBe('The assistant is blocked')
    expect(noticeTitle('approval')).toBe('The assistant needs your approval')
    expect(noticeTitle('something-new')).toBe('The assistant needs you')
  })

  it('titles a flow run\'s request by the flow (#8527)', () => {
    expect(titleOf({ reason: 'question', flow: 'station-demo' })).toBe('Flow station-demo has a question')
    expect(titleOf({ reason: 'approval', flow: 'station-demo' })).toBe('Flow station-demo needs your approval')
    expect(titleOf({ reason: 'question' })).toBe('The assistant has a question')
  })
})

// #9889 — a flow task opened with notify raises an OS notice that opens its run page.
describe('useAttentionNotifications: a flow task', () => {
  it('notifies a task under its task id, and a click opens its run page', () => {
    const task: AttentionNotice = { id: 'task:t1', sessionId: null, reason: 'task', message: 'Clear the plate of H2C', href: '/workflows/runs/run-1' }
    const { rerender, onOpen } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [task], on: true })
    expect(FakeNotification.made).toHaveLength(1)
    const n = FakeNotification.made[0]!
    expect(n.title).toBe('A flow asks you')
    expect(n.options).toEqual({ body: 'Clear the plate of H2C', tag: 'task:t1' })
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    n.onclick?.()
    expect(onOpen).toHaveBeenCalledWith(null, '/workflows/runs/run-1')
    rerender({ notices: [], on: true })
    expect(n.closed).toBe(true)
  })
})

// #10852 — a task's notice shows its camera still, by its signed URL, as its push does.
describe('useAttentionNotifications: a task with a camera still', () => {
  const still = '/api/v1/printers/p1/camera/stills/camera_still-a/signed?expires=1&signature=s'
  const task: AttentionNotice = { id: 'task:t1', sessionId: null, reason: 'task', message: 'Clear the plate', href: '/workflows/runs/run-1' }

  it('shows the still as the image of its notice', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [{ ...task, image: still }], on: true })
    expect(FakeNotification.made.map((n) => n.options)).toEqual([{ body: 'Clear the plate', tag: 'task:t1', image: still }])
  })

  it('raises the notice again with a still that comes after it, under the same tag, once', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [task], on: true })
    rerender({ notices: [{ ...task, image: still }], on: true })
    rerender({ notices: [{ ...task, image: still }], on: true })
    expect(FakeNotification.made.map((n) => n.options)).toEqual([
      { body: 'Clear the plate', tag: 'task:t1' },
      { body: 'Clear the plate', tag: 'task:t1', image: still },
    ])
  })

  it('does not raise a notice again that was closed', () => {
    const { rerender } = setup()
    rerender({ notices: [], on: true })
    rerender({ notices: [task], on: true })
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    visibility = 'hidden'
    rerender({ notices: [{ ...task, image: still }], on: true })
    expect(FakeNotification.made).toHaveLength(1)
  })
})

describe('flowNoticeTitle', () => {
  it.each([
    ['approval', 'Flow Weigh needs your approval'],
    ['question', 'Flow Weigh has a question'],
    ['blocked', 'Flow Weigh is blocked'],
    ['tab_disconnected', 'Flow Weigh lost its ScadBuddy tab'],
    ['something_new', 'Flow Weigh needs you'],
  ])('names the flow and the reason %s (#10694)', (reason, title) => {
    expect(flowNoticeTitle('Weigh', reason)).toBe(title)
    expect(titleOf({ reason, flow: 'Weigh' })).toBe(title)
  })
})
