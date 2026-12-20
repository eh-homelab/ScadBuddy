/**
 * #9030 — whether core answered 404 on the devices routes: known once per page load, so a new scan button starts without the phone's ways.
 * #9041 — the same for the photo routes (`api/scan.ts` `storeScanImage`), so a new scan button starts without "Attach a photo".
 */
let missing = false
let photos = false

export const devicesMissing = () => missing
export const markDevicesMissing = () => {
  missing = true
}
export const photosMissing = () => photos
export const markPhotosMissing = () => {
  photos = true
}
/** Test only: forget that core served no devices or photo routes. */
export const resetDevicesMissingForTests = () => {
  missing = false
  photos = false
}
