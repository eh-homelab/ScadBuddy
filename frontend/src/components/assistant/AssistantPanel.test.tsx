import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { useRef, useState, type ReactNode } from 'react'
import { Link, Route, Routes } from 'react-router'
import { bridge } from '../../agent/bridge'
import { respond } from '../../agent/respond'
import { TAG_SCANS_MAX, type ClientMessage } from '../../agent/chat/protocol'
import { recordSlotRead } from '../../api/tagReads'
import { useFullscreen } from '../../lib/useFullscreen'
import { EXTERNAL_SESSION_ID, createMockAgentTransport, type MockAgentTransport } from '../../mocks/agent'
import { respondRequests, setPendingAnswers, setPendingApprovals } from '../../mocks/features/pendingInput'
import { setRunningSessions, setSessionResources } from '../../mocks/features/assistantSessions'
import { setMcpAuthMode } from '../../mocks/features/mcpTokens'
import { seedSessionFile } from '../../mocks/features/sessionFiles'
import { clearFlowGrantRequests } from '../../mocks/features/flows'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { emitRealtime } from '../../mocks/realtime'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { AppShell } from '../AppShell'
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '../ui/dialog'
import { ResourceSessions } from './ResourceSessions'

/** What `useAiAvailability` answers; `set` re-renders whoever reads it, as the real one does. */
const availability = vi.hoisted(() => {
  type Value = { available: boolean; state?: string; chat?: 'refused' }
  let value: Value = { available: true }
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: (next: Value) => {
      value = next
      for (const listener of listeners) listener()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
})
vi.mock('../../agent/chat/availability', async () => {
  const { useSyncExternalStore } = await import('react')
  return { useAiAvailability: () => useSyncExternalStore(availability.subscribe, availability.get) }
})

let agent: MockAgentTransport
const factory = () => {
  agent = createMockAgentTransport({ stepMs: 0 })
  return agent
}

function renderShell(route = '/m/name-keychain', page: ReactNode = <p>page</p>) {
  return renderPage(
    <Routes>
      <Route element={<AppShell embedded={false} assistantTransport={factory} />}>
        <Route path="*" element={page} />
      </Route>
    </Routes>,
    { route },
  )
}

/** A page with a full-screen view, as the customizer has; jsdom takes the fallback. */
function FullscreenPage() {
  const view = useRef<HTMLDivElement>(null)
  const { mode, toggle } = useFullscreen(view)
  return (
    <div ref={view}>
      <button type="button" onClick={toggle}>
        {mode ? 'Exit full screen' : 'Full screen'}
      </button>
    </div>
  )
}

const pressShortcut = () => fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true })

const sentOf = <T extends ClientMessage['type']>(type: T) =>
  agent.sent.filter((m): m is Extract<ClientMessage, { type: T }> => m.type === type)

async function openAndSend(text = 'Make the name bigger and send it') {
  const view = renderShell()
  await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
  const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
  await view.user.type(box, `${text}{Enter}`)
  await screen.findByRole('region', { name: 'Needs your approval' })
  return view
}

afterEach(() => {
  availability.set({ available: true })
})

// #6399: the tab title counts every request waiting on the person; these tests count the assistant's.
beforeEach(() => clearFlowGrantRequests())

describe('assistant panel', () => {
  it('is hidden, shortcut included, when AI is off', async () => {
    availability.set({ available: false, state: 'not_configured' })
    renderShell()
    expect(screen.queryByRole('button', { name: 'Assistant' })).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true })
    await act(async () => {})
    expect(screen.queryByRole('complementary', { name: 'Assistant' })).not.toBeInTheDocument()
  })

  it('keeps an open panel through an outage, and drops it only when the agent says AI is off', async () => {
    const { user } = renderShell()
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    // The panel is a lazy chunk: the first test waits for it past the default.
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' }, { timeout: 10_000 })
    await user.type(box, 'Make the name bigger{Enter}')
    const transcript = (await screen.findAllByText('Make the name bigger')).length

    // The agent is restarting: its status read fails, and the panel stays, transcript and all.
    act(() => availability.set({ available: false, state: 'unreachable' }))
    expect(screen.getByRole('complementary', { name: 'Assistant' })).toBeInTheDocument()
    expect(screen.getAllByText('Make the name bigger')).toHaveLength(transcript)
    expect(screen.getByRole('button', { name: 'Assistant' })).toBeInTheDocument()
    act(() => availability.set({ available: false, state: 'unavailable' }))
    expect(screen.getByRole('complementary', { name: 'Assistant' })).toBeInTheDocument()
    // #2962 review: an outage is not a close, so a reload during it still reopens the panel.
    expect(window.sessionStorage.getItem('scadbuddy.assistant.open')).toBe('1')

    // Its chat gate refuses this address: off for this page.
    act(() => availability.set({ available: false, state: 'unavailable', chat: 'refused' }))
    expect(screen.queryByRole('complementary', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Assistant' })).not.toBeInTheDocument()

    // Back, then switched off (no credential): the same.
    act(() => availability.set({ available: true, state: 'configured' }))
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    expect(await screen.findByRole('complementary', { name: 'Assistant' })).toBeInTheDocument()
    act(() => availability.set({ available: false, state: 'not_configured' }))
    expect(screen.queryByRole('complementary', { name: 'Assistant' })).not.toBeInTheDocument()
  })

  it('opens with Ctrl+` and focuses the composer; Escape closes it and returns focus', async () => {
    const { user } = renderShell()
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true })
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await waitFor(() => expect(box).toHaveFocus())
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('complementary', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Assistant' })).toHaveFocus()
  })

  it('banners the panel while MCP authentication is off, linking to Settings (#1921)', async () => {
    setMcpAuthMode('disabled', 'read')
    renderShell()
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true })
    const panel = await screen.findByRole('complementary', { name: 'Assistant' })
    const banner = await within(panel).findByTestId('mcp-auth-banner')
    expect(banner).toHaveTextContent('with read-only access')
    expect(within(banner).getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/access/mcp#mcp-auth-mode')
  })

  it('has no banner while /mcp needs a token (#1921)', async () => {
    renderShell()
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true })
    await screen.findByRole('textbox', { name: 'Message the assistant' })
    expect(screen.queryByTestId('mcp-auth-banner')).not.toBeInTheDocument()
  })

  it('comes out of full screen for Ctrl+` rather than opening out of sight', async () => {
    const { user } = renderShell('/m/name-keychain', <FullscreenPage />)
    await user.click(screen.getByRole('button', { name: 'Full screen' }))

    pressShortcut()
    expect(await screen.findByRole('button', { name: 'Full screen' })).toBeInTheDocument()
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await waitFor(() => expect(box).toHaveFocus())
  })

  it('brings back a panel full screen had hidden, rather than closing it unseen', async () => {
    const { user } = renderShell('/m/name-keychain', <FullscreenPage />)
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await screen.findByRole('textbox', { name: 'Message the assistant' })
    await user.click(screen.getByRole('button', { name: 'Full screen' }))

    pressShortcut()
    expect(await screen.findByRole('button', { name: 'Full screen' })).toBeInTheDocument()
    expect(screen.getByRole('complementary', { name: 'Assistant' })).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toHaveFocus(),
    )
  })

  it('offers prompts for the page and sends the page context with the turn', async () => {
    const { user } = renderShell()
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await user.click(await screen.findByRole('button', { name: 'Make it fit the A1 mini plate' }))
    await screen.findByText('Make it fit the A1 mini plate', { selector: 'p' })
    expect(sentOf('user.message')[0]).toMatchObject({
      text: 'Make it fit the A1 mini plate',
      context: { route: '/m/name-keychain', modelSlug: 'name-keychain' },
    })
    expect(sentOf('user.message')[0]).not.toHaveProperty('sessionId')
    // #254: the browser bridge's view rides along; the shell's tools are live everywhere.
    expect(sentOf('user.message')[0]?.context.tools).toEqual(expect.arrayContaining(['navigate', 'snapshot']))
    expect(sentOf('user.message')[0]?.context.dialogs).toEqual([])
  })

  it('does not let the bridge fallbacks speak for the user (#254)', async () => {
    const { user } = renderShell()
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await screen.findByRole('textbox', { name: 'Message the assistant' })
    const typed = await bridge.call('fill', { label: 'Message the assistant', value: 'send it' })
    expect(!typed.ok && typed.error.code).toBe('refused')
    const prompt = await bridge.call('click', { role: 'button', name: 'Make it fit the A1 mini plate' })
    expect(!prompt.ok && prompt.error.code).toBe('refused')
    expect(sentOf('user.message')).toEqual([])
  })

  it('streams text, shows the tool call with its risk, sources and version', async () => {
    const { user } = await openAndSend()
    const log = screen.getByRole('log', { name: 'Conversation' })
    expect(within(log).getByText(/make the/)).toBeInTheDocument()
    expect(within(log).getByText('name', { selector: 'strong' })).toBeInTheDocument()
    // #782: the write and the render view are one group, closed once both are done.
    const steps = await screen.findByRole('button', { name: /2 steps/ })
    await waitFor(() => expect(steps).toHaveAttribute('aria-expanded', 'false'))
    expect(screen.getByRole('img', { name: 'Look at the render (iso)' })).toHaveAttribute(
      'src',
      expect.stringMatching(/^\/api\/v1\/ai\/sessions\/[^/]+\/blobs\/[0-9a-f]{64}\.png$/),
    )
    await user.click(steps)
    const [write, , send] = screen.getAllByTestId('agent-tool')
    expect(within(write!).getByText('Set text_size → 14 mm')).toBeInTheDocument()
    expect(within(write!).getByText('write')).toBeInTheDocument()
    expect(within(write!).getByText('Why? 2 sources')).toBeInTheDocument()
    await user.click(within(write!).getByRole('button', { name: 'Why? 2 sources' }))
    expect(within(write!).getByRole('link', { name: 'OpenSCAD customizer parameters' })).toHaveAttribute(
      'href',
      'https://en.wikibooks.org/wiki/OpenSCAD_User_Manual/Customizer',
    )
    expect(within(write!).getByRole('link', { name: /Undo from version a1b2c3d/ })).toHaveAttribute(
      'href',
      '/m/name-keychain/versions',
    )
    expect(within(send!).getByText('outward')).toBeInTheDocument()
    expect(within(send!).getByText('Print name-keychain × 2')).toBeInTheDocument()
    expect(within(send!).getByTestId('agent-tool-status')).toHaveTextContent('Waiting for approval')
  })

  // #4149 — the chat's per-session strips keep their identity while a turn streams: two
  // of them once shared a key, so the panel's flow runs were mounted afresh, and read
  // `GET /workflow-runs?session=` again, on every render of the chat.
  it("reads the session's flow runs once while a turn streams, not once per render", async () => {
    const reads: string[] = []
    const count = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/workflow-runs' && url.searchParams.has('session')) reads.push(url.search)
    }
    server.events.on('request:start', count)
    try {
      const { user } = await openAndSend()
      await screen.findByRole('button', { name: /2 steps/ })
      await waitFor(() => expect(reads.length).toBeGreaterThan(0))
      const before = reads.length
      // Each keystroke renders the chat again.
      await user.type(screen.getByRole('textbox', { name: 'Message the assistant' }), 'twelve chars')
      await new Promise((resolve) => setTimeout(resolve, 700))
      expect(new Set(reads).size).toBe(1)
      expect(reads.length).toBe(before)
    } finally {
      server.events.removeListener('request:start', count)
    }
  })

  it('shows tool arguments only in Advanced, and remembers the switch per browser', async () => {
    window.localStorage.removeItem('scadbuddy.assistant.advanced')
    const { user } = await openAndSend()
    expect(screen.queryAllByTestId('agent-tool-arguments')).toEqual([])
    const advanced = screen.getByRole('button', { name: 'Advanced' })
    expect(advanced).toHaveAttribute('aria-pressed', 'false')
    await user.click(advanced)
    expect(advanced).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByTestId('agent-tool-arguments').length).toBeGreaterThan(0)
    expect(window.localStorage.getItem('scadbuddy.assistant.advanced')).toBe('1')
    window.localStorage.removeItem('scadbuddy.assistant.advanced')
  })

  it('says on an empty chat what Advanced will show, so the switch visibly takes effect (#1488)', async () => {
    window.localStorage.removeItem('scadbuddy.assistant.advanced')
    const { user } = renderShell()
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await user.click(await screen.findByRole('button', { name: 'New chat' }))
    const note = /Advanced: tool arguments, sources and memory details will be shown/
    expect(screen.queryByText(note)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(screen.getByText(note)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(screen.queryByText(note)).not.toBeInTheDocument()
    window.localStorage.removeItem('scadbuddy.assistant.advanced')
  })

  it('holds the outward step until Approve, then sends the decision', async () => {
    const { user } = await openAndSend()
    const card = screen.getByRole('region', { name: 'Needs your approval' })
    expect(card).toHaveTextContent('Send name-keychain to Bambuddy project "Keychains", 2 copies?')
    const approve = within(card).getByRole('button', { name: 'Approve' })
    expect(approve).toHaveAttribute('data-agent-user-only')
    expect(within(card).getByRole('button', { name: 'Deny' })).toHaveAttribute('data-agent-user-only')

    // Nothing proceeds without the decision.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(respondRequests()).toEqual([])
    expect(screen.queryByText('Queued 2 copies in the Keychains project.')).not.toBeInTheDocument()
    expect(screen.getByTestId('agent-status')).toHaveTextContent('Waiting for approval')

    await user.click(approve)
    // Through the one respond route (#815).
    expect(respondRequests()).toEqual([{ id: expect.stringMatching(/^approval:/), body: { kind: 'approval', decision: 'approve' } }])
    // #782: the call says it is done; what it returned is behind its Details.
    const print = () => screen.getAllByTestId('agent-tool').find((t) => t.textContent?.includes('Print name-keychain × 2'))
    await waitFor(() => expect(print()).toHaveAttribute('data-status', 'done'))
    await user.click(within(print()!).getByRole('button', { name: /^Details/ }))
    expect(within(print()!).getByTestId('agent-tool-result')).toHaveTextContent('Queued 2 copies in the Keychains project.')
    await screen.findByText('Sent. Two copies are in the queue.')
    expect(within(card).getByText('Approved by You.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('agent-status')).toHaveTextContent('Idle'))
  })

  // #1383: the panel's live region announces an attention request, never a done summary.
  it('announces an attention request, and keeps quiet about a done summary (#815)', async () => {
    const view = renderShell()
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await view.user.type(box, 'post a summary when you are done{Enter}')
    await screen.findByTestId('agent-done')
    await waitFor(() => expect(screen.getByTestId('agent-status')).toHaveTextContent('Idle'))
    expect(screen.queryByText('The assistant needs your attention.')).not.toBeInTheDocument()

    await view.user.click(screen.getByRole('button', { name: 'New chat' }))
    await view.user.type(await screen.findByRole('textbox', { name: 'Message the assistant' }), 'my tab dropped{Enter}')
    await screen.findByRole('heading', { name: 'The assistant needs you: Tab disconnected' })
    expect(await screen.findByText('The assistant needs your attention.')).toHaveAttribute('role', 'status')
  })

  it('Deny sends a refusal and nothing is sent', async () => {
    const { user } = await openAndSend()
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    expect(respondRequests()).toMatchObject([{ body: { kind: 'approval', decision: 'deny' } }])
    // The call reads as not run; the refusal its result carries is the model's, not shown (#2149).
    await waitFor(() => expect(screen.getByTestId('agent-tool-status')).toHaveTextContent('Not run'))
    expect(screen.queryByText('Denied: nothing was sent.')).not.toBeInTheDocument()
    expect(screen.queryByText('Queued 2 copies in the Keychains project.')).not.toBeInTheDocument()
  })

  it('shows waiting approvals on the header button with the panel closed, and in the tab title (#815)', async () => {
    setPendingApprovals(2)
    document.title = 'ScadBuddy'
    const { user } = renderShell()
    const button = await screen.findByRole('button', { name: 'Assistant, 2 waiting for you' })
    expect(button).toHaveAttribute('title', 'Assistant (Ctrl+`): 2 waiting for you (2 approvals)')
    expect(within(button).getByTestId('assistant-attention')).toHaveTextContent('2')
    // Announced, not only shown: the badge appears while focus is elsewhere.
    const live = screen.getByTestId('assistant-attention-live')
    expect(live).toHaveAttribute('aria-live', 'polite')
    expect(live).toHaveTextContent('2 waiting for you')
    await waitFor(() => expect(document.title).toBe('(2) ScadBuddy'))

    // Decided elsewhere: toggling the panel reads again, and the badge goes.
    setPendingApprovals(0)
    await user.click(button)
    const plain = await screen.findByRole('button', { name: 'Assistant' })
    expect(within(plain).queryByTestId('assistant-attention')).not.toBeInTheDocument()
    expect(screen.getByTestId('assistant-attention-live')).toBeEmptyDOMElement()
    expect(plain).toHaveAttribute('title', 'Assistant (Ctrl+`)')
    await waitFor(() => expect(document.title).toBe('ScadBuddy'))
  })

  it('toasts an approval no session shows, never with Approve on its clipped text, and lists it in the panel (#4813)', async () => {
    setPendingApprovals(2)
    const { user } = renderShell()
    const toasts = within(screen.getByTestId('toasts'))
    await waitFor(() => expect(toasts.getAllByRole('button', { name: 'Deny' })).toHaveLength(2))
    expect(toasts.getAllByText('send_to_bambuddy, asked by You: {}')).toHaveLength(2)
    // The detail is clipped (line-clamp), so the toast never approves: Review opens the whole
    // card, and Deny (which runs nothing) is the one decision it offers.
    expect(toasts.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
    expect(toasts.queryByRole('link', { name: 'Approve' })).not.toBeInTheDocument()
    for (const review of toasts.getAllByRole('link', { name: 'Review' })) expect(review).toHaveAttribute('href', '/activity#needs-you')
    for (const deny of toasts.getAllByRole('button', { name: 'Deny' })) expect(deny).toHaveAttribute('data-agent-user-only')
    await user.click(toasts.getAllByRole('button', { name: 'Deny' })[0]!)
    await waitFor(() => expect(respondRequests()).toHaveLength(1))
    expect(respondRequests()[0]!.body).toEqual({ kind: 'approval', decision: 'deny', input_hash: '0'.repeat(64) })
    // Decided, it leaves the badge's read; the other one waits in the panel the badge opens,
    // whose card shows the summary in full beside its Approve.
    await user.click(await screen.findByRole('button', { name: 'Assistant, 1 waiting for you' }))
    const listed = await screen.findByRole('region', { name: 'Approvals waiting for you' })
    expect(within(listed).getAllByTestId('pending-approval')).toHaveLength(1)
    // Its toast goes too once it is decided in the panel.
    await user.click(within(listed).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(toasts.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument())
    expect(respondRequests()[1]!.body).toEqual({ kind: 'approval', decision: 'approve', input_hash: '0'.repeat(64) })
  })

  it('shows a running session on the header button with the panel closed, apart from what waits (#1125)', async () => {
    setRunningSessions(1)
    const { user } = renderShell()
    const button = await screen.findByRole('button', { name: 'Assistant, working' })
    expect(button).toHaveAttribute('title', 'Assistant (Ctrl+`): working')
    expect(within(button).getByTestId('assistant-working')).toBeInTheDocument()
    expect(within(button).queryByTestId('assistant-attention')).not.toBeInTheDocument()
    // Announced in its own region, so the waiting count is not read out again.
    const live = screen.getByTestId('assistant-working-live')
    expect(live).toHaveAttribute('aria-live', 'polite')
    expect(live).toHaveTextContent('The assistant is working')
    expect(screen.getByTestId('assistant-attention-live')).toBeEmptyDOMElement()

    // Running and waiting at once (another session asked for an approval).
    setPendingApprovals(1)
    await user.click(button)
    expect(await screen.findByRole('button', { name: 'Assistant, working, 1 waiting for you' })).toHaveAttribute(
      'title',
      'Assistant (Ctrl+`): working, 1 waiting for you (1 approval)',
    )

    // Idle: neither is shown. The click opened the panel, this one closes it.
    setRunningSessions(0)
    setPendingApprovals(0)
    await user.click(screen.getByRole('button', { name: 'Assistant, working, 1 waiting for you' }))
    const plain = await screen.findByRole('button', { name: 'Assistant' })
    expect(within(plain).queryByTestId('assistant-working')).not.toBeInTheDocument()
    expect(screen.getByTestId('assistant-working-live')).toBeEmptyDOMElement()
  })

  it('shows a done summary beside the badge, not in the waiting count or the tab title (#815)', async () => {
    setPendingAnswers(1, 0, 1)
    document.title = 'ScadBuddy'
    renderShell()
    const button = await screen.findByRole('button', { name: 'Assistant, 1 waiting for you, 1 summary' })
    expect(button).toHaveAttribute('title', 'Assistant (Ctrl+`): 1 waiting for you (1 question), 1 summary')
    expect(within(button).getByTestId('assistant-attention')).toHaveTextContent('1')
    expect(within(button).getByTestId('assistant-summaries')).toHaveTextContent('1 summary')
    expect(screen.getByTestId('assistant-attention-live')).toHaveTextContent('1 waiting for you')
    await waitFor(() => expect(document.title).toBe('(1) ScadBuddy'))
  })

  it('a done summary alone waits for nothing: no count, no title prefix, but still shown (#815)', async () => {
    setPendingAnswers(0, 0, 1)
    document.title = 'ScadBuddy'
    renderShell()
    const button = await screen.findByRole('button', { name: 'Assistant, 1 summary' })
    expect(within(button).queryByTestId('assistant-attention')).not.toBeInTheDocument()
    expect(within(button).getByTestId('assistant-summaries')).toHaveTextContent('1 summary')
    expect(screen.getByTestId('assistant-attention-live')).toBeEmptyDOMElement()
    expect(document.title).toBe('ScadBuddy')
  })

  it('raises an OS notification for an attention request opened while hidden; a click opens the panel (#815)', async () => {
    const made: { title: string; onclick: (() => void) | null; close: () => void }[] = []
    vi.stubGlobal(
      'Notification',
      class {
        static permission = 'granted'
        onclick: (() => void) | null = null
        readonly title: string
        constructor(title: string) {
          this.title = title
          made.push(this)
        }
        close() {}
      },
    )
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    try {
      // A running session and a done summary, which notify nothing, name the button once both of
      // the first reads have answered; what they list is taken as already seen.
      setRunningSessions(1)
      setPendingAnswers(0, 0, 1)
      renderShell()
      await screen.findByRole('button', { name: 'Assistant, working, 1 summary' })
      setPendingAnswers(0, 1, 1)
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect(made).toHaveLength(1))
      expect(made[0]!.title).toBe('The assistant lost its ScadBuddy tab')
      act(() => made[0]!.onclick?.())
      expect(await screen.findByRole('complementary', { name: 'Assistant' })).toBeInTheDocument()
    } finally {
      vi.unstubAllGlobals()
      hidden.mockRestore()
      focus.mockRestore()
    }
  })

  it('shows the badge embedded in Bambuddy, but leaves the frame\'s unseen title alone (#815)', async () => {
    setPendingApprovals(1)
    document.title = 'ScadBuddy'
    renderPage(
      <Routes>
        <Route element={<AppShell embedded assistantTransport={factory} />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>,
      { route: '/' },
    )
    const button = await screen.findByRole('button', { name: 'Assistant, 1 waiting for you' })
    expect(within(button).getByTestId('assistant-attention')).toHaveTextContent('1')
    expect(document.title).toBe('ScadBuddy')
  })

  // #1538: the mocked agent says how a no-longer-pending entry ended, as the real one does (#1400).
  it('a second response to an entry that already ended is refused with how it ended', async () => {
    const { user } = await openAndSend()
    await user.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByText('Approved by You.')
    const [approved] = respondRequests()
    await expect(respond(approved!.id, { kind: 'approval', decision: 'deny' })).rejects.toMatchObject({ status: 409, reason: 'it was already approved' })
  })

  it('Stop interrupts the turn', async () => {
    const { user } = await openAndSend()
    await user.click(screen.getByRole('button', { name: 'Stop' }))
    expect(sentOf('session.interrupt')).toEqual([{ v: 1, type: 'session.interrupt', sessionId: 'chat-1' }])
    await waitFor(() => expect(screen.getByTestId('agent-status')).toHaveTextContent('Idle'))
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  })

  describe('keyboard focus (#992)', () => {
    it('Stop by keyboard leaves focus in the composer, not on <body>', async () => {
      const { user } = await openAndSend()
      screen.getByRole('button', { name: 'Stop' }).focus()
      await user.keyboard('{Enter}')
      await waitFor(() => expect(screen.getByTestId('agent-status')).toHaveTextContent('Idle'))
      expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toHaveFocus()
    })

    it('picking a session by keyboard puts focus in its composer, and marks it the open one', async () => {
      const { user } = await openAndSend()
      await user.click(screen.getByRole('button', { name: 'New chat' }))
      await user.click(screen.getByRole('button', { name: /^Sessions/ }))
      const picker = screen.getByRole('navigation', { name: 'Sessions' })
      within(picker).getByRole('button', { name: /^Make the name bigger/ }).focus()
      await user.keyboard('{Enter}')

      expect(screen.queryByRole('navigation', { name: 'Sessions' })).not.toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toHaveFocus())

      await user.click(screen.getByRole('button', { name: /^Sessions/ }))
      const reopened = screen.getByRole('navigation', { name: 'Sessions' })
      const open = within(reopened).getByRole('button', { name: /^Make the name bigger/ })
      expect(open).toHaveAttribute('aria-current', 'true')
      expect(open).toHaveTextContent('Open')
      for (const other of within(reopened).getAllByRole('button').filter((b) => b !== open)) {
        expect(other).not.toHaveAttribute('aria-current')
        expect(other).not.toHaveTextContent(/\bOpen\b/)
      }
    })

    it("picking an agent's session puts focus on Take over, since its composer is locked", async () => {
      const { user } = renderShell()
      await user.click(screen.getByRole('button', { name: 'Assistant' }))
      await user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
      within(screen.getByRole('navigation', { name: 'Sessions' }))
        .getByRole('button', { name: /Tune the gridfinity bin/ })
        .focus()
      await user.keyboard('{Enter}')

      await waitFor(() => expect(screen.getByRole('button', { name: 'Take over' })).toHaveFocus())
    })
  })

  it('lists sessions with origin and owner, and takes over one an agent controls', async () => {
    const { user } = renderShell()
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    expect(within(picker).getByText('MCP')).toBeInTheDocument()
    expect(within(picker).getByText('Claude Desktop')).toBeInTheDocument()
    await user.click(within(picker).getByRole('button', { name: /Tune the gridfinity bin/ }))
    expect(sentOf('session.attach')).toEqual([{ v: 1, type: 'session.attach', sessionId: EXTERNAL_SESSION_ID }])

    // Replayed transcript; the composer is locked while someone else holds it.
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')
    expect(screen.getByText('Controlled by Claude Desktop')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toBeDisabled()

    const takeOver = screen.getByRole('button', { name: 'Take over' })
    expect(takeOver).toHaveAttribute('data-agent-user-only')
    await user.click(takeOver)
    expect(sentOf('session.handoff')).toEqual([{ v: 1, type: 'session.handoff', sessionId: EXTERNAL_SESSION_ID }])
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toBeEnabled())
    expect(screen.queryByText('Controlled by Claude Desktop')).not.toBeInTheDocument()
    // #992 — Take over is gone: focus is where the next message is typed.
    expect(screen.getByRole('textbox', { name: 'Message the assistant' })).toHaveFocus()
  })

  it("opens a session that changed the page's model in the panel, closed or already open (#931)", async () => {
    const { user } = renderShell('/m/gridfinity-bin', <ResourceSessions resource={{ type: 'model', id: 'gridfinity-bin' }} />)
    const panel = () => screen.queryByRole('complementary', { name: 'Assistant' })
    expect(panel()).not.toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: 'Changed by assistant (1)' }))
    await user.click(await screen.findByRole('option', { name: /Tune the gridfinity bin.*·/ }))
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')
    expect(panel()).toBeVisible()
    expect(sentOf('session.attach')).toEqual([{ v: 1, type: 'session.attach', sessionId: EXTERNAL_SESSION_ID }])

    // Open and on another chat: picking it again switches back to it.
    await user.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(screen.queryByText('Done: the bin is now 3 units (21 mm) tall.')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Changed by assistant (1)' }))
    await user.click(await screen.findByRole('option', { name: /Tune the gridfinity bin.*·/ }))
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')
    expect(sentOf('session.attach')).toHaveLength(2)
  })

  it('selects a requested session once: a remounted panel does not open it again (#931)', async () => {
    const { user } = renderShell('/m/gridfinity-bin', <ResourceSessions resource={{ type: 'model', id: 'gridfinity-bin' }} />)
    await user.click(await screen.findByRole('button', { name: 'Changed by assistant (1)' }))
    await user.click(await screen.findByRole('option', { name: /Tune the gridfinity bin.*·/ }))
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')

    // The assistant goes off (the panel unmounts) and comes back: a fresh panel, on nothing.
    act(() => availability.set({ available: false, state: 'not_configured' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Assistant' })).not.toBeInTheDocument())
    act(() => availability.set({ available: true }))
    await user.click(await screen.findByRole('button', { name: 'Assistant' }))
    await screen.findByRole('textbox', { name: 'Message the assistant' })
    await waitFor(() => expect(agent.sent.some((m) => m.type === 'tab.bind')).toBe(true))
    expect(sentOf('session.attach')).toEqual([])
    expect(screen.queryByText('Done: the bin is now 3 units (21 mm) tall.')).not.toBeInTheDocument()
  })

  it('drops a requested session the panel never got to when the assistant goes off (#931)', async () => {
    const { user } = renderShell('/m/gridfinity-bin', <ResourceSessions resource={{ type: 'model', id: 'gridfinity-bin' }} />)
    await user.click(await screen.findByRole('button', { name: 'Changed by assistant (1)' }))
    const item = await screen.findByRole('option', { name: /Tune the gridfinity bin.*·/ })
    // Picked, and the assistant goes off before the panel has loaded.
    act(() => {
      fireEvent.click(item)
      availability.set({ available: false, state: 'not_configured' })
    })
    expect(screen.queryByRole('complementary', { name: 'Assistant' })).not.toBeInTheDocument()

    act(() => availability.set({ available: true }))
    await user.click(await screen.findByRole('button', { name: 'Assistant' }))
    await screen.findByRole('textbox', { name: 'Message the assistant' })
    await waitFor(() => expect(agent.sent.some((m) => m.type === 'tab.bind')).toBe(true))
    expect(sentOf('session.attach')).toEqual([])
  })

  it("filters the session picker to the sessions that changed this page's model (#931)", async () => {
    const view = renderShell('/m/gridfinity-bin')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await view.user.type(box, 'Make the name bigger and send it{Enter}')
    await screen.findByRole('region', { name: 'Needs your approval' })

    await view.user.click(screen.getByRole('button', { name: 'Sessions (2)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    expect(within(picker).getAllByRole('listitem')).toHaveLength(2)
    const only = within(picker).getByRole('checkbox', { name: 'Only sessions that changed gridfinity-bin' })
    expect(only).not.toBeChecked()
    await view.user.click(only)
    // The desktop agent's session changed gridfinity-bin; the new chat changed nothing.
    await waitFor(() => expect(within(picker).getAllByRole('listitem')).toHaveLength(1))
    expect(within(picker).getByRole('button', { name: /Tune the gridfinity bin/ })).toBeInTheDocument()
    // Below the cap, no notice about it (#1340).
    expect(within(picker).queryByText(/most recently updated/)).not.toBeInTheDocument()

    await view.user.click(only)
    expect(within(picker).getAllByRole('listitem')).toHaveLength(2)
  })

  it("re-reads the model filter on the model's changes while the picker is open (#1340)", async () => {
    let touching: { id: string }[] = []
    server.use(http.get('/api/v1/ai/resources/:type/:id/sessions', () => HttpResponse.json({ sessions: touching })))
    const view = renderShell('/m/gridfinity-bin')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    await view.user.click(within(picker).getByRole('checkbox', { name: 'Only sessions that changed gridfinity-bin' }))
    expect(await within(picker).findByText('No session changed gridfinity-bin.')).toBeInTheDocument()

    touching = [{ id: EXTERNAL_SESSION_ID }]
    act(() => emitRealtime('model.updated', ['model:gridfinity-bin'], { slug: 'gridfinity-bin' }))
    expect(await within(picker).findByRole('button', { name: /Tune the gridfinity bin/ })).toBeInTheDocument()
  })

  it("re-reads the model filter on a session's tool results while the picker is open (#1340)", async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/ai/resources/:type/:id/sessions', () => {
        reads += 1
        return HttpResponse.json({ sessions: [] })
      }),
    )
    const view = renderShell('/m/gridfinity-bin')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    await view.user.click(screen.getByRole('checkbox', { name: 'Only sessions that changed gridfinity-bin' }))
    expect(await screen.findByText('No session changed gridfinity-bin.')).toBeInTheDocument()
    const before = reads

    await view.user.type(screen.getByRole('textbox', { name: 'Message the assistant' }), 'Make the name bigger and send it{Enter}')
    await screen.findByRole('region', { name: 'Needs your approval' })
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toBeInTheDocument()
    await waitFor(() => expect(reads).toBeGreaterThan(before))
  })

  it('says when no session changed the model, and when the agent cannot say (#931)', async () => {
    const view = renderShell('/m/name-keychain')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    await view.user.click(within(picker).getByRole('checkbox', { name: 'Only sessions that changed name-keychain' }))
    expect(await within(picker).findByText('No session changed name-keychain.')).toBeInTheDocument()

    server.use(
      http.get('/api/v1/ai/resources/:type/:id/sessions', () =>
        HttpResponse.json({ detail: 'the AI database is unreachable' }, { status: 503 }),
      ),
    )
    await view.user.click(within(picker).getByRole('checkbox'))
    await view.user.click(within(picker).getByRole('checkbox'))
    const alert = await within(picker).findByRole('alert')
    expect(alert).toHaveTextContent('the AI database is unreachable')
    // The list under it is not filtered, and says so.
    expect(alert).toHaveTextContent('Showing every session')
    // The full list stays usable.
    expect(within(picker).getByRole('button', { name: /Tune the gridfinity bin/ })).toBeInTheDocument()

    // Reopening the picker asks again (#1340).
    server.use(http.get('/api/v1/ai/resources/:type/:id/sessions', () => HttpResponse.json({ sessions: [] })))
    await view.user.click(screen.getByRole('button', { name: 'Sessions (1)' }))
    await view.user.click(screen.getByRole('button', { name: 'Sessions (1)' }))
    const reopened = screen.getByRole('navigation', { name: 'Sessions' })
    expect(await within(reopened).findByText('No session changed name-keychain.')).toBeInTheDocument()
    expect(within(reopened).queryByRole('alert')).not.toBeInTheDocument()
  })

  it("doesn't say no session changed the model when the ones that did aren't loaded here (#931)", async () => {
    server.use(
      http.get('/api/v1/ai/resources/:type/:id/sessions', () => HttpResponse.json({ sessions: [{ id: 'older-session' }] })),
    )
    const view = renderShell('/m/name-keychain')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    await view.user.click(within(picker).getByRole('checkbox'))
    expect(await within(picker).findByText('None of the loaded sessions changed name-keychain.')).toBeInTheDocument()
    expect(within(picker).queryByText('No session changed name-keychain.')).not.toBeInTheDocument()
  })

  it('shows a loading state, not the full list, while the model filter loads (#931)', async () => {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/ai/resources/:type/:id/sessions', async () => {
        await held
        return HttpResponse.json({ sessions: [{ id: EXTERNAL_SESSION_ID }] })
      }),
    )
    const view = renderShell('/m/gridfinity-bin')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    await view.user.click(within(picker).getByRole('checkbox'))
    expect(await within(picker).findByText('Finding the sessions that changed gridfinity-bin…')).toBeInTheDocument()
    expect(within(picker).queryByRole('listitem')).not.toBeInTheDocument()
    act(() => release())
    expect(await within(picker).findByRole('button', { name: /Tune the gridfinity bin/ })).toBeInTheDocument()
  })

  it('says when the model filter reached the most sessions it reads (#931)', async () => {
    server.use(
      http.get('/api/v1/ai/resources/:type/:id/sessions', ({ request }) => {
        const limit = Number(new URL(request.url).searchParams.get('limit'))
        return HttpResponse.json({
          sessions: [{ id: EXTERNAL_SESSION_ID }, ...Array.from({ length: limit - 1 }, (_, i) => ({ id: `old-${i}` }))],
        })
      }),
    )
    const view = renderShell('/m/gridfinity-bin')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    const picker = screen.getByRole('navigation', { name: 'Sessions' })
    await view.user.click(within(picker).getByRole('checkbox'))
    expect(await within(picker).findByText(/the 500 most recently updated/)).toBeInTheDocument()
  })

  it("does not carry the model filter to another model's page, or back (#931, #1340)", async () => {
    const links = (
      <>
        <Link to="/m/name-keychain">other model</Link>
        <Link to="/m/gridfinity-bin">first model</Link>
      </>
    )
    const view = renderShell('/m/gridfinity-bin', links)
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    await view.user.click(screen.getByRole('checkbox', { name: 'Only sessions that changed gridfinity-bin' }))
    await view.user.click(screen.getByRole('link', { name: 'other model' }))
    expect(await screen.findByRole('checkbox', { name: 'Only sessions that changed name-keychain' })).not.toBeChecked()
    // Back on the first model's page the filter is off: every page starts unfiltered.
    await view.user.click(screen.getByRole('link', { name: 'first model' }))
    expect(await screen.findByRole('checkbox', { name: 'Only sessions that changed gridfinity-bin' })).not.toBeChecked()
  })

  it('offers no model filter off a model page (#931)', async () => {
    const view = renderShell('/')
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    expect(within(screen.getByRole('navigation', { name: 'Sessions' })).queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it("shows what a session touched, linking to each resource's page (#931)", async () => {
    const { user } = renderShell('/')
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    await user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    await user.click(screen.getByRole('button', { name: /Tune the gridfinity bin/ }))
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')

    const touched = screen.getByRole('button', { name: 'Touched' })
    expect(touched).toHaveAttribute('aria-expanded', 'false')
    await user.click(touched)
    expect(touched).toHaveAttribute('aria-expanded', 'true')
    const panel = screen.getByRole('region', { name: 'What this session touched' })
    const revisions = await within(panel).findByRole('group', { name: 'Revisions' })
    expect(within(revisions).getByRole('link', { name: /3f9c2a1/ })).toHaveAttribute(
      'href',
      '/m/gridfinity-bin?version=3f9c2a1b7d4e3f9c2a1b7d4e3f9c2a1b7d4e3f9c',
    )

    await user.click(touched)
    expect(screen.queryByRole('region', { name: 'What this session touched' })).not.toBeInTheDocument()
  })

  it('reads Touched again when a tool call finishes, without waiting for the turn (#931)', async () => {
    let inject: (frame: unknown) => void = () => {}
    const spying = () => {
      const inner = factory()
      return {
        ...inner,
        connect: (h: Parameters<typeof inner.connect>[0]) => {
          inject = (frame) => act(() => h.onFrame(frame as never))
          inner.connect(h)
        },
      }
    }
    const view = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} assistantTransport={spying} />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>,
      { route: '/' },
    )
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    await view.user.click(screen.getByRole('button', { name: /Tune the gridfinity bin/ }))
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')
    await view.user.click(screen.getByRole('button', { name: 'Touched' }))
    const panel = screen.getByRole('region', { name: 'What this session touched' })
    await within(panel).findByRole('group', { name: 'Presets' })

    setSessionResources(EXTERNAL_SESSION_ID, [
      { type: 'output', id: 'out-mid', action: 'created', model: 'gridfinity-bin', before: null, after: null, tool: 'save_output', at: '2026-10-03T09:01:00.000Z' },
    ])
    const status = screen.getByTestId('agent-status').textContent
    const base = { v: 1, sessionId: EXTERNAL_SESSION_ID }
    inject({ ...base, type: 'tool.call', id: 'tool-ext-2', name: 'mcp__scadbuddy__save_output', input: { slug: 'gridfinity-bin' }, risk: 'write' })
    inject({ ...base, type: 'tool.result', id: 'tool-ext-2', ok: true, summary: 'Saved.' })

    expect(await within(panel).findByRole('link', { name: /out-mid/ })).toHaveAttribute('href', '/edit/out-mid')
    // Read on the tool result alone: the session's status never moved.
    expect(screen.getByTestId('agent-status').textContent).toBe(status)
  })

  it("shows a session's Files, and reads them again when a file is uploaded (#2329)", async () => {
    let inject: (frame: unknown) => void = () => {}
    const spying = () => {
      const inner = factory()
      return {
        ...inner,
        connect: (h: Parameters<typeof inner.connect>[0]) => {
          inject = (frame) => act(() => h.onFrame(frame as never))
          inner.connect(h)
        },
      }
    }
    seedSessionFile(EXTERNAL_SESSION_ID, 'downloads/bin.3mf', new Uint8Array(10), 'model/3mf', { tool: 'workspace_save' })
    const view = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} assistantTransport={spying} />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>,
      { route: '/' },
    )
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await view.user.click(await screen.findByRole('button', { name: 'Sessions (1)' }))
    await view.user.click(screen.getByRole('button', { name: /Tune the gridfinity bin/ }))
    await screen.findByText('Done: the bin is now 3 units (21 mm) tall.')

    const files = screen.getByRole('button', { name: 'Files' })
    expect(files).toHaveAttribute('aria-expanded', 'false')
    await view.user.click(files)
    const panel = screen.getByRole('region', { name: "This session's files" })
    expect(await within(panel).findByText('downloads/bin.3mf')).toBeInTheDocument()
    expect(within(panel).getByText(/by workspace_save/)).toBeInTheDocument()

    seedSessionFile(EXTERNAL_SESSION_ID, 'uploads/new.stl', new Uint8Array(3), 'model/stl', { kind: 'upload' })
    inject({
      v: 1,
      type: 'workspace.file',
      sessionId: EXTERNAL_SESSION_ID,
      path: 'uploads/new.stl',
      change: 'uploaded',
      by: { kind: 'browser', id: 'browser', label: 'You' },
      size: 3,
    })
    expect(await within(panel).findByText('uploads/new.stl')).toBeInTheDocument()
    // The feed notes it too (#2399).
    expect(await screen.findByTestId('agent-file')).toHaveTextContent('You uploaded uploads/new.stl (3 B) to the workspace')
  })

  it('reports a malformed frame instead of rendering it', async () => {
    const bad = () => ({
      connect: ({ onFrame }: { onFrame: (f: unknown) => void }) => {
        queueMicrotask(() => onFrame({ v: 1, type: 'approval.required', sessionId: 's', id: 'a', tool: 't', summary: 'x', risk: 'write' }))
      },
      send: () => 'sent' as const,
      close: () => {},
    })
    const { user } = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} assistantTransport={bad} />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>,
    )
    await user.click(screen.getByRole('button', { name: 'Assistant' }))
    expect(await screen.findByText(/Ignored a malformed message/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
  })
})

describe('tag scans in the composer (#7905)', () => {
  const panel = () => screen.getByRole('complementary', { name: 'Assistant' })
  const toSend = () => screen.queryByRole('list', { name: 'Tag scans to send' })

  async function openComposer() {
    const view = renderShell()
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
    return { view, box }
  }

  /** "Scan", "From an AMS slot", then the H2C's tagged slot; waits for the popover to close. */
  async function scanSlot(user: ReturnType<typeof renderShell>['user']) {
    await user.click(within(panel()).getByRole('button', { name: 'Scan' }))
    const popover = await screen.findByRole('dialog', { name: 'Attach a tag scan' })
    await user.click(await within(popover).findByRole('button', { name: 'From an AMS slot' }))
    await user.click(await within(popover).findByRole('button', { name: /^AMS-A slot 1/ }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Attach a tag scan' })).not.toBeInTheDocument())
  }

  beforeEach(() => {
    setLanLinked(H2C)
  })

  it('a second scan of the same read is not added', async () => {
    // Core answers the same read twice, the second time with its id in upper case and, so that
    // only the read id matches, another tag id.
    const read = await recordSlotRead({ printer_id: H2C, ams_id: 0, tray_id: 0 })
    let answers = 0
    server.use(
      http.post('*/api/v1/filament/tags/reads/slot', () =>
        HttpResponse.json((answers += 1) === 1 ? read : { ...read, id: read.id.toUpperCase(), tag_id: crypto.randomUUID() }, { status: 201 }),
      ),
    )
    const { view } = await openComposer()
    await scanSlot(view.user)
    await scanSlot(view.user)
    expect(answers).toBe(2)
    expect(within(toSend()!).getAllByTestId('tag-scan-chip')).toHaveLength(1)
  })

  it('the same AMS slot scanned twice gives one chip and a note, and the composer keeps the focus (T8-1)', async () => {
    const { view, box } = await openComposer()
    await scanSlot(view.user)
    expect(document.activeElement).toBe(box)
    expect(screen.queryByText('This tag is already attached.')).not.toBeInTheDocument()
    // Each scan records a new read of the slot's tag: the second is dropped by its tag.
    await scanSlot(view.user)
    expect(within(toSend()!).getAllByTestId('tag-scan-chip')).toHaveLength(1)
    expect(screen.getByText('This tag is already attached.')).toBeInTheDocument()
    expect(document.activeElement).toBe(box)
  })

  it('Escape in the open Scan popover closes it and leaves the panel open', async () => {
    const { view } = await openComposer()
    await view.user.click(within(panel()).getByRole('button', { name: 'Scan' }))
    await screen.findByRole('dialog', { name: 'Attach a tag scan' })
    await view.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Attach a tag scan' })).not.toBeInTheDocument())
    expect(panel()).toBeInTheDocument()
  })

  it(`at ${TAG_SCANS_MAX} scans the "Scan" button is off, with its tip`, async () => {
    // Each answer is a read of another tag, so none is dropped as already attached.
    const read = await recordSlotRead({ printer_id: H2C, ams_id: 0, tray_id: 0 })
    server.use(http.post('*/api/v1/filament/tags/reads/slot', () => HttpResponse.json({ ...read, id: crypto.randomUUID(), tag_id: crypto.randomUUID() }, { status: 201 })))
    const { view } = await openComposer()
    for (let at = 0; at < TAG_SCANS_MAX; at += 1) await scanSlot(view.user)
    expect(within(toSend()!).getAllByTestId('tag-scan-chip')).toHaveLength(TAG_SCANS_MAX)
    const scan = within(panel()).getByRole('button', { name: 'Scan' })
    expect(scan).toBeDisabled()
    // The disabled button's wrapper takes the focus and shows why.
    act(() => scan.parentElement!.focus())
    expect(await screen.findByRole('tooltip')).toHaveTextContent(`up to ${TAG_SCANS_MAX}`)
  })

  it('Send with text sends the tag scans in the frame and clears the chips', async () => {
    const { view, box } = await openComposer()
    await scanSlot(view.user)
    expect(within(toSend()!).getAllByTestId('tag-scan-chip')).toHaveLength(1)
    await view.user.type(box, 'Which spool is this?{Enter}')
    const [sent] = sentOf('user.message')
    expect(sent?.text).toBe('Which spool is this?')
    expect(sent?.tagScans).toEqual([{ kind: 'tag_read', id: expect.stringMatching(/^[0-9a-f-]{36}$/) }])
    expect(toSend()).not.toBeInTheDocument()
    // The sent message shows its scan, from the turn the agent sent back.
    expect(await screen.findByRole('list', { name: 'Tag scans sent' })).toBeInTheDocument()
  })

  it('keeps the scans and the text when the message did not go (#9658)', async () => {
    // The transport refuses the message, as it does with too much held for the reconnect.
    const refusing = () => {
      const inner = factory()
      return { ...inner, send: (m: ClientMessage) => (m.type === 'user.message' ? ('refused' as const) : inner.send(m)) }
    }
    const view = renderPage(
      <Routes>
        <Route element={<AppShell embedded={false} assistantTransport={refusing} />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>,
      { route: '/m/name-keychain' },
    )
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const box = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await scanSlot(view.user)
    await view.user.type(box, 'Which spool is this?{Enter}')
    expect(await screen.findByText(/too much is waiting to be sent/)).toBeInTheDocument()
    expect(within(toSend()!).getAllByTestId('tag-scan-chip')).toHaveLength(1)
    expect(box).toHaveValue('Which spool is this?')
  })

  it('with scans and no text, asks for words and keeps Send off', async () => {
    const { view, box } = await openComposer()
    await scanSlot(view.user)
    expect(screen.getByText('Add a message to send with the scans.')).toBeInTheDocument()
    expect(within(panel()).getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(sentOf('user.message')).toHaveLength(0)
  })
})

/** A page with a dialog, as the customizer's Print is. */
function DialogPage({ startOpen = false }: { startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Print…
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Print</DialogTitle>
          <input aria-label="Copies" />
          <DialogFooter>
            <button type="button">Print it</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

describe('the assistant beside a dialog (#798)', () => {
  async function openBoth() {
    const view = renderShell('/m/name-keychain', <DialogPage />)
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const composer = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await view.user.click(screen.getByRole('button', { name: 'Print…' }))
    const dialog = screen.getByRole('dialog', { name: 'Print' })
    return { ...view, composer, dialog }
  }

  it('lets the chat be typed in while the dialog stays open', async () => {
    const { user, composer, dialog } = await openBoth()
    expect(within(dialog).getByRole('textbox', { name: 'Copies' })).toHaveFocus()

    await user.click(composer)
    await user.keyboard('Which spool is the grey one?')
    expect(composer).toHaveValue('Which spool is the grey one?')
    expect(dialog).toBeInTheDocument()
  })

  it('is not hidden from screen readers by the dialog while it is beside it', async () => {
    const { user, dialog } = await openBoth()
    expect(dialog).not.toHaveAttribute('aria-modal', 'true')

    // Without the chat beside it, the dialog is modal again.
    await user.click(screen.getByRole('button', { name: 'Close assistant' }))
    await waitFor(() => expect(dialog).toHaveAttribute('aria-modal', 'true'))
  })

  it('does not close the dialog for an Escape pressed in the chat', async () => {
    const { user, composer } = await openBoth()
    await user.click(composer)
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()
  })

  it('moves between the dialog and the chat with Ctrl+`', async () => {
    const { composer, dialog } = await openBoth()
    const copies = within(dialog).getByRole('textbox', { name: 'Copies' })
    expect(copies).toHaveFocus()

    pressShortcut()
    await waitFor(() => expect(composer).toHaveFocus())
    expect(screen.getByRole('complementary', { name: 'Assistant' })).toBeVisible()
    pressShortcut()
    await waitFor(() => expect(copies).toHaveFocus())
    expect(screen.getByRole('complementary', { name: 'Assistant' })).toBeVisible()
  })

  it('leaves focus in the chat when a dialog opens while the user is typing there', async () => {
    const view = renderShell('/m/name-keychain', <DialogPage />)
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const composer = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await waitFor(() => expect(composer).toHaveFocus())
    // As the agent's open_print_dialog does: the dialog opens without the user's click.
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }))
    expect(screen.getByRole('dialog', { name: 'Print' })).toBeInTheDocument()
    expect(composer).toHaveFocus()
  })
})

describe('a dialog with no room beside the assistant (#798)', () => {
  /** Lays the panel out as on a phone: no 360px left of it for the dialog. */
  function narrow() {
    const panel = screen.getByRole('complementary', { name: 'Assistant' })
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
      left: 120, right: 520, width: 400, top: 0, bottom: 800, height: 800, x: 120, y: 0, toJSON: () => ({}),
    })
  }
  afterEach(() => vi.restoreAllMocks())

  it('covers the chat: modal, and takes focus from the composer when it opens', async () => {
    const view = renderShell('/m/name-keychain', <DialogPage />)
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const composer = await screen.findByRole('textbox', { name: 'Message the assistant' })
    await waitFor(() => expect(composer).toHaveFocus())
    narrow()
    // Opened as the agent's open_print_dialog does, with focus still in the chat.
    fireEvent.click(screen.getByRole('button', { name: 'Print…' }))

    const dialog = screen.getByRole('dialog', { name: 'Print' })
    await waitFor(() => expect(dialog).toHaveAttribute('aria-modal', 'true'))
    expect(within(dialog).getByRole('textbox', { name: 'Copies' })).toHaveFocus()
  })

  it('does not send Ctrl+` focus into the covered chat', async () => {
    const view = renderShell('/m/name-keychain', <DialogPage />)
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    await screen.findByRole('textbox', { name: 'Message the assistant' })
    narrow()
    await view.user.click(screen.getByRole('button', { name: 'Print…' }))
    const dialog = screen.getByRole('dialog', { name: 'Print' })
    await waitFor(() => expect(dialog).toHaveAttribute('aria-modal', 'true'))

    pressShortcut()
    await act(async () => {})
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('opens under a dialog that will cover it without taking the focus, at phone width (#2013)', async () => {
    // A phone: the panel lies over the page (AppShell's PANEL_OVERLAYS_QUERY).
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    try {
      const view = renderShell('/m/name-keychain', <DialogPage />)
      const toggle = screen.getByRole('button', { name: 'Assistant' })
      // Not raised above the dialog's overlay: there it would only paint over the dialog.
      expect(toggle.className).not.toContain('z-[60]')
      // The panel, laid out once and closed, so the dialog measures it when it opens.
      await view.user.click(toggle)
      await screen.findByRole('textbox', { name: 'Message the assistant' })
      narrow()
      await view.user.click(screen.getByRole('button', { name: 'Close assistant' }))
      await view.user.click(screen.getByRole('button', { name: 'Print…' }))
      const dialog = screen.getByRole('dialog', { name: 'Print' })
      const copies = within(dialog).getByRole('textbox', { name: 'Copies' })
      expect(copies).toHaveFocus()

      // The shortcut: the panel opens under the dialog, and the focus stays in it.
      pressShortcut()
      await act(async () => {})
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await waitFor(() => expect(dialog).toHaveAttribute('aria-modal', 'true'))
      expect(copies).toHaveFocus()

      // A click that reaches the toggle (jsdom does not hit-test the overlay) does not
      // send the focus into the covered composer either.
      await view.user.click(toggle)
      await view.user.click(toggle)
      await act(async () => {})
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('textbox', { name: 'Message the assistant', hidden: true })).not.toHaveFocus()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('owns Escape, even from the covered chat', async () => {
    const view = renderShell('/m/name-keychain', <DialogPage />)
    await view.user.click(screen.getByRole('button', { name: 'Assistant' }))
    const composer = await screen.findByRole('textbox', { name: 'Message the assistant' })
    narrow()
    await view.user.click(screen.getByRole('button', { name: 'Print…' }))
    composer.focus()

    await view.user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Print' })).not.toBeInTheDocument()
  })
})
