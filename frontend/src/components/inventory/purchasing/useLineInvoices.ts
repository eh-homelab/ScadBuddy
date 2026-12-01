import { readLineInvoices, type LineInvoices } from '../../../api/purchasing'
import { useAsync, type AsyncState } from '../../../lib/useAsync'

/**
 * The invoices of the lines, in one batch read (`readLineInvoices`), for `BoughtOn`. It reads
 * again when the set of lines changes; no lines read nothing.
 */
export function useLineInvoices(lineIds: readonly string[]): AsyncState<LineInvoices> {
  const ids = [...new Set(lineIds)].sort()
  return useAsync(() => (ids.length ? readLineInvoices(ids) : Promise.resolve(new Map())), [ids.join(',')])
}
