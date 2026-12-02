import { useEffect, useState } from 'react'
import { ApiError } from '../../../../api/client'
import { getSpool, postTagRead, type Spool } from '../../../../api/filament'
import { answerRead, rowKeyOf, setRow, type Batch, type BatchRow } from '../../../../lib/batchScan'
import { RgbaSwatch } from '../../RgbaSwatch'
import { candidatesOf } from '../candidates'
import { rowCode, rowKind, rowLabel, tagSpool } from './rowText'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { cn } from '@/lib/utils'

/** The spool's type: its material and subtype names. */
const typeOf = (spool: Spool) => [spool.names?.material, spool.names?.subtype].filter(Boolean).join(' ')

/** One row of the review: a check box, what the read is with its details, its candidate and its marks. */
export function BatchRowView({
  row,
  selected,
  onSelect,
  onUpdate,
}: {
  row: BatchRow
  selected: boolean
  onSelect(on: boolean): void
  onUpdate(fn: (batch: Batch) => Batch): void
}) {
  const kind = rowKind(row)
  const label = rowLabel(row)
  return (
    <li className={cn('flex gap-3 px-3 py-2.5', selected && 'bg-primary/5')}>
      <Checkbox className="mt-1" checked={selected} onCheckedChange={(on) => onSelect(on === true)} aria-label={label} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {kind === 'spool' ? <SpoolLine row={row} /> : <p className="font-medium break-words">{label}</p>}
        {kind === 'new_tag' && <TagLine row={row} />}
        {kind === 'place' && <p className="text-muted-foreground">A place</p>}
        {kind === 'failed' && <p className="text-warn">{row.error}</p>}
        {kind === 'new_tag' && row.candidate === 'open' && <Candidate row={row} onUpdate={onUpdate} />}
        {row.marks.length > 0 && (
          <ul aria-label="Done" className="flex flex-wrap gap-1.5">
            {row.marks.map((mark) => (
              <li key={`${mark.kind}:${mark.at}:${mark.text}`} className={cn('rounded-full px-2 py-0.5 text-[12px]', mark.kind === 'refused' ? 'bg-warn/15 text-warn' : 'bg-muted text-foreground')}>
                {mark.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  )
}

/** A spool: its code, type, colour, place and grams left. A row from a code holds no spool yet, so it is read here. */
function SpoolLine({ row }: { row: BatchRow }) {
  const [loaded, setLoaded] = useState<Spool | null>(null)
  const spool = row.result?.spool ?? loaded
  useEffect(() => {
    if (row.result?.spool || !row.spoolId) return
    let alive = true
    getSpool(row.spoolId).then(
      (one) => alive && setLoaded(one),
      () => undefined,
    )
    return () => {
      alive = false
    }
  }, [row.result?.spool, row.spoolId])
  const code = rowCode(row) ?? (spool ? `S-${spool.number}` : null)
  const colour = spool?.colour_name ?? spool?.rgba ?? null
  return (
    <>
      <p className="font-medium">
        {code} {spool ? `Spool #${spool.number}` : ''}
        {spool && typeOf(spool) ? <span className="font-normal">, {typeOf(spool)}</span> : null}
      </p>
      {spool && (
        <p className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
          {spool.rgba && <RgbaSwatch rgba={spool.rgba} size="sm" />}
          {[colour, spool.names?.location ?? 'No place', spool.grams_left != null ? `${spool.grams_left} g left` : null].filter(Boolean).join(', ')}
        </p>
      )}
    </>
  )
}

/** A tag no spool holds: what the tag says of its spool. */
function TagLine({ row }: { row: BatchRow }) {
  const { colour } = tagSpool(row)
  return (
    <p className="flex items-center gap-2 text-muted-foreground">
      {colour && <RgbaSwatch rgba={colour} size="sm" />}
      {row.reads.find((one) => one.uid)?.uid ? `Tag ${row.reads.find((one) => one.uid)!.uid}` : 'A new tag'}
    </p>
  )
}

/** The best-ranked spool the tag may belong to: bind the tag to it, or hide it. */
function Candidate({ row, onUpdate }: { row: BatchRow; onUpdate(fn: (batch: Batch) => Batch): void }) {
  const best = candidatesOf(row.result)[0]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!best) return null
  const read = row.reads.find((one) => one.uid)

  async function accept() {
    if (!read || !best) return
    setBusy(true)
    setError(null)
    try {
      const result = await postTagRead({ uid: read.uid, tag_type: null, records: read.records ?? [], bind_spool_id: best.spool_id })
      const key = rowKeyOf(result, read.uid, null)
      onUpdate((now) => setRow(answerRead(now, read, result, null, null), key, { candidate: 'accepted' }))
    } catch (cause) {
      setError(`The tag was not bound: ${cause instanceof ApiError ? cause.detail : 'try again'}.`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-dashed border-border p-2">
      <p>May be spool #{best.number}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy || !read} onClick={() => void accept()}>
          This is #{best.number}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onUpdate((now) => setRow(now, row.key, { candidate: 'hidden' }))}>
          Not this one
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
