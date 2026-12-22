import { createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getInvoice, invoiceFileRetry, PRESIGNED_INVOICE_MAX } from '../../../api/purchasing'
import { INVOICE_FILE_BUCKET } from '../../../mocks/features/purchasing'
import { SUPPLIER } from '../../../mocks/features/purchasingSeed'
import { setMockUploadLimit } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { InvoiceUpload } from './InvoiceUpload'
import { lastSupplier } from './invoicesQuery'

const photo = () => new File([new Uint8Array([137, 80, 78, 71])], 'receipt.png', { type: 'image/png' })

/** Every write the page makes, in order: `fetch` and msw both report here. */
function watch() {
  const seen: string[] = []
  server.events.on('request:start', ({ request }) => {
    if (request.method !== 'GET') seen.push(`${request.method} ${new URL(request.url).pathname}`)
  })
  return seen
}

/** Every request's `Idempotency-Key`, by method and path. */
function keys() {
  const seen: string[] = []
  server.events.on('request:start', ({ request }) => {
    const key = request.headers.get('Idempotency-Key')
    if (key) seen.push(`${request.method} ${new URL(request.url).pathname} ${key}`)
  })
  return seen
}

const UPLOADS = /^POST \/api\/v1\/inventory\/invoices\/[^/]+\/file\/uploads$/
const PUT = new RegExp(`^PUT ${INVOICE_FILE_BUCKET}/[^/]+$`)
const COMMIT = /^POST \/api\/v1\/inventory\/invoices\/[^/]+\/file\/uploads\/[^/]+\/commit$/

/**
 * jsdom's `FormData` does not go through Node's fetch (`mocks/features/purchasing.test.ts`),
 * so the file part of an upload is answered here and every other call goes on to msw.
 */
function answerFileUpload(seen: string[], answer: () => Response) {
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (init?.method === 'POST' && init.body instanceof FormData && /\/file$/.test(url)) {
      seen.push(`POST ${new URL(url, window.location.origin).pathname}`)
      return Promise.resolve(answer())
    }
    return real(input, init)
  })
}

const stored = () => new Response(JSON.stringify({ name: 'receipt.png', media_type: 'image/png', size: 4 }), { status: 200 })
const refused = () =>
  new Response(JSON.stringify({ type: 'about:blank', title: 'Unprocessable', status: 422, detail: 'the file is not a PDF or a photo' }), {
    status: 422,
    headers: { 'Content-Type': 'application/problem+json' },
  })

function show(onCreated = vi.fn()) {
  const user = userEvent.setup()
  render(
    <MemoryRouter>
      <InvoiceUpload onCreated={onCreated} />
    </MemoryRouter>,
  )
  return { user, onCreated }
}

function paste(files: File[]) {
  const zone = screen.getByLabelText('Add an invoice file')
  const event = createEvent.paste(zone)
  Object.defineProperty(event, 'clipboardData', { value: { files } })
  fireEvent(zone, event)
}

/** The supplier is the remembered one and the shop's currency is read. */
const ready = async () => {
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveTextContent('Bambu Lab'))
  await waitFor(() => expect(screen.getByLabelText('Add an invoice file')).not.toHaveAttribute('aria-disabled', 'true'))
}

const retry = { ...invoiceFileRetry }
beforeEach(() => {
  window.localStorage.clear()
  window.localStorage.setItem('scadbuddy.filament.invoices.lastSupplier', SUPPLIER.BAMBU)
  invoiceFileRetry.intervalMs = 0
})
afterEach(() => Object.assign(invoiceFileRetry, retry))
afterEach(() => vi.unstubAllGlobals())

describe('the invoice upload', () => {
  it('creates a draft, then puts the pasted photo in the store and commits it, once each, in that order', async () => {
    const seen = watch()
    const { onCreated } = show()
    await ready()
    paste([photo()])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen).toEqual(['POST /api/v1/inventory/invoices', expect.stringMatching(UPLOADS), expect.stringMatching(PUT), expect.stringMatching(COMMIT)])
    const id = onCreated.mock.calls[0]![0] as string
    expect((await getInvoice(id)).file).toEqual({ name: 'receipt.png', media_type: 'image/png', size: 4 })
    expect(lastSupplier()).toBe(SUPPLIER.BAMBU)
  })

  it('sends a PUT the store failed again on the same URL', async () => {
    const seen = watch()
    server.use(http.put(`${INVOICE_FILE_BUCKET}/:id`, () => new HttpResponse(null, { status: 500 }), { once: true }))
    const { onCreated } = show()
    await ready()
    paste([photo()])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    const puts = seen.filter((one) => PUT.test(one))
    expect(puts).toHaveLength(2)
    expect(puts[1]).toBe(puts[0])
    expect(seen.filter((one) => UPLOADS.test(one))).toHaveLength(1)
  })

  it('does not open a draft whose file did not land, and Try again stores the file in that draft', async () => {
    const seen = watch()
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/file/uploads/:upload/commit', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Unavailable', status: 503, detail: 'The file is stored, and its record is still being written.', reason: 'file_pending' }, { status: 503, headers: { 'Content-Type': 'application/problem+json' } }),
      ),
    )
    const { user, onCreated } = show()
    await ready()
    paste([photo()])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("The draft is saved, but its file is not uploaded yet. The file is stored, and its record is still being written.")
    expect(screen.getByRole('link', { name: 'Open the draft' })).toHaveAttribute('href', expect.stringMatching(/^\/inventory\/invoices\/.+/))
    expect(onCreated).not.toHaveBeenCalled()
    // Each commit sent again under the one upload: core answers each as it answered the first.
    expect(new Set(seen.filter((one) => COMMIT.test(one))).size).toBe(1)
    server.resetHandlers()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen.filter((one) => one === 'POST /api/v1/inventory/invoices')).toHaveLength(1)
    expect(new Set(seen.filter((one) => UPLOADS.test(one))).size).toBe(1)
    expect((await getInvoice(onCreated.mock.calls[0]![0] as string)).file?.name).toBe('receipt.png')
  })

  it('sends a create that failed again under its first key, so it makes one draft', async () => {
    const sent = keys()
    server.use(http.post('*/api/v1/inventory/invoices', () => HttpResponse.json({ type: 'about:blank', title: 'Bad', status: 500, detail: 'no answer' }, { status: 500 }), { once: true }))
    const { user, onCreated } = show()
    await ready()
    paste([photo()])
    await screen.findByRole('alert')
    expect(screen.queryByRole('link', { name: 'Open the draft' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    const creates = sent.filter((one) => one.startsWith('POST /api/v1/inventory/invoices '))
    expect(creates).toHaveLength(2)
    expect(creates[1]).toBe(creates[0])
  })

  it('does not send a PUT the store refused with a 4xx again', async () => {
    const seen = watch()
    server.use(http.put(`${INVOICE_FILE_BUCKET}/:id`, () => new HttpResponse(null, { status: 403 })))
    show()
    await ready()
    paste([photo()])
    await screen.findByRole('alert')
    expect(seen.filter((one) => PUT.test(one))).toHaveLength(1)
  })

  it('asks for a new upload on Try again after the store refused the PUT with a 4xx', async () => {
    const seen = watch()
    server.use(http.put(`${INVOICE_FILE_BUCKET}/:id`, () => new HttpResponse(null, { status: 403 }), { once: true }))
    const { user, onCreated } = show()
    await ready()
    paste([photo()])
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen.filter((one) => UPLOADS.test(one))).toHaveLength(2)
    const puts = seen.filter((one) => PUT.test(one))
    expect(puts).toHaveLength(2)
    expect(puts[1]).not.toBe(puts[0])
  })

  it('asks for a new upload on Try again after a commit refused as the wrong bytes', async () => {
    const seen = watch()
    server.use(http.post('*/api/v1/inventory/invoices/:id/file/uploads/:upload/commit', () => HttpResponse.json({ type: 'about:blank', title: 'Refused', status: 422, detail: 'refused', reason: 'upload_mismatch' }, { status: 422, headers: { 'Content-Type': 'application/problem+json' } }), { once: true }))
    const { user, onCreated } = show()
    await ready()
    paste([photo()])
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen.filter((one) => UPLOADS.test(one))).toHaveLength(2)
  })

  it('says the file is over the upload limit in Settings when core refuses it as too large', async () => {
    setMockUploadLimit(2)
    const seen = watch()
    show()
    await ready()
    paste([photo()])
    expect(await screen.findByRole('alert')).toHaveTextContent("an invoice's file is at most 2 (media_upload_max_bytes in Settings)")
    expect(seen.filter((one) => PUT.test(one))).toHaveLength(0)
  })

  it("sends a file whose bytes are not its type to the API's multipart route, which reads the type itself", async () => {
    const seen = watch()
    server.use(http.post('*/api/v1/inventory/invoices/:id/file/uploads/:upload/commit', () => HttpResponse.json({ type: 'about:blank', title: 'Refused', status: 415, detail: 'refused', reason: 'file_not_supported' }, { status: 415, headers: { 'Content-Type': 'application/problem+json' } })))
    answerFileUpload(seen, stored)
    const { onCreated } = show()
    await ready()
    paste([photo()])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen.at(-1)).toMatch(/^POST \/api\/v1\/inventory\/invoices\/[^/]+\/file$/)
  })

  it("sends the file to the API's multipart route where core does not serve the upload", async () => {
    const seen = watch()
    server.use(http.post('*/api/v1/inventory/invoices/:id/file/uploads', () => HttpResponse.json({ type: 'about:blank', title: 'Not Found', status: 404, detail: 'Not Found' }, { status: 404 })))
    answerFileUpload(seen, stored)
    const { onCreated } = show()
    await ready()
    paste([photo()])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen).toEqual(['POST /api/v1/inventory/invoices', expect.stringMatching(UPLOADS), expect.stringMatching(/^POST \/api\/v1\/inventory\/invoices\/[^/]+\/file$/)])
  })

  it("sends a file larger than core's upload takes to the API's multipart route", async () => {
    const seen = watch()
    answerFileUpload(seen, stored)
    const { onCreated } = show()
    await ready()
    const large = photo()
    Object.defineProperty(large, 'size', { value: PRESIGNED_INVOICE_MAX + 1 })
    paste([large])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen).toEqual(['POST /api/v1/inventory/invoices', expect.stringMatching(/^POST \/api\/v1\/inventory\/invoices\/[^/]+\/file$/)])
  })

  it("sends a photo type core does not take to the API's multipart route", async () => {
    const seen = watch()
    answerFileUpload(seen, stored)
    const { onCreated } = show()
    await ready()
    paste([new File(['GIF89a'], 'receipt.gif', { type: 'image/gif' })])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen).toEqual(['POST /api/v1/inventory/invoices', expect.stringMatching(/^POST \/api\/v1\/inventory\/invoices\/[^/]+\/file$/)])
  })

  it('ignores a second paste while the first is being sent', async () => {
    const seen = watch()
    const { onCreated } = show()
    await ready()
    paste([photo()])
    paste([photo()])
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
    expect(seen.filter((one) => one === 'POST /api/v1/inventory/invoices')).toHaveLength(1)
  })

  it('leaves the draft and says so when the file is refused', async () => {
    const seen = watch()
    answerFileUpload(seen, refused)
    const { onCreated } = show()
    await ready()
    paste([new File(['GIF89a'], 'receipt.gif', { type: 'image/gif' })])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The draft is saved, but its file is not uploaded yet.')
    expect(alert).toHaveTextContent('the file is not a PDF or a photo')
    expect(screen.getByRole('link', { name: 'Open the draft' })).toHaveAttribute('href', expect.stringMatching(/^\/inventory\/invoices\/.+/))
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('refuses a file that is neither a PDF nor an image, before it sends anything', async () => {
    const seen = watch()
    show()
    await ready()
    paste([new File(['x'], 'notes.txt', { type: 'text/plain' })])
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a PDF or a photo.')
    expect(seen).toEqual([])
  })

  it('takes a file from the file button too', async () => {
    const { user, onCreated } = show()
    await ready()
    await user.upload(screen.getByLabelText('Choose a file'), new File(['%PDF-1.4'], 'bill.pdf', { type: 'application/pdf' }))
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
  })

  it('asks for a supplier when none is remembered', async () => {
    window.localStorage.clear()
    const seen = watch()
    show()
    await waitFor(() => expect(screen.getByLabelText('Add an invoice file')).toBeInTheDocument())
    paste([photo()])
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose the supplier first.')
    expect(seen).toEqual([])
  })
})
