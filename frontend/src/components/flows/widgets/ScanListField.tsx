import { NfcIcon, ScanQrCodeIcon, SquareIcon, Undo2Icon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../../api/client'
import { postTagRead, resolveCode, type Resolved, type TagReadResult } from '../../../api/filament'
import { isEmbedded } from '../../../lib/embed'
import type { ScanListRow } from '../../../lib/flowInputs'
import { takeMifare } from '../../../lib/nativeMifare'
import { addRow, isBambuKey, itemsText, removeRead, rowOf, type ListRead } from '../../../lib/scanList'
import { parseRead } from '../../../lib/scanRead'
import { chipFields, NfcSession, nfcRefusal, nfcSupport, type Reading } from '../../../lib/webNfc'
import { UseMyPhone } from '../../devices/UseMyPhone'
import { CameraReader } from '../../filament/identify/CameraReader'
import { detectorClass, QR_FORMATS } from '../../filament/identify/camera'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/** Why a read failed. */
const failure = (cause: unknown) => `ScadBuddy could not look up the read: ${cause instanceof ApiError ? cause.detail : 'check the network, then read it again'}.`

/** A tap's answer: a Bambu tag's blocks in the ScadBuddy app, else its UID and records (as the scan page posts it). */
function postReading(reading: Reading): Promise<TagReadResult> {
  const mifare = takeMifare(reading.uid)
  const plain = { uid: reading.uid || null, tag_type: null, records: reading.records, ...chipFields(reading.tag) }
  if (!mifare) return postTagRead(plain)
  return postTagRead({ ...mifare, records: [] }).catch((cause: unknown) => {
    const fallBack =
      cause instanceof ApiError &&
      ((cause.status === 422 && (cause.problem.code === 'mifare_unreadable' || cause.problem.code === 'mifare_invalid')) || (cause.status === 503 && cause.problem.code === 'mifare_needs_core'))
    if (fallBack) return postTagRead(plain)
    throw cause
  })
}

/**
 * #9484 — a `scan_list` field: many reads on one screen, each a row at once. Every way to read
 * goes to it: Web NFC (`NfcSession`, which the ScadBuddy app's web view gives the page too), a
 * typed code or a scanner that types, the camera where the browser reads codes, and a paired
 * phone (`UseMyPhone`). Each tap is posted to `POST /filament/tags/reads`, and its answer makes
 * the row (`lib/scanList.ts`). A Bambu spool's two tags make one row; **Scan second tag** makes
 * the next read be that spool's. **Stop** asks the person to confirm the count, then sends the
 * form.
 */
export function ScanListField({
  id,
  value,
  onChange,
}: {
  id?: string
  value: ScanListRow[]
  onChange: (rows: ScanListRow[]) => void
}) {
  const [nfc] = useState(() => nfcSupport() === 'ok')
  const [Detector] = useState(() => (isEmbedded() ? null : detectorClass()))
  const [scanning, setScanning] = useState(false)
  const [camera, setCamera] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const [armed, setArmed] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [typed, setTyped] = useState('')
  const root = useRef<HTMLDivElement>(null)
  // Reads land from several readers at once: each starts from the newest rows, not a render's copy.
  const rows = useRef(value)
  const armedNow = useRef(armed)
  // Each read this field added, newest last, for Undo; and the tag UIDs it has read, so a second tap of one tag adds nothing.
  const added = useRef<{ key: string; read: string }[]>([])
  const uids = useRef(new Map<string, string>())
  useEffect(() => {
    rows.current = value
  }, [value])
  useEffect(() => {
    armedNow.current = armed
  }, [armed])

  const take = (read: ListRead) => {
    const row = rowOf(read)
    const uid = 'uid' in read ? read.uid : null
    const seen = uid !== null && uids.current.get(uid) === row.key
    const out = addRow(rows.current, row, { armed: armedNow.current, seen })
    setSaid(out.refused)
    if (out.refused) return
    if (uid) uids.current.set(uid, row.key)
    if (out.added) added.current.push({ key: row.key, read: out.added })
    if (armedNow.current) setArmed(null)
    rows.current = out.rows
    onChange(out.rows)
  }
  const takeRef = useRef(take)
  useEffect(() => {
    takeRef.current = take
  })

  const [session] = useState(() => (nfc ? new NfcSession() : null))
  useEffect(() => {
    if (!session) return
    let alive = true
    const off = session.onReading((reading) => {
      postReading(reading).then(
        (result) => alive && takeRef.current({ uid: reading.uid || null, result }),
        (cause: unknown) => alive && setSaid(failure(cause)),
      )
    })
    const offError = session.onReadingError(() => setSaid('This tag could not be read. Hold it to the phone again.'))
    return () => {
      alive = false
      off()
      offError()
      session.stop()
    }
  }, [session])

  async function startNfc() {
    if (!session) return
    setSaid(null)
    try {
      await session.start()
      setScanning(true)
    } catch (cause) {
      setSaid(nfcRefusal(cause))
    }
  }

  async function readCode(text: string) {
    const parsed = parseRead(text)
    const code = parsed && 'code' in parsed ? parsed.code : text.trim()
    if (!code) return
    try {
      const resolved = await resolveCode(code)
      takeRef.current({ code: resolved.code, resolved })
      setTyped('')
    } catch (cause) {
      setSaid(cause instanceof ApiError && cause.status === 404 ? `No thing has the code ${code}.` : failure(cause))
    }
  }

  function undo() {
    const last = added.current.pop()
    const next = last ? removeRead(rows.current, last.key, last.read) : rows.current.slice(0, -1)
    rows.current = next
    onChange(next)
    setSaid(null)
  }

  const shown = [...value].reverse()
  return (
    <div id={id} ref={root} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {session && !scanning && (
          <Button type="button" className="h-11" onClick={() => void startNfc()}>
            <NfcIcon /> Scan tags
          </Button>
        )}
        {scanning && (
          <p className="flex items-center gap-2 text-sm">
            <span className="relative flex size-4 items-center justify-center" aria-hidden="true">
              <span className="absolute inset-0 rounded-full bg-primary/40 motion-safe:animate-ping" />
              <NfcIcon className="relative size-4" />
            </span>
            Hold each tag to the phone.
          </p>
        )}
        {Detector && (
          <Button type="button" variant={camera ? 'secondary' : 'outline'} className="h-11" aria-expanded={camera} onClick={() => setCamera((was) => !was)}>
            <ScanQrCodeIcon /> Camera
          </Button>
        )}
        <p className="ml-auto text-sm tabular-nums text-muted-foreground" aria-live="polite">
          {itemsText(value.length)}
        </p>
      </div>
      {camera && Detector && (
        <CameraReader Detector={Detector} formats={QR_FORMATS} onRead={(raw) => void readCode(raw)} onStop={() => setCamera(false)} onFail={(reason) => (setCamera(false), setSaid(reason))} />
      )}
      <div className="flex gap-2">
        <Input
          aria-label="Type or scan a code"
          placeholder="Type or scan a code, such as S-36"
          className="h-11"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            // Enter adds the code; it never sends the form.
            event.preventDefault()
            void readCode(typed)
          }}
        />
        <Button type="button" variant="outline" className="h-11" disabled={!typed.trim()} onClick={() => void readCode(typed)}>
          Add
        </Button>
      </div>
      <UseMyPhone onRead={(read, result, resolved) => (result ? takeRef.current({ uid: read.uid, result }) : resolved && takeRef.current({ code: resolved.code, resolved: resolved as Resolved }))} />
      {said && (
        <p role="alert" className="text-sm text-warn">
          {said}
        </p>
      )}
      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
          {session ? 'Tap Scan tags, then hold the first tag to the phone, or type its code.' : 'Type or scan the first code.'}
        </p>
      ) : (
        <ol aria-label="Scanned items" className="flex flex-col divide-y divide-border rounded-lg border border-border text-sm">
          {shown.map((row, index) => {
            const bambu = isBambuKey(row.key)
            const isArmed = armed === row.key
            return (
              <li key={row.key} aria-label={row.summary} className={cn('flex flex-col gap-1 px-3 py-2', isArmed && 'bg-primary/5')}>
                <div className="grid min-h-10 grid-cols-[2ch_1fr_auto] items-center gap-3">
                  <span className="text-right tabular-nums text-muted-foreground">{shown.length - index}</span>
                  <span className="min-w-0 font-medium break-words">{row.summary}</span>
                  {bambu && <span className="tabular-nums text-muted-foreground">{row.reads.length} of 2 tags</span>}
                </div>
                {bambu && row.reads.length < 2 && !isArmed && (
                  <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => (setArmed(row.key), setSaid(null))}>
                    Scan second tag
                  </Button>
                )}
                {isArmed && (
                  <div className="flex items-center gap-2 pl-[calc(2ch+0.75rem)]">
                    <p className="text-muted-foreground">Hold the second tag of this spool to the phone.</p>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setArmed(null)}>
                      Cancel
                    </Button>
                  </div>
                )}
              </li>
            )
          })}
        </ol>
      )}
      {asking ? (
        <div role="group" aria-label="Confirm the count" className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <p className="font-medium">{itemsText(value.length)}. Is that right?</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              className="h-11"
              onClick={(event) => {
                const form = event.currentTarget.form
                setAsking(false)
                form?.requestSubmit()
              }}
            >
              Yes, that is right
            </Button>
            <Button type="button" variant="outline" className="h-11" onClick={() => setAsking(false)}>
              No, scan more
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-11" disabled={value.length === 0} onClick={undo}>
            <Undo2Icon /> Undo last
          </Button>
          <Button type="button" className="ml-auto h-11" onClick={() => (setAsking(true), setArmed(null))}>
            <SquareIcon /> Stop
          </Button>
        </div>
      )}
    </div>
  )
}
