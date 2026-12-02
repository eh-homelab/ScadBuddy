import { shortId } from '../../../lib/format'
import { usePrinterName } from './prints'

/** A registry printer by name, or its id shortened while no name is known. */
export function PrinterName({ id }: { id: string }) {
  const name = usePrinterName(id)
  return name ? <>{name}</> : <span className="font-mono" title={id}>{shortId(id)}</span>
}

export function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 text-[13px]">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}
