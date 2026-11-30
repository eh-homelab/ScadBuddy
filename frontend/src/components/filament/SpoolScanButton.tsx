import { XIcon } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import { postTagRead, type NdefRecord, type Spool, type TagReadResult } from '../../api/filament'
import type { Reading } from '../../lib/webNfc'
import { ScanButton } from '../flows/widgets/ScanButton'
import { reasonOf } from './identify/reason'
import { UnknownTag } from './identify/UnknownTag'
import { usable } from './identify/usable'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** A 4-byte UID with no NDEF records, as a Bambu tag's side gives: a browser reads no more of it. */
const bambuSide = (uid: string, records: NdefRecord[]) => records.length === 0 && uid.replace(/[^0-9a-f]/gi, '').length === 8

/**
 * #9030 — a search or code box (`children`) with the shared Scan button (`ScanButton`). A read
 * of a label, a barcode or a tag's code goes to `onRead` as its text. A tag that holds no code
 * is looked up (`POST /filament/tags/reads`): a tag on a spool goes to `onSpool`, and a tag no
 * spool holds offers a new spool (`UnknownTag`), as `IdentifySpool` does. The newest read wins.
 */
export function SpoolScanButton({
  onRead,
  onSpool,
  large,
  small,
  className,
  children,
}: {
  onRead: (text: string) => void
  onSpool: (spool: Spool) => void
  large?: boolean
  small?: boolean
  className?: string
  children: ReactNode
}) {
  const [unknown, setUnknown] = useState<{ key: number; uid: string; records: NdefRecord[]; result: TagReadResult } | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const reads = useRef(0)

  function newRead(): number {
    setUnknown(null)
    setSaid(null)
    return (reads.current += 1)
  }

  async function tagRead({ uid, records }: Reading) {
    const mine = newRead()
    let result: TagReadResult
    try {
      result = await postTagRead({ uid: uid || null, tag_type: null, records })
    } catch (cause) {
      if (mine === reads.current) setSaid(`ScadBuddy could not look up the tag: ${reasonOf(cause, 'try the tag again')}.`)
      return
    }
    if (mine !== reads.current) return
    if (result.next === 'open_spool' && result.spool) {
      const found = usable(result.spool)
      return typeof found === 'string' ? setSaid(found) : onSpool(found)
    }
    if (result.next === 'open_code' && result.resolved) return onRead(result.resolved.code)
    // Without the app, one side of a Bambu tag is a bare UID: making a spool for it could duplicate one.
    if (result.next === 'bind_or_create' && bambuSide(uid, records)) return setSaid('This side of the Bambu tag is on no spool yet. Tap the other side, or scan the label.')
    if (result.next === 'bind_or_create') return setUnknown({ key: mine, uid, records, result })
    setSaid('This tag has no serial number. Scan the label, or type the code.')
  }

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <ScanButton
        large={large}
        small={small}
        onRead={(text) => {
          newRead()
          onRead(text)
        }}
        onTag={(reading) => void tagRead(reading)}
      >
        {children}
      </ScanButton>
      {said && (
        <p role="alert" className="text-[13px] text-warn">
          {said}
        </p>
      )}
      {unknown && (
        <div role="group" aria-label="New tag" className="relative rounded-xl border border-border bg-muted/40 p-3 pr-11 text-sm">
          <Button type="button" variant="ghost" size="icon" aria-label="Close" className="absolute top-1.5 right-1.5" onClick={() => setUnknown(null)}>
            <XIcon />
          </Button>
          <UnknownTag
            key={unknown.key}
            uid={unknown.uid}
            records={unknown.records}
            result={unknown.result}
            onMade={(spool) => {
              setUnknown(null)
              onSpool(spool)
            }}
            onPickByHand={() => setUnknown(null)}
          />
        </div>
      )}
    </div>
  )
}
