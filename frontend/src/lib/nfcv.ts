/**
 * The ScadBuddy app's ISO 15693 (NFC-V) bridge (#8067, `app/ScadBuddy/Resources/Raw/nfc-polyfill.js`
 * `nfcvRead` and `nfcvWrite`): the raw memory of the tag on the phone, and the write of core's
 * plan of an OpenPrintTag consumed weight. A browser without the app has neither.
 */

/** The tag's whole memory, as `nfcvRead()` answers it: the UID in Android's order, hex. */
export interface NfcvMemory {
  uid: string
  blockSize: number
  memoryHex: string
}

/** A plan for `nfcvWrite(plan)`: the app refuses a block outside the aux region or old bytes the tag does not hold. */
export interface NfcvPlan {
  uid: string
  blockSize: number
  auxFirstBlock: number
  auxLastBlock: number
  writes: { block: number; oldHex: string; newHex: string }[]
}

export interface NfcvBridge {
  nfcv?: boolean
  nfcvRead?: () => Promise<NfcvMemory>
  nfcvWrite?: (plan: NfcvPlan) => Promise<{ written: number }>
}

/** The app's bridge when it reads and writes NFC-V tags; null in a browser without it. */
export function nfcvBridge(): Required<NfcvBridge> | null {
  const bridge = typeof window === 'undefined' ? undefined : window.ScadBuddyNfc
  if (!bridge?.nfcv || !bridge.nfcvRead || !bridge.nfcvWrite) return null
  return bridge as Required<NfcvBridge>
}
