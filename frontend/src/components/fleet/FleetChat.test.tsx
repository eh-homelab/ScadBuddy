import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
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
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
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

it('links a sender the registry knows to its session row', async () => {
  const { user } = renderPage(<FleetPage />)
  const shown = await messages('agent-fleet')
  const known = within(shown).getAllByRole('link', { name: 'c8b24e1d' })[0]!
  expect(known).toHaveAttribute('href', '#fleet-session-c8b24e1d-2d5f-4b20-a63e-32f21dc29980')
  // A handle the registry does not know is shown, not linked.
  expect(within(shown).queryByRole('link', { name: 'f00dcafe' })).not.toBeInTheDocument()
  await user.click(known)
  await waitFor(() => expect(document.activeElement?.id).toBe('fleet-session-c8b24e1d-2d5f-4b20-a63e-32f21dc29980'))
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
