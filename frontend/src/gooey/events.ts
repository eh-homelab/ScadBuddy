/**
 * The two window events between the page and the Gooey program
 * (`tools/go/gooeypages/cmd/gooeypages/main.go` has the same names).
 */

/** The page: a printer may have changed. */
export const PRINTERS_NEWS = 'scadbuddy:printers'
/** The program: show the printer whose registry id is the event's `detail`. */
export const OPEN_PRINTER = 'scadbuddy:open-printer'
