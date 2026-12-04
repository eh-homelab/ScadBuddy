import { NfcIcon, ScanQrCodeIcon } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { DeviceMethod } from '../../api/devices'
import type { TagReadResult } from '../../api/filament'
import { hitOfCodeScan, hitOfTagRead, type ScanHit } from '../../lib/scanOutcome'
import { CodeCard } from '../filament/scan/CodeCard'
import { NewTag } from '../filament/scan/NewTag'
import type { HeldPhotos } from '../filament/scan/PhotoButtons'
import { ScannedCodeView } from '../filament/scan/ScanCode'
import { useScanRouter } from '../filament/scan/scanRouter'
import { spoolOfResolved, useScanSpool } from '../filament/scan/scanSpool'
import { AddDevice } from './AddDevice'
import { DeviceCall, type CallEnd } from './DeviceCall'
import { awayByName, awayText, decodeDeviceRead, NO_TAG_UID, noCodeText, phoneTagUid, type Decoded, type Phones } from './phoneReads'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'

/** The methods this block offers, with their button. */
const OFFERED: { method: DeviceMethod; label: string; icon: typeof NfcIcon }[] = [
  { method: 'nfc.read', label: 'Read a tag', icon: NfcIcon },
  { method: 'code.scan', label: 'Scan a code', icon: ScanQrCodeIcon },
]

interface Run {
  key: number
  deviceId: string
  method: DeviceMethod
}

/**
 * #7905 — "Use my phone" on the Scan page (plan Task 9): while a device of the person's is
 * callable, it calls `nfc.read` or `code.scan` on it (`DeviceCall`), then gives the call's
 * `read_id` to the tag decoder (`POST /filament/tags/reads`) or the code decoder
 * (`POST /scan/codes`). #9825: the read takes the Scan page's way on (`useScanRouter`: a task
 * that waits for it, or the thing at once) and shows as the page's other reads do: the thing's
 * `CodeCard`, a new tag's `NewTag`, or each code's `ScannedCodeView`. With no device callable it
 * offers the pairing QR code (`AddDevice`) and names the paired phones once each
 * (`awayByName`), with a link to the Devices page for the older pairings. Where core does not
 * serve the devices routes (404), it shows nothing. The phone list and the decode are
 * `phoneReads.ts`, which the spool picker shares (#8758). `secondary` draws it among the page's
 * other ways.
 */
export function UseMyPhone({ phones, secondary = false }: { phones: Phones; secondary?: boolean }) {
  const [run, setRun] = useState<Run | null>(null)
  const [decoded, setDecoded] = useState<Decoded | null>(null)
  const [decoding, setDecoding] = useState(false)
  const [calling, setCalling] = useState(false)
  const runs = useRef(0)
  const pickerId = useId()
  const router = useScanRouter()
  const openSpool = useScanSpool()?.open

  if (phones.hidden) return null
  const { usable, device, away, behind } = phones
  const busy = calling || decoding
  const named = awayByName(away)
  const older = named.reduce((sum, one) => sum + one.older, 0)

  function begin(method: DeviceMethod) {
    if (!device) return
    runs.current += 1
    setDecoded(null)
    setCalling(true)
    setRun({ key: runs.current, deviceId: device.id, method })
  }

  /** A read the page has: it takes the page's way on, and a spool it names is the page's open spool (#8470). */
  function took(hit: ScanHit) {
    router?.route(hit)
    const spool = hit.kind === 'thing' ? spoolOfResolved(hit.resolved) : null
    if (spool && openSpool) openSpool(spool)
  }

  async function ended(method: DeviceMethod, end: CallEnd) {
    setCalling(false)
    if (end.outcome !== 'done') return
    setDecoding(true)
    let read: Decoded | null
    try {
      read = await decodeDeviceRead(method, end)
    } finally {
      setDecoding(false)
    }
    setDecoded(read)
    if (read?.kind === 'tag') took(hitOfTagRead(read.result))
    if (read?.kind === 'codes') took(hitOfCodeScan(read.scan))
  }

  return (
    <section aria-labelledby={`${pickerId}-heading`} className={cn('flex flex-col gap-3', !secondary && 'rounded-lg border border-line p-3')}>
      <div className="flex flex-col gap-0.5">
        <h2 id={`${pickerId}-heading`} className="font-medium">
          Use my phone
        </h2>
        <p className="text-muted-foreground">
          {device
            ? 'Read a tag or a code with the ScadBuddy app on a paired phone.'
            : named.length > 0
              ? `${awayText(
                  named.map((one) => one.device),
                  behind,
                )}. Open the ScadBuddy app on the phone to use it here, or pair another phone.`
              : 'Pair a phone with the ScadBuddy app, then read tags and codes with it from here.'}
        </p>
        {!device && older > 0 && (
          <p className="text-xs text-muted-foreground">
            And {older} older {older === 1 ? 'pairing' : 'pairings'}.{' '}
            <Link to="/devices" className="underline underline-offset-2 hover:text-foreground">
              Remove old pairings in Devices
            </Link>
          </p>
        )}
      </div>
      {!device ? (
        <AddDevice devices={phones.devices} onPairing={phones.setPairingOpen} compact={secondary} />
      ) : (
        <>
          {usable.length > 1 && (
            <div className="flex items-center gap-2">
              <span id={`${pickerId}-label`}>Phone</span>
              <Select value={device.id} onValueChange={phones.choose}>
                <SelectTrigger aria-labelledby={`${pickerId}-label`} className="min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {usable.map((one) => (
                    <SelectItem key={one.id} value={one.id}>
                      {one.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {OFFERED.filter(({ method }) => device.capabilities.includes(method)).map(({ method, label, icon: Icon }, at) => (
              <Button
                key={method}
                type="button"
                variant={!secondary && at === 0 ? 'default' : 'outline'}
                className={secondary ? undefined : 'h-11'}
                onClick={() => begin(method)}
                disabled={busy}
              >
                <Icon aria-hidden="true" /> {label}
              </Button>
            ))}
          </div>
          {usable.length === 1 && <p className="text-muted-foreground">On {device.name}.</p>}
        </>
      )}
      {run && <DeviceCall key={run.key} deviceId={run.deviceId} method={run.method} onEnd={(end) => void ended(run.method, end)} />}
      {decoding && <p role="status">Decoding the read…</p>}
      {decoded && <PhoneRead key={run?.key} decoded={decoded} onTag={(result) => setDecoded({ kind: 'tag', result })} />}
    </section>
  )
}

/** The phone's read, as the Scan page shows its other reads. */
function PhoneRead({ decoded, onTag }: { decoded: Decoded; onTag: (result: TagReadResult) => void }) {
  const [held, setHeld] = useState<HeldPhotos>({})
  if (decoded.kind === 'failed') {
    return (
      <p role="alert" className="text-warn">
        {decoded.message}
      </p>
    )
  }
  if (decoded.kind === 'codes') {
    const { codes, error } = decoded.scan
    if (codes.length === 0) return <p role="status">{noCodeText(error)}</p>
    return (
      <ul aria-label="Codes read" className="flex flex-col gap-2">
        {codes.map((code, at) => (
          <li key={`${at}-${code.text}`}>
            <ScannedCodeView code={code} />
          </li>
        ))}
      </ul>
    )
  }
  const { result } = decoded
  const hit = hitOfTagRead(result)
  if (hit.kind === 'thing') return <CodeCard resolved={hit.resolved} />
  if (hit.kind === 'new_tag') {
    // The phone read the whole tag and core holds it by its UID, so a bind names the UID alone, as the scan fields' Scan button does.
    const uid = phoneTagUid(result)
    if (!uid) {
      return (
        <p role="alert" className="text-warn">
          {NO_TAG_UID}
        </p>
      )
    }
    return <NewTag uid={uid} records={[]} result={result} held={held} onHeld={setHeld} onBound={onTag} />
  }
  return <p role="status">This tag gave no serial number, so ScadBuddy cannot keep it. Scan the label instead.</p>
}
