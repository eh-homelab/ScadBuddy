import { HttpResponse } from 'msw'
import partsUrl from './footage-parts.mp4?url'
import wholeUrl from './footage-whole.mp4?url'

/**
 * #11644 — made-up printer video for the mocked app, off unless an e2e turns it on: 16 seconds of
 * a drawn part that grows under a moving toolhead, in VP9, which Playwright's Chromium plays (it
 * has no H.264). `footage-parts.mp4` is it as HLS fMP4 parts in one file, `footage-whole.mp4` as
 * a plain MP4. Both came from ffmpeg's `drawbox` and `overlay`; no real printer is in them.
 */

/** `localStorage` key an e2e sets to `1` for printer cameras that show a picture. */
const FOOTAGE_KEY = 'sb-mock-footage'

export function hasFootage(): boolean {
  try {
    return localStorage.getItem(FOOTAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** Each part's bytes in `footage-parts.mp4`, as ffmpeg's `single_file` playlist gave them. */
const HEADER = '811@0'
const PARTS = ['5948@811', '5749@6759', '5688@12508', '5660@18196']
const PART_SECONDS = 4

/** The recording as core's playlist gives one: the parts, and the wall-clock time they start at. */
export function footagePlaylist(from: string): HttpResponse<string> {
  const url = new URL(partsUrl, location.href).href
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${PART_SECONDS}`,
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="${url}",BYTERANGE="${HEADER}"`,
    `#EXT-X-PROGRAM-DATE-TIME:${from}`,
    ...PARTS.flatMap((bytes) => [`#EXTINF:${PART_SECONDS}.0,`, `#EXT-X-BYTERANGE:${bytes}`, url]),
    '#EXT-X-ENDLIST',
    '',
  ]
  return new HttpResponse(lines.join('\n'), { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
}

/** The video as one file, by the byte range a `<video>` asks for. */
export async function footageFile(request: Request): Promise<Response> {
  const bytes = await (await fetch(wholeUrl)).arrayBuffer()
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get('Range') ?? '')
  if (!range) return HttpResponse.arrayBuffer(bytes, { headers })
  const start = Number(range[1])
  const end = Math.min(range[2] ? Number(range[2]) : bytes.byteLength - 1, bytes.byteLength - 1)
  return HttpResponse.arrayBuffer(bytes.slice(start, end + 1), {
    status: 206,
    headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}` },
  })
}
