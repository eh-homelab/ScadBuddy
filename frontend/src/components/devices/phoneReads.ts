import { useState } from 'react'
import { ApiError } from '../../api/client'
import { codeScanFromDevice, tagReadFromDevice, type Device, type DeviceMethod } from '../../api/devices'
import type { TagReadResult } from '../../api/filament'
import type { CodeScan } from '../../api/scan'
import type { CallEnd } from './DeviceCall'
import { LIST_POLL_MS, PAIRING_POLL_MS, usePolledDevices } from './useDevices'

/**
 * #7905, #8758 — what the Scan page's "Use my phone" and the spool picker's phone row share:
 * the person's phones that can take a read now, and the decode of a call's read.
 */

/** A phone call's read, decoded: a tag read, the codes a photo holds, or why there is none. */
export type Decoded = { kind: 'tag'; result: TagReadResult } | { kind: 'codes'; scan: CodeScan } | { kind: 'failed'; message: string }

/** Why the code decoder read nothing, by its `error` (#8155). */
export const SCAN_ERROR: Record<string, string> = {
  image_unreadable: 'ScadBuddy could not open the photo as an image. Try again.',
  image_too_large: 'The photo is too large to decode. Try again.',
}

/** The sentence for a code scan with no code in it. */
export function noCodeText(error: string | null): string {
  if (!error) return 'The photo has no code that ScadBuddy can read. Try again.'
  return SCAN_ERROR[error] ?? `ScadBuddy could not decode the photo (${error}). Try again.`
}

/**
 * The read of a call that ended: the tag decoder (`POST /filament/tags/reads`) for `nfc.read`,
 * the code decoder (`POST /scan/codes`) for `code.scan`. Null when the call did not finish
 * (`DeviceCall` says why itself).
 */
export async function decodeDeviceRead(method: DeviceMethod, end: CallEnd): Promise<Decoded | null> {
  if (end.outcome !== 'done') return null
  const readId = end.result?.read_id
  if (!readId) return { kind: 'failed', message: 'The phone finished but stored no read, so there is nothing to open. Try again.' }
  try {
    if (method === 'nfc.read') return { kind: 'tag', result: await tagReadFromDevice(readId) }
    return { kind: 'codes', scan: await codeScanFromDevice(readId) }
  } catch (cause) {
    return { kind: 'failed', message: `The phone read it, but ScadBuddy could not decode the read: ${cause instanceof Error ? cause.message : String(cause)}` }
  }
}

/**
 * #9836 — the UID a phone's tag read binds by: core keeps the tag the phone read whole by its
 * UID (`tag.tag_uid`). Null when the read names none: an empty UID binds nothing, so the Scan
 * page's `UseMyPhone` and the scan fields' `SpoolScanButton` offer no bind and say `NO_TAG_UID`.
 */
export function phoneTagUid(result: TagReadResult): string | null {
  return result.tag?.tag_uid || null
}

/** What a phone's read of a tag with no UID says instead of a bind. */
export const NO_TAG_UID = 'The phone sent no ID for this tag, so it cannot be bound to a spool. Read the tag again.'

/** "Pixel 8 is offline", "Pixel 8, Old phone are online with the app behind". */
export function awayText(away: readonly Device[], behind: boolean): string {
  return `${away.map((one) => one.name).join(', ')} ${away.length === 1 ? 'is' : 'are'} ${behind ? 'online with the app behind' : 'offline'}`
}

/** The methods the Scan page's "Use my phone" offers (`UseMyPhone`), which it asks `usePhones` for. */
export const PHONE_METHODS: readonly DeviceMethod[] = ['nfc.read', 'code.scan']

/** The Scan page's phones (`usePhones(PHONE_METHODS)`), which also choose its primary way. */
export type Phones = ReturnType<typeof usePhones>

/**
 * #9825 — the away phones, one per name: the one seen last (a phone never seen goes last), and
 * how many older pairings share its name. A phone paired again keeps its old pairing until it
 * is revoked, so one phone can be listed many times.
 */
export function awayByName(away: readonly Device[]): { device: Device; older: number }[] {
  const seen = (one: Device) => (one.last_seen_at ? Date.parse(one.last_seen_at) : -Infinity)
  const groups = new Map<string, { device: Device; older: number }>()
  for (const one of [...away].sort((a, b) => seen(b) - seen(a))) {
    const group = groups.get(one.name)
    if (group) group.older += 1
    else groups.set(one.name, { device: one, older: 0 })
  }
  return [...groups.values()]
}

/**
 * The person's phones for `methods`, read now and polled (fast while a pairing code shows).
 * `hidden` while the list is not read yet, and where core does not serve the devices routes
 * (404). A call goes only to a phone core says is `callable` (#8574, #8772): those are `usable`, and
 * `device` is the chosen one (the first by default). `away` are the paired phones that could
 * read once their app is open; `behind` says they are all online with the app behind.
 */
export function usePhones(methods: readonly DeviceMethod[]) {
  const [pairingOpen, setPairingOpen] = useState(false)
  const devices = usePolledDevices(pairingOpen ? PAIRING_POLL_MS : LIST_POLL_MS)
  const [chosen, setChosen] = useState<string | null>(null)
  const missing = devices.error instanceof ApiError && devices.error.status === 404
  const list = devices.data ?? []
  const able = (one: Device) => methods.some((method) => one.capabilities.includes(method))
  const usable = list.filter((one) => one.callable && able(one))
  const away = list.filter((one) => !one.callable && able(one))
  return {
    hidden: missing || !devices.data,
    /** Core serves no devices routes (404): there is no phone to call. */
    missing,
    /** The list read failed with no list read before it (not a 404): no phone is known. */
    failed: !missing && !!devices.error && !devices.data,
    devices: devices.data,
    usable,
    device: usable.find((one) => one.id === chosen) ?? usable[0],
    choose: setChosen,
    away,
    behind: away.length > 0 && away.every((one) => one.online),
    setPairingOpen,
  }
}
