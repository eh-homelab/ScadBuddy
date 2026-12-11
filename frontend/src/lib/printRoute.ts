/** The route a print takes: ScadBuddy's own slicer and the LAN, or Bambuddy's slicer and queue. */
export type PrintRoute = 'native' | 'bambuddy'

/**
 * #10288 — the print dialog's description for a print that slices (or a sliced file).
 * `route` is `null` until the dialog knows the route (`PrintPicker` `route`): the text
 * then names no route. Bambuddy is an optional integration, so only a print known to
 * take its route says that Bambuddy slices or queues it.
 */
export function routeDescription(route: PrintRoute | null, sliced: boolean, advanced: boolean): string {
  if (sliced) {
    return route === 'bambuddy'
      ? 'This file is sliced already. Choose the spools, and Bambuddy queues it as it is.'
      : 'This file is sliced already. Choose the spools, and it prints as it is.'
  }
  if (route === 'native') {
    // #3818 — the hot path: ScadBuddy's own slicer, and the printer over the LAN.
    return advanced
      ? 'Choose the trays, nozzles, quality and plate. ScadBuddy slices it and sends it to the printer over the LAN.'
      : 'Choose the trays, and the nozzle, bed plate and quality in the summary row. ScadBuddy slices it and sends it to the printer over the LAN.'
  }
  const choose = advanced
    ? 'Choose the spools, nozzles, quality and plate.'
    : 'Choose the spools, and the nozzle, bed plate and quality in the summary row.'
  return route === 'bambuddy' ? `${choose} ScadBuddy picks the Bambu presets, then Bambuddy slices and queues it.` : choose
}
