import type { Settings } from '../api/types'
import { safeHttpUrl } from './safeUrl'

/** The trace id of a W3C `traceparent`: its second of exactly four fields, 32 hex, not all zeros. */
export function traceIdOf(traceparent: string | null | undefined): string | null {
  if (!traceparent) return null
  const fields = traceparent.split('-')
  if (fields.length !== 4) return null
  const id = fields[1]!
  return /^[0-9a-f]{32}$/i.test(id) && !/^0+$/.test(id) ? id : null
}

/** The trace's page from the `trace_url_template` setting; null when any part is unknown or the URL is not http(s). */
export function traceUrl(settings: Settings | undefined, traceparent: string | null | undefined): string | null {
  const id = traceIdOf(traceparent)
  const template = settings?.trace_url_template
  if (!id || !template) return null
  return safeHttpUrl(template.replaceAll('{trace_id}', id))
}
