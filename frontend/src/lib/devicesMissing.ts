/** #9030 — whether core answered 404 on the devices routes: known once per page load, so a new scan button starts without the phone's ways. */
let missing = false

export const devicesMissing = () => missing
export const markDevicesMissing = () => {
  missing = true
}
/** Test only: forget that core served no devices routes. */
export const resetDevicesMissingForTests = () => {
  missing = false
}
