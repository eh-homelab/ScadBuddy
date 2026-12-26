import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { expect, it } from 'vitest'
import { api } from '../api/client'
import { isUserOnly } from '../agent/dom'
import { NEW_CERTIFICATE, addConnection, addDesktop, desktopOpens, desktopsNow, newCertificate, noDesktopService } from '../mocks/features/fleetDesktops'
import { renderPage } from '../test/utils'
import { FleetDesktopsPage } from './FleetDesktopsPage'

// #11899 — the remote desktops: the setting, a typed host, the saved connections and the open ones.

const Viewer = () => {
  const { pathname, state } = useLocation()
  return <p>{`viewer ${pathname} ${(state as { name: string }).name}`}</p>
}
const show = (route = '/fleet/desktops') =>
  renderPage(
    <Routes>
      <Route path="/fleet/desktops" element={<FleetDesktopsPage />} />
      <Route path="/fleet/desktops/:id" element={<Viewer />} />
    </Routes>,
    { route },
  )
const turnOn = () => api.putSettings({ fleet_desktops: true })
const saved = async () => within(await screen.findByRole('region', { name: 'Saved connections' })).getAllByRole('listitem')

it('is turned on where it is needed, by the person', async () => {
  const { user } = show()
  const button = await screen.findByRole('button', { name: 'Turn on' })
  expect(isUserOnly(button)).toBe(true)
  expect(screen.queryByRole('form', { name: 'New connection' })).not.toBeInTheDocument()
  await user.click(button)
  expect(await screen.findByRole('form', { name: 'New connection' })).toBeInTheDocument()
})

it('says so with no desktop service', async () => {
  noDesktopService()
  show()
  expect(await screen.findByText('No desktop service is set up on this ScadBuddy.')).toBeInTheDocument()
})

it('connects to a typed host and port, and keeps the connection', async () => {
  await turnOn()
  const { user } = show()
  const form = within(await screen.findByRole('form', { name: 'New connection' }))
  expect(form.getByLabelText('Port')).toHaveValue('3389')
  await user.click(form.getByRole('radio', { name: 'VNC' }))
  expect(form.getByLabelText('Port')).toHaveValue('5900')
  await user.clear(form.getByLabelText('Port'))
  await user.type(form.getByLabelText('Port'), '5901')
  await user.click(form.getByRole('radio', { name: 'RDP' }))
  // A port the person typed stays.
  expect(form.getByLabelText('Port')).toHaveValue('5901')
  await user.type(form.getByLabelText('Host'), ' tv.lan ')
  await user.type(form.getByLabelText('User name'), 'elan')
  await user.type(form.getByLabelText('Password'), 'hunter2')
  await user.click(form.getByRole('button', { name: 'Connect' }))
  expect(await screen.findByText(/^viewer \/fleet\/desktops\/0-desktop\d+ tv.lan:5901$/)).toBeInTheDocument()
  expect(desktopOpens()).toMatchObject([{ protocol: 'rdp', host: 'tv.lan', port: 5901, username: 'elan', password: 'hunter2', save: { name: 'tv.lan:5901' } }])
  // The password is in the open's body only.
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('hunter2')
})

it('says why a desktop did not open, and saves nothing when told not to', async () => {
  await turnOn()
  const { user } = show()
  const form = within(await screen.findByRole('form', { name: 'New connection' }))
  await user.type(form.getByLabelText('Host'), 'tv.lan')
  await user.type(form.getByLabelText('Password'), 'wrong')
  await user.click(form.getByRole('switch', { name: 'Save this connection' }))
  await user.click(form.getByRole('button', { name: 'Connect' }))
  expect(await form.findByRole('alert')).toHaveTextContent('The machine did not accept that user name or password.')
  expect(desktopOpens()[0]!.save).toBeUndefined()
})

it('lists the fleet’s machines first time, and opens one with what is typed', async () => {
  await turnOn()
  const { user } = show()
  expect((await saved()).map((item) => item.textContent)).toEqual([expect.stringContaining('builder-01FleetRDP · builder-01'), expect.stringContaining('newoldboyFleetRDP · newoldboy')])
  await user.click(screen.getByRole('button', { name: 'Connect to newoldboy' }))
  const form = within(await screen.findByRole('form', { name: 'Connect to newoldboy' }))
  expect(form.getByLabelText('Host')).toHaveValue('newoldboy')
  await user.type(form.getByLabelText('User name'), 'elan')
  await user.click(form.getByRole('button', { name: 'Connect' }))
  expect(await screen.findByText(/^viewer .* newoldboy$/)).toBeInTheDocument()
  expect(desktopOpens()[0]!.save).toEqual({ machine_id: expect.any(String) as string })
})

it('keeps a change of a machine without connecting, and gives it back on delete', async () => {
  await turnOn()
  const { user } = show()
  await user.click(await screen.findByRole('button', { name: 'Connect to builder-01' }))
  const form = within(await screen.findByRole('form', { name: 'Connect to builder-01' }))
  await user.click(form.getByRole('radio', { name: 'VNC' }))
  await user.clear(form.getByLabelText('Name'))
  await user.type(form.getByLabelText('Name'), 'Build box')
  await user.click(form.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(await screen.findByText('VNC · builder-01')).toBeInTheDocument()
  await user.click(await screen.findByRole('button', { name: 'Delete Build box' }))
  await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
  expect(await screen.findByRole('button', { name: 'Connect to builder-01' })).toBeInTheDocument()
  expect(desktopOpens()).toHaveLength(0)
})

it('asks before it trusts a new certificate', async () => {
  await turnOn()
  const known = addConnection({ name: 'Office', host: 'office' })
  newCertificate('office')
  const { user } = show(`/fleet/desktops?connect=${known.id}`)
  const form = within(await screen.findByRole('form', { name: 'Connect to Office' }))
  await user.type(form.getByLabelText('Password'), 'hunter2')
  await user.click(form.getByRole('button', { name: 'Connect' }))
  const alert = await form.findByRole('alert')
  expect(alert).toHaveTextContent('Your password was not sent.')
  expect(alert).toHaveTextContent(NEW_CERTIFICATE)
  await user.click(form.getByRole('button', { name: 'Trust it and connect' }))
  expect(await screen.findByText(/^viewer .* Office$/)).toBeInTheDocument()
  expect(desktopOpens()[1]).toMatchObject({ certificate: NEW_CERTIFICATE, save: { id: known.id } })
})

it('shows the open desktops, to go back to or to disconnect', async () => {
  await turnOn()
  addConnection({ name: 'Office', host: 'office' })
  const open = addDesktop({ host: 'office' })
  const { user } = show()
  expect(await screen.findByRole('link', { name: 'Show Office' })).toHaveAttribute('href', `/fleet/desktops/${open.id}`)
  await user.click(screen.getByRole('button', { name: 'Disconnect Office' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Open now' })).not.toBeInTheDocument())
  expect(desktopsNow()).toHaveLength(0)
})
