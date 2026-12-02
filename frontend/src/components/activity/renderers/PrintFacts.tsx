import { shortId } from '../../../lib/format'
import { usePrinterName } from './prints'

/** A registry printer by name, or its id shortened while no name is known. */
export function PrinterName({ id }: { id: string }) {
  const name = usePrinterName(id)
  return name ? <>{name}</> : <span className="font-mono" title={id}>{shortId(id)}</span>
}
