import { act, screen } from '@testing-library/react'
import type * as GooeyReact from '@wonderforgelabs/gooey-react'
import { useEffect } from 'react'
import { Route, Routes, useLocation } from 'react-router'
import { expect, it, vi } from 'vitest'
import { OPEN_PRINTER, PRINTERS_NEWS } from '../gooey/events'
import type { RealtimeSignal } from '../lib/realtime'
import type * as Realtime from '../lib/realtime'
import { renderPage } from '../test/utils'
import { PrintNotices } from '../gooey/PrintNotices'
import { PrinterStatusPage } from './PrinterStatusPage'

/** What the page listens to, held here: the socket has tests of its own (`realtime.test.ts`). */
const realtime = vi.hoisted(() => ({ topic: undefined as string | undefined, listeners: new Set<(signal: unknown) => void>() }))
vi.mock('../lib/realtime', async (importOriginal) => ({
  ...(await importOriginal<typeof Realtime>()),
  useSubscription: (topic: string, onSignal: (signal: unknown) => void) => {
    useEffect(() => {
      realtime.topic = topic
      realtime.listeners.add(onSignal)
      return () => void realtime.listeners.delete(onSignal)
    })
  },
}))
// The program is a build of its own, which `e2e/printer-status.spec.ts` runs in a browser.
vi.mock('../gooey/program', () => ({ program: {} }))
vi.mock('@wonderforgelabs/gooey-react', async (importOriginal) => ({
  ...(await importOriginal<typeof GooeyReact>()),
  wasmTransport: ({ surface }: { surface: string }) => ({ surface, control: {} }),
  Gooey: ({ transport }: { transport: { surface: string } }) => <div data-testid="gooey">{transport.surface}</div>,
}))

/** One signal, which each listener gets as the same object, as `RealtimeClient.emit` gives it. */
const signal = (one: Pick<Exclude<RealtimeSignal, 'resync'>, 'kind'> | 'resync') =>
  act(() => {
    for (const listener of [...realtime.listeners]) listener(one)
  })

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>
}

function show() {
  return renderPage(
    <>
      <Routes>
        <Route path="/printers/status" element={<PrinterStatusPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </>,
    { route: '/printers/status' },
  )
}

it('draws the program’s printers page', () => {
  show()
  expect(screen.getByRole('heading', { level: 1, name: 'Printer status' })).toBeInTheDocument()
  expect(screen.getByTestId('gooey')).toHaveTextContent('printers')
})

it('tells the program of a printer’s news, and of nothing else', () => {
  show()
  const news = vi.fn()
  window.addEventListener(PRINTERS_NEWS, news)
  expect(realtime.topic).toBe('printers')
  signal('resync')
  signal({ kind: 'printer.command' })
  expect(news).not.toHaveBeenCalled()
  signal({ kind: 'printer.report' })
  signal({ kind: 'printer.changed' })
  expect(news).toHaveBeenCalledTimes(2)
  window.removeEventListener(PRINTERS_NEWS, news)
})

it('tells the program of a signal once with the bell’s notices beside it', () => {
  renderPage(
    <>
      <PrinterStatusPage />
      <PrintNotices onLeave={vi.fn()} />
    </>,
    { route: '/printers/status' },
  )
  expect(realtime.listeners.size).toBe(2)
  const news = vi.fn()
  window.addEventListener(PRINTERS_NEWS, news)
  signal({ kind: 'printer.report' })
  expect(news).toHaveBeenCalledTimes(1)
  signal({ kind: 'printer.report' })
  expect(news).toHaveBeenCalledTimes(2)
  window.removeEventListener(PRINTERS_NEWS, news)
})

it('goes to the printer that the program opens', () => {
  show()
  act(() => void window.dispatchEvent(new CustomEvent(OPEN_PRINTER, { detail: 'a/b' })))
  expect(screen.getByTestId('where')).toHaveTextContent('/printers/a%2Fb')
})

it('goes there once with the bell’s notices beside it, which close', () => {
  const onLeave = vi.fn()
  renderPage(
    <>
      <PrinterStatusPage />
      <PrintNotices onLeave={onLeave} />
      <Where />
    </>,
    { route: '/printers/status' },
  )
  expect(screen.getAllByTestId('gooey').map((one) => one.textContent)).toEqual(['printers', 'print-notices'])
  act(() => void window.dispatchEvent(new CustomEvent(OPEN_PRINTER, { detail: 'p1' })))
  expect(screen.getByTestId('where')).toHaveTextContent('/printers/p1')
  expect(onLeave).toHaveBeenCalledTimes(1)
})
