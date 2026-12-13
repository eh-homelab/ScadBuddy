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

/**
 * #10295 — what the dialog says after a Print whose answer never arrived (`useRunPrint`
 * `unanswered`): where to look before printing again. `handedOver` is a run on one of
 * Bambuddy's virtual printers, whose file goes to Bambuddy. Only a print known to take
 * Bambuddy's route, or to hand its file to Bambuddy, names Bambuddy; an unknown route
 * names no place.
 */
export function unansweredAdvice(route: PrintRoute | null, handedOver: boolean): string {
  if (handedOver) {
    return 'The file may still have reached Bambuddy. Look for it there before printing again, or it may print twice.'
  }
  if (route === 'native') {
    return "The print may still have started. Check the printer and ScadBuddy's queue before printing again, or it may print twice."
  }
  if (route === 'bambuddy') {
    return "The print may still have been queued. Check Bambuddy's queue before printing again, or it may print twice."
  }
  return 'The print may still have been sent. Check whether it started before printing again, or it may print twice.'
}
