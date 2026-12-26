import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as GooeyReact from '@wonderforgelabs/gooey-react'
import { useEffect } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { bridge } from '../agent/bridge'
import { renderPage } from '../test/utils'
import { GooeyPage } from './GooeyPage'

const gooey = vi.hoisted(() => ({
  opens: 0,
  control: {
    getMarkup: vi.fn(async () => '<Gooey/>'),
    listValues: vi.fn(async () => ({ Read: 'now' })),
    setProperty: vi.fn(async (_name: string, _value: unknown) => {}),
    validateMarkup: vi.fn(),
    swapMarkup: vi.fn(async (_markup: string) => {}),
    patchMarkup: vi.fn(async (_name: string, _markup: string) => {}),
  },
}))
// The program is a build of its own, which `e2e/printer-status.spec.ts` runs in a browser.
vi.mock('./program', () => ({ program: {} }))
vi.mock('@wonderforgelabs/gooey-react', async (importOriginal) => ({
  ...(await importOriginal<typeof GooeyReact>()),
  wasmTransport: () => ({ control: gooey.control }),
  Gooey: function Page() {
    useEffect(() => void gooey.opens++, [])
    return <p>the page</p>
  },
}))

const call = (tool: string, args: unknown = {}) => act(async () => bridge.call(tool, args))

beforeEach(() => {
  vi.clearAllMocks()
  gooey.opens = 0
  renderPage(<GooeyPage surface="printers" />)
})

it('gives an agent the page as it runs', async () => {
  expect(await call('get_gooey_page')).toEqual({
    ok: true,
    result: { surface: 'printers', changed: false, markup: '<Gooey/>', values: { Read: 'now' } },
  })
  expect(screen.queryByRole('status')).toBeNull()
})

it('changes one element, the whole page or a value, and says so to the person', async () => {
  expect(await call('change_gooey_page', { markup: '<a/>', element: 'Read' })).toEqual({ ok: true, result: { changed: true } })
  expect(gooey.control.patchMarkup).toHaveBeenCalledWith('Read', '<a/>')
  expect(screen.getByRole('status')).toHaveTextContent('An agent changed this page in this tab.')
  await call('change_gooey_page', { markup: '<b/>' })
  expect(gooey.control.swapMarkup).toHaveBeenCalledWith('<b/>')
  await call('set_gooey_value', { name: 'Read', value: 'later' })
  expect(gooey.control.setProperty).toHaveBeenCalledWith('Read', 'later')
  expect(await call('get_gooey_page')).toMatchObject({ result: { changed: true } })
  expect(gooey.opens).toBe(1)
})

it('passes on why Gooey refused, and says nothing of a change', async () => {
  gooey.control.swapMarkup.mockRejectedValueOnce(new Error('there is no <Canvas>'))
  expect(await call('change_gooey_page', { markup: '<Canvas/>' })).toMatchObject({
    ok: false,
    error: { code: 'failed', message: expect.stringContaining('there is no <Canvas>') },
  })
  expect(screen.queryByRole('status')).toBeNull()
})

it.each([
  ['the person', () => userEvent.click(screen.getByRole('button', { name: 'Put it back' }))],
  ['the agent', () => call('reset_gooey_page')],
])('opens again when %s puts it back', async (_who, putBack) => {
  await call('change_gooey_page', { markup: '<b/>' })
  await putBack()
  expect(gooey.opens).toBe(2)
  expect(screen.queryByRole('status')).toBeNull()
  expect(await call('get_gooey_page')).toMatchObject({ result: { changed: false } })
})

it('says nothing of a change that ends after the page was put back', async () => {
  let end = () => {}
  gooey.control.swapMarkup.mockImplementationOnce(() => new Promise<void>((resolve) => { end = resolve }))
  const late = call('change_gooey_page', { markup: '<b/>' })
  await call('reset_gooey_page')
  await act(async () => end())
  expect(await late).toMatchObject({ result: { changed: false } })
  expect(screen.queryByRole('status')).toBeNull()
})
