import { XIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { NdefRecord, Spool, TagReadResult } from '../../api/filament'
import type { CodeScan } from '../../api/scan'
import { parseRead } from '../../lib/scanRead'
import { devicesMissing, markDevicesMissing } from '../../lib/devicesMissing'
import { isEmbedded } from '../../lib/embed'
import { nfcSupport, type Reading } from '../../lib/webNfc'
import { ScanButton } from '../flows/widgets/ScanButton'
import { detectorClass } from './identify/camera'
import { PhoneRow } from './identify/PhoneRow'
import { reasonOf } from './identify/reason'
import { bambuSide, postTap } from './identify/tapRead'
import { UnknownTag } from './identify/UnknownTag'
import { usable } from './identify/usable'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'


/**
 * #9030 — a search or code box (`children`) with the shared Scan button (`ScanButton`). A read
 * of a label, a barcode or a tag's code goes to `onRead` as its text. A tag that holds no code
 * is looked up (`POST /filament/tags/reads`) through `postTap`: in the ScadBuddy app the tap's
 * MIFARE blocks go first, and the plain read follows when the server cannot decode them. A tag
 * on a spool goes to `onSpool`. A tag no spool holds offers a new spool (`UnknownTag`), as
 * `IdentifySpool` does. The paired phone's ways come first (`PhoneRow`, as `SpoolScanWay` has
 * them): its tag read takes the tag path, and its label scan the path of a read. The newest
 * read wins. A read's answer is dropped once the box left the page, or once `generation` (the
 * box's own count of keystrokes) changed after the read began: what the person typed wins.
 */
export function SpoolScanButton({
  onRead,
  onSpool,
  generation,
  large,
  small,
  className,
  children,
}: {
  onRead: (text: string) => void
  onSpool: (spool: Spool) => void
  generation?: number
  large?: boolean
  small?: boolean
  className?: string
  children: ReactNode
}) {
  const [unknown, setUnknown] = useState<{ key: number; uid: string; records: NdefRecord[]; result: TagReadResult } | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const reads = useRef(0)
  /** The box's `generation` now, and as the newest read began. */
  const generationNow = useRef(generation)
  const generationAtRead = useRef(generation)
  useEffect(() => {
    generationNow.current = generation
  }, [generation])
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  /**
   * Whether core serves the devices routes, as `PhoneRow` learns it when the scanner opens (not
   * on every box's mount). A 404 takes the phone's ways out; then the button shows only where the
   * browser reads codes or tags itself (`ScanButton` offers no photo).
   */
  const [phones, setPhones] = useState(!devicesMissing())
  /** Whether the browser reads codes or tags itself, as `ScanButton` decides it. */
  const [readsItself] = useState(() => (!isEmbedded() && detectorClass() !== null) || nfcSupport() === 'ok')

  function newRead(): number {
    setUnknown(null)
    setSaid(null)
    generationAtRead.current = generationNow.current
    return (reads.current += 1)
  }

  /** Whether read `mine` still names something: the newest read, on the page, with nothing typed since. */
  const live = (mine: number) => mounted.current && mine === reads.current && generationAtRead.current === generationNow.current

  /** What a tag read names, for read `mine`; `blocks` when the whole tag was read (the app's blocks, or the phone). */
  function take(uid: string, records: NdefRecord[], result: TagReadResult, blocks: boolean, mine: number) {
    if (!live(mine)) return
    if (result.next === 'open_spool' && result.spool) {
      const found = usable(result.spool)
      return typeof found === 'string' ? setSaid(found) : onSpool(found)
    }
    if (result.next === 'open_code' && result.resolved) return onRead(result.resolved.code)
    // Without the app's blocks, one side of a Bambu tag is a bare UID: making a spool for it could duplicate one.
    if (result.next === 'bind_or_create' && !blocks && bambuSide(uid, records)) return setSaid('This side of the Bambu tag is on no spool yet. Tap the other side, or scan the label.')
    if (result.next === 'bind_or_create' && uid) return setUnknown({ key: mine, uid, records, result })
    setSaid('This tag has no serial number. Scan the label, or type the code.')
  }

  async function tagRead({ uid, records }: Reading) {
    const mine = newRead()
    let tapped: Awaited<ReturnType<typeof postTap>>
    try {
      tapped = await postTap(uid, records)
    } catch (cause) {
      if (live(mine)) setSaid(`ScadBuddy could not look up the tag: ${reasonOf(cause, 'try the tag again')}.`)
      return
    }
    take(uid, records, tapped.result, tapped.blocks, mine)
  }

  /** The phone's label scan: the first code that names a thing, or the first code's text. */
  function phoneCodes(scan: CodeScan, mine: number) {
    if (!live(mine)) return
    const code = scan.codes.find((one) => one.resolved)?.resolved?.code ?? scan.codes.find((one) => parseRead(one.text) !== null)?.text ?? scan.codes[0]?.text
    if (code === undefined) return setSaid(scan.error ? 'The phone could not read the label. Scan it again, closer.' : 'The phone found no code on the label. Scan it again, or type the code.')
    onRead(code)
  }

  function phoneSaid(message: string, mine: number) {
    if (live(mine)) setSaid(message)
  }

  /** The paired phone's ways, first in the scanner. A 404 on the devices routes takes them out. */
  const phoneWays = (close: () => void) => (
    <PhoneRow
      onStart={newRead}
      // The phone read the whole tag (core loads it): there is no unseen side.
      onTag={(result, mine) => {
        close()
        take(result.tag?.tag_uid ?? '', [], result, true, mine)
      }}
      onCodes={(scan, mine) => {
        close()
        phoneCodes(scan, mine)
      }}
      onFail={phoneSaid}
      onMissing={() => {
        markDevicesMissing()
        setPhones(false)
        // With no reader of its own, the button goes: say why once.
        if (!readsItself) setSaid('This device reads no codes or tags, and this server pairs no phones. Type the code.')
      }}
    />
  )

  return (
    <div
      className={cn('flex flex-col gap-2', className)}
      // Enter on a button clicks it: a quick find's list must not take that Enter as a pick.
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) event.stopPropagation()
      }}
    >
      <ScanButton
        large={large}
        small={small}
        onRead={(text) => {
          newRead()
          onRead(text)
        }}
        onTag={(reading) => void tagRead(reading)}
        lead={phones ? phoneWays : undefined}
      >
        {children}
      </ScanButton>
      {said && (
        <p role="alert" className="text-[13px] text-warn">
          {said}
        </p>
      )}
      {unknown && (
        <div
          role="group"
          aria-label="New tag"
          className="relative rounded-xl border border-border bg-muted/40 p-3 pr-11 text-sm"
          // Keys stay in the card: a quick find's list must not take Enter or the arrows, and Enter in
          // a field submits no outer form (the box's own). Escape still closes a dialog.
          onKeyDown={(event) => {
            if (event.key === 'Escape') return
            event.stopPropagation()
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
          }}
        >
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

