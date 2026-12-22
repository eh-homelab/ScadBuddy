import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { api } from '../../../api/client'
import { describe, expect, it } from 'vitest'
import { mockSettings } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { choose } from '../../../test/select'
import { enter, region, renderSettingsSection } from '../testing'
import { SECTION_REGISTRY } from '../registry'
import { Component as Filament } from './filament'

async function seeded() {
  await screen.findByLabelText('Low stock below, percent')
}

describe('Filament (#6262)', () => {
  it('shows the thresholds and the currency, and links to the Bambuddy sync and imports', async () => {
    renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const filament = region('Filament')
    expect(within(filament).queryByRole('combobox', { name: 'Spools and types' })).toBeNull()
    expect(within(filament).queryByLabelText('Pull from Bambuddy every')).toBeNull()
    expect(within(filament).queryByRole('switch', { name: 'RFID override mode' })).toBeNull()
    expect(within(filament).queryByRole('button', { name: 'Import spools from Bambuddy now' })).toBeNull()
    expect(within(filament).getByRole('link', { name: 'Filament sync' })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/bambuddy/filament-sync#bambuddy-sync'),
    )
    expect(within(filament).getByRole('link', { name: 'Imports' })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/bambuddy/imports#bambuddy-imports'),
    )
    expect(within(filament).getByLabelText('Low stock below, percent')).toHaveValue(20)
    expect(within(filament).getByLabelText('Default cost per kg')).toHaveValue('')
    expect(within(filament).getByLabelText('Drift notice at, grams')).toHaveValue(10)
    expect(within(filament).getByText('USD')).toBeInTheDocument()
    expect(within(filament).getByRole('link', { name: 'Change it in Orders' })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/shop/orders#orders'),
    )
    expect(within(filament).getByRole('link', { name: 'Filament' })).toHaveAttribute('href', expect.stringContaining('/filament'))
  })

  it('saves the burn window, the lead time and the safety margin with Save Filament (#6269)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const filament = region('Filament')
    expect(within(filament).getByLabelText('Burn window, days')).toHaveValue(30)
    expect(within(filament).getByLabelText('Lead time, days')).toHaveValue(7)
    expect(within(filament).getByLabelText('Safety margin, days')).toHaveValue(3)
    await user.clear(within(filament).getByLabelText('Burn window, days'))
    await enter(user, within(filament).getByLabelText('Burn window, days'), '14')
    await user.clear(within(filament).getByLabelText('Lead time, days'))
    await enter(user, within(filament).getByLabelText('Lead time, days'), '21')
    await user.clear(within(filament).getByLabelText('Safety margin, days'))
    await enter(user, within(filament).getByLabelText('Safety margin, days'), '10')
    await user.click(within(filament).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings()).toMatchObject({ filament_burn_window_days: 14, filament_lead_time_days: 21, filament_safety_margin_days: 10 }))
  })

  it('saves the tag format for new tags', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const filament = region('Filament')
    const format = within(filament).getByRole('combobox', { name: 'Tag format for new tags' })
    expect(format).toHaveTextContent('OpenSpool')
    await choose(user, format, 'OpenTag3D')
    await user.click(within(filament).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_tag_format).toBe('opentag3d'))
  })

  it('refuses a tag format that is neither OpenSpool nor OpenTag3D, as the API does', async () => {
    await expect(api.putSettings({ filament_tag_format: 'tigertag' as 'openspool' })).rejects.toMatchObject({ status: 422 })
    expect(mockSettings().filament_tag_format).toBe('openspool')
  })

  it('saves the thresholds and shows the server refusing 101 percent', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const percent = () => within(region('Filament')).getByLabelText('Low stock below, percent')
    await user.clear(percent())
    await enter(user, percent(), '101')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await within(region('Filament')).findByRole('alert')
    expect(mockSettings().filament_low_stock_pct).toBe(20)

    await user.clear(percent())
    await enter(user, percent(), '35')
    await enter(user, within(region('Filament')).getByLabelText('Default cost per kg'), '24.50')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_low_stock_pct).toBe(35))
    expect(mockSettings().filament_default_cost_per_kg).toBe('24.50')
  })

  it('shows the price book settings with their defaults and saves a change', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const filament = region('Filament')
    expect(within(filament).getByRole('combobox', { name: 'Price book cost per kg' })).toHaveTextContent('Average, by grams left')
    expect(within(filament).getByRole('switch', { name: 'Keep the price book current' })).toBeChecked()
    await choose(user, within(filament).getByRole('combobox', { name: 'Price book cost per kg' }), 'Newest spool')
    await user.click(within(filament).getByRole('switch', { name: 'Keep the price book current' }))
    await user.click(within(filament).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().price_book_spool_cost).toBe('newest'))
    expect(mockSettings().price_book_auto_update).toBe(false)
  })

  it('saves the label address and refuses a path (#6955)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const address = () => within(region('Filament')).getByLabelText('Label address')
    await enter(user, address(), 'https://sb.example.com/x')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await within(region('Filament')).findByRole('alert')
    expect(mockSettings().filament_label_base_url).toBeNull()

    await user.clear(address())
    await enter(user, address(), 'https://sb.example.com')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_label_base_url).toBe('https://sb.example.com'))
  })

  it('shows the label print server and saves it (#7170)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const field = within(region('Filament')).getByLabelText('Label print server')
    expect(field).toHaveValue('http://cups.cups.svc:8631')
    await user.clear(field)
    await enter(user, field, 'http://cups.example.lan:631')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_label_server_url).toBe('http://cups.example.lan:631'))
  })

  it('the mock trims the label print server and refuses what Python refuses (#7170)', async () => {
    await api.putSettings({ filament_label_server_url: ' http://cups.example.lan:631/ ' })
    expect(mockSettings().filament_label_server_url).toBe('http://cups.example.lan:631')
    for (const bad of ['cups:631', 'ftp://cups', 'http://', 'http://u:p@cups', 'http://cups/printers', 'http://cups?', 'http://cups#', 'http://cups?x=1']) {
      await expect(api.putSettings({ filament_label_server_url: bad })).rejects.toThrow()
    }
    expect(mockSettings().filament_label_server_url).toBe('http://cups.example.lan:631')
  })

  it('shows the alert when a person-only refusal answers the label print server save (#7170)', async () => {
    server.use(
      http.put('*/api/v1/settings', () =>
        HttpResponse.json({ title: 'Forbidden', status: 403, detail: 'Only a person may change this setting.', reason: 'person_only' }, { status: 403, headers: { 'Content-Type': 'application/problem+json' } }),
      ),
    )
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const field = within(region('Filament')).getByLabelText('Label print server')
    await user.clear(field)
    await enter(user, field, 'http://cups.example.lan:631')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    expect(await within(region('Filament')).findByRole('alert')).toBeInTheDocument()
    expect(mockSettings().filament_label_server_url).toBe('http://cups.cups.svc:8631')
  })

  it('saves an empty label address as unset (#6955)', async () => {
    await api.putSettings({ filament_label_base_url: 'https://sb.example.com' })
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const address = within(region('Filament')).getByLabelText('Label address')
    await waitFor(() => expect(address).toHaveValue('https://sb.example.com'))
    await user.clear(address)
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_label_base_url).toBeNull())
  })

  it('switches off adding empty spools to the shopping list, with Save Filament (#6868)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const filament = region('Filament')
    const toggle = within(filament).getByRole('switch', { name: /Add a spool's type when it runs out/ })
    expect(toggle).toBeChecked()
    expect(within(filament).getByText('Add empty spools to the shopping list')).toBeInTheDocument()
    await user.click(toggle)
    await user.click(within(filament).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_shopping_auto_add_empty).toBe(false))
    expect(within(filament).getByRole('switch', { name: /Add a spool's type when it runs out/ })).not.toBeChecked()
  })

  it('switches off archiving a spool the scale finds empty, with Save Filament (#9437)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const filament = region('Filament')
    const toggle = within(filament).getByRole('switch', { name: /Archive a spool the scale finds empty/ })
    expect(toggle).toBeChecked()
    expect(within(filament).getByText('Archive empty spools')).toBeInTheDocument()
    await user.click(toggle)
    await user.click(within(filament).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_auto_archive_empty).toBe(false))
    expect(within(filament).getByRole('switch', { name: /Archive a spool the scale finds empty/ })).not.toBeChecked()
  })

  it('saves the label job wait, refuses 0, and empty is the default (#9037)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const field = () => within(region('Filament')).getByLabelText('Label job wait (minutes)')
    expect(field()).toHaveValue(null)
    expect(field()).toHaveAttribute('placeholder', '10')
    await enter(user, field(), '0')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    expect(await within(region('Filament')).findByText('Enter 1 to 1440 minutes, or leave it empty for 10.')).toBeInTheDocument()
    expect(mockSettings().filament_label_job_wait_minutes).toBeNull()
    await user.clear(field())
    await enter(user, field(), '25')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_label_job_wait_minutes).toBe(25))
    expect(await within(region('Filament')).findByText(/^Saved at /)).toBeInTheDocument()
    await user.clear(field())
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_label_job_wait_minutes).toBeNull())
  })

  it('saves the drying defaults, refuses a temperature out of range, and empty offers none (#7156)', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const temp = () => within(region('Filament')).getByLabelText('Default drying temperature, °C')
    const hours = () => within(region('Filament')).getByLabelText('Default drying time, hours')
    expect(temp()).toHaveValue('')
    expect(hours()).toHaveValue('')
    await enter(user, temp(), '200')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    expect(await within(region('Filament')).findByText('Enter 1 to 150 °C, or leave it empty to offer none.')).toBeInTheDocument()
    expect(mockSettings().filament_drying_temp_c).toBeNull()

    await user.clear(temp())
    await enter(user, temp(), '55')
    await enter(user, hours(), '8.5')
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_drying_temp_c).toBe(55))
    expect(mockSettings().filament_drying_hours).toBe('8.5')
    // Cleared before the save's answer reaches the form, the fields equal the old stored values
    // (empty), so the next Save would send nothing.
    expect(await within(region('Filament')).findByText(/^Saved at /)).toBeInTheDocument()

    await user.clear(temp())
    await user.clear(hours())
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().filament_drying_temp_c).toBeNull())
    expect(mockSettings().filament_drying_hours).toBeNull()
  })

  it('saves the 3DFP fetch nozzles with Save Filament, and shows them again on the next visit (#6625)', async () => {
    const first = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const nozzles = () => within(region('Filament')).getByRole('group', { name: 'Nozzles to fetch from 3DFP' })
    for (const size of ['0.2', '0.4', '0.6', '0.8']) expect(within(nozzles()).getByRole('checkbox', { name: `${size} mm` })).toBeChecked()
    await first.user.click(within(nozzles()).getByRole('checkbox', { name: '0.2 mm' }))
    await first.user.click(within(nozzles()).getByRole('checkbox', { name: '0.8 mm' }))
    // Nothing moves until the section is saved.
    expect(mockSettings().profile_fetch_nozzles).toEqual(['0.2', '0.4', '0.6', '0.8'])
    await first.user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    await waitFor(() => expect(mockSettings().profile_fetch_nozzles).toEqual(['0.4', '0.6']))
    first.unmount()

    renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    expect(within(nozzles()).getByRole('checkbox', { name: '0.2 mm' })).not.toBeChecked()
    expect(within(nozzles()).getByRole('checkbox', { name: '0.4 mm' })).toBeChecked()
    expect(within(nozzles()).getByRole('checkbox', { name: '0.6 mm' })).toBeChecked()
    expect(within(nozzles()).getByRole('checkbox', { name: '0.8 mm' })).not.toBeChecked()
  })

  it('does not save the 3DFP fetch nozzles with none ticked', async () => {
    const { user } = renderSettingsSection(<Filament />, { route: '/settings/filament/filament' })
    await seeded()
    const nozzles = within(region('Filament')).getByRole('group', { name: 'Nozzles to fetch from 3DFP' })
    for (const size of ['0.2', '0.4', '0.6', '0.8']) await user.click(within(nozzles).getByRole('checkbox', { name: `${size} mm` }))
    await user.click(within(region('Filament')).getByRole('button', { name: 'Save Filament' }))
    expect(await within(region('Filament')).findByText('Choose at least one nozzle.')).toBeInTheDocument()
    expect(mockSettings().profile_fetch_nozzles).toEqual(['0.2', '0.4', '0.6', '0.8'])
  })

  it('has no section for the spool inventory or ScadBuddy\'s spools', () => {
    const titles = SECTION_REGISTRY.map((section) => section.title)
    expect(titles).not.toContain('Spool inventory')
    expect(titles).not.toContain("ScadBuddy's spools")
    expect(SECTION_REGISTRY.find((section) => section.id === 'filament')).toMatchObject({ group: 'filament', page: 'filament' })
    expect(SECTION_REGISTRY.find((section) => section.id === 'bambuddy-sync')).toMatchObject({ group: 'bambuddy', page: 'filament-sync' })
    expect(SECTION_REGISTRY.find((section) => section.id === 'bambuddy-imports')).toMatchObject({ group: 'bambuddy', page: 'imports' })
  })
})
