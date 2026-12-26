/** #11899 — the screen sizes to ask an RDP machine for; `fit` is this browser's window. A VNC server has its own. */
export const SCREENS = { fit: 'Fit this screen', '1280x720': '1280 × 720', '1920x1080': '1920 × 1080', '2560x1440': '2560 × 1440' }
export type Screen = keyof typeof SCREENS

/** The viewer's bar over the picture, in CSS pixels. */
const BAR = 48

/** Leaves the viewer's bar out of the window's height, and stays in what an RDP server takes. */
export function screenSize(screen: Screen, view: { innerWidth: number; innerHeight: number }): { width: number; height: number } {
  if (screen !== 'fit') {
    const [width = 1280, height = 720] = screen.split('x').map(Number)
    return { width, height }
  }
  const within = (n: number, least: number, most: number) => Math.min(Math.max(Math.round(n / 4) * 4, least), most)
  return { width: within(view.innerWidth, 640, 2560), height: within(view.innerHeight - BAR, 480, 1600) }
}
