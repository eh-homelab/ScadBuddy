import { act, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { Link, Route, Routes } from 'react-router'
import { bridge } from '../../agent/bridge'
import { EMPTY_BROWSER } from '../../agent/chat/browserDraft'
import { TAB_ID } from '../../agent/tabId'
import type { ClientMessage } from '../../agent/chat/protocol'
import { getToasts } from '../../lib/toast'
import { EXTERNAL_SESSION_ID, createMockAgentTransport, type MockAgentTransport } from '../../mocks/agent'
import { renderPage } from '../../test/utils'
import { useAssistantOpener } from '../../agent/chat/opener'
import { AppShell } from '../AppShell'
import type { ChatHandover } from './handover'
import { POPOUT_PATH, readWindowSize, rememberWindowSize, type AssistantHost } from './popout'

// #11491 — the page's side of the assistant's own window. The window itself is
// AssistantWindow.test.tsx; both together, in a browser, are e2e/assistant-window.spec.ts.

vi.mock('../../agent/chat/availability', () => ({
  useAiAvailability: () => ({ available: true, state: 'configured' }),
}))

let agent: MockAgentTransport
const factory = () => {
  agent = createMockAgentTransport({ stepMs: 0 })
  return agent
}

const attached = () =>
  agent.sent.filter((m): m is Extract<ClientMessage, { type: 'session.attach' }> => m.type === 'session.attach').map((m) => m.sessionId)

/** Opens a session as a page does ("Changed by assistant"). */
let showSession: (id: string) => void
function Page() {
  const opener = useAssistantOpener()
  useEffect(() => {
    showSession = (id) => opener?.openSession(id)
  }, [opener])
  return <Link to="/library">to the library</Link>
}

function renderShell() {
  return renderPage(
    <Routes>
      <Route element={<AppShell embedded={false} assistantTransport={factory} tabLink={null} />}>
        <Route path="*" element={<Page />} />
      </Route>
    </Routes>,
    { route: '/m/name-keychain' },
  )
}

/** The window `window.open` answers with. */
function fakeWindow() {
  const win = { closed: false, focus: vi.fn() }
  return Object.assign(win, { asWindow: win as unknown as Window })
}

const host = (): AssistantHost => window.__scadbuddyAssistantHost!
const toggle = (name = 'Assistant') => screen.getByRole('button', { name })
const panel = () => screen.queryByRole('complementary', { name: 'Assistant' })
const composer = () => screen.findByRole('textbox', { name: 'Message the assistant' }, { timeout: 10_000 })

const chat = (over: Partial<ChatHandover> = {}): ChatHandover => ({
  sessionId: null,
  draft: '',
  images: [],
  scans: [],
  browser: EMPTY_BROWSER,
  ...over,
})

async function popOut(draft = 'Make the rim') {
  const win = fakeWindow()
  const open = vi.spyOn(window, 'open').mockReturnValue(win.asWindow)
  const view = renderShell()
  await view.user.click(toggle())
  await view.user.type(await composer(), draft)
  await view.user.click(screen.getByRole('button', { name: 'Pop out' }))
  return { ...view, win, open }
}

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('popping the assistant out of the page (#11491)', () => {
  it('opens its window with the chat as it is, and leaves no panel behind', async () => {
    rememberWindowSize({ width: 600, height: 700 })
    const { open } = await popOut()
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0]).toEqual([
      POPOUT_PATH,
      `scadbuddy-assistant-${TAB_ID}`,
      expect.stringMatching(/^popup,width=600,height=700,left=\d+,top=\d+$/),
    ])
    expect(panel()).toBeNull()
    expect(host().chat()).toEqual(chat({ draft: 'Make the rim' }))
    expect(toggle('Assistant, in its own window')).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps the chat in the panel, and says why, when the browser blocks the window', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const { user } = renderShell()
    await user.click(toggle())
    await user.type(await composer(), 'Make the rim')
    await user.click(screen.getByRole('button', { name: 'Pop out' }))
    expect(panel()).toBeVisible()
    expect(await composer()).toHaveValue('Make the rim')
    expect(getToasts().map((t) => t.title)).toEqual(['The browser blocked the assistant’s window'])
  })

  it('brings the window forward for the button and the shortcut, and opens a session in it', async () => {
    const { user, win } = await popOut()
    await user.click(toggle('Assistant, in its own window'))
    expect(win.focus).toHaveBeenCalledTimes(1)
    await user.keyboard('{Control>}[Backquote]{/Control}')
    expect(win.focus).toHaveBeenCalledTimes(2)
    expect(panel()).toBeNull()
  })

  it('opens a session asked for while the window was still loading, once it is up', async () => {
    const { win } = await popOut()
    const task = { openSession: vi.fn() }
    act(() => showSession('s-asked'))
    expect(win.focus).toHaveBeenCalledTimes(1)
    act(() => host().attach(win.asWindow, task))
    expect(task.openSession.mock.calls).toEqual([['s-asked']])
    // Once: a reload of the window does not go back to it.
    act(() => host().attach(win.asWindow, task))
    expect(task.openSession).toHaveBeenCalledTimes(1)
  })

  it('takes the chat back as the window has it: the session, what is typed, the focus', async () => {
    const { win } = await popOut()
    act(() => host().attach(win.asWindow, { openSession: () => {} }))
    act(() => host().popIn(win.asWindow, chat({ sessionId: EXTERNAL_SESSION_ID, draft: 'Make the rim thicker' })))
    const box = await composer()
    expect(box).toHaveValue('Make the rim thicker')
    // An effect focuses the box, after the render that `composer` can find it in.
    await waitFor(() => expect(box).toHaveFocus())
    expect(panel()).toBeVisible()
    await waitFor(() => expect(screen.getByTestId('active-session-title')).toHaveTextContent('Tune the gridfinity bin'))
    expect(attached()).toContain(EXTERNAL_SESSION_ID)
    // The window's last word, as it closes, comes after the panel took the chat.
    act(() => host().keep(win.asWindow, chat({ draft: 'late' })))
    expect(box).toHaveValue('Make the rim thicker')
  })

  it('closes the chat with its window, and opens it in the panel with what was typed there', async () => {
    const { user, win } = await popOut()
    act(() => host().keep(win.asWindow, chat({ draft: 'typed in the window' })))
    win.closed = true
    await waitFor(() => expect(toggle()).toBeInTheDocument())
    expect(panel()).toBeNull()
    await user.click(toggle())
    expect(await composer()).toHaveValue('typed in the window')
  })

  it('knows a window that a reload of the page left open, and gives up its own panel for it', async () => {
    const { user } = renderShell()
    await user.click(toggle())
    await composer()
    const win = fakeWindow()
    const openSession = vi.fn()
    act(() => host().attach(win.asWindow, { openSession }))
    expect(panel()).toBeNull()
    await user.click(toggle('Assistant, in its own window'))
    expect(win.focus).toHaveBeenCalled()
  })
})

describe('what the page offers the assistant’s window (#11491)', () => {
  it('says where the page is, follows its navigations, and goes where the chat links', async () => {
    const { user } = renderShell()
    expect(host().tabId).toBe(TAB_ID)
    expect(host().location().pathname).toBe('/m/name-keychain')
    const moved = vi.fn()
    const stop = host().subscribe(moved)
    await user.click(screen.getByRole('link', { name: 'to the library' }))
    expect(moved).toHaveBeenCalled()
    expect(host().location().pathname).toBe('/library')
    act(() => host().navigate('/orders?q=late', {}))
    await waitFor(() => expect(host().location()).toMatchObject({ pathname: '/orders', search: '?q=late' }))
    stop()
    moved.mockClear()
    act(() => host().navigate('/', {}))
    await waitFor(() => expect(host().location().pathname).toBe('/'))
    expect(moved).not.toHaveBeenCalled()
  })

  it("answers the bridge's view of the page, and goes with the shell", () => {
    const view = renderShell()
    const { tools, dialogs, page } = bridge.snapshot()
    expect(host().view()).toEqual({ tools, dialogs, page })
    view.unmount()
    expect(window.__scadbuddyAssistantHost).toBeUndefined()
  })
})

describe('the assistant’s window’s size (#11491)', () => {
  it('is remembered, but never one too small to use or not a size', () => {
    const first = readWindowSize()
    rememberWindowSize({ width: 120, height: 900 })
    expect(readWindowSize()).toEqual(first)
    rememberWindowSize({ width: 700, height: 900 })
    expect(readWindowSize()).toEqual({ width: 700, height: 900 })
    for (const wrong of ['{', 'null', '{"width":"wide","height":900}', '{"width":1,"height":1}']) {
      window.localStorage.setItem('scadbuddy.assistant.window', wrong)
      expect(readWindowSize(), wrong).toEqual(first)
    }
  })
})
