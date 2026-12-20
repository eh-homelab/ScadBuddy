import { HttpResponse, http } from 'msw'
import type { CodeScan, ScanSource } from '../../api/scan'
import { newId } from '../newId'
import { parseCode, resolveCodeText, resolveValueText, resolvedSpool, spoolRowOf } from './filament'

/**
 * #8155 — core's code scans (`tools/go/core/internal/scan`). The mock keeps each photo's bytes
 * and its type, but reads no code from them: a scan answers the codes a test queued
 * (`queueScanCodes`), else none. Each code resolves as core resolves it: a spool label's
 * `scadbuddy:spool:<id>`, a place label's `<origin>/x/<code>`, a typed code, or (#8470) the one
 * spool or spool type whose property value equals the text.
 */
const PROBLEMS = 'about:blank'

interface Photo {
  bytes: ArrayBuffer
  type: string
}

/** An upload core signed (`POST /scan/uploads`): what the PUT must carry, and the bytes it did. */
interface Upload {
  size: number
  sha256: string
  type: string
  put: ArrayBuffer | null
}

const state: { photos: Map<string, Photo>; uploads: Map<string, Upload>; scans: CodeScan[]; queued: { format: string; text: string }[][] } = {
  photos: new Map(),
  uploads: new Map(),
  scans: [],
  queued: [],
}

export function reset(): void {
  state.photos = new Map()
  state.uploads = new Map()
  state.scans = []
  state.queued = []
}

/**
 * #8162 — the mock store's staging folder, where the page PUTs a photo with core's presigned URL.
 * In production the bucket is another origin, which the page's CSP names in `connect-src`; here
 * it is the page's own, as `vite preview` sends `page-csp.txt`, which names no bucket.
 */
export const SCAN_BUCKET = '/mock-bucket/scan-staging'

/** Whether a photo with this key was stored (a committed upload), as core's `store_blobs` lookup of a `scan_image` key answers (#8271). */
export const hasScanImage = (key: string): boolean => state.photos.has(key)

/** The codes the next scan reads, one list per scan, in order. */
export function queueScanCodes(...scans: { format: string; text: string }[][]): void {
  state.queued.push(...scans)
}

const SPOOL_TEXT = /^scadbuddy:spool:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const PLACE_URL = /^https?:\/\/[^/?#\s]+\/x\/([A-Za-z]-?[0-9]{1,10})\/?$/

function resolve(text: string) {
  const spool = SPOOL_TEXT.exec(text)
  if (spool) {
    const row = spoolRowOf(spool[1]!.toLowerCase())
    return row ? resolvedSpool(row) : null
  }
  const place = PLACE_URL.exec(text)?.[1]
  if (place || parseCode(text)) return resolveCodeText(place ?? text)
  return /^https?:\/\/[^/?#\s]+\/x\//i.test(text) ? null : resolveValueText(text)
}

const withResolved = (scan: CodeScan): CodeScan => ({ ...scan, codes: scan.codes.map((code) => ({ ...code, resolved: resolve(code.text) })) })

const problem = (status: number, reason: string, detail: string) =>
  HttpResponse.json({ type: PROBLEMS, title: 'Error', status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

const SCAN_MAX_BYTES = 12 << 20

const hexBytes = (hex: string) => Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16))

export const handlers = [
  // core's begin (`internal/scan` `begin`): the type is declared, and the store signs the size and SHA-256 in.
  http.post('/api/v1/scan/uploads', async ({ request }) => {
    const body = (await request.json()) as { size?: number; sha256?: string; media_type?: string }
    const type = body.media_type ?? ''
    if (/^image\/(hei|avif)/.test(type)) return problem(415, 'image_not_supported', 'a HEIC, HEIF or AVIF photo is not read here: send a JPEG, PNG or WebP')
    if (!/^image\/(jpeg|png|webp)$/.test(type)) return problem(415, 'image_not_supported', 'send a JPEG, PNG or WebP photo')
    if (!body.size) return problem(422, 'image_not_supported', 'the photo is empty')
    if (body.size > SCAN_MAX_BYTES) return problem(413, 'upload_too_large', 'the photo is larger than 12 MiB')
    if (!/^[0-9a-f]{64}$/.test(body.sha256 ?? '')) return problem(422, 'invalid_input', 'sha256 is 64 lower-case hex digits')
    const id = newId()
    state.uploads.set(id, { size: body.size, sha256: body.sha256!, type, put: null })
    return HttpResponse.json({
      upload_id: id,
      url: `${SCAN_BUCKET}/${id}?X-Amz-Signature=mock`,
      headers: { 'Content-Type': type, 'x-amz-acl': 'private', 'x-amz-checksum-sha256': btoa(String.fromCharCode(...hexBytes(body.sha256!))) },
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
  }),

  // The store: a PUT whose bytes, type or checksum are not what core signed is refused, as S3 refuses it.
  http.put(`${SCAN_BUCKET}/:id`, async ({ request, params }) => {
    const upload = state.uploads.get(String(params.id))
    if (!upload) return new HttpResponse(null, { status: 403 })
    const bytes = await request.arrayBuffer()
    if (bytes.byteLength !== upload.size || request.headers.get('Content-Type') !== upload.type || (await sha256(bytes)) !== upload.sha256) {
      return new HttpResponse(null, { status: 400 })
    }
    upload.put = bytes
    return new HttpResponse(null, { status: 200 })
  }),

  // core's commit. Core reads the photo's type from its bytes; the mock reads no image, so it keeps the declared type.
  http.post('/api/v1/scan/uploads/:id/commit', ({ params }) => {
    const upload = state.uploads.get(String(params.id))
    if (!upload) return problem(404, 'upload_not_found', 'no such upload')
    if (!upload.put) return problem(409, 'upload_not_received', 'nothing was uploaded for this upload')
    const type = upload.type
    const key = `scan_image-${upload.sha256}`
    state.photos.set(key, { bytes: upload.put, type })
    return HttpResponse.json({ key, media_type: type, sha256: upload.sha256, size: upload.size })
  }),

  http.post('/api/v1/scan/codes', async ({ request }) => {
    const body = (await request.json()) as { key?: string; read_id?: string; source?: ScanSource; location?: CodeScan['location'] }
    // #8758: a paired phone's photo (`read_id`, `devices.ts`) holds the queued codes, as a stored photo does.
    const photo = body.read_id ? { type: 'image/jpeg' } : state.photos.get(body.key ?? '')
    if (!photo) return problem(404, 'image_not_found', 'no such scan photo')
    const key = body.read_id ? `device_read-${body.read_id}` : body.key!
    const at = new Date().toISOString()
    const scan: CodeScan = {
      id: newId(),
      at,
      source: body.source ?? 'shutter',
      actor: 'user:mock#person',
      image: { key, media_type: photo.type },
      width: null,
      height: null,
      codes: (state.queued.shift() ?? []).map((code) => ({ ...code, resolved: null })),
      error: null,
      location: body.location ?? null,
      decoded_at: at,
    }
    state.scans.unshift(scan)
    return HttpResponse.json(withResolved(scan))
  }),

  http.get('/api/v1/scan/scans', () => HttpResponse.json({ scans: state.scans.map(withResolved) })),

  http.get('/api/v1/scan/scans/:id', ({ params }) => {
    const scan = state.scans.find((one) => one.id === params.id)
    return scan ? HttpResponse.json(withResolved(scan)) : problem(404, 'scan_not_found', 'no such scan')
  }),

  http.get('/api/v1/scan/scans/:id/image', ({ params }) => {
    const scan = state.scans.find((one) => one.id === params.id)
    const photo = scan && state.photos.get(scan.image.key)
    return photo ? new HttpResponse(photo.bytes, { headers: { 'Content-Type': photo.type } }) : problem(404, 'scan_not_found', 'no such scan')
  }),

  http.post('/api/v1/scan/scans/:id/decode', ({ params }) => {
    const scan = state.scans.find((one) => one.id === params.id)
    if (!scan) return problem(404, 'scan_not_found', 'no such scan')
    const queued = state.queued.shift()
    if (queued) scan.codes = queued.map((code) => ({ ...code, resolved: null }))
    scan.decoded_at = new Date().toISOString()
    return HttpResponse.json(withResolved(scan))
  }),

  http.delete('/api/v1/scan/scans/:id', ({ params }) => {
    const before = state.scans.length
    state.scans = state.scans.filter((one) => one.id !== params.id)
    return state.scans.length === before ? problem(404, 'scan_not_found', 'no such scan') : new HttpResponse(null, { status: 204 })
  }),
]
