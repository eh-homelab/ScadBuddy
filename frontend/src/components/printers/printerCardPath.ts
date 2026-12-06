/** The element id of a printer's card on the Printers page, by its registry id. */
export function printerCardId(printerId: string): string {
  return `printer-${printerId}`
}

/** The Printers page with one printer selected; the id is encoded, as a registry id may hold characters a path does not. */
export function printerCardPath(printerId: string): string {
  return `/printers/${encodeURIComponent(printerId)}`
}
