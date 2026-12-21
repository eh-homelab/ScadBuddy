import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { renderPage } from '../../test/utils'
import { AccessTokens } from './AccessTokens'

// #4975 phase 6 — Settings › Access & security › Tokens, against src/mocks/features/accessTokens.ts.

describe('AccessTokens', () => {
  it('shows a new token once, then lists it without it, and revokes it', async () => {
    const user = userEvent.setup()
    renderPage(<AccessTokens />)
    const list = await screen.findByRole('list', { name: 'Access tokens' })
    expect(within(list).getByText('No tokens.')).toBeInTheDocument()
    await user.type(screen.getByLabelText('Name'), 'laptop')
    await user.click(screen.getByRole('button', { name: 'Create token' }))
    expect(await screen.findByLabelText('New token')).toHaveTextContent(/^sbpat_/)
    expect(await within(list).findByText('laptop')).toBeInTheDocument()
    expect(within(list).queryByText(/sbpat_/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByLabelText('New token')).not.toBeInTheDocument()
    // The first list read can show the new token before the create's own read lands, and
    // Revoke stays disabled until it does.
    const revoke = within(list).getByRole('button', { name: 'Revoke' })
    await waitFor(() => expect(revoke).toBeEnabled())
    await user.click(revoke)
    expect(await within(list).findByText('revoked')).toBeInTheDocument()
  })

  it('offers fleetd a fleet token and says what it reaches', async () => {
    const user = userEvent.setup()
    renderPage(<AccessTokens />)
    const list = await screen.findByRole('list', { name: 'Access tokens' })
    await user.type(screen.getByLabelText('Name'), 'devbox')
    await user.click(screen.getByRole('combobox', { name: 'Scope' }))
    await user.click(await screen.findByRole('option', { name: 'Fleet' }))
    expect(
      screen.getByText('fleetd on a machine: registers the machine and its Claude sessions, and uploads their transcripts and files; reads nothing back.'),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create token' }))
    expect(await screen.findByLabelText('New token')).toHaveTextContent(/^sbpat_/)
    expect(await within(list).findByText('fleet')).toBeInTheDocument()
  })
})
