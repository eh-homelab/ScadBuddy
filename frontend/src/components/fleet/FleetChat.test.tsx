import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MESSAGES_PAGE } from '../../api/fleet'
import { postChatMessage, setChatAbsent } from '../../mocks/features/fleet'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { FleetPage } from '../../pages/FleetPage'

// #9465 — the Fleet page's Chat: fleet chat's channels and their messages, read as a person.

const channelList = () => screen.findByRole('list', { name: 'Channels' })
const messages = (name: string) => screen.findByRole('list', { name: `Messages in ${name}, oldest first` })

it('lists the channels, the newest message first, and opens the newest channel', async () => {
  renderPage(<FleetPage />)
  const list = await channelList()
  const buttons = within(list).getAllByRole('button')
  expect(buttons.map((button) => button.textContent)).toEqual([
    expect.stringMatching(/^agent-fleet4 members, .* ago$/),
    expect.stringMatching(/^eh-homelab\/scadbuddy#94651 member, .* ago$/),
    'quiet1 member, no messages',
  ])
  expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')
  const shown = await messages('agent-fleet')
  const items = within(shown).getAllByRole('listitem')
  // The newest page, oldest first.
  expect(items).toHaveLength(50)
  expect(items.at(-1)).toHaveTextContent('Pushed the first commit.')
  expect(screen.getByRole('button', { name: 'Show older messages' })).toBeInTheDocument()
})

it('renders message text as text and links GitHub references', async () => {
  renderPage(<FleetPage />)
  const shown = await messages('agent-fleet')
  const taking = within(shown).getByText(/Taking/).closest('p')!
  // The <b> is the message's own text, never markup.
  expect(taking.querySelector('b')).toBeNull()
  expect(taking.textContent).toBe('Taking eh-homelab/ScadBuddy#9465.\nIt reads <b>channels</b> as text.')
  const link = within(taking).getByRole('link', { name: 'eh-homelab/ScadBuddy#9465' })
  expect(link).toHaveAttribute('href', 'https://github.com/eh-homelab/ScadBuddy/issues/9465')
  expect(link).toHaveAttribute('rel', 'noreferrer')
})

it('pages a channel back and keeps the older messages over a refresh', async () => {
  const { user } = renderPage(<FleetPage />)
  await messages('agent-fleet')
  await user.click(screen.getByRole('button', { name: 'Show older messages' }))
  await waitFor(() => expect(within(screen.getByRole('list', { name: 'Messages in agent-fleet, oldest first' })).getAllByRole('listitem')).toHaveLength(62))
  expect(screen.queryByRole('button', { name: 'Show older messages' })).not.toBeInTheDocument()

  postChatMessage('agent-fleet', 'c8b24e1d', 'A new message.')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  const shown = await messages('agent-fleet')
  await waitFor(() => expect(within(shown).getAllByRole('listitem')).toHaveLength(63))
  expect(within(shown).getAllByRole('listitem').at(-1)).toHaveTextContent('A new message.')
  expect(within(shown).getAllByRole('listitem')[0]).toHaveTextContent('Status 1:')
})

it('reads again when the window gets the focus', async () => {
  renderPage(<FleetPage />)
  await messages('agent-fleet')
  postChatMessage('agent-fleet', '3c9bebac', 'Back from lunch.')
  act(() => {
    fireEvent.focus(window)
  })
  expect(await screen.findByText('Back from lunch.')).toBeInTheDocument()
})

it('opens another channel, links its GitHub page and names a virtual sender', async () => {
  const { user } = renderPage(<FleetPage />)
  await channelList()
  await user.click(screen.getByRole('button', { name: /^eh-homelab\/scadbuddy#9465/ }))
  const shown = await messages('eh-homelab/scadbuddy#9465')
  expect(screen.getByRole('link', { name: /^eh-homelab\/scadbuddy#9465/ })).toHaveAttribute('href', 'https://github.com/eh-homelab/scadbuddy/issues/9465')
  // "github" is a virtual sender: a name, not a session link.
  expect(within(shown).getByText('github').closest('a')).toBeNull()

  await user.click(screen.getByRole('button', { name: /^quiet/ }))
  expect(await screen.findByText('No message in this channel yet.')).toBeInTheDocument()
})

it('links a sender the registry knows to its session page', async () => {
  renderPage(<FleetPage />)
  const shown = await messages('agent-fleet')
  const known = within(shown).getAllByRole('link', { name: 'c8b24e1d' })[0]!
  expect(known).toHaveAttribute('href', '/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980')
  // A handle the registry does not know is shown, not linked.
  expect(within(shown).queryByRole('link', { name: 'f00dcafe' })).not.toBeInTheDocument()
})

it('says when the fleet server serves no chat yet', async () => {
  setChatAbsent()
  renderPage(<FleetPage />)
  expect(await screen.findByText('This fleet server does not serve its chat yet.')).toBeInTheDocument()
  expect(await screen.findByRole('list', { name: 'Sessions' })).toBeInTheDocument()
})

it('shows a failed channel read with its detail', async () => {
  server.use(http.get('/fleet/api/channels', () => HttpResponse.json({ status: 502, detail: 'fleet chat could not be read' }, { status: 502 })))
  renderPage(<FleetPage />)
  expect(await screen.findByText('Could not read the channels: fleet chat could not be read')).toBeInTheDocument()
})

// #9571 — a read that outlived its page set state after the test environment was torn down
// ("window is not defined"). An unmount aborts the Chat's reads, and a late answer changes nothing.

/** The `/fleet/api/messages` reads that start while the test runs. */
function messageReads(): { count: number } {
  const reads = { count: 0 }
  const seen = ({ request }: { request: Request }) => {
    if (new URL(request.url).pathname === '/fleet/api/messages') reads.count++
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  return reads
}

it('aborts a channel read at unmount and reads no messages after it (#9571)', async () => {
  const errors = vi.spyOn(console, 'error')
  onTestFinished(() => errors.mockRestore())
  const signals: AbortSignal[] = []
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get('/fleet/api/channels', async ({ request }) => {
      signals.push(request.signal)
      await held
      return HttpResponse.json({ channels: [{ name: 'agent-fleet', members: [], last_seq: null, last_sent_at: null }] })
    }),
  )
  const reads = messageReads()
  const { unmount } = renderPage(<FleetPage />)
  await screen.findByRole('status', { name: 'Loading the channels' })
  await waitFor(() => expect(signals.length).toBeGreaterThan(0))
  unmount()
  await waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true))
  release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(reads.count).toBe(0)
  expect(errors).not.toHaveBeenCalled()
})

it('aborts a message read at unmount (#9571)', async () => {
  const errors = vi.spyOn(console, 'error')
  onTestFinished(() => errors.mockRestore())
  const signals: AbortSignal[] = []
  server.use(
    http.get('/fleet/api/messages', async ({ request }) => {
      signals.push(request.signal)
      await delay('infinite')
      return undefined
    }),
  )
  const { unmount } = renderPage(<FleetPage />)
  await channelList()
  await waitFor(() => expect(signals.length).toBeGreaterThan(0))
  unmount()
  await waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true))
  expect(errors).not.toHaveBeenCalled()
})

// #9541 — overlapping reads of one channel: an older page, a refresh, and focus reads.

/** Holds every "Show older messages" read until `release`, then lets the mock answer it. */
function holdOlderReads(): { release: () => void } {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get('/fleet/api/messages', async ({ request }) => {
      if (new URL(request.url).searchParams.has('before')) await held
      return undefined
    }),
  )
  return { release }
}

it('drops an older page that lands after a refresh replaced the view (#9541)', async () => {
  const { user } = renderPage(<FleetPage />)
  await messages('agent-fleet')
  const { release } = holdOlderReads()
  await user.click(screen.getByRole('button', { name: 'Show older messages' }))

  // More than one page arrives, so the refresh's newest page replaces the view.
  const burst = Array.from({ length: MESSAGES_PAGE + 1 }, (_, index) => postChatMessage('agent-fleet', 'c8b24e1d', `Burst ${index + 1}.`))
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  const shown = await messages('agent-fleet')
  await waitFor(() => expect(within(shown).getAllByRole('listitem').at(-1)).toHaveTextContent(`Burst ${MESSAGES_PAGE + 1}.`))

  release()
  // The button is named again once the older read has landed.
  const older = await screen.findByRole('button', { name: 'Show older messages' })
  const items = within(screen.getByRole('list', { name: 'Messages in agent-fleet, oldest first' })).getAllByRole('listitem')
  expect(items).toHaveLength(MESSAGES_PAGE)
  expect(items[0]).toHaveTextContent('Burst 2.')
  expect(screen.queryByText(/^Status \d+:/)).not.toBeInTheDocument()

  // The next "Show older messages" reads back from the oldest message the refresh shows.
  const befores: (string | null)[] = []
  server.use(
    http.get('/fleet/api/messages', ({ request }) => {
      befores.push(new URL(request.url).searchParams.get('before'))
      return undefined
    }),
  )
  await user.click(older)
  await waitFor(() => expect(within(screen.getByRole('list', { name: 'Messages in agent-fleet, oldest first' })).getAllByRole('listitem')).toHaveLength(2 * MESSAGES_PAGE))
  expect(befores).toEqual([String(burst[1]!.seq)])
  const paged = within(screen.getByRole('list', { name: 'Messages in agent-fleet, oldest first' })).getAllByRole('listitem')
  expect(paged[MESSAGES_PAGE - 1]).toHaveTextContent('Burst 1.')
  expect(paged[MESSAGES_PAGE]).toHaveTextContent('Burst 2.')
  expect(paged[0]).toHaveTextContent(/Status \d+:/)
})

it('keeps an older read busy when a refresh finishes first (#9541)', async () => {
  const { user } = renderPage(<FleetPage />)
  await messages('agent-fleet')
  const { release } = holdOlderReads()
  const olderButton = screen.getByRole('button', { name: 'Show older messages' })
  await user.click(olderButton)
  expect(olderButton).toBeDisabled()

  postChatMessage('agent-fleet', 'c8b24e1d', 'A new message.')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText('A new message.')).toBeInTheDocument()
  expect(olderButton).toBeDisabled()

  release()
  const shown = await messages('agent-fleet')
  await waitFor(() => expect(within(shown).getAllByRole('listitem')).toHaveLength(63))
  expect(olderButton).not.toBeInTheDocument()
})

it('aborts a refresh read when the next refresh starts (#9541)', async () => {
  renderPage(<FleetPage />)
  await messages('agent-fleet')
  const signals: AbortSignal[] = []
  server.use(
    http.get('/fleet/api/messages', async ({ request }) => {
      signals.push(request.signal)
      await delay('infinite')
      return undefined
    }),
  )
  act(() => {
    fireEvent.focus(window)
  })
  await waitFor(() => expect(signals).toHaveLength(1))
  act(() => {
    fireEvent.focus(window)
  })
  await waitFor(() => expect(signals).toHaveLength(2))
  await waitFor(() => expect(signals[0]!.aborted).toBe(true))
  expect(signals[1]!.aborted).toBe(false)
})

it('drops a channel pick\'s newest page when a refresh reads after it (#9728)', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await channelList()
  await messages('agent-fleet')
  // The pick's read is held, then answers a page the refresh after it has already replaced.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let heldSignal: AbortSignal | undefined
  let answered = false
  server.use(
    http.get('/fleet/api/messages', async ({ request }) => {
      if (new URL(request.url).searchParams.has('before') || heldSignal) return undefined
      heldSignal = request.signal
      await held
      answered = true
      return HttpResponse.json({ messages: [{ seq: 1000, from: 'c8b24e1d', channel: 'agent-fleet', text: 'A stale answer.', sent_at: new Date().toISOString() }], more: false })
    }),
  )
  await user.click(within(list).getByRole('button', { name: /^agent-fleet/ }))
  postChatMessage('agent-fleet', 'c8b24e1d', 'A new message.')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText('A new message.')).toBeInTheDocument()

  // The refresh's newest-page read aborts the pick's; the held answer then has nowhere to land.
  await waitFor(() => expect(heldSignal?.aborted).toBe(true))
  release()
  await waitFor(() => expect(answered).toBe(true))
  await act(async () => {})
  expect(screen.queryByText('A stale answer.')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Show older messages' })).toBeEnabled()
})
