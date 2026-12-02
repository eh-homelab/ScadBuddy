import { createContext, useContext } from 'react'
import type { Resolved } from '../../../api/filament'

/**
 * #8470 — the spool the Scan page opened last: by an NFC read of its tag, by a scanned code
 * that named it, or by a pick. A code that names nothing can be saved onto it (`SaveCode`).
 */
export interface ScanSpool {
  id: string
  number: number
}

export interface ScanSpoolState {
  spool: ScanSpool | null
  open: (spool: ScanSpool | null) => void
}

export const ScanSpoolContext = createContext<ScanSpoolState | null>(null)

/** The page's open spool; null outside a `ScanSpoolContext` provider. */
export function useScanSpool(): ScanSpoolState | null {
  return useContext(ScanSpoolContext)
}

/** The spool a resolved code names, or null for any other thing. */
export function spoolOfResolved(resolved: Resolved | null | undefined): ScanSpool | null {
  if (resolved?.kind !== 'spool') return null
  const number = Number(/^S-(\d+)$/.exec(resolved.code)?.[1])
  return Number.isInteger(number) && number > 0 ? { id: resolved.id, number } : null
}
