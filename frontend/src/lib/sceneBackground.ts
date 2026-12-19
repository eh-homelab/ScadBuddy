/** The page's background colour (`--sb-bg`), for a 3D scene drawn on it. */
export function sceneBackground(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--sb-bg').trim() || '#0b0e13'
}
