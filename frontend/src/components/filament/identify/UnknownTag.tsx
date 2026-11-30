import { useEffect, useRef } from 'react'
import type { NdefRecord, Spool, TagReadResult } from '../../../api/filament'
import { DefinedFields } from '../../entities/DefinedFields'
import { useSpoolFromTag } from '../scan/useSpoolFromTag'
import { Button } from '@/components/ui/button'

/**
 * A tag no spool holds: make a spool from its draft (with the spool's required properties) and
 * bind the tag, as the scan page does (`useSpoolFromTag`). A failed bind keeps the made spool,
 * and "Bind to spool #N" binds that one: a retry makes no second spool. A phone read binds by
 * its UID alone: core keeps what the phone read.
 */
export function UnknownTag({ uid, records, result, onMade, onPickByHand }: { uid: string; records: NdefRecord[]; result: TagReadResult; onMade: (spool: Spool) => void; onPickByHand: () => void }) {
  const { schema, defined, setDefined, fieldErrors, made, busy, error, create } = useSpoolFromTag(uid, records, result.draft)
  /** Whether the card is still on the page: a spool made after the person moved on (another way, a suggestion) names nothing. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function make() {
    const bound = await create()
    if (bound?.spool && mounted.current) onMade(bound.spool)
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-[13px] font-medium">This tag is not on a spool yet.</p>
      {!made && result.draft && <DefinedFields schema={schema} values={defined} onChange={setDefined} errors={fieldErrors} />}
      <div className="flex flex-wrap items-center gap-2">
        {(made || result.draft) && (
          <Button type="button" size="sm" disabled={busy} onClick={() => void make()}>
            {made ? `Bind to spool #${made.number}` : 'Make a spool from this tag'}
          </Button>
        )}
        <Button type="button" size="sm" variant="link" className="px-0" onClick={onPickByHand}>
          Pick it by hand
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
