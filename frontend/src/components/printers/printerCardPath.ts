/** The element id of a printer's card on the Printers page, by its registry id. */
export function printerCardId(printerId: string): string {
  return `printer-${printerId}`
}

/** The Printers page, scrolled to one printer's card. */
export function printerCardPath(printerId: string): string {
  return `/printers#${printerCardId(printerId)}`
}
