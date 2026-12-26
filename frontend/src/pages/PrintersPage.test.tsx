import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Link, Route, Routes, useLocation } from 'react-router'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../api/client'
import type { AmsUnitView } from '../api/types'
import type { NowCard } from '../components/prints/nowCards'
import type * as PrintersNow from '../components/printers/usePrintersNow'
import { server } from '../mocks/server'
import { H2C, ONE_NOZZLE_UNITS, amsFor, dryingHt, setMockAms } from '../mocks/features/printerAmsSlots'
import { setLanLinked, setMockPrinterModel } from '../mocks/features/printers'
import { PRINTERS_NOW, setPrintersNow } from '../mocks/features/printersNow'
import { NARROW_QUERY } from '../lib/useMediaQuery'
import { renderPage } from '../test/utils'
import { rememberAdvanced } from '../test/advanced'
import { CAMERA_SHOWN_KEY, storeCameraShown } from '../components/printers/cameraShown'
import { PRINTERS_ADVANCED_KEY, PrintersPage } from './PrintersPage'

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
vi.mock('../components/printers/usePrintersNow', async (importOriginal) => {
  const real = await importOriginal<typeof PrintersNow>()
  return {
    ...real,
    usePrintersNow: () => {
      const read = real.usePrintersNow()
      return strip.now ?? read
    },
  }
})

const SPARE = '00000000-0000-4000-8000-000000000003'

function Where() {
  const { pathname, hash } = useLocation()
  return <output data-testid="where">{pathname + hash}</output>
}

/** The page at both of its routes, with the address on show. */
function Pages() {
  return (
    <>
      <Routes>
        <Route path="/printers" element={<PrintersPage />} />
        <Route path="/printers/:printerId" element={<PrintersPage />} />
      </Routes>
      <Where />
    </>
  )
}

const asCard = (printer: NowCard['printer'], stale: string | null = null): NowCard => ({ printer, seenAt: 1, stale })
const rows = () => screen.getByRole('navigation', { name: 'Printers' })

const card = (name: string) => screen.findByRole('region', { name })
const swatches = (within_: HTMLElement) => within(within_).findAllByRole('button', { name: /^AMS-A slot \d/ })

afterEach(() => {
  window.localStorage.removeItem(PRINTERS_ADVANCED_KEY)
  window.localStorage.removeItem(CAMERA_SHOWN_KEY)
  strip.now = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // jsdom has no scrollIntoView; a test that adds one takes it away again here.
  delete (Element.prototype as Partial<Element>).scrollIntoView
})

it("shows the selected printer's own model and slots", async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  setLanLinked(GARAGE)
  setMockPrinterModel(GARAGE, 'P1S')
  setMockAms(GARAGE, { units: ONE_NOZZLE_UNITS, nozzles: [{ extruder: 0, diameter: '0.4', nozzle_type: null, active: false }] })
  const { user } = renderPage(<Pages />, { route: '/printers' })

  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/printers\/./))
  expect(await screen.findByRole('heading', { name: 'Printers', level: 1 })).toBeInTheDocument()
  const h2c = await card(H2C_NAME)
  expect(await within(h2c).findByText('H2C')).toBeInTheDocument()
  expect(within(h2c).getByText('Right 0.4 mm')).toBeInTheDocument()
  expect(within(h2c).getByText('Left 0.4 mm')).toBeInTheDocument()
  expect(within(h2c).queryByText('P1S')).toBeNull()
  expect(h2c).toHaveAttribute('id', `printer-${H2C}`)
  expect(within(h2c).getByRole('group', { name: 'AMS-A' })).toBeInTheDocument()
  expect(within(h2c).getByRole('group', { name: 'External' })).toBeInTheDocument()

  expect(screen.queryByRole('region', { name: 'Garage' })).toBeNull()
  await user.click(within(rows()).getByTestId(`printer-row-${GARAGE}`))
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
  renderPage(<Pages />, { route: `/printers/${GARAGE}` })

  const garage = await card('Garage')
  expect(await swatches(garage)).toHaveLength(4)
  expect(within(garage).queryByText(/Right|Left/)).toBeNull()
})

it('says why a printer with no LAN link shows no slots', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  renderPage(<Pages />, { route: '/printers' })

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
  renderPage(<Pages />, { route: '/printers' })

  const [first, second] = await swatches(await card(H2C_NAME))
  expect(within(second!).getByRole('img', { name: 'Preset does not match the spool' })).toBeInTheDocument()
  expect(within(second!).getByText('Preset does not match')).toBeInTheDocument()
  expect(within(first!).queryByRole('img', { name: 'Preset does not match the spool' })).toBeNull()
})

it('names the linked spool on its slot, and says which slots link none', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<Pages />, { route: '/printers' })

  const [first, second] = await swatches(await card(H2C_NAME))
  const linked = within(second!).getByTestId('slot-spool')
  expect(linked).toHaveTextContent('S-9 Elegoo PLA Silk — Gold')
  // A long name is cut short on screen; the whole name is its title.
  expect(linked).toHaveAttribute('title', 'S-9 Elegoo PLA Silk — Gold')
  expect(within(second!).getByText('PETG')).toBeInTheDocument()
  // S-9 is gold PLA; the slot reports green PETG.
  expect(within(second!).getByText('Spool does not match the slot')).toBeInTheDocument()
  expect(within(first!).getByTestId('slot-spool')).toHaveTextContent('No spool linked')
  expect(within(first!).queryByText('Spool does not match the slot')).toBeNull()
})

it('names a linked spool with no names by its code alone (#10883)', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const unit = amsFor(H2C).units[0]!
  const units: AmsUnitView[] = [
    {
      ...unit,
      slots: unit.slots.map((slot) =>
        slot.tray_id === 1 ? { ...slot, spool_names: null, spool_colour_name: null } : slot,
      ),
    },
  ]
  setMockAms(H2C, { units })
  renderPage(<Pages />, { route: '/printers' })

  const [, second] = await swatches(await card(H2C_NAME))
  const linked = within(second!).getByTestId('slot-spool')
  expect(linked).toHaveTextContent(/^S-9$/)
  expect(linked).toHaveAttribute('title', 'S-9')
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
  renderPage(<Pages />, { route: '/printers' })

  const [first, second, third] = await swatches(await card(H2C_NAME))
  expect(within(first!).getByText('640 g')).toBeInTheDocument()
  expect(within(first!).queryByText('80%')).toBeNull()
  expect(within(second!).getByText('35%')).toBeInTheDocument()
  expect(within(third!).queryByText(/\d+ g$|\d+%$/)).toBeNull()
})

it('shows an empty slot as empty', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<Pages />, { route: '/printers' })

  const fourth = (await swatches(await card(H2C_NAME)))[3]!
  expect(within(fourth).getByText('Empty')).toBeInTheDocument()
})

it('lists every printer and shows the first that needs attention', async () => {
  const spare = asCard({ ...PRINTERS_NOW[2]!, camera_live: false })
  const h2c = asCard({ ...PRINTERS_NOW[0]!, id: H2C })
  strip.now = { cards: [spare, h2c], error: null }
  renderPage(<Pages />, { route: '/printers' })

  expect(await card(H2C_NAME)).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Spare' })).toBeNull()
  expect(within(rows()).getAllByRole('link')).toHaveLength(2)
  // The choice is written to the address, so a later read cannot move it.
  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/printers/${H2C}`))
})

it('keeps the shown printer when another printer comes to need attention', async () => {
  const calm = { hms: [], activity: 'idle' as const, awaiting_plate_clear: false, error: null }
  const spare = asCard({ ...PRINTERS_NOW[2]!, ...calm, camera_live: false })
  const h2c = asCard({ ...PRINTERS_NOW[0]!, ...calm, id: H2C })
  strip.now = { cards: [spare, h2c], error: null }
  const { rerender } = renderPage(<Pages />, { route: '/printers' })
  expect(await card('Spare')).toBeInTheDocument()

  strip.now = { cards: [spare, asCard({ ...h2c.printer, activity: 'paused' })], error: null }
  rerender(<Pages />)
  expect(await card('Spare')).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: H2C_NAME })).toBeNull()
  expect(screen.getByTestId('where')).toHaveTextContent(`/printers/${SPARE}`)
})

it('keeps the hash when it writes the chosen printer to the address', async () => {
  strip.now = { cards: [asCard({ ...PRINTERS_NOW[0]!, id: H2C })], error: null }
  renderPage(<Pages />, { route: '/printers#hotend-usage' })
  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/printers/${H2C}#hotend-usage`))
})

it('opens a printer from the list, with its id in the URL', async () => {
  const spare = asCard({ ...PRINTERS_NOW[2]!, camera_live: false })
  const h2c = asCard({ ...PRINTERS_NOW[0]!, id: H2C })
  strip.now = { cards: [spare, h2c], error: null }
  const { user } = renderPage(<Pages />, { route: '/printers' })
  await card(H2C_NAME)

  await user.click(within(rows()).getByTestId(`printer-row-${SPARE}`))
  expect(await card('Spare')).toBeInTheDocument()
  expect(screen.getByTestId('where')).toHaveTextContent(`/printers/${SPARE}`)
  expect(screen.getByTestId(`printer-row-${SPARE}`)).toHaveAttribute('aria-current', 'page')
  expect(screen.getByTestId(`printer-row-${H2C}`)).not.toHaveAttribute('aria-current')
})

it("redirects an old #printer-<id> link to the printer's address", async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  renderPage(<Pages />, { route: '/printers#printer-abc' })

  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/printers\/abc$/))
})

it('ignores a hash that does not name a printer', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  renderPage(<Pages />, { route: '/printers#%E0%A4%A' })

  expect(await card(H2C_NAME)).toBeInTheDocument()
  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(`/printers/${PRINTERS_NOW[0]!.id}#`))
})

it("plays one live camera: the selected printer's", async () => {
  storeCameraShown(true)
  const live = (id: string, name: string) =>
    asCard({ ...PRINTERS_NOW[2]!, id, name, camera_live: true, activity: 'idle' })
  strip.now = { cards: [live(H2C, 'One'), live(GARAGE, 'Two'), live(SPARE, 'Three')], error: null }
  const { user } = renderPage(<Pages />, { route: '/printers' })

  await card('One')
  expect(screen.getAllByTestId('live-player')).toHaveLength(1)
  await user.click(within(rows()).getByTestId(`printer-row-${GARAGE}`))
  await card('Two')
  expect(screen.getAllByTestId('live-player')).toHaveLength(1)
})

it('round-trips a printer id with a slash, a space and a #', async () => {
  const odd = 'a/b c#d'
  const encoded = 'a%2Fb%20c%23d'
  const other = asCard({ ...PRINTERS_NOW[2]!, camera_live: false })
  const one = asCard({ ...PRINTERS_NOW[2]!, id: odd, name: 'Odd', camera_live: false })
  strip.now = { cards: [other, one], error: null }
  const { user } = renderPage(<Pages />, { route: '/printers' })
  await user.click(await screen.findByTestId(`printer-row-${odd}`))

  expect(await card('Odd')).toBeInTheDocument()
  expect(screen.getByTestId('where')).toHaveTextContent(`/printers/${encoded}`)
  expect(screen.getByTestId(`printer-row-${odd}`)).toHaveAttribute('aria-current', 'page')
})

it('opens an address that carries an encoded id', async () => {
  const odd = 'a/b c#d'
  strip.now = { cards: [asCard({ ...PRINTERS_NOW[2]!, id: odd, name: 'Odd', camera_live: false })], error: null }
  renderPage(<Pages />, { route: `/printers/${encodeURIComponent(odd)}` })

  expect(await card('Odd')).toBeInTheDocument()
})

it('says so when the printer in the URL is not listed, and keeps the list', async () => {
  strip.now = { cards: [asCard({ ...PRINTERS_NOW[0]!, id: H2C })], error: null }
  renderPage(<Pages />, { route: '/printers/a-gone' })

  expect(await screen.findByText('No printer a-gone is listed.')).toBeInTheDocument()
  expect(screen.getByTestId(`printer-row-${H2C}`)).toBeInTheDocument()
  expect(screen.queryByRole('region')).toBeNull()
})

it('drops the camera when the selected printer leaves the read', async () => {
  storeCameraShown(true)
  const live = (id: string, name: string) =>
    asCard({ ...PRINTERS_NOW[2]!, id, name, camera_live: true, activity: 'idle' })
  strip.now = { cards: [live(H2C, 'One'), live(GARAGE, 'Two')], error: null }
  const { rerender } = renderPage(<Pages />, { route: `/printers/${H2C}` })
  await card('One')
  expect(screen.getAllByTestId('live-player')).toHaveLength(1)

  strip.now = { cards: [live(GARAGE, 'Two')], error: null }
  rerender(<Pages />)
  expect(await screen.findByText(`No printer ${H2C} is listed.`)).toBeInTheDocument()
  expect(screen.queryByTestId('live-player')).toBeNull()
  expect(screen.getByTestId(`printer-row-${GARAGE}`)).toBeInTheDocument()
})

it('keeps a selected printer the read lost or failed as a stale card, with no camera', async () => {
  storeCameraShown(true)
  const live = (id: string, name: string, stale: string | null = null) =>
    asCard({ ...PRINTERS_NOW[2]!, id, name, camera_live: true, activity: 'idle' }, stale)
  strip.now = { cards: [live(H2C, 'One'), live(GARAGE, 'Two')], error: null }
  const { rerender } = renderPage(<Pages />, { route: `/printers/${H2C}` })
  await card('One')
  expect(screen.getAllByTestId('live-player')).toHaveLength(1)

  strip.now = {
    cards: [live(H2C, 'One', 'Bambuddy did not list this printer in the last read.'), live(GARAGE, 'Two')],
    error: 'The printers could not be read.',
  }
  rerender(<Pages />)
  await waitFor(() => expect(screen.queryByTestId('live-player')).toBeNull())
  expect(within(await card('One')).getByText(/Bambuddy did not list this printer/)).toBeInTheDocument()
  expect(screen.getByTestId(`printer-row-${H2C}`)).toHaveAttribute('aria-current', 'page')
  expect(screen.getByTestId(`printer-row-${GARAGE}`)).toBeInTheDocument()
})

it('shows no crash for an address with an id when no printer is listed', async () => {
  strip.now = { cards: [], error: null }
  renderPage(<Pages />, { route: '/printers/a-gone' })

  expect(await screen.findByText('ScadBuddy knows no printers yet.')).toBeInTheDocument()
})

it("shows each row's percent, HMS count, plate warning and last seen", async () => {
  const printing = asCard({ ...PRINTERS_NOW[1]!, id: SPARE, name: 'Busy', progress: 66.4 })
  const hms = asCard({ ...PRINTERS_NOW[0]!, id: H2C })
  const plate = asCard({ ...PRINTERS_NOW[2]!, id: GARAGE, name: 'Plated', awaiting_plate_clear: true })
  const gone = asCard({ ...PRINTERS_NOW[2]!, id: 'gone', name: 'Gone' }, 'Bambuddy did not list this printer in the last read.')
  strip.now = { cards: [printing, hms, plate, gone], error: null }
  renderPage(<Pages />, { route: '/printers' })

  await card(H2C_NAME)
  expect(within(screen.getByTestId(`printer-row-${SPARE}`)).getByText('66%')).toBeInTheDocument()
  expect(within(screen.getByTestId(`printer-row-${H2C}`)).getByText('2 errors')).toBeInTheDocument()
  expect(within(screen.getByTestId(`printer-row-${GARAGE}`)).getByText('Clear the plate')).toBeInTheDocument()
  expect(within(screen.getByTestId('printer-row-gone')).getByText(/^Last seen at/)).toBeInTheDocument()
})

it('on a narrow screen shows the list, then the printer alone with a link back', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === NARROW_QUERY,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  strip.now = { cards: [asCard({ ...PRINTERS_NOW[0]!, id: H2C })], error: null }
  const { user } = renderPage(<Pages />, { route: '/printers' })

  await user.click(await screen.findByTestId(`printer-row-${H2C}`))
  expect(await card(H2C_NAME)).toBeInTheDocument()
  expect(screen.queryByRole('navigation', { name: 'Printers' })).toBeNull()
  const back = screen.getByRole('link', { name: 'All printers' })
  expect(back).toHaveAttribute('href', '/printers')

  await user.click(back)
  expect(await screen.findByTestId(`printer-row-${H2C}`)).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: H2C_NAME })).toBeNull()
})

it('scrolls to the hotend usage once it draws, and again as the card above it grows', async () => {
  // Each scroll, and whether the rack had drawn by then: a scroll to a section still empty is lost.
  const scrolled: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    const drawn = this.querySelector('[aria-label^="Hotend usage for"]') && !(this as HTMLElement).hidden
    scrolled.push(`${this.id}:${drawn ? 'drawn' : 'empty'}`)
  }
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<Pages />, { route: '/printers#hotend-usage' })

  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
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
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  // The H2C's slots answer only after the person has scrolled.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const real = await api.printerAms(H2C)
  server.use(
    http.get(`/api/v1/printers/${H2C}/ams`, async () => {
      await held
      return HttpResponse.json(real)
    }),
  )
  renderPage(<Pages />, { route: '/printers#hotend-usage' })

  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  await waitFor(() => expect(scrolled).toContain('hotend-usage'))
  window.dispatchEvent(moveAway())
  const before = scrolled.length

  release()
  await swatches(await card(H2C_NAME))
  expect(scrolled).toHaveLength(before)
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
      <Pages />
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

it('scrolls only once the hotend usage draws again, after Advanced went off and on (#11013)', async () => {
  const scrolled: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    const drawn = this.querySelector('[aria-label^="Hotend usage for"]') && !(this as HTMLElement).hidden
    scrolled.push(`${this.id}:${drawn ? 'drawn' : 'empty'}`)
  }
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const { user } = renderPage(
    <>
      <Link to={{ hash: 'hotend-usage' }}>Hotend usage</Link>
      <Pages />
    </>,
    { route: '/printers' },
  )
  await swatches(await card(H2C_NAME))
  const advanced = screen.getByRole('switch', { name: 'Advanced' })
  await user.click(advanced)
  await screen.findByRole('heading', { name: 'Hotend usage' })

  // The section's second read answers only once the page was asked to go to it.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  server.use(
    http.get('/api/v1/printers/:id/rack-usage', async () => {
      await held
      return undefined
    }),
  )
  await user.click(advanced)
  expect(document.getElementById('hotend-usage')).toBeNull()
  await user.click(advanced)
  expect(document.getElementById('hotend-usage')).not.toBeVisible()
  await user.click(screen.getByRole('link', { name: 'Hotend usage' }))
  await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('#hotend-usage'))
  expect(scrolled).toEqual([])

  release()
  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  await waitFor(() => expect(scrolled).toContain('hotend-usage:drawn'))
  expect(scrolled.every((one) => one === 'hotend-usage:drawn')).toBe(true)
})

it('shows no hotend usage heading at any point when no printer has a rack', async () => {
  rememberAdvanced(PRINTERS_ADVANCED_KEY)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let answered = false
  server.use(
    http.get('/api/v1/printers/:id/rack-usage', async ({ params }) => {
      await held
      answered = true
      return HttpResponse.json({ printer_id: String(params['id']), hotends: [] })
    }),
    http.get('/api/v1/print/printers/:id/rack-usage', ({ params }) =>
      HttpResponse.json({ printer_id: Number(params['id']), hotends: [] }),
    ),
  )
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<Pages />, { route: '/printers' })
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

it("shows a LAN-only printer's hotend usage, read by its registry id (#10307)", async () => {
  rememberAdvanced(PRINTERS_ADVANCED_KEY)
  const targets = vi.spyOn(api, 'getBambuddyTargets')
  server.use(
    http.get(`/api/v1/printers/${GARAGE}/rack-usage`, () =>
      HttpResponse.json({
        printer_id: GARAGE,
        hotends: [{
          position: 9, serial: 'H3C-SN-9', nozzle_diameter: '0.4', nozzle_type: 'HS01', high_flow: false, wear: 0,
          filament_id: 'GFA20', filament_name: 'Bambu PLA Palette', filament_material: 'PLA', filament_colour: '#FFFFFF',
          spools: [], prints: 0, print_seconds: 0, grams: 0, pending: 0, first_seen_at: null, last_used_at: null,
        }],
      }),
    ),
  )
  setPrintersNow([])
  setLanLinked(GARAGE)
  renderPage(<Pages />, { route: '/printers' })
  const region = await screen.findByRole('region', { name: 'Hotend usage for Garage' })
  expect(within(region).getByRole('listitem', { name: 'Position 9' })).toHaveTextContent('Bambu PLA Palette')
  expect(targets).not.toHaveBeenCalled()
})

it('reads a Bambuddy-linked printer by its registry id and asks Bambuddy for no targets (#10307)', async () => {
  rememberAdvanced(PRINTERS_ADVANCED_KEY)
  const targets = vi.spyOn(api, 'getBambuddyTargets')
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  renderPage(<Pages />, { route: '/printers' })
  await screen.findByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  expect(targets).not.toHaveBeenCalled()
})

it('asks Bambuddy for nothing when every shown printer is LAN-only (#10060)', async () => {
  const targets = vi.spyOn(api, 'getBambuddyTargets')
  setPrintersNow([])
  setLanLinked(GARAGE)
  setMockPrinterModel(GARAGE, 'P1S')
  renderPage(<Pages />, { route: '/printers' })
  await screen.findByRole('region', { name: 'Garage' })
  // The decision is an effect of the render that drew the card; this settles it and its read.
  await act(async () => {})
  expect(targets).not.toHaveBeenCalled()
})

// #10307: the usage is read per registry printer, so with no printers read there is none
// to read, and Bambuddy is no stand-in for ScadBuddy's own list.
it('reads no hotend usage and asks Bambuddy nothing when the printers read fails', async () => {
  rememberAdvanced(PRINTERS_ADVANCED_KEY)
  const targets = vi.spyOn(api, 'getBambuddyTargets')
  setLanLinked(H2C)
  strip.now = { cards: null, error: 'The printers could not be read.' }
  renderPage(<Pages />, { route: '/printers' })
  await screen.findByText('The printers could not be read.')
  await act(async () => {})
  expect(screen.queryByRole('heading', { name: 'Hotend usage' })).toBeNull()
  expect(targets).not.toHaveBeenCalled()
})

it('keeps asking Bambuddy for nothing when a read fails after a good LAN-only read (#10085)', async () => {
  const targets = vi.spyOn(api, 'getBambuddyTargets')
  setLanLinked(GARAGE)
  setMockPrinterModel(GARAGE, 'P1S')
  const lanOnly = asCard({ ...PRINTERS_NOW[0]!, printer_id: null })
  strip.now = { cards: [lanOnly], error: null }
  const { rerender } = renderPage(<Pages />, { route: '/printers' })
  await screen.findByRole('region', { name: H2C_NAME })
  await act(async () => {})
  expect(targets).not.toHaveBeenCalled()

  strip.now = { cards: [lanOnly], error: 'The printers could not be read.' }
  rerender(<Pages />)
  await screen.findByRole('navigation', { name: 'Printers' })
  await act(async () => {})
  expect(screen.getByRole('region', { name: H2C_NAME })).toBeInTheDocument()
  expect(targets).not.toHaveBeenCalled()
})

it('says when there are no printers, and where to add one', async () => {
  setPrintersNow([])
  renderPage(<Pages />, { route: '/printers' })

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
  const { user, rerender } = renderPage(<Pages />, { route: '/printers' })
  await user.click((await swatches(await card(H2C_NAME)))[2]!)
  expect(await screen.findByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })).toBeInTheDocument()

  strip.now = { cards: [], error: null }
  rerender(<Pages />)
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
  rerender(<Pages />)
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
  const { user } = renderPage(<Pages />, { route: '/printers' })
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
  const { user } = renderPage(<Pages />, { route: '/printers' })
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
  const { user } = renderPage(<Pages />, { route: '/printers' })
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
  const { user } = renderPage(<Pages />, { route: '/printers' })
  const h2c = await card(H2C_NAME)
  await user.click(await within(h2c).findByRole('button', { name: 'Rename AMS-A' }))
  await user.type(within(h2c).getByRole('textbox', { name: 'Label for AMS-A' }), 'Left AMS')
  await user.click(within(h2c).getByRole('button', { name: 'Save' }))

  const said = await within(h2c).findByText('Labelled AMS-A “Left AMS”. Its place was not named: no location kind is marked AMS.')
  expect(said).toHaveClass('text-warn')
})

it("shows each unit's humidity and temperature, and its codes only under Advanced (#10975)", async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const { user } = renderPage(<Pages />, { route: '/printers' })

  const h2c = await card(H2C_NAME)
  const unit = await within(h2c).findByRole('group', { name: 'AMS-A' })
  expect(within(unit).getByText('29% humidity')).toBeInTheDocument()
  expect(within(unit).getByText('26.1 °C')).toBeInTheDocument()
  expect(within(unit).queryByText(/level code/)).toBeNull()
  expect(within(unit).queryByText(/Drying/)).toBeNull()
  expect(within(h2c).queryByRole('button', { name: /^Sensors/ })).toBeNull()

  await user.click(screen.getByRole('switch', { name: 'Advanced' }))
  await user.click(await within(h2c).findByRole('button', { name: /^Sensors/ }))
  const codes = within(h2c).getByText('AMS-A', { selector: 'dt' }).nextElementSibling as HTMLElement
  expect(within(codes).getByText('humidity level code').querySelector('code')).toHaveTextContent('3')
  expect(window.localStorage.getItem(PRINTERS_ADVANCED_KEY)).toBe('1')
})

it('marks a drying unit with its time left and its job, and keeps its codes for Advanced', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  setMockAms(H2C, { units: [...amsFor(H2C).units, dryingHt()] })
  const { user } = renderPage(<Pages />, { route: '/printers' })

  const h2c = await card(H2C_NAME)
  const ht = await within(h2c).findByRole('group', { name: 'HT-A' })
  expect(ht).toHaveClass('ring-1')
  expect(within(ht).getByText('Drying, 137 min left')).toBeInTheDocument()
  expect(within(ht).getByText(/^Drying TPU at 75 °C for 18 h\. A drying unit refuses slot settings/)).toBeInTheDocument()
  expect(within(ht).queryByText('dry_sf_reason')).toBeNull()
  expect(within(ht).getByText('7% humidity')).toBeInTheDocument()
  // The other units dry nothing.
  const ams = within(h2c).getByRole('group', { name: 'AMS-A' })
  expect(ams).not.toHaveClass('ring-1')

  await user.click(screen.getByRole('switch', { name: 'Advanced' }))
  await user.click(await within(h2c).findByRole('button', { name: /^Sensors/ }))
  const codes = within(h2c).getByText('HT-A', { selector: 'dt' }).nextElementSibling as HTMLElement
  expect(within(codes).getByText('dry_sf_reason')).toBeInTheDocument()
  expect(within(codes).getByText('6')).toBeInTheDocument()
})

it('shows the camera only after Show camera, and remembers the choice (#10975)', async () => {
  const live = asCard({ ...PRINTERS_NOW[2]!, id: H2C, name: 'One', camera_live: true, activity: 'idle' })
  strip.now = { cards: [live], error: null }
  const { user, unmount } = renderPage(<Pages />, { route: `/printers/${H2C}` })

  const one = await card('One')
  expect(screen.queryByTestId('live-player')).toBeNull()
  await user.click(within(one).getByRole('button', { name: 'Show camera' }))
  expect(await screen.findByTestId('live-player')).toBeInTheDocument()
  expect(window.localStorage.getItem(CAMERA_SHOWN_KEY)).toBe('shown')
  unmount()

  const again = renderPage(<Pages />, { route: `/printers/${H2C}` })
  expect(await screen.findByTestId('live-player')).toBeInTheDocument()
  await again.user.click(within(await card('One')).getByRole('button', { name: 'Hide camera' }))
  expect(screen.queryByTestId('live-player')).toBeNull()
  expect(window.localStorage.getItem(CAMERA_SHOWN_KEY)).toBe('hidden')
})

it('shows the hotend usage only under Advanced or its own link, folded until asked (#10975)', async () => {
  setPrintersNow([PRINTERS_NOW[0]!])
  setLanLinked(H2C)
  const { user } = renderPage(<Pages />, { route: '/printers' })
  await swatches(await card(H2C_NAME))
  expect(document.getElementById('hotend-usage')).toBeNull()

  await user.click(screen.getByRole('switch', { name: 'Advanced' }))
  await screen.findByRole('heading', { name: 'Hotend usage' })
  expect(screen.getByRole('button', { name: 'Hotend usage' })).toHaveAttribute('aria-expanded', 'false')
})

it("folds the printer's sensors under its units: both nozzles, the bed, the chamber, the track switch, fans and lights", async () => {
  rememberAdvanced(PRINTERS_ADVANCED_KEY)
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
  const { user } = renderPage(<Pages />, { route: '/printers' })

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
