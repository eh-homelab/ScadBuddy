import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Location } from 'react-router'
import { EMPTY_BROWSER } from '../../agent/chat/browserDraft'
import type { ClientMessage } from '../../agent/chat/protocol'
import { EXTERNAL_SESSION_ID, createMockAgentTransport, type MockAgentTransport } from '../../mocks/agent'
import { AssistantWindow, HOST_POLL_MS, HOST_WAIT_MS } from './AssistantWindow'
import type { ChatHandover } from './handover'
import { readWindowSize, type AssistantHost, type PopoutWindow } from './popout'

// #11491 — the assistant's own window, with the page it came from played by the test. The
// page's own side is popout.test.tsx.

vi.mock('../../agent/chat/availability', () => ({
  useAiAvailability: () => ({ available: true, state: 'configured' }),
}))

let agent: MockAgentTransport
const factory = () => {
  agent = createMockAgentTransport({ stepMs: 0 })
  return agent
}
const sentOf = <T extends ClientMessage['type']>(type: T) =>
  agent.sent.filter((m): m is Extract<ClientMessage, { type: T }> => m.type === type)

const at = (pathname: string): Location => ({ pathname, search: '', hash: '', state: null, key: 'k' })

/** A page with the chat, at a model's page. */
function fakeHost(chat: ChatHandover | null = null, tabId = 'tab-of-the-page') {
  let where = at('/m/name-keychain')
  const listeners = new Set<() => void>()
  const popouts: PopoutWindow[] = []
  const host: AssistantHost = {
    tabId,
    location: () => where,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    view: () => ({ tools: ['set_param'], dialogs: ['Print'], page: { customize: { slug: 'name-keychain' } } }),
    navigate: vi.fn(),
    chat: () => chat,
    attach: vi.fn((_win: Window, popout: PopoutWindow) => void popouts.push(popout)),
    keep: vi.fn(),
    popIn: vi.fn(),
  }
  return {
    host,
    popouts,
    listeners,
    go(pathname: string) {
      where = at(pathname)
      for (const listener of listeners) listener()
    },
  }
}

const opener: { closed: boolean; focus: () => void; __scadbuddyAssistantHost?: AssistantHost } = { closed: false, focus: () => {} }

function openFrom(host: AssistantHost | undefined) {
  opener.closed = false
  opener.focus = vi.fn()
  if (host) opener.__scadbuddyAssistantHost = host
  else delete opener.__scadbuddyAssistantHost
  window.opener = opener
}

const composer = () => screen.findByRole('textbox', { name: 'Message the assistant' })
const chat = (over: Partial<ChatHandover> = {}): ChatHandover => ({
  sessionId: null,
  draft: '',
  images: [],
  scans: [],
  browser: EMPTY_BROWSER,
  ...over,
})

beforeEach(() => {
  vi.spyOn(window, 'close').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.opener = null
  window.localStorage.clear()
})

describe('the assistant’s own window (#11491)', () => {
  it('takes up the chat it was opened with, and says that it is there', async () => {
    const image = { mediaType: 'image/png' as const, blob: new Blob(['a']), preview: { mediaType: 'image/png' as const, blob: new Blob(['b']) } }
    const { host } = fakeHost(
      chat({ sessionId: EXTERNAL_SESSION_ID, draft: 'and the lid', images: [{ key: 0, name: 'lid.png', id: 'att-1', image }] }),
    )
    openFrom(host)
    render(<AssistantWindow assistantTransport={factory} />)
    expect(await composer()).toHaveValue('and the lid')
    expect(within(screen.getByRole('list', { name: 'Images to send' })).getByRole('img', { name: 'lid.png' })).toBeInTheDocument()
    await waitFor(() => expect(sentOf('session.attach').map((m) => m.sessionId)).toContain(EXTERNAL_SESSION_ID))
    expect(host.attach).toHaveBeenCalledWith(window, expect.anything())
    await waitFor(() => expect(document.title).toBe('Tune the gridfinity bin · ScadBuddy'))
    // The browser closes a window of its own.
    expect(screen.queryByRole('button', { name: 'Close assistant' })).toBeNull()
  })

  it('sends the page it came from with each message, as it is now', async () => {
    const page = fakeHost()
    openFrom(page.host)
    const user = userEvent.setup()
    render(<AssistantWindow assistantTransport={factory} />)
    await user.type(await composer(), 'what is this?{Enter}')
    expect(sentOf('user.message').at(-1)!.context).toEqual({
      route: '/m/name-keychain',
      modelSlug: 'name-keychain',
      tools: ['set_param'],
      dialogs: ['Print'],
      page: { customize: { slug: 'name-keychain' } },
    })
    act(() => page.go('/library'))
    await user.type(await composer(), 'and here?{Enter}')
    expect(sentOf('user.message').at(-1)!.context).toMatchObject({ route: '/library' })
  })

  it('pops back in with the chat as it is, and closes', async () => {
    const { host } = fakeHost(chat({ draft: 'Make the rim' }))
    openFrom(host)
    const user = userEvent.setup()
    render(<AssistantWindow assistantTransport={factory} />)
    expect(await composer()).toHaveFocus()
    await user.type(await composer(), ' thicker')
    await user.click(screen.getByRole('button', { name: 'Pop in' }))
    expect(host.popIn).toHaveBeenCalledWith(window, chat({ draft: 'Make the rim thicker' }))
    expect(window.close).toHaveBeenCalled()
  })

  it('leaves the chat with the page, and its size with the browser, as it goes', async () => {
    const { host, listeners } = fakeHost()
    openFrom(host)
    const user = userEvent.setup()
    render(<AssistantWindow assistantTransport={factory} />)
    await user.type(await composer(), 'half a thought')
    expect(listeners.size).toBe(1)
    fireLeave()
    // Nothing of the closed window is left with the page.
    expect(listeners.size).toBe(0)
    expect(host.keep).toHaveBeenCalledWith(window, chat({ draft: 'half a thought' }))
    expect(readWindowSize()).toEqual({ width: window.innerWidth, height: window.innerHeight })
  })

  it('shows the session its page asks for', async () => {
    const page = fakeHost()
    openFrom(page.host)
    render(<AssistantWindow assistantTransport={factory} />)
    await composer()
    act(() => page.popouts.at(-1)!.openSession(EXTERNAL_SESSION_ID))
    await waitFor(() => expect(screen.getByTestId('active-session-title')).toHaveTextContent('Tune the gridfinity bin'))
  })

  it('finds its page again after a reload, with what is typed still there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    openFrom(fakeHost(chat({ draft: 'keep me' })).host)
    render(<AssistantWindow assistantTransport={factory} />)
    expect(await composer()).toHaveValue('keep me')
    // The page is on its way: nothing to say yet, and nowhere to pop in to.
    delete opener.__scadbuddyAssistantHost
    await act(() => vi.advanceTimersByTimeAsync(HOST_POLL_MS))
    expect(screen.queryByText(/is closed/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Pop in' })).toBeNull()

    const again = fakeHost(null, 'tab-after-the-reload')
    opener.__scadbuddyAssistantHost = again.host
    await act(() => vi.advanceTimersByTimeAsync(HOST_POLL_MS))
    expect(again.host.attach).toHaveBeenCalledWith(window, expect.anything())
    expect(screen.getByRole('button', { name: 'Pop in' })).toBeEnabled()
    expect(await composer()).toHaveValue('keep me')
  })

  it('sends no view of a page that is reloading, before it has noticed', async () => {
    openFrom(fakeHost().host)
    const user = userEvent.setup()
    render(<AssistantWindow assistantTransport={factory} />)
    const box = await composer()
    delete opener.__scadbuddyAssistantHost
    await user.type(box, 'hello{Enter}')
    expect(sentOf('user.message').at(-1)!.context).toEqual({ route: '/m/name-keychain', modelSlug: 'name-keychain' })
  })

  it('sends the view of the page as reloaded, not of the one before it', async () => {
    openFrom(fakeHost().host)
    const user = userEvent.setup()
    render(<AssistantWindow assistantTransport={factory} />)
    const box = await composer()
    const reloaded = fakeHost()
    reloaded.host.view = () => ({ tools: [], dialogs: [], page: { customize: { slug: 'reloaded' } } })
    openFrom(reloaded.host)
    await user.type(box, 'hello{Enter}')
    expect(sentOf('user.message').at(-1)!.context).toMatchObject({ page: { customize: { slug: 'reloaded' } } })
  })

  it('goes on without its page once that is closed, and says what it can no longer do', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    openFrom(fakeHost(chat({ draft: 'keep me' })).host)
    render(<AssistantWindow assistantTransport={factory} />)
    await composer()
    opener.closed = true
    await act(() => vi.advanceTimersByTimeAsync(HOST_POLL_MS))
    expect(screen.getByText(/The ScadBuddy page this chat came from is closed/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pop in' })).toBeNull()
    expect(await composer()).toHaveValue('keep me')
  })

  it('says the same once a page that is still open has shown no ScadBuddy for a while', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    openFrom(fakeHost().host)
    render(<AssistantWindow assistantTransport={factory} />)
    await composer()
    delete opener.__scadbuddyAssistantHost
    await act(() => vi.advanceTimersByTimeAsync(HOST_WAIT_MS / 2))
    expect(screen.queryByText(/is closed/)).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(HOST_WAIT_MS))
    expect(screen.getByText(/is closed/)).toBeInTheDocument()
  })
})

function fireLeave() {
  act(() => void window.dispatchEvent(new Event('pagehide')))
}
