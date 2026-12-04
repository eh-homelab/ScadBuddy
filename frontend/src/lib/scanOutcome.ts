import type { Resolved, Spool, TagReadResult } from '../api/filament'
import type { CodeScan, ScannedCode } from '../api/scan'
import { parseRead } from './scanRead'
import { codePath, waitedCode, waitingTaskPath } from './waitingTask'

/**
 * #9825 — what one scan names, from any reader: a tag read (`POST /filament/tags/reads`, by
 * Web NFC or a paired phone) or a code scan (`POST /scan/codes`, by the camera, a photo or a
 * paired phone). `thing` is a row a code or a tag's binding names; `text` is a code that names
 * nothing; `new_tag` is a tag no spool holds; `none` is a read with nothing in it.
 */
export type ScanHit = { kind: 'thing'; resolved: Resolved } | { kind: 'text'; text: string } | { kind: 'new_tag' } | { kind: 'none' }

/** A tag read's spool, in the `/codes/{code}` shape. */
export const resolvedOfSpool = (spool: Pick<Spool, 'id' | 'number' | 'archived_at'>): Resolved => ({
  kind: 'spool',
  id: spool.id,
  code: `S-${spool.number}`,
  name: null,
  archived: spool.archived_at != null,
})

/** What a tag read names: its spool, the thing its records name, or a new tag. */
export function hitOfTagRead(result: TagReadResult): ScanHit {
  if (result.next === 'open_spool' && result.spool) return { kind: 'thing', resolved: resolvedOfSpool(result.spool) }
  if (result.next === 'open_code' && result.resolved) return { kind: 'thing', resolved: result.resolved }
  if (result.next === 'bind_or_create') return { kind: 'new_tag' }
  return { kind: 'none' }
}

/**
 * The code a code scan names: the first code that names a thing, else the first ScadBuddy code,
 * else the first code. The scan fields' Scan button (`SpoolScanButton`) reads a phone's label
 * scan by this rule too.
 */
export function scannedCodeOf(scan: Pick<CodeScan, 'codes'>): ScannedCode | undefined {
  return scan.codes.find((one) => one.resolved) ?? scan.codes.find((one) => parseRead(one.text) !== null) ?? scan.codes[0]
}

/**
 * What a code scan names. A spool or place code comes first, as a task may wait for it (#8550);
 * else the code `scannedCodeOf` picks.
 */
export function hitOfCodeScan(scan: Pick<CodeScan, 'codes'>): ScanHit {
  const code = scan.codes.find((one) => waitedCode(one.resolved) !== null) ?? scannedCodeOf(scan)
  if (!code) return { kind: 'none' }
  return code.resolved ? { kind: 'thing', resolved: code.resolved } : { kind: 'text', text: code.text }
}

/**
 * Where a scan opens by itself, or null to stay: `/x/<code>` when an open task waits for the
 * spool or place (#8550; `CodePage` shows that task first, as it does for a label's QR), and
 * `/x/<code>` for any thing when `openAtOnce` is on (#9833: `CodePage` offers the flows that
 * take the thing, else opens the thing's own page). A code that names nothing and a new tag stay.
 */
export async function scanRoute(hit: ScanHit, openAtOnce: boolean): Promise<string | null> {
  if (hit.kind !== 'thing') return null
  const code = waitedCode(hit.resolved)
  const task = code ? await waitingTaskPath(code) : null
  return task ?? (openAtOnce ? codePath(hit.resolved.code) : null)
}
