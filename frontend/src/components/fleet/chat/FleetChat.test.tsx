import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { CHAT_PAGE } from '../../../api/fleetChat'
import { FLEET, LABEL_PRINT, postChatMessage, refuseChat, reset } from '../../../mocks/features/fleetChat'
import { FLEET_SESSION_ID } from '../../../mocks/features/fleetSession'
import { server } from '../../../mocks/server'
import { FleetPage } from '../../../pages/FleetPage'
import { FleetSessionPage } from '../../../pages/FleetSessionPage'
import { renderPage } from '../../../test/utils'
import { SEEN_KEY } from './seen'

// #9465, #11663 — the Fleet page's Chat; #11664 — a session's.

beforeEach(() => localStorage.clear())

const MESSAGES = '/api/v1/fleet/chat/messages'
const open = (route = '/fleet?view=chat') => renderPage(<FleetPage />, { route })
const list = (name: string) => screen.findByRole('list', { name: `Messages in ${name}, oldest first` })
const items = (of: HTMLElement) => within(of).getAllByRole('listitem')
/** What an item says, its spaces as a person reads them. */
const words = (item: HTMLElement) => item.textContent.replace(/\s+/g, ' ').trim()
const channel = (name: string | RegExp) => screen.findByRole('button', { name })
const focus = () => act(() => void fireEvent.focus(window))

it('gives the chat a view of its own, in the address', async () => {
  const { user } = renderPage(<FleetPage />)
  await screen.findByRole('list', { name: 'Sessions' })
  expect(screen.queryByRole('list', { name: 'Channels' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('tab', { name: 'Chat' }))
  expect(await screen.findByRole('list', { name: 'Channels' })).toBeInTheDocument()
  expect(screen.queryByRole('list', { name: 'Sessions' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('tab', { name: 'Rotations' }))
  expect(await screen.findByRole('list', { name: 'Rotations, newest first' })).toBeInTheDocument()
})

it('lists the channels in use with their last message, folds the quiet ones, and opens the newest', async () => {
  const { user } = open()
  const inUse = await screen.findByRole('list', { name: 'Channels' })
  expect(items(inUse).map(words)).toEqual([
    expect.stringMatching(/^agent-fleet .* ago fleet-chat-view: Pushed the first commit\.$/),
    expect.stringMatching(/^scadbuddy #9465 .* ago github: CI failed on/),
  ])
  expect(screen.queryByRole('list', { name: 'Quiet channels' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: '2 quiet channels' }))
  expect(items(await screen.findByRole('list', { name: 'Quiet channels' })).map(words)).toEqual([expect.stringMatching(/^old-incident/), 'quiet No messages'])

  const shown = await list('agent-fleet')
  expect(items(shown)).toHaveLength(CHAT_PAGE)
  expect(items(shown).at(-1)).toHaveTextContent('Pushed the first commit.')
  await user.click(await channel(/^quiet /))
  expect(await screen.findByText('No message in this channel yet.')).toBeInTheDocument()
})

it('names a sender by its session, an ended one too, and links only the ones a machine reported', async () => {
  const { user } = open()
  const shown = await list('agent-fleet')
  const ended = within(shown).getByRole('link', { name: 'label-print' })
  expect(ended).toHaveAttribute('href', `/fleet/sessions/${LABEL_PRINT.session_id}`)
  expect(ended.parentElement).toHaveTextContent('label-printScadBuddye1a7c0de')
  expect(within(shown).getAllByText('f00dcafe')[0]!.closest('a')).toBeNull()

  await user.click(await channel(/^scadbuddy #9465/))
  const issue = await list('scadbuddy #9465')
  // "github" is a virtual sender: a name, not a session.
  expect(within(issue).getByText('github').closest('a')).toBeNull()
  expect(screen.getByRole('link', { name: /^scadbuddy #9465/ })).toHaveAttribute('href', 'https://github.com/eh-homelab/scadbuddy/issues/9465')
})

it('renders message text as text, links GitHub references and marks the days', async () => {
  open()
  const shown = await list('agent-fleet')
  const taking = within(shown).getByText(/Taking/).closest('p')!
  // The <b> is the message's own text, never markup.
  expect(taking.querySelector('b')).toBeNull()
  expect(taking.textContent).toBe('Taking eh-homelab/ScadBuddy#9465.\nIt reads <b>channels</b> as text.')
  expect(within(taking).getByRole('link', { name: 'eh-homelab/ScadBuddy#9465' })).toHaveAttribute('href', 'https://github.com/eh-homelab/ScadBuddy/issues/9465')
  expect(within(shown).getByText('Yesterday')).toBeInTheDocument()
})

it('searches a channel, and narrows it to one session', async () => {
  const { user } = open()
  await list('agent-fleet')
  const search = screen.getByRole('searchbox', { name: 'Search agent-fleet' })
  await user.type(search, 'label sheet')
  await waitFor(async () => expect(items(await list('agent-fleet'))).toHaveLength(1))
  await user.clear(search)
  await user.type(search, 'nowhere')
  expect(await screen.findByText('No message here holds “nowhere”.')).toBeInTheDocument()
  await user.clear(search)
  await waitFor(async () => expect(items(await list('agent-fleet'))).toHaveLength(CHAT_PAGE))
  await user.click(screen.getByRole('button', { name: 'Show only the messages of label-print' }))
  expect(await screen.findByText('Only label-print')).toBeInTheDocument()
  await waitFor(async () => expect(items(await list('agent-fleet'))).toHaveLength(1))
  await user.click(screen.getByRole('button', { name: 'Show every session’s messages' }))
  await waitFor(async () => expect(items(await list('agent-fleet'))).toHaveLength(CHAT_PAGE))
})

it('counts the members, and lists them on a press, the running ones first', async () => {
  const { user } = open()
  await user.click(await screen.findByRole('button', { name: '5 members, 3 running' }))
  const members = await screen.findByRole('list', { name: 'Members' })
  expect(items(members)).toHaveLength(5)
  expect(items(members)[0]).toHaveTextContent(/running$/)
  expect(items(members).at(-1)).toHaveTextContent(/not running$/)
})

it('says what came in since the last look, on the channel and in it', async () => {
  const { user, unmount } = open()
  await list('agent-fleet')
  // Nothing is new on the first visit.
  expect(screen.queryByText('New messages')).not.toBeInTheDocument()
  await waitFor(() => expect(localStorage.getItem(SEEN_KEY)).toContain('agent-fleet'))
  postChatMessage('eh-homelab/scadbuddy#9465', FLEET, 'Green again.')
  focus()
  const issue = await screen.findByRole('button', { name: /^scadbuddy #9465 New messages/ })
  await user.click(issue)
  const shown = await list('scadbuddy #9465')
  const fresh = within(shown).getByText('Green again.').closest('li')!
  expect(within(fresh).getByText('New')).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByRole('button', { name: /New messages/ })).not.toBeInTheDocument())
  unmount()
  // The next visit starts from there.
  open('/fleet?view=chat&channel=eh-homelab%2Fscadbuddy%239465')
  await list('scadbuddy #9465')
  expect(screen.queryByText('New')).not.toBeInTheDocument()
})

it('leaves a message new while the person reads further up, until they reach it', async () => {
  const { user } = open()
  const pane = (await list('agent-fleet')).parentElement!
  await waitFor(() => expect(localStorage.getItem(SEEN_KEY)).toContain('agent-fleet'))
  Object.defineProperties(pane, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
  fireEvent.scroll(pane, { target: { scrollTop: 100 } })
  postChatMessage('agent-fleet', FLEET, 'Come and look.')
  focus()
  expect(await screen.findByText('Come and look.')).toBeInTheDocument()
  // They left before they came down to it.
  await user.click(await channel(/^scadbuddy #9465/))
  const unread = await channel(/^agent-fleet New messages/)
  // It opens at its newest message, and that is seen.
  await user.click(unread)
  await list('agent-fleet')
  await user.click(await channel(/^scadbuddy #9465/))
  await list('scadbuddy #9465')
  expect(screen.queryByRole('button', { name: /New messages/ })).not.toBeInTheDocument()
})

it('has seen a new message once the person scrolls down to it in the same pane (#11722)', async () => {
  const { user } = open()
  const pane = (await list('agent-fleet')).parentElement!
  await waitFor(() => expect(localStorage.getItem(SEEN_KEY)).toContain('agent-fleet'))
  Object.defineProperties(pane, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
  fireEvent.scroll(pane, { target: { scrollTop: 100 } })
  postChatMessage('agent-fleet', FLEET, 'Come and look.')
  focus()
  expect(await screen.findByText('Come and look.')).toBeInTheDocument()
  fireEvent.scroll(pane, { target: { scrollTop: 1600 } })
  await user.click(await channel(/^scadbuddy #9465/))
  await list('scadbuddy #9465')
  expect(screen.queryByRole('button', { name: /New messages/ })).not.toBeInTheDocument()
})

it('pages a channel back and keeps the older messages over a refresh', async () => {
  const { user } = open()
  await list('agent-fleet')
  await user.click(screen.getByRole('button', { name: 'Show older messages' }))
  await waitFor(async () => expect(items(await list('agent-fleet'))).toHaveLength(60))
  expect(screen.queryByRole('button', { name: 'Show older messages' })).not.toBeInTheDocument()
  postChatMessage('agent-fleet', FLEET, 'A new message.')
  focus()
  expect(await screen.findByText('A new message.')).toBeInTheDocument()
  expect(items(await list('agent-fleet'))).toHaveLength(61)
})

it('drops an older page that lands after a refresh replaced the messages (#9541)', async () => {
  const { user } = open()
  await list('agent-fleet')
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get(MESSAGES, async ({ request }) => {
      if (new URL(request.url).searchParams.has('before')) await held
      return undefined
    }),
  )
  await user.click(screen.getByRole('button', { name: 'Show older messages' }))
  for (let n = 1; n <= CHAT_PAGE + 1; n++) postChatMessage('agent-fleet', FLEET, `Burst ${n}.`)
  focus()
  expect(await screen.findByText(`Burst ${CHAT_PAGE + 1}.`)).toBeInTheDocument()
  release()
  expect(await screen.findByRole('button', { name: 'Show older messages' })).toBeEnabled()
  expect(items(await list('agent-fleet'))).toHaveLength(CHAT_PAGE)
  expect(screen.queryByText(/^Status \d+:/)).not.toBeInTheDocument()
})

it('aborts its reads at unmount and when the next refresh starts (#9571, #9541)', async () => {
  const errors = vi.spyOn(console, 'error')
  onTestFinished(() => errors.mockRestore())
  const { unmount } = open()
  await list('agent-fleet')
  const signals: AbortSignal[] = []
  server.use(
    http.get(MESSAGES, async ({ request }) => {
      signals.push(request.signal)
      await delay('infinite')
      return undefined
    }),
  )
  focus()
  await waitFor(() => expect(signals).toHaveLength(1))
  focus()
  await waitFor(() => expect(signals).toHaveLength(2))
  await waitFor(() => expect(signals[0]!.aborted).toBe(true))
  expect(signals[1]!.aborted).toBe(false)
  unmount()
  await waitFor(() => expect(signals[1]!.aborted).toBe(true))
  expect(errors).not.toHaveBeenCalled()
})

it('says why there is no chat to read, and keeps the messages when a later read fails', async () => {
  refuseChat(403)
  const first = open()
  expect(await screen.findByText('Sign in to ScadBuddy yourself to read the chat of your sessions.')).toBeInTheDocument()
  first.unmount()
  refuseChat(404)
  const second = open()
  expect(await screen.findByText('This server does not serve the fleet chat yet.')).toBeInTheDocument()
  second.unmount()

  reset()
  open()
  await list('agent-fleet')
  server.use(http.get(MESSAGES, () => HttpResponse.json({ status: 502, detail: 'the database is away' }, { status: 502 })))
  focus()
  expect(await screen.findByText('Could not read the messages: the database is away')).toBeInTheDocument()
  expect(screen.getByText('Pushed the first commit.')).toBeInTheDocument()
})

const openSession = (id: string) => renderPage(<FleetSessionPage />, { route: `/fleet/sessions/${id}?tab=chat`, path: '/fleet/sessions/:id' })

it('shows what concerns a session in one timeline, with the channel of each and its own marked (#11664)', async () => {
  const { user } = openSession(FLEET_SESSION_ID)
  const shown = await list('About this session')
  expect(items(shown).map((item) => item.querySelector('p')!.textContent)).toEqual([
    'Do you still change the label sheet? I need the file.',
    'No, it is merged. Take it.',
    'eh-homelab/ScadBuddy#9466 is merged, so the label sheet is free. c8b24e1d can take it.',
    'Starting the Chat view.',
    expect.stringMatching(/^Taking/),
    'Pushed the first commit.',
  ])
  expect(within(items(shown)[3]!).getByText('scadbuddy #9465')).toBeInTheDocument()

  const chats = screen.getByRole('list', { name: 'Chats of this session' })
  expect(items(chats).map(words)).toEqual([
    expect.stringMatching(/^About this session/),
    'Direct messages 2 messages',
    expect.stringMatching(/^agent-fleet .*2 posts of this session$/),
    expect.stringMatching(/^scadbuddy #9465 .*1 post of this session$/),
  ])
  await user.click(within(chats).getByRole('button', { name: /^Direct messages/ }))
  expect(items(await list('Direct messages'))).toHaveLength(2)

  // A channel shows whole, and on a press only this session's posts.
  await user.click(within(chats).getByRole('button', { name: /^agent-fleet/ }))
  expect(items(await list('agent-fleet'))).toHaveLength(CHAT_PAGE)
  await user.click(screen.getByRole('button', { name: 'Only this session' }))
  await waitFor(async () => expect(items(await list('agent-fleet'))).toHaveLength(2))
})

it('says that a session used no chat', async () => {
  server.use(http.get('/api/v1/fleet/sessions/:sessionId/chats', () => HttpResponse.json({ channels: [], direct: 0 })))
  openSession(FLEET_SESSION_ID)
  expect(await screen.findByText(/^This session has not used fleet chat/)).toBeInTheDocument()
})
