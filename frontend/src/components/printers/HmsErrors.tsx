import type { PrinterNow } from '../../api/types'
import { cn } from '@/lib/utils'

type HmsError = NonNullable<PrinterNow['hms']>[number]

/** One HMS error: its text, and its code. The one place that shows an error's text. */
export function HmsErrorItem({ error }: { error: HmsError }) {
  return (
    <>
      {error.description ?? 'No description from Bambuddy'}{' '}
      <span className="sb-num text-muted-foreground/70">HMS {error.code}</span>
    </>
  )
}

export function HmsErrors({ printer, testId }: { printer: PrinterNow; testId?: string }) {
  const hms = printer.hms ?? []
  if (hms.length === 0) return null
  return (
    <ul
      className={cn('mt-1.5 space-y-0.5 text-xs', printer.activity === 'paused' ? 'text-warn' : 'text-muted-foreground')}
      aria-label={`${printer.name} errors`}
      data-testid={testId}
    >
      {hms.map((error, index) => (
        <li key={`${index}-${error.code}`}>
          <HmsErrorItem error={error} />
        </li>
      ))}
    </ul>
  )
}
