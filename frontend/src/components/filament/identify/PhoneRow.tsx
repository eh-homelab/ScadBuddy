import { NfcIcon, ScanQrCodeIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { DeviceMethod } from '../../../api/devices'
import type { TagReadResult } from '../../../api/filament'
import type { CodeScan } from '../../../api/scan'
import { AddDevice } from '../../devices/AddDevice'
import { DeviceCall, type CallEnd } from '../../devices/DeviceCall'
import { awayText, decodeDeviceRead, usePhones, type Decoded } from '../../devices/phoneReads'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const OFFERED: { method: DeviceMethod; label: string; icon: typeof NfcIcon }[] = [
  { method: 'nfc.read', label: 'Tap on my phone', icon: NfcIcon },
  { method: 'code.scan', label: 'Scan on my phone', icon: ScanQrCodeIcon },
]
const METHODS = OFFERED.map(({ method }) => method)

interface Run<T> {
  key: number
  deviceId: string
  method: DeviceMethod
  /** What `onStart` gave for this call: its answer carries it back. */
  token: T
}

/**
 * #8758 — the phone's ways in the spool picker, app first (#8704), as the Scan page's "Use my
 * phone" calls them (`phoneReads.ts`): "Tap on my phone" calls `nfc.read` and "Scan on my phone"
 * calls `code.scan` on a paired phone whose app is in front. The tag read goes to `onTag` and
 * the code scan to `onCodes`, so each takes the path of the browser's own tag or photo read.
 * A paired phone with its app not in front gets a line that says to open the app; with no
 * paired phone, a small "Pair a phone" shows the pairing QR code (`AddDevice`). Where core does
 * not serve the devices routes (404), nothing shows. `onStart` runs as a call begins. What it
 * gives goes back with that call's answer, so the caller can drop the answer of a read that is
 * no longer the newest. #9030: `onMissing` runs once core answers that it serves no devices routes.
 */
export function PhoneRow<T>({
  onStart,
  onTag,
  onCodes,
  onFail,
  onMissing,
}: {
  onStart: () => T
  onTag: (result: TagReadResult, token: T) => void
  onCodes: (scan: CodeScan, token: T) => void
  onFail: (message: string, token: T) => void
  onMissing?: () => void
}) {
  const phones = usePhones(METHODS)
  const [run, setRun] = useState<Run<T> | null>(null)
  const [calling, setCalling] = useState(false)
  const [decoding, setDecoding] = useState(false)
  const runs = useRef(0)
  const ids = useId()
  /** A read that answers after the row left the page names nothing. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const missing = useRef(onMissing)
  useEffect(() => {
    missing.current = onMissing
  }, [onMissing])
  useEffect(() => {
    if (phones.missing) missing.current?.()
  }, [phones.missing])

  if (phones.hidden) return null
  const { usable, device, away, behind } = phones

  function begin(method: DeviceMethod) {
    if (!device) return
    runs.current += 1
    const token = onStart()
    setCalling(true)
    setRun({ key: runs.current, deviceId: device.id, method, token })
  }

  async function ended({ method, token }: Run<T>, end: CallEnd) {
    setCalling(false)
    // A call that did not finish stays on screen: `DeviceCall` says why.
    if (end.outcome !== 'done') return
    setDecoding(true)
    let decoded: Decoded | null
    try {
      decoded = await decodeDeviceRead(method, end)
    } finally {
      if (mounted.current) setDecoding(false)
    }
    if (!mounted.current || !decoded) return
    setRun(null)
    if (decoded.kind === 'failed') onFail(decoded.message, token)
    else if (decoded.kind === 'tag') onTag(decoded.result, token)
    else onCodes(decoded.scan, token)
  }

  if (!device) {
    return (
      <div className="flex flex-col gap-1.5 text-[13px]">
        <p className="text-muted-foreground">
          {away.length > 0
            ? `${awayText(away, behind)}. Open the ScadBuddy app on the phone to tap tags and scan codes with it here.`
            : 'Tap tags and scan codes with the ScadBuddy app on a phone.'}
        </p>
        <AddDevice devices={phones.devices} onPairing={phones.setPairingOpen} compact />
      </div>
    )
  }

  return (
    <div role="group" aria-label="With my phone" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {OFFERED.filter(({ method }) => device.capabilities.includes(method)).map(({ method, label, icon: Icon }) => (
          <Button key={method} type="button" variant="outline" disabled={calling || decoding} onClick={() => begin(method)}>
            <Icon aria-hidden="true" /> {label}
          </Button>
        ))}
        {usable.length > 1 ? (
          <Select value={device.id} onValueChange={phones.choose}>
            <SelectTrigger aria-label="Phone" id={`${ids}-phone`} size="sm" className="min-w-0">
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
        ) : (
          <span className="text-[13px] text-muted-foreground">On {device.name}.</span>
        )}
      </div>
      {run && (
        <div className="text-[13px]">
          <DeviceCall key={run.key} deviceId={run.deviceId} method={run.method} onEnd={(end) => void ended(run, end)} />
        </div>
      )}
      {decoding && (
        <p role="status" className="text-[13px]">
          Decoding the read…
        </p>
      )}
    </div>
  )
}
