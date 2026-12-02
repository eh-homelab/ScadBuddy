import { NfcIcon, ScanQrCodeIcon } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { DeviceMethod } from '../../api/devices'
import type { Resolved, TagReadResult } from '../../api/filament'
import { filamentLinks } from '../../lib/filamentLinks'
import { codeLabel, codeTarget } from '../../lib/resolvedCode'
import { AddDevice } from './AddDevice'
import { DeviceCall, type CallEnd } from './DeviceCall'
import { awayText, decodeDeviceRead, noCodeText, usePhones, type Decoded } from './phoneReads'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/** The methods this block offers, with their button. */
const OFFERED: { method: DeviceMethod; label: string; icon: typeof NfcIcon }[] = [
  { method: 'nfc.read', label: 'Read a tag', icon: NfcIcon },
  { method: 'code.scan', label: 'Scan a code', icon: ScanQrCodeIcon },
]
const METHODS = OFFERED.map(({ method }) => method)

/** One read of the phone: the tag's UID, or a code it scanned, and when (an ISO time). */
export type PhoneRead = { uid: string | null; code: string | null; at: string }

interface Run {
  key: number
  deviceId: string
  method: DeviceMethod
}

/**
 * #7905 — "Use my phone" on the Scan page (plan Task 9): while a device of the person's is
 * online, it calls `nfc.read` or `code.scan` on it (`DeviceCall`), then gives the call's
 * `read_id` to the tag decoder (`POST /filament/tags/reads`) or the code decoder
 * (`POST /scan/codes`), and links what the read names. With no device online it offers the
 * pairing QR code (`AddDevice`). Where core does not serve the devices routes (404), it shows
 * nothing. The phone list and the decode are `phoneReads.ts`, which the spool picker shares (#8758).
 * With `onRead` (a scan list field, #9484), each read goes to it and the block links nothing.
 */
export function UseMyPhone({ onRead }: { onRead?: (read: PhoneRead, result: TagReadResult | null, resolved: Resolved | null) => void } = {}) {
  const phones = usePhones(METHODS)
  const [run, setRun] = useState<Run | null>(null)
  const [decoded, setDecoded] = useState<Decoded | null>(null)
  const [decoding, setDecoding] = useState(false)
  const [calling, setCalling] = useState(false)
  const runs = useRef(0)
  const pickerId = useId()

  if (phones.hidden) return null
  const { usable, device, away: offline, behind } = phones
  const busy = calling || decoding

  function begin(method: DeviceMethod) {
    if (!device) return
    runs.current += 1
    setDecoded(null)
    setCalling(true)
    setRun({ key: runs.current, deviceId: device.id, method })
  }

  async function ended(method: DeviceMethod, end: CallEnd) {
    setCalling(false)
    if (end.outcome !== 'done') return
    setDecoding(true)
    try {
      const read = await decodeDeviceRead(method, end)
      const at = new Date().toISOString()
      if (onRead && read?.kind === 'tag') onRead({ uid: read.result.tag?.tag_uid ?? null, code: null, at }, read.result, null)
      else if (onRead && read?.kind === 'codes' && read.scan.codes.length > 0) {
        for (const code of read.scan.codes) onRead({ uid: null, code: code.resolved?.code ?? code.text, at }, null, code.resolved ?? null)
      } else setDecoded(read)
    } finally {
      setDecoding(false)
    }
  }

  return (
    <section aria-labelledby={`${pickerId}-heading`} className="mt-3 flex flex-col gap-3 rounded-lg border border-line p-3">
      <div className="flex flex-col gap-0.5">
        <h2 id={`${pickerId}-heading`} className="font-medium">
          Use my phone
        </h2>
        <p className="text-muted-foreground">
          {device
            ? 'Read a tag or a code with the ScadBuddy app on a paired phone.'
            : offline.length > 0
              ? `${awayText(offline, behind)}. Open the ScadBuddy app on the phone to use it here, or pair another phone.`
              : 'Pair a phone with the ScadBuddy app, then read tags and codes with it from here.'}
        </p>
      </div>
      {!device ? (
        <AddDevice devices={phones.devices} onPairing={phones.setPairingOpen} />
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
            {OFFERED.filter(({ method }) => device.capabilities.includes(method)).map(({ method, label, icon: Icon }) => (
              <Button key={method} type="button" variant="outline" onClick={() => begin(method)} disabled={busy}>
                <Icon aria-hidden="true" /> {label}
              </Button>
            ))}
          </div>
          {usable.length === 1 && <p className="text-muted-foreground">On {device.name}.</p>}
        </>
      )}
      {run && <DeviceCall key={run.key} deviceId={run.deviceId} method={run.method} onEnd={(end) => void ended(run.method, end)} />}
      {decoding && <p role="status">Decoding the read…</p>}
      {decoded && <DecodedRead decoded={decoded} />}
    </section>
  )
}

function DecodedRead({ decoded }: { decoded: Decoded }) {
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
      <ul aria-label="Codes read" className="flex flex-col gap-1">
        {codes.map((code, at) => (
          <li key={`${at}-${code.text}`}>
            {code.resolved ? (
              <Link to={codeTarget(code.resolved)} className="font-medium text-primary underline underline-offset-4">
                Open {codeLabel(code.resolved)}
              </Link>
            ) : (
              <span>
                {code.text} <span className="text-muted-foreground">(names nothing in ScadBuddy)</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    )
  }
  const { result } = decoded
  if (result.spool) {
    return (
      <p role="status">
        <Link to={filamentLinks.spool(result.spool.id)} className="font-medium text-primary underline underline-offset-4">
          Open spool #{result.spool.number}
        </Link>
      </p>
    )
  }
  if (result.resolved) {
    return (
      <p role="status">
        <Link to={codeTarget(result.resolved)} className="font-medium text-primary underline underline-offset-4">
          Open {codeLabel(result.resolved)}
        </Link>
      </p>
    )
  }
  return <p role="status">{result.next === 'none' ? 'The tag has no serial number.' : 'A new tag: no spool holds it yet.'}</p>
}
