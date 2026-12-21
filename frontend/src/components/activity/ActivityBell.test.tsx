import { apiParams } from '../../lib/activityQuery'
import { act, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Activity } from '../../api/types'
import { api } from '../../api/client'
import { fakeRealtime } from '../../lib/realtime.fake'
import { getRealtime } from '../../lib/realtime'
import { seedActivity, setActivityListCursor } from '../../mocks/features/activity'
import { mockSettings, resetMockState, setMockSettings } from '../../mocks/handlers'
import { clearToasts, getToasts, holdToast, isToastHeld } from '../../lib/toast'
import { renderPage } from '../../test/utils'
import { NeedsYouHarness } from '../../test/needsYou'
import { respondRequests, setPendingApprovals } from '../../mocks/features/pendingInput'
import { setFlowRunGrant } from '../../mocks/features/flows'
import { changeFlowTrigger } from '../../mocks/features/flowTriggers'
import { Toasts } from '../ui/Toasts'
import { ActivityBell } from './ActivityBell'

function finished(principal: string, over: Partial<Activity> = {}): Activity {
  const now = new Date(Date.now() + 1000).toISOString()
  return {
    id: 'render:x',
    kind: 'render',
    status: 'succeeded',
    title: 'Render box',
    principal,
    session: null,
    via_tool: null,
    subject: 'box',
    parent_id: null,
    detail: {},
    created_at: now,
    updated_at: now,
    finished_at: now,
    ...over,
  }
}

/**
 * Runs `start` (a signal), then waits until the bell's activity read it set off has started
 * and every one of its pages has answered, so what the page shows next comes from that read.
 */
function activityReads() {
  const list = vi.spyOn(api, 'listActivity')
  return async (start: () => Promise<void>) => {
    const before = list.mock.calls.length
    await start()
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before))
    await act(async () => {
      await Promise.allSettled(list.mock.results.slice(before).map((result) => result.value))
    })
  }
}

describe('ActivityBell', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    clearToasts()
    resetMockState()
    window.localStorage.clear()
    seedActivity([])
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('counts finished activity from followed principals and toasts on finish', async () => {
    const live = fakeRealtime()
    const { user } = renderPage(
      <>
        <ActivityBell />
        <Toasts />
      </>,
    )
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('browser')])
    await live.signal('activity', 'activity.changed', { activity_id: 'render:x', principal: 'browser' })
    expect(await screen.findByText(/Render box: succeeded/)).toBeInTheDocument()
    expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('1')
    await user.click(screen.getByRole('button', { name: /Activity, 1 finished/ }))
    expect(screen.getByTestId('activity-bell-count')).not.toBeVisible()
    expect(screen.getByText(/Render box/, { selector: 'li span' })).toBeInTheDocument()
  })

  describe("and the activity subscription's confirmation (#1039)", () => {
    afterEach(() => setActivityListCursor(undefined))

    /** How many times the bell reads its followed activity. */
    function countReads() {
      const list = vi.spyOn(api, 'listActivity')
      return () => list.mock.calls.length
    }

    it("reads once when its read saw the server's last event", async () => {
      setActivityListCursor('e5')
      const live = fakeRealtime({ confirmation: { last: 'e5' } })
      const check = vi.spyOn(getRealtime(), 'check')
      const reads = countReads()
      renderPage(<ActivityBell />)
      await waitFor(() => expect(live.following()).toContain('activity'))
      await waitFor(() => expect(reads()).toBe(1))
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(reads()).toBe(1)
      expect(check).not.toHaveBeenCalledWith(expect.anything(), ['activity'])
    })

    it('asks from the newest read shown after one an event started', async () => {
      setActivityListCursor('e5')
      const live = fakeRealtime({ confirmation: { last: 'e9' } })
      const check = vi.spyOn(getRealtime(), 'check').mockResolvedValue([])
      const reads = countReads()
      renderPage(<ActivityBell />)
      await waitFor(() => expect(live.following()).toContain('activity'))
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(reads()).toBe(1)
      expect(check).toHaveBeenCalledWith(['e5'], ['activity'])
      check.mockClear()
      setActivityListCursor('e7')
      await live.signal('activity', 'activity.changed', { activity_id: 'render:x', principal: 'browser' })
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(reads()).toBe(2)
      // A reconnect's confirmation: the server's last is what the event's read saw.
      await live.confirm('activity', { last: 'e7' })
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(check).not.toHaveBeenCalled()
      expect(reads()).toBe(2)
    })

    it('reads again when the server says activity changed since', async () => {
      setActivityListCursor('e5')
      const live = fakeRealtime({ confirmation: { last: 'e9' } })
      vi.spyOn(getRealtime(), 'check').mockImplementation(async (_since, topics) => topics)
      const reads = countReads()
      renderPage(<ActivityBell />)
      await waitFor(() => expect(live.following()).toContain('activity'))
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(reads()).toBe(2)
    })
  })

  // #3706: a read that settles after the bell is gone, as a test's teardown leaves one, must
  // set no state. React's dispatchSetState reads `window` first, so with the environment torn
  // down (no `window`) any update threw "window is not defined" after every test had passed.
  describe('after it is unmounted (#3706)', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => (resolve = r))
      return { promise, resolve }
    }
    /** Settles `settle` with `window` gone, and returns what went unhandled meanwhile. */
    async function withoutWindow(settle: () => void): Promise<unknown[]> {
      const unhandled: unknown[] = []
      const onRejection = (reason: unknown) => void unhandled.push(reason)
      process.on('unhandledRejection', onRejection)
      vi.stubGlobal('window', undefined)
      try {
        settle()
        for (let i = 0; i < 10; i++) await Promise.resolve()
      } finally {
        vi.unstubAllGlobals()
      }
      await new Promise((r) => setTimeout(r, 0))
      process.off('unhandledRejection', onRejection)
      return unhandled
    }

    it('sets nothing when the settings read settles', async () => {
      const settings = deferred<Awaited<ReturnType<typeof api.getSettings>>>()
      vi.spyOn(api, 'getSettings').mockReturnValue(settings.promise)
      const { unmount } = renderPage(<ActivityBell />)
      unmount()
      expect(await withoutWindow(() => settings.resolve(mockSettings()))).toEqual([])
    })

    it('sets nothing, and toasts nothing, when an activity read settles', async () => {
      const page = deferred<Awaited<ReturnType<typeof api.listActivity>>>()
      const list = vi.spyOn(api, 'listActivity').mockReturnValue(page.promise)
      const { unmount } = renderPage(<ActivityBell />)
      await waitFor(() => expect(list).toHaveBeenCalled())
      unmount()
      expect(await withoutWindow(() => page.resolve({ items: [finished('browser')], next: null } as never))).toEqual([])
    })
  })

  describe('keeps the toasts few (#3189)', () => {
    async function bell() {
      const live = fakeRealtime()
      const read = activityReads()
      renderPage(
        <>
          <ActivityBell />
          <Toasts />
        </>,
      )
      await waitFor(() => expect(live.following()).toContain('activity'))
      return async (rows: Activity[]) => {
        seedActivity(rows)
        await read(() => live.signal('activity', 'activity.changed', { activity_id: rows[0]!.id, principal: 'browser' }))
      }
    }
    const toasts = () => within(screen.getByTestId('toasts'))

    it('merges rows of one title and status into one toast with a count', async () => {
      const finish = await bell()
      // A row keeps its end once set, so a read again gives the same rows.
      const first = [finished('browser', { id: 'r:1' }), finished('browser', { id: 'r:2' })]
      await finish(first)
      expect(toasts().getAllByRole('link')).toHaveLength(1)
      expect(toasts().getByRole('link', { name: /Render box: succeeded/ })).toHaveTextContent('×2')
      await finish([...first, finished('browser', { id: 'r:3' })])
      expect(toasts().getAllByRole('link')).toHaveLength(1)
      expect(toasts().getByRole('link', { name: /Render box: succeeded/ })).toHaveTextContent('×3')
      expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('3')
    })

    it('shows at most three, failures first, and puts the rest in one toast that opens Activity', async () => {
      const finish = await bell()
      await finish([
        ...['A', 'B', 'C', 'D'].map((name) => finished('browser', { id: `r:${name}`, title: `Render ${name}` })),
        finished('browser', { id: 'r:f', title: 'Print box', status: 'failed' }),
      ])
      const links = toasts().getAllByRole('link')
      expect(links).toHaveLength(4)
      expect(links[0]).toHaveTextContent('Print box: failed')
      const more = toasts().getByRole('link', { name: /More finished/ })
      expect(more).toHaveTextContent(/^More finished\s*×2$/)
      expect(more).toHaveAttribute('href', '/activity')
    })

    it('lets a later failure take the place of a succeeded toast', async () => {
      const finish = await bell()
      const done = ['A', 'B', 'C'].map((name) => finished('browser', { id: `r:${name}`, title: `Render ${name}` }))
      await finish(done)
      expect(toasts().getAllByRole('link')).toHaveLength(3)
      await finish([...done, finished('browser', { id: 'r:f', title: 'Print box', status: 'failed' })])
      expect(toasts().getByRole('link', { name: /Print box: failed/ })).toBeInTheDocument()
      expect(toasts().getAllByRole('link', { name: /: succeeded/ })).toHaveLength(2)
      expect(toasts().getByRole('link', { name: /More finished/ })).toHaveTextContent(/^More finished$/)
    })

    it('keeps one toast per principal for rows of one title', async () => {
      setMockSettings({ ...mockSettings(), activity_follow: ['browser', 'token:t1'] })
      const finish = await bell()
      await finish([finished('browser', { id: 'r:1' }), finished('token:t1', { id: 'r:2' })])
      const links = toasts().getAllByRole('link', { name: /Render box: succeeded/ })
      expect(links.map((link) => link.getAttribute('href')).sort()).toEqual([
        '/activity?principal=browser&status=succeeded',
        '/activity?principal=token%3At1&status=succeeded',
      ])
    })

    it('counts, but does not toast, what an agent did', async () => {
      const finish = await bell()
      await finish([
        finished('browser', { id: 'r:tool', via_tool: 'render_model' }),
        finished('browser', { id: 'r:session', title: 'Arrange', session: 'abc' }),
      ])
      expect(screen.getByTestId('toasts')).toBeEmptyDOMElement()
      expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('2')
    })

    it("counts, but does not toast, a flow run's steps, and still toasts the person's own row (#11073)", async () => {
      const finish = await bell()
      await finish([
        finished('browser', { id: 'render:step', flow_run: 'run-1' }),
        finished('browser', { id: 'operation:step', title: 'Save output', flow_run: 'run-1' }),
        finished('browser', { id: 'render:own', title: 'Render lid' }),
      ])
      expect(toasts().getAllByRole('link').map((link) => link.textContent)).toEqual([expect.stringMatching(/Render lid: succeeded/)])
      expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('3')
    })

    it("toasts a flow run's end once, from the run's own row, and none of its steps (#11115)", async () => {
      const finish = await bell()
      await finish([
        finished('browser', { id: 'render:step', parent_id: 'flow_run:run-1', flow_run: 'run-1' }),
        finished('browser', { id: 'operation:step', title: 'Save output', parent_id: 'flow_run:run-1', flow_run: 'run-1' }),
        finished('browser', { id: 'flow_run:run-1', kind: 'flow_run', title: 'Flow swap', status: 'failed', subject: 'flow:run-1' }),
      ])
      expect(toasts().getAllByRole('link').map((link) => link.textContent)).toEqual([expect.stringMatching(/Flow swap: failed/)])
      expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('3')
    })

    it('toasts a reset flow run again when it ends again under the same id (#11115 review)', async () => {
      const finish = await bell()
      const run = { id: 'flow_run:run-1', kind: 'flow_run', title: 'Flow swap', subject: 'flow:run-1' }
      await finish([finished('browser', { ...run, status: 'failed' })])
      expect(toasts().getAllByRole('link').map((link) => link.textContent)).toEqual([expect.stringMatching(/Flow swap: failed/)])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      await finish([finished('browser', { ...run, status: 'succeeded' })])
      expect(toasts().getAllByRole('link').map((link) => link.textContent)).toContainEqual(expect.stringMatching(/Flow swap: succeeded/))
    })
  })

  it('ignores principals not followed', async () => {
    const live = fakeRealtime()
    renderPage(
      <>
        <ActivityBell />
        <Toasts />
      </>,
    )
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('token:t1')])
    await live.signal('activity', 'activity.changed', { activity_id: 'render:x', principal: 'token:t1' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800)
    })
    expect(screen.getByTestId('toasts')).toBeEmptyDOMElement()
    expect(screen.getByTestId('activity-bell-count')).not.toBeVisible()
  })

  it('follows what the setting names', async () => {
    setMockSettings({ ...mockSettings(), activity_follow: ['token:t1'] })
    const live = fakeRealtime()
    renderPage(
      <>
        <ActivityBell />
        <Toasts />
      </>,
    )
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('token:t1')])
    await live.signal('activity', 'activity.changed', { activity_id: 'render:x', principal: 'token:t1' })
    expect(await screen.findByText(/Render box: succeeded/)).toBeInTheDocument()
  })

  const mount = () =>
    renderPage(
      <>
        <ActivityBell />
        <Toasts />
      </>,
    )
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })

  it('reads finished rows from a start time with an open end', async () => {
    fakeRealtime()
    const list = vi.spyOn(api, 'listActivity')
    mount()
    await waitFor(() => expect(list).toHaveBeenCalled())
    const query = list.mock.calls[0]?.[0]
    expect(query?.to).toBe('now')
    expect(Number.isNaN(Date.parse(query?.from ?? ''))).toBe(false)
    expect(apiParams(query!)).not.toHaveProperty('until')
  })

  it('costs one read for a burst of signals', async () => {
    const live = fakeRealtime()
    const list = vi.spyOn(api, 'listActivity')
    mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    await advance(600)
    list.mockClear()
    for (let i = 0; i < 5; i++) await live.signal('activity', 'activity.changed', { principal: 'browser' })
    await advance(600)
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('still reads at least every two seconds while signals keep coming', async () => {
    const live = fakeRealtime()
    const list = vi.spyOn(api, 'listActivity')
    mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    await advance(600)
    list.mockClear()
    for (let i = 0; i < 7; i++) {
      await live.signal('activity', 'activity.changed', { principal: 'browser' })
      await advance(400)
    }
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(1)
  })

  it('reads nothing on a signal while hidden, and once when shown again (#9258)', async () => {
    const live = fakeRealtime()
    const list = vi.spyOn(api, 'listActivity')
    mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    await advance(600)
    list.mockClear()
    let visibility: DocumentVisibilityState = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    await live.signal('activity', 'activity.changed', { principal: 'browser' })
    await advance(3000)
    expect(list).not.toHaveBeenCalled()
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await advance(600)
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('writes the first seen marker and honours it across mounts', async () => {
    fakeRealtime()
    const first = mount()
    await waitFor(() => expect(Number(window.localStorage.getItem('scadbuddy.activity.seen'))).toBeGreaterThan(0))
    first.unmount()
    // Finished while the page was closed, after the marker: counted, not announced.
    const marker = Date.now() - 60_000
    window.localStorage.setItem('scadbuddy.activity.seen', String(marker))
    seedActivity([{ ...finished('browser'), finished_at: new Date(Date.now() - 30_000).toISOString() }])
    mount()
    await waitFor(() => expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('1'))
    expect(screen.getByTestId('toasts')).toBeEmptyDOMElement()
  })

  it('works with localStorage blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const live = fakeRealtime()
    mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('browser')])
    await live.signal('activity', 'activity.changed', { principal: 'browser' })
    expect(await screen.findByText(/Render box: succeeded/)).toBeInTheDocument()
    expect(screen.getByTestId('activity-bell-count')).toHaveTextContent('1')
  })

  it('dismisses a toast after six seconds, but not while it is hovered', async () => {
    const live = fakeRealtime()
    const { user } = mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('browser')])
    await live.signal('activity', 'activity.changed', { principal: 'browser' })
    const shown = await screen.findByText(/Render box: succeeded/)
    await user.hover(shown)
    await advance(7000)
    expect(screen.getByText(/Render box: succeeded/)).toBeInTheDocument()
    await user.unhover(shown)
    await advance(6100)
    expect(screen.getByTestId('toasts')).toBeEmptyDOMElement()
  })

  it('keeps a toast while it is focused even after the pointer leaves', async () => {
    const live = fakeRealtime()
    const { user } = mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('browser')])
    await live.signal('activity', 'activity.changed', { principal: 'browser' })
    const link = await screen.findByText(/Render box: succeeded/)
    await user.hover(link)
    await act(async () => link.focus())
    await user.unhover(link)
    await advance(7000)
    expect(screen.getByText(/Render box: succeeded/)).toBeInTheDocument()
    await act(async () => link.blur())
    await advance(6100)
    expect(screen.getByTestId('toasts')).toBeEmptyDOMElement()
  })

  it('adds a merged row to a hovered toast and keeps it until the pointer leaves', async () => {
    const live = fakeRealtime()
    const read = activityReads()
    const { user } = mount()
    await waitFor(() => expect(live.following()).toContain('activity'))
    const first = finished('browser', { id: 'r:1' })
    seedActivity([first])
    await live.signal('activity', 'activity.changed', { principal: 'browser' })
    const shown = await screen.findByRole('link', { name: /Render box: succeeded/ })
    await user.hover(shown)

    seedActivity([first, finished('browser', { id: 'r:2' })])
    await read(() => live.signal('activity', 'activity.changed', { principal: 'browser' }))
    expect(screen.getByRole('link', { name: /Render box: succeeded/ })).toHaveTextContent('×2')
    await advance(7000)
    expect(screen.getByRole('link', { name: /Render box: succeeded/ })).toHaveTextContent('×2')

    await user.unhover(screen.getByRole('link', { name: /Render box: succeeded/ }))
    await advance(5000)
    expect(screen.getByRole('link', { name: /Render box: succeeded/ })).toBeInTheDocument()
    await advance(1100)
    expect(screen.getByTestId('toasts')).toBeEmptyDOMElement()
  })

  describe('when a failure takes the place of a succeeded toast', () => {
    async function showDone() {
      const done = ['A', 'B', 'C'].map((name) => finished('browser', { id: `r:${name}`, title: `Render ${name}` }))
      const failure = finished('browser', { id: 'r:f', title: 'Print box', status: 'failed' })
      const live = fakeRealtime()
      const read = activityReads()
      const view = mount()
      await waitFor(() => expect(live.following()).toContain('activity'))
      seedActivity(done)
      await live.signal('activity', 'activity.changed', { principal: 'browser' })
      await waitFor(() => expect(within(screen.getByTestId('toasts')).getAllByRole('link')).toHaveLength(3))
      const fail = async () => {
        seedActivity([...done, failure])
        await read(() => live.signal('activity', 'activity.changed', { principal: 'browser' }))
        return within(screen.getByTestId('toasts'))
      }
      return { fail, user: view.user }
    }

    it('takes the oldest one that is not hovered or focused', async () => {
      const { fail, user } = await showDone()
      const [oldest, next, newest] = getToasts().map((one) => one.title)
      await user.hover(screen.getByRole('link', { name: new RegExp(oldest!) }))
      const toasts = await fail()
      expect(toasts.getByRole('link', { name: /Print box: failed/ })).toBeInTheDocument()
      expect(toasts.getByRole('link', { name: new RegExp(oldest!) })).toBeInTheDocument()
      expect(toasts.queryByRole('link', { name: new RegExp(next!) })).not.toBeInTheDocument()
      expect(toasts.getByRole('link', { name: new RegExp(newest!) })).toBeInTheDocument()
    })

    it('takes the oldest one that is not focused, and a blur ends the hold', async () => {
      const { fail } = await showDone()
      const [oldest, next, newest] = getToasts()
      const link = screen.getByRole('link', { name: new RegExp(oldest!.title) })
      await act(async () => link.focus())
      expect(isToastHeld(oldest!.id)).toBe(true)
      const toasts = await fail()
      expect(toasts.getByRole('link', { name: /Print box: failed/ })).toBeInTheDocument()
      expect(toasts.getByRole('link', { name: new RegExp(oldest!.title) })).toBeInTheDocument()
      expect(toasts.queryByRole('link', { name: new RegExp(next!.title) })).not.toBeInTheDocument()
      expect(toasts.getByRole('link', { name: new RegExp(newest!.title) })).toBeInTheDocument()
      await act(async () => link.blur())
      expect(isToastHeld(oldest!.id)).toBe(false)
    })

    it('takes the oldest held one when every one is held', async () => {
      const { fail } = await showDone()
      const [oldest] = getToasts().map((one) => one.title)
      for (const one of getToasts()) holdToast(one.id, 'focus')
      const toasts = await fail()
      expect(toasts.getByRole('link', { name: /Print box: failed/ })).toBeInTheDocument()
      expect(toasts.queryByRole('link', { name: new RegExp(oldest!) })).not.toBeInTheDocument()
      expect(toasts.getAllByRole('link', { name: /: succeeded/ })).toHaveLength(2)
    })
  })

  it('follows a list saved in Settings without a reload', async () => {
    const live = fakeRealtime()
    mount()
    await waitFor(() => expect(live.following()).toContain('settings'))
    setMockSettings({ ...mockSettings(), activity_follow: ['token:t1'] })
    await live.signal('settings', 'settings.changed')
    await advance(50)
    seedActivity([finished('token:t1')])
    await live.signal('activity', 'activity.changed', { principal: 'token:t1' })
    expect(await screen.findByText(/Render box: succeeded/)).toBeInTheDocument()
  })

  it('closes the popover on Escape and outside clicks, and names it with aria-controls', async () => {
    fakeRealtime()
    const { user } = mount()
    const bell = screen.getByRole('button', { name: 'Activity' })
    await user.click(bell)
    expect(bell).toHaveAttribute('aria-controls', screen.getByText('All activity').closest('[data-slot="popover-content"]')!.id)
    await user.keyboard('{Escape}')
    expect(screen.queryByText('All activity')).toBeNull()
    expect(bell).toHaveFocus()
    await user.click(bell)
    await user.click(document.body)
    expect(screen.queryByText('All activity')).toBeNull()
  })
})

describe('ActivityBell, what waits on you (#6399)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    clearToasts()
    resetMockState()
    window.localStorage.clear()
    seedActivity([])
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  const mountWaiting = () =>
    renderPage(
      <NeedsYouHarness>
        <ActivityBell />
      </NeedsYouHarness>,
    )
  const rows = () => screen.queryAllByTestId('needs-you-item')

  it('counts the waiting requests, says so in its name, and stands out', async () => {
    setPendingApprovals(1)
    fakeRealtime()
    mountWaiting()
    const bell = await screen.findByRole('button', { name: 'Activity, 3 need you' })
    expect(bell).toHaveAttribute('data-needs-you')
    expect(bell).toHaveClass('bg-needs', 'text-needs-ink')
    expect(within(bell).getByTestId('activity-bell-needs')).toHaveTextContent('3')
    expect(within(bell).getByText('Needs you')).toBeInTheDocument()
    expect(screen.getByTestId('activity-bell-live')).toHaveTextContent('3 need you')
  })

  it('lists them first, each with its answer, and opening it never clears them', async () => {
    setPendingApprovals(1)
    const live = fakeRealtime()
    const { user } = mountWaiting()
    await waitFor(() => expect(live.following()).toContain('activity'))
    seedActivity([finished('browser')])
    await live.signal('activity', 'activity.changed', { activity_id: 'render:x', principal: 'browser' })
    const bell = await screen.findByRole('button', { name: 'Activity, 3 need you, 1 finished' })
    await user.click(bell)
    const section = screen.getByRole('region', { name: /Needs you/ })
    expect(within(section).getByRole('link', { name: 'See all' })).toHaveAttribute('href', '/activity#needs-you')
    expect(rows()).toHaveLength(3)
    const prepared = rows().find((r) => within(r).queryByRole('heading', { name: 'Prepared action' }))!
    expect(within(prepared).getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    expect(within(prepared).getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    const grant = rows().find((r) => within(r).queryByRole('heading', { name: 'Grant request' }))!
    expect(within(grant).getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/workflows/runs/run-ask')
    // A standing grant's Review opens its own review on Activity.
    const standing = rows().find((r) => within(r).queryByRole('heading', { name: 'Standing grant request' }))!
    expect(within(standing).getByRole('link', { name: 'Review' })).toHaveAttribute('href', expect.stringMatching(/^\/activity\?review=trigger-grant%3A.+%3A\d+#needs-you$/))
    // The waiting requests come before the finished ones.
    const finishedHeading = screen.getByText('Finished since you last looked')
    expect(section.compareDocumentPosition(finishedHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Seen clears the finished count only.
    expect(screen.getByRole('button', { name: 'Activity, 3 need you' })).toBeInTheDocument()
  })

  it('takes an answered request off the list', async () => {
    setPendingApprovals(1)
    fakeRealtime()
    const { user } = mountWaiting()
    await user.click(await screen.findByRole('button', { name: 'Activity, 3 need you' }))
    const prepared = rows().find((r) => within(r).queryByRole('heading', { name: 'Prepared action' }))!
    await user.click(within(prepared).getByRole('button', { name: 'Deny' }))
    expect(await screen.findByRole('button', { name: 'Activity, 2 need you' })).toBeInTheDocument()
    expect(respondRequests().map((r) => r.body)).toEqual([{ kind: 'approval', decision: 'deny', input_hash: '0'.repeat(64) }])
  })

  it('has no "Needs you" heading while nothing waits', async () => {
    setFlowRunGrant('run-ask', null)
    changeFlowTrigger('trig-render', { grant: null })
    fakeRealtime()
    const { user } = mountWaiting()
    await act(async () => vi.advanceTimersByTimeAsync(100))
    const bell = screen.getByRole('button', { name: 'Activity' })
    expect(bell).not.toHaveAttribute('data-needs-you')
    await user.click(bell)
    expect(screen.getByText('Finished since you last looked')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /Needs you/ })).toBeNull()
  })
})
