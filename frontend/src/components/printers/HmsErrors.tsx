import { api } from '../../api/client'
import type { PrinterNow } from '../../api/types'
import { hmsSearchUrl } from '../../lib/hmsLink'
import { useAsync } from '../../lib/useAsync'
import { cn } from '@/lib/utils'

type HmsError = NonNullable<PrinterNow['hms']>[number]

/**
 * #9457 — what an HMS error says: Bambuddy's text, else Bambu Studio's (the API fills it),
 * else whether Bambu's table for the printer lists the code at all. With no table for the
 * printer (`table` false, #10952), nothing says whether the code is known.
 */
function hmsText(error: HmsError): string {
  if (error.description) return error.description
  if (error.listed) return 'Bambu gives no text for this code'
  return error.table ? 'Unknown code' : 'No Bambu text for this printer'
}

/** One HMS error: its text, its code with its module and severity, and the setting's web search for the code (#9457). */
export function HmsErrorItem({ error, searchTemplate }: { error: HmsError; searchTemplate?: string | null }) {
  const search = hmsSearchUrl(searchTemplate, error.code)
  const kind = [error.module, error.severity_label].filter(Boolean).join(', ')
  return (
    <>
      {hmsText(error)}{' '}
      <span className="sb-num text-muted-foreground/70">HMS {error.code}</span>
      {kind && <span className="text-muted-foreground/70"> ({kind})</span>}
      {search && (
        <>
          {' '}
          <a
            href={search}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
            aria-label={`Search the web for HMS ${error.code}`}
          >
            Search
          </a>
        </>
      )}
    </>
  )
}

export function HmsErrors({ printer, testId }: { printer: PrinterNow; testId?: string }) {
  const hms = printer.hms ?? []
  const settings = useAsync(() => (hms.length > 0 ? api.getSettings() : Promise.resolve(null)), [hms.length > 0]).data
  if (hms.length === 0) return null
  return (
    <ul
      className={cn('mt-1.5 space-y-0.5 text-xs', printer.activity === 'paused' ? 'text-warn' : 'text-muted-foreground')}
      aria-label={`${printer.name} errors`}
      data-testid={testId}
    >
      {hms.map((error, index) => (
        <li key={`${index}-${error.code}`}>
          <HmsErrorItem error={error} searchTemplate={settings?.hms_search_url_template} />
        </li>
      ))}
    </ul>
  )
}
