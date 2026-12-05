import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Link } from 'react-router'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../api/client'
import type { AmsUnitView } from '../api/types'
import type { NowCard } from '../components/prints/nowCards'
import type * as NowPrinting from '../components/prints/NowPrinting'
import { server } from '../mocks/server'
import { H2C, ONE_NOZZLE_UNITS, amsFor, dryingHt, setMockAms } from '../mocks/features/printerAmsSlots'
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
  setMockAms(GARAGE, { units: ONE_NOZZLE_UNITS, nozzles: [{ extruder: 0, diameter: '0.4', nozzle_type: null, active: false }] })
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
  setMockAms(GARAGE, { units: ONE_NOZZLE_UNITS, nozzles: [{ extruder: 0, diameter: '0.4', nozzle_type: null, active: false }] })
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
  expect(within(h2c).getByRole('link', { name: 'Link it in Settings › Printers' })).toHaveAttribute(
    'href',
    '/settings/printers/printers#printers',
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

it('scrolls to the hotend usage once it draws, and again as the cards above it grow', async () => {
  // Each scroll, and whether the rack had drawn by then: a scroll to a section still empty is lost.
  const scrolled: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    const drawn = this.querySelector('[aria-label^="Hotend usage for"]') && !(this as HTMLElement).hidden
    scrolled.push(`${this.id}:${drawn ? 'drawn' : 'empty'}`)
  }
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  renderPage(<PrintersPage />, { route: '/printers#hotend-usage' })

  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  await swatches(await card('Garage'))
  await swatches(await card(H2C_NAME))
  await waitFor(() => expect(scrolled).toContain('hotend-usage:drawn'))
  expect(scrolled.every((one) => one === 'hotend-usage:drawn')).toBe(true)
})

it.each([
  ['scrolls', () => new WheelEvent('wheel', { deltaY: 400 })],
  ['touches', () => new Event('touchmove')],
  ['presses a key', () => new KeyboardEvent('keydown', { key: 'ArrowDown' })],
  ['clicks', () => new Event('pointerdown')],
])('stops scrolling to the hotend usage once the person %s (#9778)', async (_, moveAway) => {
  const scrolled: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id)
  }
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  // The Garage's slots answer only after the person has scrolled.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const real = await api.printerAms(GARAGE)
  server.use(
    http.get(`/api/v1/printers/${GARAGE}/ams`, async () => {
      await held
      return HttpResponse.json(real)
    }),
  )
  renderPage(<PrintersPage />, { route: '/printers#hotend-usage' })

  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  await waitFor(() => expect(scrolled).toContain('hotend-usage'))
  window.dispatchEvent(moveAway())
  const before = scrolled.length

  release()
  await swatches(await card('Garage'))
  expect(scrolled).toHaveLength(before)
})

it('scrolls again when the person follows a link to the same printer after scrolling away (#9778)', async () => {
  const scrolled: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id)
  }
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  const target = `printer-${GARAGE}`
  const { user } = renderPage(
    <>
      <Link to={{ hash: target }}>Garage slots</Link>
      <PrintersPage />
    </>,
    { route: `/printers#${target}` },
  )

  await swatches(await card('Garage'))
  await waitFor(() => expect(scrolled).toEqual([target, target]))
  window.dispatchEvent(new WheelEvent('wheel', { deltaY: 400 }))

  await user.click(screen.getByRole('link', { name: 'Garage slots' }))
  await waitFor(() => expect(scrolled.length).toBeGreaterThan(2))
  expect(new Set(scrolled)).toEqual(new Set([target]))
})

it('scrolls again to the hotend usage when the person follows its link a second time (#9778)', async () => {
  const scrolled: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.id)
  }
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(
    <>
      <Link to={{ hash: 'hotend-usage' }}>Hotend usage</Link>
      <PrintersPage />
    </>,
    { route: '/printers#hotend-usage' },
  )

  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  await swatches(await card(H2C_NAME))
  await waitFor(() => expect(scrolled).toContain('hotend-usage'))
  window.dispatchEvent(new WheelEvent('wheel', { deltaY: 400 }))
  const before = scrolled.length

  screen.getByRole('link', { name: 'Hotend usage' }).click()
  await waitFor(() => expect(scrolled.length).toBeGreaterThan(before))
  expect(new Set(scrolled)).toEqual(new Set(['hotend-usage']))
})

it('shows no hotend usage heading at any point when no printer has a rack', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let answered = false
  server.use(
    http.get('/api/v1/print/printers/:id/rack-usage', async ({ params }) => {
      await held
      answered = true
      return HttpResponse.json({ printer_id: Number(params['id']), hotends: [] })
    }),
  )
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<PrintersPage />)
  const section = () => document.getElementById('hotend-usage')

  await swatches(await card(H2C_NAME))
  await waitFor(() => expect(section()).not.toBeNull())
  expect(section()).not.toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Hotend usage' })).toBeNull()

  release()
  await waitFor(() => expect(answered).toBe(true))
  await waitFor(() => expect(screen.queryByText('Loading hotend usage')).toBeNull())
  expect(section()).not.toBeVisible()
  expect(screen.queryByRole('heading', { name: 'Hotend usage' })).toBeNull()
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
  expect(screen.getByRole('link', { name: 'Add one in Settings › Printers' })).toHaveAttribute(
    'href',
    '/settings/printers/printers#printers',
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
  expect(within(h2c).getByRole('button', { name: 'Rename AMS-A' })).toHaveFocus()
})

it('clears a unit label with an empty field', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  Object.assign(amsFor(H2C).units[0]!, { label: 'Left AMS', place_name: 'Left AMS' })
  const cleared: string[] = []
  const listen = ({ request }: { request: Request }) => {
    if (request.method === 'DELETE' && request.url.endsWith('/ams/0/label')) cleared.push(request.url)
  }
  server.events.on('request:start', listen)
  onTestFinished(() => void server.events.removeListener('request:start', listen))
  const { user } = renderPage(<PrintersPage />)
  const h2c = await card(H2C_NAME)
  await user.click(await within(h2c).findByRole('button', { name: 'Rename AMS-A' }))
  await user.clear(within(h2c).getByRole('textbox', { name: 'Label for AMS-A' }))
  await user.click(within(h2c).getByRole('button', { name: 'Save' }))

  expect(await within(h2c).findByText('Cleared the label of AMS-A.')).toBeInTheDocument()
  expect(cleared).toHaveLength(1)
  expect(amsFor(H2C).units[0]!.label).toBeNull()
  expect(await within(h2c).findByRole('heading', { name: 'AMS-A', level: 3 })).toBeInTheDocument()
})

it('sends nothing for an empty field on a unit with no label', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const writes: string[] = []
  const listen = ({ request }: { request: Request }) => {
    if (request.url.includes('/ams/0/label')) writes.push(request.method)
  }
  server.events.on('request:start', listen)
  onTestFinished(() => void server.events.removeListener('request:start', listen))
  const { user } = renderPage(<PrintersPage />)
  const h2c = await card(H2C_NAME)
  await user.click(await within(h2c).findByRole('button', { name: 'Rename AMS-A' }))
  await user.click(within(h2c).getByRole('button', { name: 'Save' }))

  expect(within(h2c).queryByRole('textbox', { name: 'Label for AMS-A' })).toBeNull()
  expect(within(h2c).getByRole('button', { name: 'Rename AMS-A' })).toHaveFocus()
  expect(writes).toEqual([])
})

it('says when a label names no place', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  server.use(
    http.put('/api/v1/printers/:id/ams/:ams/label', () =>
      HttpResponse.json({ ams_id: 0, label: 'Left AMS', place: null, place_problem: 'no_ams_kind' }),
    ),
  )
  const { user } = renderPage(<PrintersPage />)
  const h2c = await card(H2C_NAME)
  await user.click(await within(h2c).findByRole('button', { name: 'Rename AMS-A' }))
  await user.type(within(h2c).getByRole('textbox', { name: 'Label for AMS-A' }), 'Left AMS')
  await user.click(within(h2c).getByRole('button', { name: 'Save' }))

  const said = await within(h2c).findByText('Labelled AMS-A “Left AMS”. Its place was not named: no location kind is marked AMS.')
  expect(said).toHaveClass('text-warn')
})

it("shows each unit's humidity and temperature, and its level as a code", async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<PrintersPage />)

  const unit = await within(await card(H2C_NAME)).findByRole('group', { name: 'AMS-A' })
  expect(within(unit).getByText('29% humidity')).toBeInTheDocument()
  expect(within(unit).getByText('26.1 °C')).toBeInTheDocument()
  expect(within(unit).getByText('level code').querySelector('code')).toHaveTextContent('3')
  expect(within(unit).queryByText(/Drying/)).toBeNull()
})

it('marks a drying unit with its time left, its job and its codes', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  setMockAms(H2C, { units: [...amsFor(H2C).units, dryingHt()] })
  renderPage(<PrintersPage />)

  const ht = await within(await card(H2C_NAME)).findByRole('group', { name: 'HT-A' })
  expect(ht).toHaveClass('ring-1')
  expect(within(ht).getByText('Drying, 137 min left')).toBeInTheDocument()
  expect(within(ht).getByText(/^Drying TPU at 75 °C for 18 h\. A drying unit refuses slot settings/)).toBeInTheDocument()
  expect(within(ht).getByText('dry_sf_reason')).toBeInTheDocument()
  expect(within(ht).getByText('6')).toBeInTheDocument()
  expect(within(ht).getByText('7% humidity')).toBeInTheDocument()
  // The other units dry nothing.
  const ams = within(await card(H2C_NAME)).getByRole('group', { name: 'AMS-A' })
  expect(ams).not.toHaveClass('ring-1')
})

it("folds the printer's sensors under its units: both nozzles, the bed, the chamber, the track switch, fans and lights", async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const [right, left] = amsFor(H2C).nozzles
  setMockAms(H2C, {
    units: amsFor(H2C).units,
    nozzles: [
      { ...right!, temp: 180, target_temp: 220, slot_now: 'AMS-A slot 1', slot_target: 'AMS-A slot 2' },
      { ...left! },
    ],
    sensors: { bed: { temp: 40, target: 55 } },
  })
  const { user } = renderPage(<PrintersPage />)

  const h2c = await card(H2C_NAME)
  const toggle = await within(h2c).findByRole('button', { name: 'Sensors: Right 180 °C, Left 34 °C, bed 40 °C, chamber 32 °C' })
  expect(within(h2c).queryByText('Track switch')).toBeNull()
  await user.click(toggle)

  const rows = (term: string) => within(h2c).getByText(term, { selector: 'dt' }).nextElementSibling as HTMLElement
  const rightRow = rows('Right')
  expect(within(rightRow).getByText('Active')).toBeInTheDocument()
  expect(within(rightRow).getByText('180 °C, heating to 220 °C')).toBeInTheDocument()
  expect(within(rightRow).getByText('0.4 mm hardened_steel')).toBeInTheDocument()
  expect(within(rightRow).getByText('Loaded from AMS-A slot 1')).toBeInTheDocument()
  expect(within(rightRow).getByText('Loading AMS-A slot 2')).toBeInTheDocument()
  const leftRow = rows('Left')
  expect(within(leftRow).queryByText('Active')).toBeNull()
  expect(within(leftRow).queryByText(/^Loaded from/)).toBeNull()
  expect(within(leftRow).getByText('Last loaded from AMS-D slot 3')).toBeInTheDocument()
  expect(rows('Bed')).toHaveTextContent('40 °C, heating to 55 °C')
  expect(rows('Chamber')).toHaveTextContent('32 °C')
  expect(rows('Track switch')).toHaveTextContent(/in -1, -1\s*out 0, 1\s*stat 0/)
  expect(rows('AMS trays')).toHaveTextContent(/tray_now 0\s*tray_tar 255\s*ams_exist_bits 1f/)
  expect(rows('Fan codes')).toHaveTextContent('cooling_fan_speed 0')
  expect(rows('Lights')).toHaveTextContent('chamber_light on')
})
