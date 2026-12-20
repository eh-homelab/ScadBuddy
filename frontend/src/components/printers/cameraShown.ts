/** #10975 — where the Printers page keeps whether the camera is shown: `shown` or `hidden`. */
export const CAMERA_SHOWN_KEY = 'scadbuddy.printers.camera'

/** Whether the printer card opens with its camera: the last choice, else hidden. */
export function readCameraShown(): boolean {
  try {
    return window.localStorage.getItem(CAMERA_SHOWN_KEY) === 'shown'
  } catch {
    return false
  }
}

export function storeCameraShown(shown: boolean): void {
  try {
    window.localStorage.setItem(CAMERA_SHOWN_KEY, shown ? 'shown' : 'hidden')
  } catch {
    // Storage refused: the choice holds until the page reloads.
  }
}
