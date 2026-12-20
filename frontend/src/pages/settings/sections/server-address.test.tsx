import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { mockSettings } from '../../../mocks/handlers'
import { AGENT_FIELD_HOME } from '../agentFields'
import { SECTION_REGISTRY } from '../registry'
import { enter, region, renderSettingsSection } from '../testing'
import { Component as ServerAddress } from './server-address'

describe('Server address', () => {
  it('is the first System page, and the agent finds public_url there', () => {
    expect(SECTION_REGISTRY.find((section) => section.id === 'server-address')).toMatchObject({
      group: 'system',
      page: 'server-address',
    })
    expect(AGENT_FIELD_HOME.public_url).toEqual({ section: 'server-address', domId: 'public-url' })
  })

  it("saves ScadBuddy's own URL with Save Server address", async () => {
    const { user } = renderSettingsSection(<ServerAddress />, { route: '/settings/system/server-address' })
    const field = await screen.findByLabelText(/ScadBuddy.s own URL/)
    await waitFor(() => expect(field).not.toHaveValue(''))
    await user.clear(field)
    await enter(user, field, 'https://scadbuddy.example.lan')
    await user.click(within(region('Server address')).getByRole('button', { name: 'Save Server address' }))
    await waitFor(() => expect(mockSettings().public_url).toBe('https://scadbuddy.example.lan'))
  })

  it('saves and clears the address for phones away from home (#8709)', async () => {
    const { user } = renderSettingsSection(<ServerAddress />, { route: '/settings/system/server-address' })
    const field = await screen.findByLabelText(/Address for phones away from home/)
    expect(field).toHaveValue('')
    await enter(user, field, 'https://scadbuddy.example.com')
    const save = within(region('Server address')).getByRole('button', { name: 'Save Server address' })
    await user.click(save)
    await waitFor(() => expect(mockSettings().device_away_url).toBe('https://scadbuddy.example.com'))
    await user.clear(field)
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)
    await waitFor(() => expect(mockSettings().device_away_url).toBeNull())
  })
})
