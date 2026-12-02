import { ChevronLeftIcon, NfcIcon, PrinterIcon, SmartphoneNfcIcon, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { USER_ONLY } from '../../agent/dom'
import { TAG_SCANS_MAX, TagScanRefSchema, type TagScanRef } from '../../agent/chat/protocol'
import { ApiError, api } from '../../api/client'
import type { Device } from '../../api/devices'
import type { TagReadResult } from '../../api/filament'
import { recordSlotRead, type TagReadView } from '../../api/tagReads'
import type { PrinterRow, SlotView } from '../../api/types'
import { useAsync } from '../../lib/useAsync'
import { NfcSession, nfcRefusal, nfcSupport } from '../../lib/webNfc'
import { AddDevice } from '../devices/AddDevice'
import { DeviceCall, type CallEnd } from '../devices/DeviceCall'
import { awayText, decodeDeviceRead, usePhones } from '../devices/phoneReads'
import { RgbaSwatch } from '../filament/RgbaSwatch'
import { reasonOf, withDetail } from '../filament/identify/reason'
import { postTap } from '../filament/identify/tapRead'
import { Spinner } from '../ui/spinner'
import { Tip } from './Tip'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

/**
 * A scan for the composer: core's read id, the read itself when the source answered it, and the
 * id of the tag read, when core named one (the composer keeps one scan per tag).
 */
export interface PickedScan {
  ref: TagScanRef
  view?: TagReadView
  tagId?: string
}

const NO_RECORD = 'ScadBuddy read the tag but kept no record of the scan. Try again.'
const NO_SOURCE = 'Pair a phone with the ScadBuddy app, or open this page on a phone with NFC.'
const NO_PHONES = 'Could not read your phones.'
/** Core's `tag_not_found` from the slot route: the AMS reports a tag that ScadBuddy has no row for. */
const UNKNOWN_SLOT_TAG = "ScadBuddy does not know this slot's tag yet. Read it with a phone first, or add its spool."
const NFC_READ = ['nfc.read'] as const

/** A ref only from core's id: a read id that is not one makes no ref. */
function refOf(id: string | null | undefined): TagScanRef | null {
  const parsed = TagScanRefSchema.safeParse({ kind: 'tag_read', id })
  return parsed.success ? parsed.data : null
}

/** The tag decoder's answer as a scan: its `tag_read_id` and its tag's id, or null with no read id. */
function scanOf(result: TagReadResult): PickedScan | null {
  const ref = refOf(result.tag_read_id)
  if (!ref) return null
  return result.tag?.id ? { ref, tagId: result.tag.id } : { ref }
}

/**
 * #7905 — the composer's "Scan": a popover of the sources this page can use now, each a plain
 * verb. A paired phone that core says is `callable` and lists `nfc.read` reads through
 * `DeviceCall`; this phone reads through Web NFC (`NfcSession`, and the ScadBuddy app's MIFARE
 * blocks through `postTap`); an AMS slot whose report has a tag is recorded by core
 * (`recordSlotRead`). A scan becomes a ref only from core's id: the tag decoder's
 * `tag_read_id`, or the slot read's `id`. Closing the popover (Escape included) unmounts the
 * read: `DeviceCall` cancels its open call, and the NFC scan stops.
 */
export function TagScanPicker({ disabled, onScan }: { disabled: boolean; onScan: (scan: PickedScan) => void }) {
  const [open, setOpen] = useState(false)
  // A scan closes the popover and the composer takes the focus: Radix must not move it back to "Scan".
  const picked = useRef(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip wrap={disabled} content={`Attach a tag scan from a phone or an AMS slot (up to ${TAG_SCANS_MAX}).`}>
        <PopoverTrigger asChild>
          <Button type="button" size="sm" variant="ghost" disabled={disabled}>
            <NfcIcon data-icon="inline-start" />
            Scan
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        side="top"
        align="end"
        aria-label="Attach a tag scan"
        className="w-80 max-w-[calc(100vw-2rem)] gap-2 p-2"
        onCloseAutoFocus={(event) => {
          if (picked.current) {
            picked.current = false
            event.preventDefault()
          }
        }}
        {...USER_ONLY}
      >
        {open && (
          <Sources
            onScan={(scan) => {
              picked.current = true
              setOpen(false)
              onScan(scan)
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

type Run = { kind: 'phone'; device: Device } | { kind: 'tap' } | { kind: 'slots' }

/** The source rows, or the one source that runs. Mounted only while the popover is open, so nothing is polled while it is closed. */
function Sources({ onScan }: { onScan: (scan: PickedScan) => void }) {
  const phones = usePhones(NFC_READ)
  const [tap] = useState(() => nfcSupport() === 'ok')
  const printers = useAsync(() => api.listPrinters().then((rows) => rows.filter((one) => one.kind === 'physical')), [])
  const [run, setRun] = useState<Run | null>(null)
  const back = () => setRun(null)

  if (run?.kind === 'phone') return <PhoneRead device={run.device} onScan={onScan} onBack={back} />
  if (run?.kind === 'tap') return <TapRead onScan={onScan} onBack={back} />
  if (run?.kind === 'slots') return <SlotPick printers={printers.data ?? []} onScan={onScan} onBack={back} />

  const phoneRows = phones.hidden ? [] : phones.usable
  const noReader = phoneRows.length === 0 && !tap
  // The phones are known, or cannot be: core serves no devices routes (404), or the list read failed.
  const phonesSettled = !phones.hidden || phones.missing || phones.failed
  return (
    <div className="flex flex-col gap-1">
      <p className="px-1.5 pt-0.5 pb-1 font-medium">Attach a tag scan</p>
      <ul className="flex flex-col gap-0.5">
        {phoneRows.map((device) => (
          <SourceRow key={device.id} icon={SmartphoneNfcIcon} label={`Read with ${device.name}`} onClick={() => setRun({ kind: 'phone', device })} />
        ))}
        {tap && <SourceRow icon={NfcIcon} label="Read with this phone" onClick={() => setRun({ kind: 'tap' })} />}
        {(printers.data?.length ?? 0) > 0 && <SourceRow icon={PrinterIcon} label="From an AMS slot" onClick={() => setRun({ kind: 'slots' })} />}
      </ul>
      {noReader && phonesSettled && (
        <div className="mt-1 flex flex-col gap-2 border-t border-border px-1.5 pt-2 text-[13px]">
          {phones.away.length > 0 && (
            <p className="text-muted-foreground">{awayText(phones.away, phones.behind)}. Open the ScadBuddy app on the phone to use it here.</p>
          )}
          <p>{phones.failed ? NO_PHONES : NO_SOURCE}</p>
          {/* A failed read has no device list to pair against. */}
          {!phones.missing && !phones.failed && <AddDevice compact devices={phones.devices} onPairing={phones.setPairingOpen} />}
        </div>
      )}
      {!phonesSettled || printers.loading ? (
        <p role="status" className="flex items-center gap-2 px-1.5 py-1 text-[13px] text-muted-foreground">
          <Spinner /> Looking for sources…
        </p>
      ) : null}
    </div>
  )
}

function SourceRow({ icon: Icon, label, onClick }: { icon: LucideIcon; label: string; onClick: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="flex min-h-10 w-full items-center gap-2.5 rounded-md px-1.5 py-1.5 text-left outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-foreground">
          <Icon className="size-4" />
        </span>
        <span className="min-w-0 truncate">{label}</span>
      </button>
    </li>
  )
}

/** A running source: a way back to the rows, its title, and what it shows. */
function RunFrame({ title, onBack, children }: { title: string; onBack: () => void; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Back to the sources" onClick={onBack}>
          <ChevronLeftIcon />
        </Button>
        <p className="min-w-0 truncate font-medium">{title}</p>
      </div>
      <div className="flex flex-col gap-2 px-1.5 pb-1 text-[13px]">{children}</div>
    </div>
  )
}

function Said({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" className="text-warn">
      {text}
    </p>
  ) : null
}

/** A paired phone's `nfc.read`, then the tag decoder's answer: its `tag_read_id` is the ref. */
function PhoneRead({ device, onScan, onBack }: { device: Device; onScan: (scan: PickedScan) => void; onBack: () => void }) {
  const [attempt, setAttempt] = useState(0)
  const [ended, setEnded] = useState(false)
  const [recording, setRecording] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const alive = useAlive()

  async function end(callEnd: CallEnd) {
    setEnded(true)
    if (callEnd.outcome !== 'done') return
    setRecording(true)
    const decoded = await decodeDeviceRead('nfc.read', callEnd)
    if (!alive.current) return
    setRecording(false)
    if (!decoded) return
    if (decoded.kind === 'failed') return setSaid(decoded.message)
    if (decoded.kind !== 'tag') return setSaid(NO_RECORD)
    const scan = scanOf(decoded.result)
    if (!scan) return setSaid(NO_RECORD)
    onScan(scan)
  }

  function again() {
    setSaid(null)
    setEnded(false)
    setAttempt((n) => n + 1)
  }

  return (
    <RunFrame title={`Read with ${device.name}`} onBack={onBack}>
      <DeviceCall key={attempt} deviceId={device.id} method="nfc.read" onEnd={(callEnd) => void end(callEnd)} />
      {recording && (
        <p role="status" className="flex items-center gap-2 text-muted-foreground">
          <Spinner /> Recording the scan…
        </p>
      )}
      <Said text={said} />
      {ended && !recording && (
        <div>
          <Button type="button" variant="outline" size="sm" onClick={again}>
            Read again
          </Button>
        </div>
      )}
    </RunFrame>
  )
}

/** Web NFC on this phone: each tap goes to the tag decoder, and only the newest tap's answer counts. */
function TapRead({ onScan, onBack }: { onScan: (scan: PickedScan) => void; onBack: () => void }) {
  const [recording, setRecording] = useState(false)
  const [said, setSaid] = useState<string | null>(null)
  const latest = useRef(onScan)
  useEffect(() => {
    latest.current = onScan
  })

  useEffect(() => {
    const session = new NfcSession()
    let alive = true
    let reads = 0
    const off = session.onReading(({ uid, records }) => {
      const mine = (reads += 1)
      const newest = () => alive && mine === reads
      setSaid(null)
      setRecording(true)
      postTap(uid, records).then(
        ({ result }) => {
          if (!newest()) return
          setRecording(false)
          const scan = scanOf(result)
          if (!scan) return setSaid(NO_RECORD)
          latest.current(scan)
        },
        (cause: unknown) => {
          if (!newest()) return
          setRecording(false)
          setSaid(withDetail('ScadBuddy could not look up the tag', reasonOf(cause, 'try the tag again')))
        },
      )
    })
    const offError = session.onReadingError(() => {
      if (alive) setSaid('This tag could not be read. Hold it to the phone again.')
    })
    session.start().catch((cause: unknown) => {
      if (alive) setSaid(nfcRefusal(cause))
    })
    return () => {
      alive = false
      off()
      offError()
      session.stop()
    }
  }, [])

  return (
    <RunFrame title="Read with this phone" onBack={onBack}>
      {recording ? (
        <p role="status" className="flex items-center gap-2 text-muted-foreground">
          <Spinner /> Recording the scan…
        </p>
      ) : (
        <p className="flex items-center gap-2 font-medium">
          <NfcIcon aria-hidden="true" className="size-4 text-primary motion-safe:animate-pulse" />
          Hold the tag to this phone
        </p>
      )}
      <Said text={said} />
    </RunFrame>
  )
}

/** The printers and their AMS slots whose report has a tag; a pick records the slot's tag as a read. */
function SlotPick({ printers, onScan, onBack }: { printers: PrinterRow[]; onScan: (scan: PickedScan) => void; onBack: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const alive = useAlive()

  async function pick(printerId: string, amsId: number, trayId: number) {
    setBusy(`${printerId}/${amsId}/${trayId}`)
    setSaid(null)
    try {
      const view = await recordSlotRead({ printer_id: printerId, ams_id: amsId, tray_id: trayId })
      if (!alive.current) return
      const ref = refOf(view.id)
      if (!ref) return setSaid(NO_RECORD)
      onScan({ ref, view, tagId: view.tag_id })
    } catch (cause) {
      if (!alive.current) return
      if (cause instanceof ApiError && cause.problem.code === 'tag_not_found') return setSaid(UNKNOWN_SLOT_TAG)
      setSaid(withDetail("ScadBuddy could not record the slot's tag", reasonOf(cause, 'try again')))
    } finally {
      if (alive.current) setBusy(null)
    }
  }

  return (
    <RunFrame title="From an AMS slot" onBack={onBack}>
      <Said text={said} />
      {printers.map((printer) => (
        <div key={printer.id} role="group" aria-label={printer.name} className="flex flex-col gap-1.5">
          <p className="font-medium">{printer.name}</p>
          {printer.lan_linked ? (
            <PrinterSlots printerId={printer.id} busy={busy} onPick={(amsId, trayId) => void pick(printer.id, amsId, trayId)} />
          ) : (
            <p className="text-muted-foreground">Not linked over the LAN</p>
          )}
        </div>
      ))}
    </RunFrame>
  )
}

/** One LAN-linked printer's slots that report a tag, as tiles: the spool's colour, the slot and its material. */
function PrinterSlots({ printerId, busy, onPick }: { printerId: string; busy: string | null; onPick: (amsId: number, trayId: number) => void }) {
  const ams = useAsync(() => api.printerAms(printerId), [printerId])
  if (ams.loading && !ams.data) {
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground">
        <Spinner /> Reading the slots…
      </p>
    )
  }
  if (ams.error) return <p className="text-warn">{withDetail('Could not read the slots', reasonOf(ams.error, 'try again'))}</p>
  const tagged = (ams.data?.units ?? []).flatMap((unit) => unit.slots.filter((slot) => slot.rfid).map((slot) => ({ amsId: unit.ams_id, slot })))
  if (tagged.length === 0) return <p className="text-muted-foreground">No slot reports a tag.</p>
  return (
    <ul className="grid grid-cols-2 gap-1.5">
      {tagged.map(({ amsId, slot }) => (
        <li key={`${amsId}/${slot.tray_id}`}>
          <SlotTile slot={slot} busy={busy === `${printerId}/${amsId}/${slot.tray_id}`} disabled={busy !== null} onClick={() => onPick(amsId, slot.tray_id)} />
        </li>
      ))}
    </ul>
  )
}

function SlotTile({ slot, busy, disabled, onClick }: { slot: SlotView; busy: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-busy={busy}
      className={cn(
        'flex w-full items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5 text-left outline-none hover:border-foreground/30 hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60',
        busy && 'border-primary',
      )}
    >
      {busy ? <Spinner /> : slot.colour ? <RgbaSwatch rgba={slot.colour} size="md" className="ring-1 ring-foreground/20" /> : null}
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="truncate">{slot.label}</span>
        {slot.material && <span className="truncate text-[11px] text-muted-foreground">{slot.material}</span>}
      </span>
    </button>
  )
}

/** Whether the component is still mounted, for answers that come after it left. */
function useAlive() {
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  return alive
}
