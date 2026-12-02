import { useCallback, useRef, useState } from 'react'
import { ApiError } from '../../../../api/client'
import { postTagRead, resolveCode, type Resolved, type TagReadResult } from '../../../../api/filament'
import { addRead, answerRead, emptyBatch, loadBatch, saveBatch, type Batch, type BatchRead } from '../../../../lib/batchScan'

/** Why a read failed, for its row. */
export function readFailure(cause: unknown): string {
  return `ScadBuddy could not look up the read: ${cause instanceof ApiError ? cause.detail : 'check the network, then retry'}.`
}

export interface BatchControl {
  batch: Batch | null
  /** Why the newest read was refused (a read of another spool while a second tag is armed). */
  refused: string | null
  start(): void
  /** One tap's answer; answers the refusal, or null when the read went in. */
  read(read: BatchRead, result: TagReadResult | null, resolved: Resolved | null, error: string | null): string | null
  /** Look the row's newest read up again. */
  retry(key: string): Promise<void>
  stop(): void
  scanMore(): void
  clear(): void
  update(fn: (batch: Batch) => Batch): void
}

/** #9484 — the scan page's batch: loaded from `localStorage` once, and saved on each change. */
export function useBatch(): BatchControl {
  const [batch, setBatch] = useState<Batch | null>(loadBatch)
  const [refused, setRefused] = useState<string | null>(null)
  // Reads land from several readers at once; each change starts from the newest batch, not a render's copy.
  const current = useRef(batch)

  const commit = useCallback((next: Batch | null) => {
    current.current = next
    saveBatch(next)
    setBatch(next)
  }, [])

  const update = useCallback(
    (fn: (batch: Batch) => Batch) => {
      if (current.current) commit(fn(current.current))
    },
    [commit],
  )

  const read = useCallback(
    (one: BatchRead, result: TagReadResult | null, resolved: Resolved | null, error: string | null) => {
      if (!current.current) return null
      const out = addRead(current.current, one, result, resolved, error)
      setRefused(out.refused)
      if (!out.refused) commit(out.batch)
      return out.refused
    },
    [commit],
  )

  const retry = useCallback(
    async (key: string) => {
      const row = current.current?.rows.find((one) => one.key === key)
      const last = row?.reads.at(-1)
      if (!last) return
      try {
        if (last.uid) {
          // The failed post recorded no tap, so this one is the tap.
          const result = await postTagRead({ uid: last.uid, tag_type: null, records: last.records ?? [] })
          update((now) => answerRead(now, last, result, null, null))
        } else if (last.code) {
          const resolved = await resolveCode(last.code)
          update((now) => answerRead(now, last, null, resolved, null))
        }
      } catch (cause) {
        update((now) => answerRead(now, last, null, null, readFailure(cause)))
      }
    },
    [update],
  )

  return {
    batch,
    refused,
    start: () => commit(emptyBatch()),
    read,
    retry,
    stop: () => update((now) => ({ ...now, phase: 'review', armedSecondTag: null })),
    scanMore: () => update((now) => ({ ...now, phase: 'collect' })),
    clear: () => {
      setRefused(null)
      commit(null)
    },
    update,
  }
}
