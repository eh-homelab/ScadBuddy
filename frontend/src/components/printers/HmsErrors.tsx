import { api } from '../../api/client'
import type { PrinterNow } from '../../api/types'
import { hmsSearchUrl } from '../../lib/hmsLink'
import { useAsync } from '../../lib/useAsync'
import { cn } from '@/lib/utils'

type HmsError = NonNullable<PrinterNow['hms']>[number]

/** One HMS error: its text, its code, and the setting's web search for the code (#9457). */
export function HmsErrorItem({ error, searchTemplate }: { error: HmsError; searchTemplate?: string | null }) {
  const search = hmsSearchUrl(searchTemplate, error.code)
  return (
    <>
      {error.description ?? 'No description from Bambuddy'}{' '}
      <span className="sb-num text-muted-foreground/70">HMS {error.code}</span>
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
