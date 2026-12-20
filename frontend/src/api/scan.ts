import { API_BASE, ApiError, request } from './client'
import type { Resolved } from './filament'

/**
 * #8155 — code scans from a photo, decoded on the server. These routes are core's (Go,
 * `tools/go/core/internal/scan`), so the OpenAPI spec and `schema.d.ts` do not have them:
 * the shapes are written here, as the Go package answers them.
 */

/** A photo's blob, as a pointer: never its bytes in JSON (#2479). */
export interface ScanImage {
  key: string
  media_type: string
}

/** Where a scan's photo came from. */
export type ScanSource = 'shutter' | 'nfc' | 'file' | 'app'

/** Where the page was when it took the photo. */
export interface ScanLocation {
  lat: number
  lon: number
  accuracy_m: number | null
  at: string | null
}

/** One code a scan read: its format as BarcodeDetector names it (`qr_code`, `ean_13`), and the thing it names. */
export interface ScannedCode {
  format: string
  text: string
  resolved: Resolved | null
}

export interface CodeScan {
  id: string
  at: string
  source: ScanSource
  actor: string | null
  image: ScanImage
  width: number | null
  height: number | null
  codes: ScannedCode[]
  /** Why nothing could be read: the photo was not an image, or too large to decode. */
  error: 'image_unreadable' | 'image_too_large' | null
  location: ScanLocation | null
  decoded_at: string
}

const BASE = '/scan'

/** A presigned PUT of a photo to the blob store (#8162), as `POST /scan/uploads` answers it. */
interface ScanUpload {
  upload_id: string
  url: string
  headers: Record<string, string>
  expires_at: string
}

/** A stored photo: its pointer, as the commit read its type from its bytes. */
export type StoredScanImage = ScanImage & { sha256: string; size: number }

const hex = (digest: ArrayBuffer) => Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')

/**
 * Keeps the photo as a `scan_image` blob (#8162): asks core for a presigned PUT of its size,
 * type and SHA-256, PUTs the bytes to the store with exactly the headers core signed, then
 * commits the upload, which reads the photo's type from its bytes. The page's request to the
 * API carries no bytes. A PUT the store refuses is an `ApiError` with its status and no reason.
 */
export async function storeScanImage(photo: Blob): Promise<StoredScanImage> {
  const bytes = await photo.arrayBuffer()
  const upload = await request<ScanUpload>(`${BASE}/uploads`, {
    method: 'POST',
    body: JSON.stringify({ size: bytes.byteLength, sha256: hex(await crypto.subtle.digest('SHA-256', bytes)), media_type: photo.type || 'image/jpeg' }),
  })
  let put: Response
  try {
    // No credentials: the store is another origin, and the URL's signature is the grant.
    put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: bytes, credentials: 'omit' })
  } catch {
    throw new ApiError(0, 'The photo did not reach the store. Check your connection and try again.')
  }
  if (!put.ok) throw new ApiError({ title: 'Upload refused', status: put.status, detail: `The store refused the photo (HTTP ${put.status}). Try again.`, reason: 'store_refused' })
  return request<StoredScanImage>(`${BASE}/uploads/${encodeURIComponent(upload.upload_id)}/commit`, { method: 'POST' })
}

/** Decodes every code in a stored photo, resolves each, and records the scan. */
export const decodeScan = (body: { key: string; source: ScanSource; location: ScanLocation | null }) =>
  request<CodeScan>(`${BASE}/codes`, { method: 'POST', body: JSON.stringify(body) })

export const listScans = (limit = 20) => request<{ scans: CodeScan[] }>(`${BASE}/scans?limit=${limit}`)

export const decodeScanAgain = (id: string) => request<CodeScan>(`${BASE}/scans/${encodeURIComponent(id)}/decode`, { method: 'POST' })

export const deleteScan = (id: string) => request<void>(`${BASE}/scans/${encodeURIComponent(id)}`, { method: 'DELETE' })

/** The scan's photo, for an `<img>`: the server answers it with its own media type. */
export const scanImageUrl = (id: string) => `${API_BASE}${BASE}/scans/${encodeURIComponent(id)}/image`
