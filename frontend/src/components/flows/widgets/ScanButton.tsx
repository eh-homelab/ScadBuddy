import { NfcIcon, ScanQrCodeIcon, XIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CameraReader } from '../../filament/identify/CameraReader'
import { detectorClass, QR_FORMATS, type BarcodeDetectorClass } from '../../filament/identify/camera'
import { isEmbedded } from '../../../lib/embed'
import { parseRead, readTexts } from '../../../lib/scanRead'
import { NfcSession, nfcRefusal, nfcSupport, type Reading } from '../../../lib/webNfc'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * #8550 — a field (`children`) with a Scan button beside it. The button offers what the device
 * has: the rear camera, read on the device by `BarcodeDetector` (`CameraReader`; none in iOS
 * Safari or inside Bambuddy's frame), and Web NFC (`lib/webNfc.ts`, which the ScadBuddy app's
 * web view gives the page too). Both listen at once; the first read closes the scanner and
 * goes to `onRead` as its text. With neither, the field shows alone, and a scanner that types
 * (a keyboard wedge) still works in it.
 *
 * #9030 — with `onTag`, a tag with no text record goes to `onTag` whole (its serial number and
 * records), so the caller can look the tag up and offer a new spool for an unknown one. Without
 * it, such a tag says it holds no code. `small` fits a compact search box.
 * `lead` (the paired phone's ways) goes first in the scanner, and with it the button shows on
 * every device; it gets the function that closes the scanner.
 *
 * #9041 — `photo` (the caller's "Attach a photo") goes after the device's own ways. With it the
 * button also shows on every device, and the scanner's line for a browser with no camera reader
 * points at the photo.
 */
export function ScanButton({
  onRead,
  onTag,
  lead,
  photo,
  large,
  small,
  children,
}: {
  onRead: (text: string) => void
  onTag?: (reading: Reading) => void
  lead?: (close: () => void) => ReactNode
  photo?: (close: () => void) => ReactNode
  large?: boolean
  small?: boolean
  children: ReactNode
}) {
  const [Detector] = useState(() => (isEmbedded() ? null : detectorClass()))
  const [nfc] = useState(() => nfcSupport() === 'ok')
  const [open, setOpen] = useState(false)
  // With nothing to read with, no button; the field keeps its place in the tree, so it never remounts.
  const offered = Detector !== null || nfc || lead !== undefined || photo !== undefined
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">{children}</div>
        {offered && (
          <Button
            type="button"
            variant={open ? 'secondary' : 'outline'}
            aria-expanded={open}
            size={small ? 'sm' : 'default'}
            className={cn('shrink-0', large ? 'h-16 px-5 text-base' : !small && 'h-11')}
            onClick={() => setOpen((was) => !was)}
          >
            <ScanQrCodeIcon /> Scan
          </Button>
        )}
      </div>
      {offered && open && (
        <Scanner
          Detector={Detector}
          nfc={nfc}
          lead={lead?.(() => setOpen(false))}
          photo={photo?.(() => setOpen(false))}
          onRead={(text) => {
            setOpen(false)
            onRead(text)
          }}
          onTag={
            onTag &&
            ((reading) => {
              setOpen(false)
              onTag(reading)
            })
          }
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  )
}

function Scanner({
  Detector,
  nfc,
  lead,
  photo,
  onRead,
  onTag,
  onClose,
}: {
  Detector: BarcodeDetectorClass | null
  nfc: boolean
  lead?: ReactNode
  photo?: ReactNode
  onRead: (text: string) => void
  onTag?: (reading: Reading) => void
  onClose: () => void
}) {
  const [camera, setCamera] = useState(Detector !== null)
  const [cameraSaid, setCameraSaid] = useState<string | null>(null)
  const [nfcSaid, setNfcSaid] = useState<string | null>(null)
  const read = useRef(onRead)
  const tag = useRef(onTag)
  useEffect(() => {
    read.current = onRead
    tag.current = onTag
  }, [onRead, onTag])

  useEffect(() => {
    if (!nfc) return
    const session = new NfcSession()
    const off = session.onReading((reading) => {
      const texts = readTexts(reading.records)
      // A tag with no text at all is the caller's to look up; any text still goes to `onRead`.
      if (texts.length === 0 && tag.current) return tag.current(reading)
      const text = texts.find((one) => parseRead(one) !== null) ?? texts[0]
      if (text === undefined) setNfcSaid('This tag holds no code. Hold a label’s tag to the phone, or type the code.')
      else read.current(text)
    })
    const offError = session.onReadingError(() => setNfcSaid('This tag could not be read. Hold it to the phone again.'))
    session.start().catch((cause: unknown) => setNfcSaid(nfcRefusal(cause)))
    return () => {
      off()
      offError()
      session.stop()
    }
  }, [nfc])

  return (
    <div
      role="group"
      aria-label="Scanner"
      className="relative flex flex-col gap-2 rounded-xl border border-border bg-muted/40 p-3 pr-11 text-sm"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
      }}
    >
      <Button type="button" variant="ghost" size="icon" aria-label="Close the scanner" className="absolute top-1.5 right-1.5" onClick={onClose}>
        <XIcon />
      </Button>
      {lead}
      {camera && Detector && (
        <CameraReader
          Detector={Detector}
          formats={QR_FORMATS}
          onRead={(raw) => read.current(raw)}
          onStop={() => (nfc ? setCamera(false) : onClose())}
          onFail={(reason) => {
            setCamera(false)
            setCameraSaid(reason)
          }}
        />
      )}
      {!Detector && (
        <p className="text-muted-foreground">
          {noReaderLine(nfc, photo != null)}
        </p>
      )}
      {cameraSaid && <p className="text-warn">{cameraSaid}</p>}
      {nfc && (
        <p className="flex items-center gap-2">
          <span className="relative flex size-4 items-center justify-center" aria-hidden="true">
            {!nfcSaid && <span className="absolute inset-0 rounded-full bg-primary/40 motion-safe:animate-ping" />}
            <NfcIcon className="relative size-4" />
          </span>
          {camera ? 'Or hold a tag to the phone.' : 'Hold a tag to the phone.'}
        </p>
      )}
      {nfcSaid && (
        <p role="alert" className="text-warn">
          {nfcSaid}
        </p>
      )}
      {photo}
    </div>
  )
}

/** The scanner's line where the browser has no camera reader: what is left to read with. */
function noReaderLine(nfc: boolean, photo: boolean): string {
  if (nfc) return photo ? 'This browser cannot read codes with the camera. Hold a tag to the phone, attach a photo of the label, or type the code.' : 'This browser cannot read codes with the camera. Hold a tag to the phone, or type the code.'
  return photo ? 'This browser reads no codes or tags. Attach a photo of the label, or type the code.' : 'This browser reads no codes or tags. Use the ScadBuddy app on a phone, or type the code.'
}
