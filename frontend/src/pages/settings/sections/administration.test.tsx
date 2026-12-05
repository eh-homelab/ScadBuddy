import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../../api/client'
import { mockSettings, setMockSettings } from '../../../mocks/handlers'
import { mockSignedIn } from '../../../mocks/features/auth'
import { enter, region as regionNamed, renderSettingsSection } from '../testing'
import { Component as Administration } from './administration'

const region = () => regionNamed('Administration')
const save = () => within(region()).getByRole('button', { name: 'Save Administration' })

// The next edit starts once the save has landed and its fields are re-seeded.
async function landed(put: { mock: { results: { value: unknown }[] } }, call: number) {
  await put.mock.results[call]?.value
  await waitFor(() => expect(within(region()).getByText(/Saved at/)).toBeInTheDocument())
}

async function loaded() {
  await waitFor(() => expect(screen.getByLabelText('Notify me about activity from')).toBeInTheDocument())
}

describe('Administration activity settings', () => {
  afterEach(() => vi.restoreAllMocks())

  it('shows the defaults as placeholders and sends nothing when another field is saved', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const follow = screen.getByLabelText('Notify me about activity from')
    expect(follow).toHaveValue('')
    expect(follow).toHaveAttribute('placeholder', 'browser')
    expect(screen.getByLabelText('Keep activity for (seconds)')).toHaveAttribute('placeholder', '2592000')
    expect(screen.getByLabelText('Repair activity rows from the last (seconds)')).toHaveAttribute(
      'placeholder',
      '86400',
    )
    await user.type(screen.getByLabelText('Temporal UI URL'), 'https://t.example')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalled())
    expect(put.mock.calls[0]?.[0]).not.toHaveProperty('activity_follow')
  })

  it('round-trips a list, follows nobody with "none", and returns to the default when emptied', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const follow = screen.getByLabelText('Notify me about activity from')

    // Pasted: each keystroke re-renders all of Settings (#1485).
    await user.click(follow)
    await user.paste('browser, token:t1')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ activity_follow: ['browser', 'token:t1'] })
    await waitFor(async () => expect((await api.getSettings()).activity_follow).toEqual(['browser', 'token:t1']))
    expect(follow).toHaveValue('browser, token:t1')
    await landed(put, 0)

    await user.clear(follow)
    await user.paste('none')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ activity_follow: [] })
    await waitFor(async () => expect((await api.getSettings()).activity_follow).toEqual([]))
    expect(follow).toHaveValue('none')
    await landed(put, 1)

    await user.clear(follow)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(3))
    expect(put.mock.calls[2]?.[0]).toMatchObject({ activity_follow: null })
  })

  it('checks the retention bounds before sending, and empty is the default', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const ttl = screen.getByLabelText('Keep activity for (seconds)')
    const repair = screen.getByLabelText('Repair activity rows from the last (seconds)')
    // Folded until opened, as a user finds them; a refused value opens the fold itself.
    await user.click(screen.getByRole('button', { name: 'Advanced: activity retention' }))

    await user.type(ttl, '3600')
    await user.type(repair, '5')
    await user.click(save())
    expect(await screen.findByText('Enter 86400 to 315360000 seconds.')).toBeInTheDocument()
    expect(screen.getByText('Enter 600 to 604800 seconds.')).toBeInTheDocument()
    expect(put).not.toHaveBeenCalled()

    await user.clear(ttl)
    await user.type(ttl, '172800')
    await user.clear(repair)
    await user.type(repair, '3600')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({
      activity_ttl_seconds: 172800,
      activity_repair_window_seconds: 3600,
    })
    await waitFor(async () => expect((await api.getSettings()).activity_ttl_seconds).toBe(172800))
    await landed(put, 0)

    await user.clear(ttl)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ activity_ttl_seconds: null })
  })

  it('keeps ended service credentials as long as asked: 0 is every one, empty the default (#8539)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const days = screen.getByLabelText('Keep ended service credentials for (days)')
    await user.click(screen.getByRole('button', { name: 'Advanced: service credential retention' }))
    expect(days).toHaveAttribute('placeholder', 'Default')

    await enter(user, days, '-1')
    await user.click(save())
    expect(await screen.findByText(/Enter 1 to 3650 days, 0 to keep every one/)).toBeInTheDocument()
    expect(put).not.toHaveBeenCalled()

    await user.clear(days)
    await enter(user, days, '0')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ service_credential_retention_days: 0 })
    await waitFor(async () => expect((await api.getSettings()).service_credential_retention_days).toBe(0))
    await landed(put, 0)

    await user.clear(days)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ service_credential_retention_days: null })
  })

  it('turns fleetd\'s session-file uploads on and off; off by default (#8612)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const upload = within(region()).getByRole('switch', { name: /Upload/ })
    expect(upload).not.toBeChecked()

    await user.click(upload)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ fleet_session_files_upload: true })
    await waitFor(async () => expect((await api.getSettings()).fleet_session_files_upload).toBe(true))
    await landed(put, 0)

    await user.click(within(region()).getByRole('switch', { name: /Upload/ }))
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ fleet_session_files_upload: false })
  })

  it('keeps fleet uploads as long and as large as asked: 0 is no limit, empty the default (#9617)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    await user.click(screen.getByRole('button', { name: 'Advanced: fleet upload retention' }))
    const days = screen.getByLabelText('Keep fleet session uploads for (days)')
    const bytes = screen.getByLabelText('Most bytes for fleet session uploads')
    expect(days).toHaveAttribute('placeholder', '30')
    expect(bytes).toHaveAttribute('placeholder', String(20 * 2 ** 30))

    await enter(user, days, '-1')
    await user.click(save())
    expect(await screen.findByText(/Enter 1 to 3650 days, 0 to keep them at any age/)).toBeInTheDocument()
    expect(put).not.toHaveBeenCalled()

    await user.clear(days)
    await enter(user, days, '7')
    await enter(user, bytes, '0')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ fleet_uploads_max_age_days: 7, fleet_uploads_max_total_bytes: 0 })
    await waitFor(async () => expect((await api.getSettings()).fleet_uploads_max_age_days).toBe(7))
    await landed(put, 0)

    await user.clear(days)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ fleet_uploads_max_age_days: null })
  })

  it('turns fleetd\'s login capture on and off; off by default (#9063)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const capture = within(region()).getByRole('switch', { name: /Capture/ })
    expect(capture).not.toBeChecked()

    await user.click(capture)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ fleet_capture_logins: true })
    await waitFor(async () => expect((await api.getSettings()).fleet_capture_logins).toBe(true))
    await landed(put, 0)

    await user.click(within(region()).getByRole('switch', { name: /Capture/ }))
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ fleet_capture_logins: false })
  })

  it('lets anyone forget any fleet machine only when switched on; off by default (#8450)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const forget = within(region()).getByRole('switch', { name: /forget any fleet machine/ })
    expect(forget).not.toBeChecked()

    await user.click(forget)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ fleet_forget_any_machine: true })
    await waitFor(async () => expect((await api.getSettings()).fleet_forget_any_machine).toBe(true))
    await landed(put, 0)

    await user.click(within(region()).getByRole('switch', { name: /forget any fleet machine/ }))
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ fleet_forget_any_machine: false })
  })

  it('lets anyone rescan any fleet machine only when switched on; off by default (#9297)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const rescan = within(region()).getByRole('switch', { name: /rescan any fleet machine/ })
    expect(rescan).not.toBeChecked()

    await user.click(rescan)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ fleet_rescan_any_machine: true })
    await waitFor(async () => expect((await api.getSettings()).fleet_rescan_any_machine).toBe(true))
  })

  it('saves the front door settings, one person a line; off and empty by default (#9444)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const on = within(region()).getByRole('switch', { name: /front door signed in/ })
    expect(on).not.toBeChecked()
    const people = screen.getByLabelText('Who the front door signs in')
    expect(people).toHaveValue('')

    await user.click(on)
    await user.type(screen.getByLabelText('Front door issuer'), 'scadbuddy.sso.example.com')
    await user.type(people, 'me@example.com=user:break-glass#break-glass{enter}  {enter}you@example.com')
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({
      front_door_identity: true,
      front_door_issuer: 'scadbuddy.sso.example.com',
      front_door_people: ['me@example.com=user:break-glass#break-glass', 'you@example.com'],
    })
    await waitFor(async () => expect((await api.getSettings()).front_door_identity).toBe(true))
  })

  it('lets a write token or the assistant\'s browser pass the person routes only when switched on (#9412)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const token = within(region()).getByRole('switch', { name: /write access token/ })
    const browser = within(region()).getByRole('switch', { name: /assistant's browser/ })
    expect(token).not.toBeChecked()
    expect(browser).not.toBeChecked()

    await user.click(token)
    await user.click(browser)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ person_routes_also_allow: ['delegated', 'write_token'] })
    await waitFor(async () =>
      expect((await api.getSettings()).person_routes_also_allow).toEqual(['delegated', 'write_token']),
    )
    await landed(put, 0)

    await user.click(within(region()).getByRole('switch', { name: /assistant's browser/ }))
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ person_routes_also_allow: ['write_token'] })
  })

  it('lets an anonymous caller do all or chosen areas, as the person who saves it, and warns while any is on (#9412)', async () => {
    mockSignedIn('break_glass')
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const all = within(region()).getByRole('switch', { name: 'Allow anonymous for all' })
    const tmux = () => within(region()).getByRole('switch', { name: /^Tmux/ })
    const fleet = () => within(region()).getByRole('switch', { name: /^The fleet/ })
    expect(all).not.toBeChecked()
    expect(tmux()).not.toBeChecked()
    expect(tmux()).toBeEnabled()
    expect(within(region()).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(region()).getByText('user:anonymous')).toBeInTheDocument()

    await user.click(tmux())
    expect(within(region()).getByRole('alert')).toHaveTextContent(/Anyone who reaches ScadBuddy gets these powers/)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    const sent = put.mock.calls[0]?.[0]
    expect(sent).toMatchObject({ allow_anonymous: ['tmux'] })
    // The principal is never the page's to send: the API stores the caller's own.
    expect(sent).not.toHaveProperty('person_routes_anonymous_as')
    await waitFor(() => expect(within(region()).getByText('user:https://idp.example#alice')).toBeInTheDocument())
    await landed(put, 0)

    // All implies every area: each area's switch is on and cannot be changed.
    await user.click(within(region()).getByRole('switch', { name: 'Allow anonymous for all' }))
    expect(fleet()).toBeChecked()
    expect(fleet()).toBeDisabled()
    expect(tmux()).toBeDisabled()
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put.mock.calls[1]?.[0]).toMatchObject({ allow_anonymous: ['all', 'tmux'] })
    await landed(put, 1)

    // Every switch off: nothing, and the principal is cleared.
    await user.click(within(region()).getByRole('switch', { name: 'Allow anonymous for all' }))
    await user.click(tmux())
    expect(within(region()).queryByRole('alert')).not.toBeInTheDocument()
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(3))
    expect(put.mock.calls[2]?.[0]).toMatchObject({ allow_anonymous: [] })
    await waitFor(() => expect(within(region()).getByText('user:anonymous')).toBeInTheDocument())
  })

  it.each([
    ['fleet_remote_control_after_rotation', /Type \/remote-control after a login rotation/],
    ['fleet_tmux_spawn', /start fleet tmux sessions/],
    ['fleet_tmux_send', /type into fleet tmux sessions/],
    ['fleet_tmux_any_person', /use any fleet machine's tmux/],
  ] as const)('saves the tmux switch %s; off by default (#9413)', async (name, label) => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const toggle = within(region()).getByRole('switch', { name: label })
    expect(toggle).not.toBeChecked()

    await user.click(toggle)
    await user.click(save())
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1))
    expect(put.mock.calls[0]?.[0]).toMatchObject({ [name]: true })
    await waitFor(async () => expect((await api.getSettings())[name]).toBe(true))
  })

  it('keeps the retention fields under Advanced', async () => {
    renderSettingsSection(<Administration />)
    await loaded()
    const fold = '[data-slot=collapsible]'
    const details = screen.getByLabelText('Keep activity for (seconds)').closest(fold)
    expect(details).toHaveTextContent('Advanced: activity retention')
    expect(details).not.toBe(screen.getByLabelText('Notify me about activity from').closest(fold))
    expect(details).toContainElement(screen.getByLabelText('Repair activity rows from the last (seconds)'))
  })

  it('opens the fold when a save refuses a field folded inside it (#3671)', async () => {
    const put = vi.spyOn(api, 'putSettings')
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const toggle = screen.getByRole('button', { name: 'Advanced: activity retention' })
    const ttl = screen.getByLabelText('Keep activity for (seconds)')

    await user.click(toggle)
    await user.type(ttl, '3600')
    await user.click(toggle)
    expect(ttl).not.toBeVisible()

    await user.click(save())
    expect(await screen.findByText('Enter 86400 to 315360000 seconds.')).toBeVisible()
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(ttl).toBeVisible()
    expect(put).not.toHaveBeenCalled()
  })
})

describe('Administration (#668)', () => {
  it('shows no Temporal UI link while its URL is empty', async () => {
    renderSettingsSection(<Administration />)
    await loaded()
    const administration = region()
    expect(within(administration).getByLabelText('Temporal UI URL')).toHaveValue('')
    expect(within(administration).queryByRole('link', { name: /Temporal UI/ })).toBeNull()
  })

  it('links to the Temporal UI in a new tab once its URL is saved', async () => {
    const { user } = renderSettingsSection(<Administration />)
    await loaded()
    const administration = region()
    await enter(user, within(administration).getByLabelText('Temporal UI URL'), 'https://temporal.lan')
    await user.click(save())
    const link = await within(administration).findByRole('link', { name: /Temporal UI/ })
    expect(link).toHaveAttribute('href', 'https://temporal.lan')
    // A page that is not ScadBuddy's: a new tab, which also escapes Bambuddy's sandbox.
    expect(link).toHaveAttribute('target', '_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(mockSettings().temporal_ui_url).toBe('https://temporal.lan')
    expect(mockSettings().sources?.['temporal_ui_url']).toBe('stored')
  })

  it('links to a Temporal UI the deployment set', async () => {
    setMockSettings({
      ...mockSettings(),
      temporal_ui_url: 'https://temporal.env',
      sources: { ...mockSettings().sources, temporal_ui_url: 'env' },
    })
    renderSettingsSection(<Administration />)
    await loaded()
    const link = await within(region()).findByRole('link', { name: /Temporal UI/ })
    expect(link).toHaveAttribute('href', 'https://temporal.env')
    expect(screen.getByTestId('source-temporal_ui_url')).toHaveTextContent('From SCADBUDDY_TEMPORAL_UI_URL')
  })
})
