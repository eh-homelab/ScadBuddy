import { SpanStatusCode, trace, type Attributes } from '@opentelemetry/api'
import { TRACER_NAME } from './tracerName'

/**
 * #9097 — one browser tag read as an `nfc.read` span, with the attribute names of the app's own
 * span (`app/ScadBuddy/Platforms/Android/NfcBridge.cs` `Record`): `nfc.kind`, `nfc.outcome`,
 * `nfc.ndef.records`, `nfc.mifare.blocks`, and `nfc.error.kind` on a failure. Counts and names
 * only: never a UID, a serial number or the tag's data.
 */
export interface NfcRead {
  kind: 'ndef' | 'mifare_classic'
  outcome: 'complete' | 'partial' | 'error'
  records?: number
  blocks?: number
  /** A fixed name (a DOMException's `name`, or this page's own), never a message. */
  error?: string
}

export function recordNfcRead(read: NfcRead): void {
  const attributes: Attributes = { 'nfc.kind': read.kind, 'nfc.outcome': read.outcome }
  if (read.records !== undefined) attributes['nfc.ndef.records'] = read.records
  if (read.blocks !== undefined) attributes['nfc.mifare.blocks'] = read.blocks
  if (read.error) attributes['nfc.error.kind'] = read.error
  const span = trace.getTracer(TRACER_NAME).startSpan('nfc.read', { attributes })
  if (read.outcome === 'error') span.setStatus({ code: SpanStatusCode.ERROR })
  span.end()
}
