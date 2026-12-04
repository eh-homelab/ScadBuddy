import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { OLD_PHONE, PHONE, setDevices, setStepMs } from '../../mocks/features/devices'
import { server } from '../../mocks/server'
import { resetRealtime } from '../../lib/realtime'
import { renderPage } from '../../test/utils'
import { NO_TAG_UID, PHONE_METHODS, usePhones } from './phoneReads'
import { UseMyPhone } from './UseMyPhone'
import { LIST_POLL_MS, PAIRING_POLL_MS } from './useDevices'

afterEach(() => resetRealtime())

/** The block with its phones, as the Scan page reads them. */
function Phone({ secondary }: { secondary?: boolean }) {
  return <UseMyPhone phones={usePhones(PHONE_METHODS)} secondary={secondary} />
}

const SPOOL_ID = '00000000-0000-4000-8000-0000000000s1'

it('reads a tag on the online phone and opens the spool the read names', async () => {
  setStepMs(10)
  let sent: unknown
  server.use(
    http.post('*/api/v1/filament/tags/reads', async ({ request }) => {
      sent = await request.json()
      return HttpResponse.json({ next: 'open_spool', spool: { id: SPOOL_ID, number: 142 }, tag: null, decoded: null, draft: null })
    }),
  )
  const { user } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Read a tag' }))
  const card = await screen.findByRole('region', { name: 'Spool S-142' })
  expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', `/filament/spools/${SPOOL_ID}`)
  expect(sent).toEqual({ read_id: expect.stringMatching(/^read-/) })
})

it('cancels the open call when the person leaves the page (#9097)', async () => {
  setStepMs(10_000)
  const cancels: string[] = []
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'POST' && request.url.endsWith('/cancel')) cancels.push(request.url)
  })
  onTestFinished(() => server.events.removeAllListeners())
  const { user, unmount } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Read a tag' }))
  await screen.findByText('Hold the tag to the back of the phone.')
  unmount()
  await waitFor(() => expect(cancels).toHaveLength(1))
})

it('scans a code on the phone and links what it names', async () => {
  setStepMs(10)
  server.use(
    http.post('*/api/v1/scan/codes', () =>
      HttpResponse.json({ id: 's1', error: null, codes: [{ format: 'qr_code', text: 'L-4', resolved: { kind: 'location', id: 'loc-4', code: 'L-4' } }] }),
    ),
  )
  const { user } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Scan a code' }))
  const card = await screen.findByRole('region', { name: 'Place L-4' })
  expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/filament/locations/loc-4')
})

it('says the read could not be decoded when the decoder refuses it', async () => {
  setStepMs(10)
  server.use(http.post('*/api/v1/filament/tags/reads', () => HttpResponse.json({ title: 'Unprocessable', status: 422, detail: 'read_id is not known' }, { status: 422 })))
  const { user } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Read a tag' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The phone read it, but ScadBuddy could not decode the read')
})

it('offers the pairing code when no phone is online', async () => {
  setDevices([OLD_PHONE])
  renderPage(<Phone />)
  expect(await screen.findByRole('button', { name: 'Add a device' })).toBeInTheDocument()
  expect(screen.getByText(`${OLD_PHONE.name} is offline. Open the ScadBuddy app on the phone to use it here, or pair another phone.`)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Read a tag' })).not.toBeInTheDocument()
})

// #9825: a phone paired again keeps its old pairings, which the block names once.
it('names offline phones that share a name once, the one seen last, and links the older pairings to Devices', async () => {
  const pixel = (n: number, seen: string | null) => ({ ...OLD_PHONE, id: `00000000-0000-4000-8000-00000000e00${n}`, name: 'Pixel 9 Pro XL', last_seen_at: seen })
  setDevices([pixel(1, '2026-11-20T08:00:00Z'), pixel(2, '2026-12-03T08:00:00Z'), pixel(3, null), pixel(4, '2026-11-29T08:00:00Z'), pixel(5, '2026-11-01T08:00:00Z')])
  renderPage(<Phone />)
  expect(await screen.findByText('Pixel 9 Pro XL is offline. Open the ScadBuddy app on the phone to use it here, or pair another phone.')).toBeInTheDocument()
  expect(screen.getByText(/^And 4 older pairings\./)).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Remove old pairings in Devices' })).toHaveAttribute('href', '/devices')
})

it('keeps a callable phone apart from the offline pairings of its name', async () => {
  setDevices([{ ...PHONE, name: 'Pixel 9 Pro XL' }, { ...OLD_PHONE, name: 'Pixel 9 Pro XL' }, { ...OLD_PHONE, id: '00000000-0000-4000-8000-00000000e009', name: 'Pixel 9 Pro XL' }])
  renderPage(<Phone />)
  expect(await screen.findByRole('button', { name: 'Read a tag' })).toBeInTheDocument()
  expect(screen.getByText('On Pixel 9 Pro XL.')).toBeInTheDocument()
  expect(screen.queryByText(/older pairing/)).toBeNull()
})

it('offers no call to a phone whose app is behind, as core sends it none (#8574)', async () => {
  setDevices([{ ...PHONE, in_front: false, callable: false }])
  renderPage(<Phone />)
  expect(await screen.findByText(`${PHONE.name} is online with the app behind. Open the ScadBuddy app on the phone to use it here, or pair another phone.`)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Read a tag' })).not.toBeInTheDocument()
})

// #8772: the list's `callable` is core's call rule, so the page offers a call by it, not by
// `online` or `in_front`. Core can send this state: the app said it was in front a moment
// ago (so a call goes through), but its socket is down now (so it is not `in_front`).
it('offers a call to a phone core says is callable, while its socket is down', async () => {
  setDevices([{ ...PHONE, online: false, in_front: false, callable: true }])
  renderPage(<Phone />)
  expect(await screen.findByRole('button', { name: 'Read a tag' })).toBeInTheDocument()
})

it('says so when the phone finishes without a stored read', async () => {
  server.use(
    http.post('*/api/v1/devices/:id/calls', () => HttpResponse.json({ call_id: 'c3' }, { status: 202 })),
    http.get('*/api/v1/devices/calls/c3', () =>
      HttpResponse.json({
        call: { id: 'c3', device_id: PHONE.id, method: 'code.scan', args: {}, caller_kind: 'person', outcome: 'done', created_at: '2026-11-27T10:00:00Z', deadline: '2099-01-01T00:00:00Z', sent_at: null, ended_at: '2026-11-27T10:00:05Z', pending_action_id: null },
        events: [],
        result: {},
      }),
    ),
  )
  const { user } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Scan a code' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('The phone finished but stored no read, so there is nothing to open. Try again.')
})

it('offers no bind for a new tag the read names no UID for, and says to read it again (#9836)', async () => {
  setStepMs(10)
  server.use(http.post('*/api/v1/filament/tags/reads', () => HttpResponse.json({ next: 'bind_or_create', spool: null, resolved: null, tag: null, decoded: null, draft: null })))
  const { user } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Read a tag' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(NO_TAG_UID)
  expect(NO_TAG_UID).toMatch(/Read the tag again\.$/)
  expect(screen.queryByRole('heading', { name: 'Bind to a spool' })).toBeNull()
  expect(screen.queryByText('No spool holds this tag.')).toBeNull()
})

it('says why the code decoder read nothing', async () => {
  setStepMs(10)
  server.use(http.post('*/api/v1/scan/codes', () => HttpResponse.json({ id: 's2', error: 'image_too_large', codes: [] })))
  const { user } = renderPage(<Phone />)
  await user.click(await screen.findByRole('button', { name: 'Scan a code' }))
  expect(await screen.findByText('The photo is too large to decode. Try again.')).toBeInTheDocument()
})

it('lets the person choose between two online phones', async () => {
  setDevices([PHONE, { ...OLD_PHONE, online: true, in_front: true, callable: true }])
  renderPage(<Phone />)
  expect(await screen.findByRole('combobox', { name: 'Phone' })).toHaveTextContent(PHONE.name)
})

it('goes back to the slow poll once a phone it is pairing comes online', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  setDevices([OLD_PHONE])
  // Each read's time on the fake clock, so the check is on the gap between reads, which
  // real time (shouldAdvanceTime) cannot move; counting reads in a window flaked under
  // load when the slow poll came due inside it.
  const reads: number[] = []
  const count = ({ request }: { request: Request }) => {
    if (request.method === 'GET' && new URL(request.url).pathname === '/api/v1/devices') reads.push(Date.now())
  }
  server.events.on('request:start', count)
  onTestFinished(() => server.events.removeListener('request:start', count))
  const { user } = renderPage(<Phone />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await user.click(await screen.findByRole('button', { name: 'Add a device' }))
  await screen.findByRole('img', { name: 'Pairing QR code' })
  setDevices([OLD_PHONE, PHONE])
  await vi.advanceTimersByTimeAsync(PAIRING_POLL_MS)
  await screen.findByRole('button', { name: 'Read a tag' })
  const before = reads.length
  await vi.advanceTimersByTimeAsync(2 * LIST_POLL_MS + PAIRING_POLL_MS)
  await waitFor(() => expect(reads.length).toBeGreaterThan(before + 1))
  // After the phone shows, the reads come a slow poll apart, not a fast one (#8508). The gap
  // is read between the two reads after the button: the fast interval can fire once more
  // before the pairing block's cleanup turns the poll slow, on a loaded runner (#8887).
  const gap = reads[before + 1]! - reads[before]!
  expect(gap).toBeGreaterThanOrEqual(LIST_POLL_MS - PAIRING_POLL_MS)
})

it('stays on the slow poll when a code comes back after a phone came online', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  setDevices([OLD_PHONE])
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(
    http.post('*/api/v1/devices/pairings', async () => {
      await held
      return HttpResponse.json({ code_url: `${location.origin}/api/v1/devices/pairings/late/claim`, expires_at: '2099-01-01T00:00:00Z' })
    }),
  )
  let reads = 0
  const count = ({ request }: { request: Request }) => {
    if (request.method === 'GET' && new URL(request.url).pathname === '/api/v1/devices') reads += 1
  }
  server.events.on('request:start', count)
  onTestFinished(() => server.events.removeListener('request:start', count))
  const { user } = renderPage(<Phone />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await user.click(await screen.findByRole('button', { name: 'Add a device' }))
  setDevices([OLD_PHONE, PHONE])
  await vi.advanceTimersByTimeAsync(LIST_POLL_MS)
  await screen.findByRole('button', { name: 'Read a tag' })
  release()
  await vi.advanceTimersByTimeAsync(100)
  const before = reads
  // As above: two fast-poll periods, far from the slow poll's due time (#8508).
  await vi.advanceTimersByTimeAsync(2 * PAIRING_POLL_MS)
  expect(reads).toBe(before)
})

it('shows nothing where core does not serve the devices routes', async () => {
  let asked = false
  server.use(
    http.get('*/api/v1/devices', () => {
      asked = true
      return HttpResponse.json({ title: 'Not Found', status: 404, detail: 'Not Found' }, { status: 404 })
    }),
  )
  const { container } = renderPage(<Phone />)
  await waitFor(() => expect(asked).toBe(true))
  expect(container).toBeEmptyDOMElement()
})
