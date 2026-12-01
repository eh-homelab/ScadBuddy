import { ImageUpIcon, XIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import type { NdefRecord, Spool, TagReadResult } from '../../api/filament'
import { decodeScan, storeScanImage, type CodeScan } from '../../api/scan'
import { parseRead } from '../../lib/scanRead'
import { devicesMissing, markDevicesMissing, markPhotosMissing, photosMissing } from '../../lib/devicesMissing'
import { isEmbedded } from '../../lib/embed'
import { nfcSupport, type Reading } from '../../lib/webNfc'
import { ScanButton } from '../flows/widgets/ScanButton'
import { detectorClass, jpegOf } from './identify/camera'
import { PhoneRow } from './identify/PhoneRow'
import { reasonOf, withDetail } from './identify/reason'
import { bambuSide, postTap } from './identify/tapRead'
import { UnknownTag } from './identify/UnknownTag'
import { usable } from './identify/usable'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** #9041 — where the button hides: nothing on the device, the server or a phone can read a code. */
const NOTHING_READS = 'This device reads no codes or tags, and this server pairs no phones and reads no photos. Type the code.'
/** The photo route answered 404. `NOTHING_READS` says this too, so this line hides while that one shows. */
const NO_PHOTOS = 'This server reads no photos. Type the code from the label.'

/**
 * Whether a photo's failure says that this server has no photo route: a 404 on the store, or a
 * 404 with no reason or code on the decode. A decode's 404 with a reason (`image_not_found`) is
 * one photo that went missing, and the route is there.
 */
const noPhotoRoute = (cause: unknown, stored: boolean) =>
  cause instanceof ApiError && cause.status === 404 && (!stored || (cause.problem.reason === undefined && cause.problem.code === undefined))

/** The code a scan names: the first that names a thing, else the first ScadBuddy code, else the first code's text. */
const codeOf = (scan: CodeScan) => scan.codes.find((one) => one.resolved)?.resolved?.code ?? scan.codes.find((one) => parseRead(one.text) !== null)?.text ?? scan.codes[0]?.text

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
 *
 * #9041 — "Attach a photo" goes last, on every device: the photo is kept (`POST /scan/images`)
 * and decoded on the server (`POST /scan/codes`), as `CodeWay`'s photo is, and its code takes
 * the path of a read, under the same newest-read rules. A 404 on the photo route takes it out
 * (`noPhotoRoute`). The button hides only when the device reads nothing itself, core pairs no phones and reads no
 * photos; then a line says why, also on a box that starts so.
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
   * on every box's mount). A 404 takes the phone's ways out.
   */
  const [phones, setPhones] = useState(!devicesMissing())
  /** Whether core serves the photo route, as the first photo learns it. A 404 takes "Attach a photo" out. */
  const [photos, setPhotos] = useState(!photosMissing())
  /** Whether the browser reads codes or tags itself, as `ScanButton` decides it. */
  const [readsItself] = useState(() => (!isEmbedded() && detectorClass() !== null) || nfcSupport() === 'ok')
  const nothingReads = !readsItself && !phones && !photos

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
      if (live(mine)) setSaid(withDetail('ScadBuddy could not look up the tag', reasonOf(cause, 'try the tag again')))
      return
    }
    take(uid, records, tapped.result, tapped.blocks, mine)
  }

  /** The phone's label scan: the first code that names a thing, or the first code's text. */
  function phoneCodes(scan: CodeScan, mine: number) {
    if (!live(mine)) return
    const code = codeOf(scan)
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
      }}
    />
  )

  /** A photo of the label, read on the server: its code goes the way of a read, and the scanner closes. */
  async function readPhoto(file: File, close: () => void) {
    const mine = newRead()
    let scan: CodeScan
    let stored = false
    try {
      const { key } = await storeScanImage(await jpegOf(file))
      stored = true
      scan = await decodeScan({ key, source: 'file', location: null })
    } catch (cause) {
      // The core area is off: no photo route on this server.
      if (noPhotoRoute(cause, stored)) {
        markPhotosMissing()
        if (!mounted.current) return
        setPhotos(false)
        // Where that was the last way to read, the line under the box says why instead.
        if (live(mine) && (readsItself || !devicesMissing())) setSaid(NO_PHOTOS)
      } else if (live(mine)) setSaid(cause instanceof ApiError ? withDetail('The photo did not go through', cause.detail) : reasonOf(cause, 'The photo did not go through. Try again.'))
      return
    }
    if (!live(mine)) return
    const code = codeOf(scan)
    if (code === undefined) return setSaid(scan.error ? 'The photo could not be read. Take it again, closer to the label.' : 'No label or barcode was found in the photo. Take it again, or type the code.')
    close()
    onRead(code)
  }

  /** "Attach a photo", last in the scanner. A 404 on the photo route takes it out. */
  const photoWay = (close: () => void) => <PhotoWay onPhoto={(file) => readPhoto(file, close)} />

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
        photo={photos ? photoWay : undefined}
      >
        {children}
      </ScanButton>
      {nothingReads && <p className="text-[13px] text-muted-foreground">{NOTHING_READS}</p>}
      {said && !(nothingReads && said === NO_PHOTOS) && (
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

/** The photo's button and its file input, with no `capture`: a desktop attaches a file, a phone may take one. */
function PhotoWay({ onPhoto }: { onPhoto: (file: File) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return (
    <div>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()}>
        <ImageUpIcon /> {busy ? 'Reading the photo…' : 'Attach a photo'}
      </Button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        aria-label="Photo of the label"
        className="sr-only"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (!file) return
          setBusy(true)
          void onPhoto(file).finally(() => {
            if (mounted.current) setBusy(false)
          })
        }}
      />
    </div>
  )
}

