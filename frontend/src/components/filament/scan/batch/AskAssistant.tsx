import { ArrowLeftIcon, RotateCwIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAssistantOpener } from '../../../../agent/chat/opener'
import { ApiError } from '../../../../api/client'
import { startScanBatch, type ScanBatchRow } from '../../../../api/scanBatch'
import { addMark, type Batch, type BatchRow } from '../../../../lib/batchScan'
import { rowCode, rowLabel } from './rowText'
import { Button } from '@/components/ui/button'

/** A row as the assistant gets it: its code, spool, tag UIDs, label, and what a tag holds. */
function wireRow(row: BatchRow): ScanBatchRow {
  const tag = row.result?.spool ? null : ((row.result?.bambu ?? row.result?.decoded ?? null) as Record<string, unknown> | null)
  return {
    code: rowCode(row)?.slice(0, 64) ?? null,
    spool_id: row.spoolId,
    tag_uids: [...new Set(row.reads.map((one) => one.uid).filter((uid): uid is string => !!uid))].slice(0, 4),
    summary: rowLabel(row).slice(0, 500),
    tag,
  }
}

/**
 * #9484 — Ask the assistant: the selected rows go to a new assistant session as data, as soon as
 * the person picks the action; the panel opens on it and each row is marked.
 */
export function AskAssistant({ batch, keys, onUpdate, onDone }: { batch: Batch; keys: string[]; onUpdate(fn: (batch: Batch) => Batch): void; onDone(): void }) {
  const opener = useAssistantOpener()
  const [state, setState] = useState<'sending' | 'sent' | 'failed'>('sending')
  const [error, setError] = useState<string | null>(null)
  // The rows as they were when the person asked; later reads do not join this session.
  const [rows] = useState(() => batch.rows.filter((row) => keys.includes(row.key)))

  const send = useCallback(async () => {
    setState('sending')
    setError(null)
    try {
      const { session_id } = await startScanBatch(rows.map(wireRow))
      onUpdate((now) => addMark(now, rows.map((row) => row.key), { kind: 'assistant', text: 'Sent to the assistant', at: new Date().toISOString() }))
      opener?.openSession(session_id)
      setState('sent')
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.detail : 'The assistant could not start. Try again.')
      setState('failed')
    }
  }, [onUpdate, opener, rows])

  // Once, when the action opens: the person already asked.
  const asked = useRef(false)
  useEffect(() => {
    if (asked.current) return
    asked.current = true
    void send()
  }, [send])

  return (
    <section aria-labelledby="ask-assistant" className="flex flex-col gap-3">
      <h2 id="ask-assistant" className="text-base font-medium">
        Ask the assistant
      </h2>
      {state === 'sending' && <p role="status">Starting a session with {rows.length === 1 ? '1 item' : `${rows.length} items`}…</p>}
      {state === 'sent' && <p role="status">The assistant has the list. {opener ? 'Its panel is open.' : 'Open the assistant to see the session.'}</p>}
      {state === 'failed' && (
        <>
          <p role="alert" className="text-warn">
            {error}
          </p>
          <Button type="button" variant="outline" className="h-11 self-start" onClick={() => void send()}>
            <RotateCwIcon /> Try again
          </Button>
        </>
      )}
      <Button type="button" variant={state === 'sent' ? 'default' : 'ghost'} className="h-11 self-start" disabled={state === 'sending'} onClick={onDone}>
        <ArrowLeftIcon /> Back to the batch
      </Button>
    </section>
  )
}
