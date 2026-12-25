/** #11644 — where the mini player sits and how wide it is, as the person last set it in this browser. */
export const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'] as const
export type Corner = (typeof CORNERS)[number]

export interface MiniPlace {
  corner: Corner
  /** In pixels; what the page has room for is {@link fitWidth}. Null until the person sets one. */
  width: number | null
}

export interface Room {
  width: number
  height: number
}

/** The gap to the page's edges. */
export const GAP = 12
export const MINI_MIN = 200
const MINI_DEFAULT = 340
/** Below this the page is a phone's, and the first width leaves most of it to the page. */
const NARROW_PAGE = 640
/** The mini player's height beside its picture: its bar, and a recording's controls. */
const BARS = 100

/** Not the bottom right, where the toasts come. */
const FIRST: MiniPlace = { corner: 'bottom-left', width: null }
const KEY = 'scadbuddy.miniPlayer'

/** The widest it gets on a page of this size: within its edges, picture and bars. */
export function maxWidth(room: Room): number {
  return Math.max(MINI_MIN, Math.floor(Math.min(room.width - 2 * GAP, ((room.height - 2 * GAP - BARS) * 16) / 9)))
}

export function fitWidth(width: number | null, room: Room): number {
  const wanted = width ?? (room.width < NARROW_PAGE ? Math.round(room.width * 0.62) : MINI_DEFAULT)
  return Math.round(Math.min(maxWidth(room), Math.max(MINI_MIN, wanted)))
}

const isLeft = (corner: Corner) => corner.endsWith('left')
const isTop = (corner: Corner) => corner.startsWith('top')
const corner = (top: boolean, left: boolean) => `${top ? 'top' : 'bottom'}-${left ? 'left' : 'right'}` as Corner

/** The corner nearest a point of the page. */
export const cornerAt = (x: number, y: number, room: Room): Corner => corner(y < room.height / 2, x < room.width / 2)

/** The corner an arrow key goes to; null for another key. */
export function cornerBy(key: string, from: Corner): Corner | null {
  switch (key) {
    case 'ArrowLeft':
      return corner(isTop(from), true)
    case 'ArrowRight':
      return corner(isTop(from), false)
    case 'ArrowUp':
      return corner(true, isLeft(from))
    case 'ArrowDown':
      return corner(false, isLeft(from))
    default:
      return null
  }
}

export function readMiniPlace(): MiniPlace {
  try {
    const saved = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Partial<MiniPlace> | null
    const width = Number(saved?.width)
    return {
      corner: CORNERS.find((one) => one === saved?.corner) ?? FIRST.corner,
      width: Number.isFinite(width) && width >= MINI_MIN ? width : null,
    }
  } catch {
    // Storage that throws (blocked site data), or holds something else, remembers nothing.
    return FIRST
  }
}

export function rememberMiniPlace(place: MiniPlace): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(place))
  } catch {
    // Nothing is remembered; the place still holds for this page.
  }
}
