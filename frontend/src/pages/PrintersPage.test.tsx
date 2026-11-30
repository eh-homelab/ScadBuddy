import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { AmsUnitView } from '../api/types'
import type { NowCard } from '../components/prints/nowCards'
import type * as NowPrinting from '../components/prints/NowPrinting'
import { server } from '../mocks/server'
import { H2C, ONE_NOZZLE_UNITS, amsFor, setMockAms } from '../mocks/features/printerAmsSlots'
import { setLanLinked, setMockPrinterModel } from '../mocks/features/printers'
import { PRINTERS_NOW, setPrintersNow } from '../mocks/features/printersNow'
import { renderPage } from '../test/utils'
import { PrintersPage } from './PrintersPage'

/** The mock's Garage row: no Bambuddy link, so it has a card only once it is linked over the LAN. */
const GARAGE = '00000000-0000-4000-8000-0000000000aa'
/** The H2C row's card, as `printersNow.ts` names it. */
const H2C_NAME = '3DP-31B-598'

/**
 * The strip's read keeps a printer it no longer lists as a stale card (`nowCards.ts`
 * `mergeCards`), so a test that takes a printer off the list sets the hook's answer here.
 * Undefined: the real read.
 */
const strip = vi.hoisted(() => ({ now: undefined as { cards: NowCard[] | null; error: string | null } | undefined }))
vi.mock('../components/prints/NowPrinting', async (importOriginal) => {
  const real = await importOriginal<typeof NowPrinting>()
  return {
    ...real,
    usePrintersNow: () => {
      const read = real.usePrintersNow()
      return strip.now ?? read
    },
  }
})

const card = (name: string) => screen.findByRole('region', { name })
const swatches = (within_: HTMLElement) => within(within_).findAllByRole('button', { name: /^AMS-A slot \d/ })

afterEach(() => {
  strip.now = undefined
  vi.restoreAllMocks()
  // jsdom has no scrollIntoView; a test that adds one takes it away again here.
  delete (Element.prototype as Partial<Element>).scrollIntoView
})

it('shows one card per printer, each with its own model and slots', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  setMockPrinterModel(GARAGE, 'P1S')
  setMockAms(GARAGE, { units: ONE_NOZZLE_UNITS, nozzles: [{ extruder: 0, diameter: '0.4', nozzle_type: null }] })
  renderPage(<PrintersPage />)

  expect(await screen.findByRole('heading', { name: 'Printers', level: 1 })).toBeInTheDocument()
  const h2c = await card(H2C_NAME)
  expect(await within(h2c).findByText('H2C')).toBeInTheDocument()
  expect(within(h2c).getByText('Right 0.4 mm')).toBeInTheDocument()
  expect(within(h2c).getByText('Left 0.4 mm')).toBeInTheDocument()
  expect(within(h2c).queryByText('P1S')).toBeNull()
  expect(h2c).toHaveAttribute('id', `printer-${H2C}`)
  expect(within(h2c).getByRole('group', { name: 'AMS-A' })).toBeInTheDocument()
  expect(within(h2c).getByRole('group', { name: 'External' })).toBeInTheDocument()

  const garage = await card('Garage')
  expect(await within(garage).findByText('P1S')).toBeInTheDocument()
  expect(within(garage).getByText('Nozzle 0.4 mm')).toBeInTheDocument()
  expect(within(garage).queryByText('H2C')).toBeNull()
  expect(await swatches(garage)).toHaveLength(4)
  expect(garage).toHaveAttribute('id', `printer-${GARAGE}`)
})

it('names no side on a one-nozzle printer', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  setMockAms(GARAGE, { units: ONE_NOZZLE_UNITS, nozzles: [{ extruder: 0, diameter: '0.4', nozzle_type: null }] })
  renderPage(<PrintersPage />)

  const garage = await card('Garage')
  expect(await swatches(garage)).toHaveLength(4)
  expect(within(garage).queryByText(/Right|Left/)).toBeNull()
  // The H2C's swatches name the side each slot feeds.
  const h2c = await card(H2C_NAME)
  expect(within((await swatches(h2c))[0]!).getByText('Right')).toBeInTheDocument()
})

it('says why a printer with no LAN link shows no slots', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  renderPage(<PrintersPage />)

  const h2c = await card(H2C_NAME)
  expect(
    await within(h2c).findByText('ScadBuddy has no LAN link to this printer, so it cannot read its slots.'),
  ).toBeInTheDocument()
  expect(within(h2c).getByRole('link', { name: 'Link it in Settings → Printers' })).toHaveAttribute(
    'href',
    '/settings/printing#printers',
  )
  expect(within(h2c).queryAllByRole('button', { name: /slot/ })).toHaveLength(0)
  expect(within(h2c).queryByRole('alert')).toBeNull()
})

it('marks a slot whose preset does not match its spool', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<PrintersPage />)

  const [first, second] = await swatches(await card(H2C_NAME))
  expect(within(second!).getByRole('img', { name: 'Preset does not match the spool' })).toBeInTheDocument()
  expect(within(second!).getByText('Preset does not match')).toBeInTheDocument()
  expect(within(first!).queryByRole('img', { name: 'Preset does not match the spool' })).toBeNull()
})

it('shows the remaining filament', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const unit = amsFor(H2C).units[0]!
  const units: AmsUnitView[] = [
    {
      ...unit,
      slots: unit.slots.map((slot) =>
        slot.tray_id === 0
          ? { ...slot, spool_grams_left: 640, remain: 80 }
          : slot.tray_id === 1
            ? { ...slot, spool_grams_left: null, remain: 35 }
            : { ...slot, spool_grams_left: null, remain: null },
      ),
    },
  ]
  setMockAms(H2C, { units })
  renderPage(<PrintersPage />)

  const [first, second, third] = await swatches(await card(H2C_NAME))
  expect(within(first!).getByText('640 g')).toBeInTheDocument()
  expect(within(first!).queryByText('80%')).toBeNull()
  expect(within(second!).getByText('35%')).toBeInTheDocument()
  expect(within(third!).queryByText(/\d+ g$|\d+%$/)).toBeNull()
})

it('shows an empty slot as empty', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<PrintersPage />)

  const fourth = (await swatches(await card(H2C_NAME)))[3]!
  expect(within(fourth).getByText('Empty')).toBeInTheDocument()
})

it("scrolls the address's printer into view once its card is drawn, and again once its slots are read", async () => {
  const scrolled: Element[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this)
  }
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  renderPage(<PrintersPage />, { route: `/printers#printer-${GARAGE}` })

  const garage = await card('Garage')
  await swatches(garage)
  await waitFor(() => expect(scrolled.map((element) => element.id)).toEqual([`printer-${GARAGE}`, `printer-${GARAGE}`]))
})

it('ignores a hash that does not decode', async () => {
  const scrolled: Element[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this)
  }
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<PrintersPage />, { route: '/printers#%E0%A4%A' })

  await swatches(await card(H2C_NAME))
  expect(scrolled).toEqual([])
})

it('says when there are no printers, and where to add one', async () => {
  setPrintersNow([])
  renderPage(<PrintersPage />)

  expect(await screen.findByText('ScadBuddy knows no printers yet.')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Add one in Settings → Printers' })).toHaveAttribute(
    'href',
    '/settings/printing#printers',
  )
})

it('closes the slot dialog when its printer leaves the list, and shows no old view when it comes back', async () => {
  setLanLinked(H2C)
  const h2cCard: NowCard = { printer: PRINTERS_NOW[0]!, seenAt: 0, stale: null }
  strip.now = { cards: [h2cCard], error: null }
  const { user, rerender } = renderPage(<PrintersPage />)
  await user.click((await swatches(await card(H2C_NAME)))[2]!)
  expect(await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })).toBeInTheDocument()

  strip.now = { cards: [], error: null }
  rerender(<PrintersPage />)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.queryByRole('region', { name: H2C_NAME })).toBeNull()

  // The printer comes back: its first read is held, so the card has only that read to show.
  const before = await api.printerAms(H2C)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get(
      '/api/v1/printers/:id/ams',
      async () => {
        await held
        return HttpResponse.json(before)
      },
      { once: true },
    ),
  )
  strip.now = { cards: [h2cCard], error: null }
  rerender(<PrintersPage />)
  const back = await card(H2C_NAME)
  expect(within(back).getByText('Reading the slots')).toBeInTheDocument()
  expect(within(back).queryAllByRole('button', { name: /^AMS-A slot \d/ })).toHaveLength(0)
  expect(screen.queryByRole('dialog')).toBeNull()

  release()
  expect(await swatches(back)).toHaveLength(4)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('renames an AMS unit on its card', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const { user } = renderPage(<PrintersPage />)
  const h2c = await card(H2C_NAME)
  await user.click(await within(h2c).findByRole('button', { name: 'Rename AMS-A' }))
  await user.type(within(h2c).getByRole('textbox', { name: 'Label for AMS-A' }), 'Left AMS')
  await user.click(within(h2c).getByRole('button', { name: 'Save' }))

  expect(await within(h2c).findByText('Labelled AMS-A “Left AMS”.')).toBeInTheDocument()
  expect(amsFor(H2C).units[0]!.label).toBe('Left AMS')
  expect(await within(h2c).findByRole('heading', { name: 'Left AMS (AMS-A)', level: 3 })).toBeInTheDocument()
  expect(within(h2c).getByRole('group', { name: 'Left AMS (AMS-A)' })).toBeInTheDocument()
})
