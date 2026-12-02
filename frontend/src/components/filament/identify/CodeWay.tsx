import { CameraIcon, ImageUpIcon } from 'lucide-react'
import { useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { ApiError } from '../../../api/client'
import { decodeScan, storeScanImage, type CodeScan } from '../../../api/scan'
import { scanSearchQuery, searchesSpools } from '../../../lib/scanSearch'
import { detectorClass, jpegOf, QR_FORMATS } from './camera'
import { CameraReader } from './CameraReader'
import { noPhotoRoute, reasonOf, withDetail } from './reason'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

/** A sentence that says why nothing is named, or what to do. */
export function Said({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-[13px] text-warn">
      {children}
    </p>
  )
}

/** The words of a code way: the field's label and example, and the sentence for a photo with no label of the kind. */
export interface CodeCopy {
  label: string
  placeholder: string
  noLabel: string
}

/** #8372: a text that names no thing, to search for in its place. */
export interface CodeSearch {
  search: string
}

const isSearch = (found: object): found is CodeSearch => 'search' in found && typeof found.search === 'string'

/** What the code way gives `control`: a code scan another reader made (the phone's camera) goes the photo's path. */
export interface CodeTools {
  /** Before a read: the thing named so far is no longer named, and the last sentence goes. It gives the read's number. */
  start: () => number
  /** The code scan of read `mine` (the number `start` gave), read as a photo's is. */
  takeScan: (scan: CodeScan, mine: number) => Promise<void>
  /** A sentence of read `mine` that says why nothing is named. */
  say: (text: string, mine: number) => void
}

/**
 * The code way of `IdentifySpool` and `IdentifyPlace`: a typed code, always; the camera where
 * `BarcodeDetector` exists and `camera` allows it (not in a frame); and a photo the server
 * reads (#8155), which a 404 hides. `fromText` resolves a typed or scanned text, `fromCode` the
 * code the photo's first code of `kind` names; each gives the thing, or the sentence why none.
 * `onIdentified` gets null as soon as nothing is named any more. When a lookup gives a
 * search (#8372), the way shows nothing and gives the search to `onSearch`. With `onSearch`, a
 * photo with no code of `kind` but a code that names no thing searches that code. `formats` are
 * the code formats the camera reads (a QR code by default). A lookup that answers after the way
 * has left the page is dropped: it names nothing and starts no search.
 *
 * #8758: "Attach a photo" shows on every device, beside the camera, until a 404 says the server
 * reads no photos; its file input has no `capture`, so a desktop can attach a file too. With
 * `live`, the camera opens at once, as `ScanButton`'s scanner does. `lead` (the phone's ways)
 * goes above the code field and `children` (a tag listener) under it; `control` gets `CodeTools`.
 */
export function CodeWay<T extends object>({
  kind,
  copy,
  fromText,
  fromCode,
  onIdentified,
  onSearch,
  camera: cameraAllowed,
  formats = QR_FORMATS,
  live = false,
  lead,
  children,
  onRead,
  control,
}: {
  kind: 'spool' | 'location'
  copy: CodeCopy
  fromText: (text: string) => Promise<T | string | CodeSearch>
  fromCode: (code: string) => Promise<T | string | CodeSearch>
  onIdentified: (found: T | null) => void
  onSearch?: (text: string) => void
  camera: boolean
  formats?: readonly string[]
  live?: boolean
  lead?: ReactNode
  children?: ReactNode
  /** The tools another reader of the same way calls (`lead`'s phone, `children`'s tag listener). */
  control?: Ref<CodeTools>
  /** A read of this way's own starts (a typed code, the camera, a photo): an older read of another reader is no longer the newest. */
  onRead?: () => void
}) {
  const [text, setText] = useState('')
  const [said, setSaid] = useState<string | null>(null)
  const [looking, setLooking] = useState(false)
  const [photoBusy, setPhotoBusy] = useState(false)
  const [Detector] = useState(() => (cameraAllowed ? detectorClass() : null))
  const [camera, setCamera] = useState(() => live && Detector !== null)
  const [photosOff, setPhotosOff] = useState(false)
  const photo = useRef<HTMLInputElement>(null)
  const ids = useId()
  /** Whether the way is still on the page: a late answer must not name a thing or move the person. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** Each read's number: only the newest read's answer names a thing (`ScanButton`'s first read wins, here the newest). */
  const reads = useRef(0)

  /** The answer of read `mine`: the thing, or the sentence why none, which also names none. */
  function answer(found: T | string | CodeSearch, mine: number) {
    if (!mounted.current || mine !== reads.current) return
    if (typeof found === 'string') {
      setSaid(found)
      onIdentified(null)
    } else if (isSearch(found)) {
      onIdentified(null)
      onSearch?.(found.search)
    } else onIdentified(found)
  }

  /** A new read, from another reader (`CodeTools.start`) or this way's own: nothing is named until it answers. */
  function start(): number {
    reads.current += 1
    setSaid(null)
    onIdentified(null)
    return reads.current
  }

  function begin(): number {
    const mine = start()
    onRead?.()
    return mine
  }

  async function look(raw: string) {
    setLooking(true)
    const mine = begin()
    const found = await fromText(raw)
    if (!mounted.current) return
    setLooking(false)
    answer(found, mine)
  }

  /**
   * A code scan's answer: the first code of `kind` names the thing; else, with `onSearch`, a code
   * that names no thing, or names a spool type in a spool picker, searches that code (#8372);
   * else the sentence why nothing is named.
   * It gives the search back, as the search can take this way off the page.
   */
  async function scanAnswer(scan: CodeScan, mine: number): Promise<string | null> {
    const first = scan.codes.find((code) => code.resolved?.kind === kind)
    // A spool type a code names (by its property value, #8470) is no spool: its spools are a search.
    const searches = (code: CodeScan['codes'][number]) => !code.resolved || (kind === 'spool' && code.resolved.kind === 'spool_type')
    const unknown = onSearch ? scan.codes.find((code) => searches(code) && searchesSpools(code.text)) : undefined
    if (first?.resolved) answer(await fromCode(first.resolved.code), mine)
    else if (unknown) return scanSearchQuery(unknown.text)
    else answer(scan.error ? 'The photo could not be read. Take it again, closer to the label.' : copy.noLabel, mine)
    return null
  }

  /** Another reader's code scan of read `mine`, which began with `start`: it names nothing when a read began since. */
  async function takeScan(scan: CodeScan, mine: number) {
    const search = await scanAnswer(scan, mine)
    if (search !== null) answer({ search }, mine)
  }

  async function readPhoto(file: File) {
    setPhotoBusy(true)
    const mine = begin()
    /** #8372: the search for a code the photo read that names no thing. */
    let search: string | null = null
    let stored = false
    try {
      const image = await storeScanImage(await jpegOf(file))
      stored = true
      search = await scanAnswer(await decodeScan({ key: image.key, source: 'file', location: null }), mine)
    } catch (cause) {
      // The core area is off: no photo route on this server.
      if (noPhotoRoute(cause, stored)) {
        setPhotosOff(true)
        answer('This server reads no photos. Type the code from the label.', mine)
      } else answer(cause instanceof ApiError ? withDetail('The photo did not go through', cause.detail) : reasonOf(cause, 'The photo did not go through. Try again.'), mine)
    } finally {
      if (mounted.current) setPhotoBusy(false)
    }
    // After the busy flag: the search can remove this way from the page.
    if (search !== null) answer({ search }, mine)
  }

  useImperativeHandle(control, () => ({ start, takeScan, say: answer }))

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-dashed px-3 py-2.5">
      {lead}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (text.trim()) void look(text)
        }}
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${ids}-code`}>{copy.label}</Label>
          <Input
            id={`${ids}-code`}
            value={text}
            placeholder={copy.placeholder}
            autoComplete="off"
            onChange={(event) => {
              setText(event.target.value)
              setSaid(null)
              // Another code: the thing the old one named is no longer named.
              onIdentified(null)
            }}
            className="w-40"
          />
        </div>
        <Button type="submit" variant="outline" disabled={looking || !text.trim()}>
          Find
        </Button>
        {Detector && !camera && (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setCamera(true)
              onIdentified(null)
            }}
          >
            <CameraIcon /> Use camera
          </Button>
        )}
        {!photosOff && (
          <>
            <Button type="button" variant="outline" disabled={photoBusy} onClick={() => photo.current?.click()}>
              <ImageUpIcon /> {photoBusy ? 'Reading the photo…' : 'Attach a photo'}
            </Button>
            <input
              ref={photo}
              type="file"
              accept="image/*"
              aria-label="Photo of the label"
              className="sr-only"
              tabIndex={-1}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void readPhoto(file)
              }}
            />
          </>
        )}
      </form>
      {camera && Detector && (
        <CameraReader
          Detector={Detector}
          formats={formats}
          onRead={(raw) => {
            setCamera(false)
            void look(raw)
          }}
          onStop={() => setCamera(false)}
          onFail={(reason) => {
            setCamera(false)
            setSaid(reason)
          }}
        />
      )}
      {children}
      {said && <Said>{said}</Said>}
    </div>
  )
}
