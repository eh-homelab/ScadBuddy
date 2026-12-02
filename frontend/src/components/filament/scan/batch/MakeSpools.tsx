import { ArrowLeftIcon, PackagePlusIcon } from 'lucide-react'
import { useState } from 'react'
import type { TagReadResult } from '../../../../api/filament'
import { answerRead, rowKeyOf, setRow, type Batch, type BatchRow } from '../../../../lib/batchScan'
import { useAsync } from '../../../../lib/useAsync'
import { entityApi, type PropertyValue } from '../../../entities/api'
import { DefinedFields } from '../../../entities/DefinedFields'
import { propertiesPatch } from '../../../entities/definedProperties'
import { NewTag } from '../NewTag'
import { applyRows, canMake, makeSpools, needsType } from './batchSpools'
import { plural, rowLabel } from './rowText'
import { Button } from '@/components/ui/button'

/**
 * #9484 — Make spools: one form of the spool properties for every row, then a spool from each
 * new tag among `keys` whose draft names a spool type. A tag with no type, or whose create was
 * refused, offers its New tag card here, where the person picks the type or the spool. The
 * other actions show this first when their selection holds new tags (`doneLabel` names the
 * step after it).
 */
export function MakeSpools({
  batch,
  keys,
  onUpdate,
  onDone,
  doneLabel = 'Back to the batch',
}: {
  batch: Batch
  keys: string[]
  onUpdate(fn: (batch: Batch) => Batch): void
  onDone(): void
  doneLabel?: string
}) {
  const schema = useAsync(() => entityApi.propertySchema('spool'), []).data?.schema ?? {}
  const [defined, setDefined] = useState<Record<string, PropertyValue | undefined>>({})
  const [busy, setBusy] = useState(false)
  const [ran, setRan] = useState(false)
  const rows = batch.rows.filter((row) => keys.includes(row.key))
  const makeable = rows.filter(canMake)
  const maybe = makeable.filter((row) => row.candidate === 'open')
  // A row whose create this action tried and refused, or that names no type, gets its card.
  const stuck = rows.filter((row) => !row.spoolId && (needsType(row) || (ran && canMake(row))))

  async function make() {
    setBusy(true)
    try {
      const done = await makeSpools(batch, keys, propertiesPatch(schema, {}, defined))
      onUpdate((now) => applyRows(now, done, keys))
      setRan(true)
    } finally {
      setBusy(false)
    }
  }

  const bound = (row: BatchRow, result: TagReadResult) => {
    const read = row.reads.find((one) => one.uid)!
    onUpdate((now) => setRow(answerRead(now, read, result, null, null), rowKeyOf(result, read.uid, null), { candidate: row.candidate === 'open' ? 'hidden' : row.candidate }))
  }

  return (
    <section aria-labelledby="make-spools" className="flex flex-col gap-4">
      <h2 id="make-spools" className="text-base font-medium">
        Make spools
      </h2>
      {makeable.length > 0 && !ran && (
        <>
          <p className="text-muted-foreground">Each spool is made full: its grams left are the weight on its label.</p>
          <DefinedFields schema={schema} values={defined} onChange={setDefined} />
          {maybe.length > 0 ? (
            <div role="group" aria-label="Check the tags first" className="flex flex-col gap-2 rounded-lg border border-warn/40 p-3">
              <p>
                {`Make ${plural(makeable.length, 'new spool', 'new spools')}; ${maybe.length} may be spools you have.`}
              </p>
              <p className="text-muted-foreground">Go back to accept or hide each "May be spool" first, or make them all.</p>
              <Button type="button" variant="outline" className="h-11 self-start" disabled={busy} onClick={() => void make()}>
                <PackagePlusIcon /> Make them anyway
              </Button>
            </div>
          ) : (
            <Button type="button" className="h-11 self-start" disabled={busy} onClick={() => void make()}>
              <PackagePlusIcon /> {busy ? 'Making the spools…' : `Make ${plural(makeable.length, 'spool', 'spools')}`}
            </Button>
          )}
        </>
      )}
      {makeable.length === 0 && stuck.length === 0 && <p className="text-muted-foreground">Each selected tag holds a spool.</p>}
      {stuck.map((row) => (
        <StuckRow key={row.key} row={row} onBound={(result) => bound(row, result)} />
      ))}
      <Button type="button" variant={ran || makeable.length === 0 ? 'default' : 'ghost'} className="h-11 self-start" disabled={busy} onClick={onDone}>
        {doneLabel === 'Back to the batch' && <ArrowLeftIcon />} {doneLabel}
      </Button>
    </section>
  )
}

/** A tag this action cannot make by itself: why, and its New tag card on request. */
function StuckRow({ row, onBound }: { row: BatchRow; onBound(result: TagReadResult): void }) {
  const [open, setOpen] = useState(false)
  const read = row.reads.find((one) => one.uid)
  const refused = row.marks.filter((mark) => mark.kind === 'refused').at(-1)
  return (
    <div role="group" aria-label={`${rowLabel(row)}, tag ${read?.uid ?? ''}`} className="flex flex-col gap-2 rounded-lg border border-border p-3">
      <p className="font-medium">{rowLabel(row)}</p>
      <p className={refused ? 'text-warn' : 'text-muted-foreground'}>{needsType(row) ? 'This tag names no spool type.' : refused?.text}</p>
      {!open && read && row.result && (
        <Button type="button" variant="outline" className="self-start" onClick={() => setOpen(true)}>
          Pick the type
        </Button>
      )}
      {open && read && row.result && <NewTag uid={read.uid!} records={read.records ?? []} result={row.result} onBound={onBound} />}
    </div>
  )
}
