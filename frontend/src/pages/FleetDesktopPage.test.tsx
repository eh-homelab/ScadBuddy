import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { DesktopInput } from '../api/fleetDesktops'
import { addDesktop, desktopInputs, desktopsNow, dropDesktopSockets, endDesktop } from '../mocks/features/fleetDesktops'
import { renderPage } from '../test/utils'
import { FleetDesktopPage } from './FleetDesktopPage'

// #11899 — one open remote desktop: its picture, and what the person does on it.

let id = ''
beforeEach(async () => {
  await api.putSettings({ fleet_desktops: true })
  id = addDesktop({ width: 1280, height: 720 }).id
})

const show = () => renderPage(<FleetDesktopPage />, { route: `/fleet/desktops/${id}`, path: '/fleet/desktops/:id', state: { name: 'Office' } })
const stage = () => screen.getByTestId('desktop-stage')
const connected = async () => {
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Picture quality' })).toBeEnabled())
}
const pictures = () => [...stage().querySelectorAll('img')]
const got = (type: DesktopInput['type']) => desktopInputs().filter((input) => input.type === type)
const keys = () =>
  got('key')
    .map((input) => input.type === 'key' && `${input.down ? '+' : '-'}${input.key}`)
    .join(' ')
/** The picture's box, which jsdom does not lay out: the desktop at half its size. */
const layOut = () => {
  vi.spyOn(stage().firstElementChild!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 360))
}

it('shows the picture, and keeps it while the next stream has no frame', async () => {
  show()
  await connected()
  expect(screen.getByRole('heading', { name: 'Office' })).toBeInTheDocument()
  await waitFor(() => expect(pictures()).toHaveLength(1))
  const first = pictures()[0]!
  expect(first.getAttribute('src')).toMatch(new RegExp(`^/api/v1/fleet/desktops/${id}/picture\\?again=\\d+$`))
  expect(screen.getByText('Waiting for the picture')).toBeInTheDocument()
  fireEvent.load(first)
  expect(screen.queryByText('Waiting for the picture')).not.toBeInTheDocument()

  // A lost socket comes back by itself, with a new stream behind the picture.
  dropDesktopSockets()
  await waitFor(() => expect(pictures()).toHaveLength(2))
  expect(pictures().map((img) => img.dataset.showing)).toEqual(['true', 'false'])
  expect(pictures()[0]).toBe(first)
  fireEvent.load(pictures()[1]!)
  await waitFor(() => expect(pictures()).toHaveLength(1))
  expect(pictures()[0]).not.toBe(first)
})

it('sends the mouse, the wheel and the keyboard', async () => {
  const { user } = show()
  await connected()
  layOut()
  fireEvent.pointerDown(stage(), { clientX: 320, clientY: 180, buttons: 2, pointerId: 1, pointerType: 'mouse' })
  fireEvent.pointerUp(stage(), { clientX: 320, clientY: 180, buttons: 0, pointerId: 1, pointerType: 'mouse' })
  fireEvent.wheel(stage(), { clientX: 320, clientY: 180, deltaY: 100 })
  await waitFor(() => expect(got('wheel')).toEqual([{ type: 'wheel', x: 640, y: 360, dx: 0, dy: 2 }]))
  expect(got('pointer')).toEqual([
    { type: 'pointer', x: 640, y: 360, buttons: 4 },
    { type: 'pointer', x: 640, y: 360, buttons: 0 },
  ])
  expect(stage()).toHaveFocus()
  await user.keyboard('{Control>}c{/Control}')
  await waitFor(() => expect(keys()).toBe('+Control +c -c -Control'))
  // Shift let go before the letter: the letter goes up as it went down.
  await user.keyboard('{Shift>}')
  fireEvent.keyDown(stage(), { key: 'A', code: 'KeyA' })
  await user.keyboard('{/Shift}')
  fireEvent.keyUp(stage(), { key: 'a', code: 'KeyA' })
  await waitFor(() => expect(keys()).toBe('+Control +c -c -Control +Shift +A -Shift -A'))
  await user.tab()
  expect(stage()).toHaveFocus()
  fireEvent.blur(stage())
  await waitFor(() => expect(got('release')).not.toHaveLength(0))
})

it('clicks with a finger', async () => {
  show()
  await connected()
  layOut()
  const touch = { identifier: 1, target: stage(), clientX: 100, clientY: 50 }
  fireEvent.touchStart(stage(), { touches: [touch] })
  fireEvent.touchEnd(stage(), { touches: [] })
  await waitFor(() => expect(got('pointer').map((input) => input.type === 'pointer' && [input.x, input.y, input.buttons])).toEqual([[200, 100, 0], [200, 100, 1], [200, 100, 0]]))
})

it('types from the box and the bar, for a screen with no keyboard', async () => {
  const { user } = show()
  await connected()
  await user.click(screen.getByRole('button', { name: 'Keys' }))
  const box = screen.getByRole('textbox', { name: 'Type on the desktop' })
  await user.click(box)
  await user.keyboard('hé')
  await waitFor(() => expect(got('text')).toEqual([{ type: 'text', text: 'h' }, { type: 'text', text: 'é' }]))
  await user.keyboard('{Enter}')
  await user.click(screen.getByRole('button', { name: 'Ctrl' }))
  await user.click(screen.getByRole('button', { name: 'Alt' }))
  await user.click(screen.getByRole('button', { name: 'Tab' }))
  // Ctrl and Alt waited for one key.
  await user.click(screen.getByRole('button', { name: 'Esc' }))
  await waitFor(() => expect(keys()).toBe('+Enter -Enter +Control +Alt +Tab -Tab -Alt -Control +Escape -Escape'))
})

it('types what is pasted, asks first about several lines, and says what the machine cannot type', async () => {
  const { user } = show()
  await connected()
  const paste = (text: string) => fireEvent.paste(stage(), { clipboardData: { getData: () => text } })
  paste('ls -l\n')
  await waitFor(() => expect(got('text')).toEqual([{ type: 'text', text: 'ls -l' }]))
  paste('one\r\ntwo')
  expect(screen.getByText('This has 2 lines. Each new line presses Enter.')).toBeInTheDocument()
  expect(got('text')).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: 'Paste it' }))
  await waitFor(() => expect(got('text')[1]).toEqual({ type: 'text', text: 'one\ntwo' }))
  paste('nice 🚗')
  expect(await screen.findByText(/no key for one of its characters/)).toBeInTheDocument()
  paste('x'.repeat(20_001))
  await user.click(screen.getByRole('button', { name: 'OK' }))
  expect(got('text')).toHaveLength(3)
})

it('says why the desktop ended', async () => {
  show()
  await connected()
  endDesktop(id, 'signed-off')
  expect(await screen.findByRole('alert')).toHaveTextContent('The session on the machine was signed off.')
  expect(screen.getByRole('link', { name: 'Back to remote desktops' })).toHaveAttribute('href', '/fleet/desktops')
})

it('says so for a desktop that is not open', async () => {
  id = '0-desktop99'
  show()
  expect(await screen.findByRole('alert')).toHaveTextContent('This desktop is no longer open.')
})

it('disconnects', async () => {
  const { user } = show()
  await connected()
  await user.click(screen.getByRole('button', { name: 'Disconnect' }))
  await waitFor(() => expect(desktopsNow()).toHaveLength(0))
})
