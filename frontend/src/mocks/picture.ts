import { HttpResponse } from 'msw'

/**
 * A small drawing of a two-colour name tag: what the mocked app's model, job view, output,
 * library and archive picture routes serve, so `pnpm dev` and the mocked e2e show imagery.
 */
const PICTURE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 120" width="320" height="240">
<rect width="160" height="120" fill="#d6d3d1"/>
<ellipse cx="80" cy="92" rx="58" ry="9" fill="#a8a29e"/>
<rect x="22" y="38" width="116" height="48" rx="12" fill="#1f5f99"/>
<rect x="22" y="32" width="116" height="48" rx="12" fill="#2b7bc4"/>
<circle cx="38" cy="56" r="6" fill="#d6d3d1"/>
<rect x="54" y="48" width="70" height="16" rx="4" fill="#e8552f"/>
</svg>`

export function pictureResponse(): HttpResponse<string> {
  return new HttpResponse(PICTURE_SVG, { headers: { 'Content-Type': 'image/svg+xml' } })
}
