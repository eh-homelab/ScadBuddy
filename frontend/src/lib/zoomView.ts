/**
 * The arithmetic of a picture that zooms and pans in a box (#6889, #11644): a scale, and an
 * offset in pixels about the box's centre, where the fitted (`object-contain`) picture sits.
 */
export interface ZoomView {
  scale: number
  x: number
  y: number
}

export interface Point {
  x: number
  y: number
}

/** The box the picture shows in, and the picture's width over its height (null until it is known). */
export interface ZoomBox {
  width: number
  height: number
  ratio: number | null
}

export const MIN_SCALE = 1
export const MAX_SCALE = 8
/** What one press of a zoom button or key multiplies the scale by. */
export const ZOOM_STEP = 1.5
/** The scale a double click, or a double tap, opens to. */
export const DOUBLE_SCALE = 2.5

export const FIT: ZoomView = { scale: 1, x: 0, y: 0 }

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** The view with its scale in bounds, and its offset held so the picture never leaves the box's edge. */
export function boundedView(next: ZoomView, box: ZoomBox | null): ZoomView {
  const scale = clamp(next.scale, MIN_SCALE, MAX_SCALE)
  if (!box?.width || !box.height) return { scale, x: 0, y: 0 }
  const ratio = box.ratio ?? box.width / box.height
  const fitted =
    box.width / box.height > ratio
      ? { width: box.height * ratio, height: box.height }
      : { width: box.width, height: box.width / ratio }
  const slackX = Math.max(0, (fitted.width * scale - box.width) / 2)
  const slackY = Math.max(0, (fitted.height * scale - box.height) / 2)
  // `|| 0`: a clamp to no slack can give -0, which is not equal to FIT's.
  return { scale, x: clamp(next.x, -slackX, slackX) || 0, y: clamp(next.y, -slackY, slackY) || 0 }
}

/** The view at `scale`, with the picture's point under `at` (from the box's centre) kept where it is. */
export function zoomedAt(current: ZoomView, scale: number, at: Point, box: ZoomBox | null): ZoomView {
  const next = clamp(scale, MIN_SCALE, MAX_SCALE)
  const ratio = next / current.scale
  return boundedView(
    { scale: next, x: at.x - (at.x - current.x) * ratio, y: at.y - (at.y - current.y) * ratio },
    box,
  )
}
