/** `localStorage` key an e2e sets to `1` for printer cameras that show a picture (#11644). */
const FOOTAGE_KEY = 'sb-mock-footage'

export function hasFootage(): boolean {
  try {
    return localStorage.getItem(FOOTAGE_KEY) === '1'
  } catch {
    return false
  }
}
