import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { lazyRetry } from '../lib/lazyRetry'
import { getToasts } from '../lib/toast'
import { emitRealtime } from '../mocks/realtime'
import { renderPage } from '../test/utils'
import { http, HttpResponse } from 'msw'
import type { AwaitedTray } from '../api/filament'
import type * as AttentionNotifications from '../agent/attentionNotifications'
import { seedHomeReturn, setMockAwaitedSpools } from '../mocks/features/filament'
import { seedBoxOffer } from '../mocks/features/filament/spoolOffers'
import { clearFlowGrantRequests } from '../mocks/features/flows'
import { setPendingApprovals } from '../mocks/features/pendingInput'
import { server } from '../mocks/server'
import { AppShell } from './AppShell'

vi.mock('../agent/chat/availability', () => ({
  useAiAvailability: () => ({ available: true, state: 'configured' }),
}))
/** The notice lists the shell gives `useAttentionNotifications`, in order. */
const notified = vi.hoisted((): NonNullable<Parameters<typeof AttentionNotifications.useAttentionNotifications>[0]>[] => [])
vi.mock('../agent/attentionNotifications', async (original) => {
  const real = await original<typeof AttentionNotifications>()
  return {
    ...real,
    useAttentionNotifications: (...args: Parameters<typeof real.useAttentionNotifications>) => {
      if (args[0]) notified.push(args[0])
      real.useAttentionNotifications(...args)
    },
  }
})
// A chunk that failed to load: the lazy import rejects, as it does once the stale-chunk
// reload has given up.
vi.mock('./AgentLink', () => {
  throw new Error('Failed to fetch dynamically imported module: AgentLink-abc.js')
})
vi.mock('./assistant/AssistantPanel', () => {
  throw new Error('Failed to fetch dynamically imported module: AssistantPanel-abc.js')
})

describe('the shell’s own lazy chunks (#1002)', () => {
  it('keeps the page when the agent link or the assistant panel fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { user } = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>,
    )
    await user.click(await screen.findByRole('button', { name: 'Assistant' }))

    const panel = screen.getByRole('complementary', { name: 'Assistant' })
    expect(await within(panel).findByRole('alert')).toHaveTextContent('The assistant failed to load')
    expect(within(panel).getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(screen.getByText('page')).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument()
  })
})

function Broken(): never {
  throw new Error('page boom')
}

describe('the shell’s page boundary (#361, #1446)', () => {
  it('keeps the header and nav when a page throws, and navigating clears the fallback', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { user } = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="/" element={<Broken />} />
          <Route path="/history" element={<p>prints page</p>} />
        </Route>
      </Routes>,
    )
    const main = screen.getByRole('main')
    expect(within(main).getByRole('alert')).toHaveTextContent('This page stopped working')
    expect(within(main).getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Main' })

    await user.click(within(nav).getByRole('link', { name: 'History' }))
    expect(await within(main).findByText('prints page')).toBeInTheDocument()
    expect(within(main).queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('the shell’s page boundary retries a page chunk (#3241, #3754)', () => {
  it('shows a page whose chunk failed once when it is visited again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const load = vi
      .fn<() => Promise<{ default: () => React.JSX.Element }>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: Prints-abc.js'))
      .mockResolvedValue({ default: () => <p>prints page</p> })
    const Prints = lazyRetry(load)
    const { user } = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="/history" element={<Prints />} />
          <Route path="/library" element={<p>library page</p>} />
        </Route>
      </Routes>,
      { route: '/history' },
    )
    const main = screen.getByRole('main')
    // #8684: a chunk that failed is a new version, not a crash: the page says so.
    const alert = await within(main).findByRole('alert')
    expect(alert).toHaveTextContent('ScadBuddy was updated while this page was open')
    expect(alert).not.toHaveTextContent('stopped working')
    expect(within(alert).getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Main' })

    await user.click(within(nav).getByRole('link', { name: 'Library' }))
    expect(await within(main).findByText('library page')).toBeInTheDocument()
    await user.click(within(nav).getByRole('link', { name: 'History' }))

    // The page boundary's onError dropped the rejected import, so this visit loads it.
    expect(await within(main).findByText('prints page')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe('Needs you in the shell (#6399)', () => {
  it("lists the assistant's approvals while the grant requests cannot be read", async () => {
    server.use(http.get('/api/v1/flow-grant-requests', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    setPendingApprovals(1)
    renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="*" element={<h1>Models</h1>} />
        </Route>
      </Routes>,
    )
    expect(await screen.findByRole('button', { name: 'Activity, 1 needs you' })).toBeInTheDocument()
    await waitFor(() => expect(document.title).toBe('(1) Models · ScadBuddy'))
  })

  // #8995 — the awaited spools and the tray waits are two sources, each known once its own read
  // answered. While the spools read fails, a new tray wait is toasted. When the spools read
  // answers at last, a spool that waited before the page loaded is not announced as new.
  it('toasts a new tray wait while the spools read fails, and not a spool that waited already', async () => {
    clearFlowGrantRequests()
    setMockAwaitedSpools([7])
    let spoolsAnswer = false
    let trays: AwaitedTray[] = []
    let trayReads = 0
    server.use(
      http.get('/api/v1/filament/spools', ({ request }) =>
        new URL(request.url).searchParams.get('awaited') === 'true' && !spoolsAnswer
          ? HttpResponse.json({ status: 500, title: 'Internal Server Error' }, { status: 500 })
          : undefined,
      ),
      http.get('/api/v1/filament/awaited-trays', () => {
        trayReads += 1
        return HttpResponse.json(trays)
      }),
    )
    renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="*" element={<h1>Models</h1>} />
        </Route>
      </Routes>,
    )
    const details = () => getToasts().map((one) => one.detail)
    const trayTitle = 'A print waits for PLA red in the left AMS of H2C'
    const spoolTitle = 'A print waits for S-7 to be loaded'
    // The first trays read answers no wait; the spools read fails.
    await waitFor(() => expect(trayReads).toBeGreaterThan(0))
    trays = [{ run_id: 'r1', printer_id: 'p1', printer_name: 'H2C', slot_id: 2, label: 'PLA red', side: 'L', since: new Date().toISOString() }]
    // #9258: a run's change is what reads the waits again.
    emitRealtime('print.run', ['print-runs'], { output_id: 'o1', slug: 'demo', run_id: 'r1' })
    await waitFor(() => expect(details()).toContain(trayTitle))
    await waitFor(() => expect(document.title).toBe('(1) Models · ScadBuddy'))
    // The spools read answers: S-7 waited all along, so the bell lists it and no toast announces it.
    spoolsAnswer = true
    emitRealtime('print.run', ['print-runs'], { output_id: 'o1', slug: 'demo', run_id: 'r1' })
    await waitFor(() => expect(document.title).toBe('(2) Models · ScadBuddy'))
    expect(details().filter((detail) => detail === trayTitle)).toHaveLength(1)
    expect(details()).not.toContain(spoolTitle)
  })

  it('notifies once for a spool with a box offer: not for its own dry box too (#11554)', async () => {
    clearFlowGrantRequests()
    seedHomeReturn({ empty: true })
    renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="*" element={<h1>Models</h1>} />
        </Route>
      </Routes>,
    )
    const spools = () => notified.flat().flatMap(({ reason }) => (reason === 'home_return' || reason === 'spool_offer' ? [reason] : []))
    notified.length = 0
    await waitFor(() => expect(spools()).toContain('home_return'))
    seedBoxOffer(11, 7)
    await waitFor(() => expect(spools()).toContain('spool_offer'))
    // What the shell gives from the next render on.
    notified.length = 0
    emitRealtime('needs_you.changed', ['needs-you:home_returns'], { source: 'home_returns' })
    await waitFor(() => expect(spools()).toContain('spool_offer'))
    expect(spools()).not.toContain('home_return')
  })

  it('takes back the dry box notice of a spool whose offer comes after it (#11592)', async () => {
    clearFlowGrantRequests()
    /** The notifications the shell raised, with the page hidden and the permission given. */
    const raised: { title: string; closed: boolean }[] = []
    class FakeNotification {
      static permission: NotificationPermission = 'granted'
      onclick: (() => void) | null = null
      private readonly one: { title: string; closed: boolean }
      constructor(title: string) {
        this.one = { title, closed: false }
        raised.push(this.one)
      }
      close() {
        this.one.closed = true
      }
    }
    vi.stubGlobal('Notification', FakeNotification)
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    onTestFinished(() => {
      vi.unstubAllGlobals()
      hidden.mockRestore()
    })
    // Nothing waits at either list's first answer, which announces nothing.
    let homeReads = 0
    let offerReads = 0
    server.use(
      http.get('/api/v1/filament/spools', ({ request }) => {
        if (new URL(request.url).searchParams.get('awaiting_home') !== 'true') return undefined
        homeReads += 1
        return homeReads === 1 ? HttpResponse.json([]) : undefined
      }),
      http.get('/api/v1/filament/spool-offers', () => {
        offerReads += 1
        return offerReads === 1 ? HttpResponse.json({ offers: [] }) : undefined
      }),
    )
    renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="*" element={<h1>Models</h1>} />
        </Route>
      </Routes>,
    )
    const home = 'A dry box waits for a spool'
    const offer = 'A spool may go into a dry box'
    const ofSpool = (titles: string[]) => titles.filter((title) => title === home || title === offer)
    const toasts = () => ofSpool(getToasts().map((one) => one.title))
    const standing = () => ofSpool(raised.filter((one) => !one.closed).map((one) => one.title))
    await waitFor(() => {
      expect(homeReads).toBeGreaterThan(0)
      expect(offerReads).toBeGreaterThan(0)
    })
    // The swap's first write: S-11 came out of its tray. Core's match comes after it.
    seedHomeReturn({ empty: true })
    await waitFor(() => expect(toasts()).toEqual([home]))
    await waitFor(() => expect(standing()).toEqual([home]))
    seedBoxOffer(11, 7)
    await waitFor(() => expect(toasts()).toEqual([offer]))
    await waitFor(() => expect(standing()).toEqual([offer]))
  })
})

describe('the shell’s orientation (#2454)', () => {
  it('names the tab after the page’s heading, and follows navigation', async () => {
    // #6399: no request waits on the person, so the title has no count.
    clearFlowGrantRequests()
    const { user } = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="/" element={<h1>Models</h1>} />
          <Route path="/history" element={<h1>Print history</h1>} />
        </Route>
      </Routes>,
    )
    await waitFor(() => expect(document.title).toBe('Models · ScadBuddy'))
    const nav = screen.getByRole('navigation', { name: 'Main' })
    await user.click(within(nav).getByRole('link', { name: 'History' }))
    await waitFor(() => expect(document.title).toBe('Print history · ScadBuddy'))
  })

  it('offers a skip link first, to the page, and names the logo link by its text', async () => {
    const { user } = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} tabLink={null} />}>
          <Route path="*" element={<h1>Models</h1>} />
        </Route>
      </Routes>,
    )
    // #3393: a click on a bare spot of the page does not focus <main>.
    await user.click(screen.getByRole('heading', { name: 'Models' }))
    expect(screen.getByRole('main')).not.toHaveFocus()
    await user.tab()
    const skip = screen.getByRole('link', { name: 'Skip to main content' })
    expect(skip).toHaveFocus()
    await user.click(skip)
    expect(screen.getByRole('main')).toHaveFocus()
    // Activated again while <main> has focus, it does not stack another blur listener.
    const added = vi.spyOn(screen.getByRole('main'), 'addEventListener')
    fireEvent.click(skip)
    expect(added).not.toHaveBeenCalled()
    added.mockRestore()
    // Focusable only while the skip link has put focus there.
    await user.tab()
    expect(screen.getByRole('main')).not.toHaveFocus()
    expect(screen.getByRole('main')).not.toHaveAttribute('tabindex')
    // Its visible text, not a shorter label (axe label-content-name-mismatch).
    expect(screen.getByRole('link', { name: /^ScadBuddy/ })).toHaveAccessibleName('ScadBuddy OpenSCAD customizer')
  })
})

describe('the shell’s sidebar (#3653)', () => {
  const shell = (embedded: boolean) => (
    <Routes>
      <Route element={<AppShell embedded={embedded} tabLink={null} />}>
        <Route path="*" element={<h1>Page</h1>} />
      </Route>
    </Routes>
  )
  const sidebarState = () => document.querySelector('[data-slot="sidebar"]')?.getAttribute('data-state')
  const forget = () => {
    window.localStorage.removeItem('scadbuddy.sidebar.open')
    window.localStorage.removeItem('scadbuddy.sidebar.open.embedded')
  }

  it('marks the page’s own link, and folds to its icons and back', async () => {
    forget()
    onTestFinished(forget)
    const { user } = renderPage(shell(false), { route: '/history/7' })
    const nav = screen.getByRole('navigation', { name: 'Main' })
    expect(within(nav).getByRole('link', { name: 'History' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: 'History' })).toHaveAttribute('data-active', 'true')
    expect(within(nav).getByRole('link', { name: 'Models' })).not.toHaveAttribute('aria-current')

    const before = sidebarState()
    await user.click(screen.getByRole('button', { name: 'Toggle navigation' }))
    expect(sidebarState()).not.toBe(before)
    // Folded to icons, the links stay, by name.
    expect(within(nav).getByRole('link', { name: 'Settings' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Toggle navigation' }))
    expect(sidebarState()).toBe(before)
    // Remembered in this browser, not in a cookie that every request would carry.
    expect(window.localStorage.getItem('scadbuddy.sidebar.open')).toBe(String(before === 'expanded'))
    expect(document.cookie).not.toContain('sidebar_state')
  })

  it.each([false, true])('links the user guide in a tab of its own (embedded: %s, #11608)', (embedded) => {
    forget()
    onTestFinished(forget)
    renderPage(shell(embedded))
    const guide = screen.getByRole('link', { name: 'User guide' })
    expect(guide).toHaveAttribute('href', 'https://github.com/eh-homelab/ScadBuddy/blob/main/docs/user-guide.md')
    expect(guide).toHaveAttribute('target', '_blank')
    expect(guide).toHaveAttribute('rel', expect.stringContaining('noopener'))
  })

  it('leaves Ctrl+B to the browser and to whatever has the focus', async () => {
    forget()
    const { user } = renderPage(shell(false))
    const before = sidebarState()
    await user.keyboard('{Control>}b{/Control}')
    expect(sidebarState()).toBe(before)
  })

  it('starts as icons in Bambuddy’s frame, beside its own navigation, whatever the app outside it does', () => {
    forget()
    // Expanded outside the frame: the same origin's storage, but not the frame's choice.
    window.localStorage.setItem('scadbuddy.sidebar.open', 'true')
    onTestFinished(forget)
    renderPage(shell(true))
    expect(sidebarState()).toBe('collapsed')
    expect(screen.getByRole('banner')).toHaveAttribute('data-embedded', 'true')
  })

  it('starts as the user left it, in the frame or out of it', () => {
    window.localStorage.setItem('scadbuddy.sidebar.open.embedded', 'true')
    window.localStorage.setItem('scadbuddy.sidebar.open', 'false')
    onTestFinished(forget)
    const { unmount } = renderPage(shell(true))
    expect(sidebarState()).toBe('expanded')
    unmount()
    renderPage(shell(false))
    expect(sidebarState()).toBe('collapsed')
  })
})
