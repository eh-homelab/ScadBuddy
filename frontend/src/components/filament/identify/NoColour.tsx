import { cn } from '@/lib/utils'

/** A dashed ring where a spool has no colour yet, as large as the swatch it stands in for (32 px by default). */
export function NoColour({ className }: { className?: string }) {
  return <span aria-hidden="true" className={cn('size-8 shrink-0 rounded-full border-2 border-dashed', className)} />
}
