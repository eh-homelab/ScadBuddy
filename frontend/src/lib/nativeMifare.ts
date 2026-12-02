import type { NfcRead } from './nfcSpan'
import type { NfcvBridge } from './nfcv'
import { cleanTagUid } from './tagUid'

/** One data block as the ScadBuddy app's bridge gives it (`app/…/NfcBridge.cs`). */
interface BridgeBlock {
  index: number
  dataHex: string
}

/** The app's last MIFARE Classic read (`nfc-polyfill.js`, `window.ScadBuddyNfc.lastMifare`). */
interface BridgeMifare {
  uid: string
  blocks: BridgeBlock[]
}

declare global {
  interface Window {
    ScadBuddyNfc?: { native?: boolean; lastMifare?: BridgeMifare | null } & NfcvBridge
  }
}

/** A MIFARE read as `POST /tags/reads` takes it (#8148). */
export interface MifareRead {
  uid: string
  tag_type: 'mifare_classic'
  mifare_blocks: { index: number; data_hex: string }[]
}

const BLOCK = /^[0-9a-fA-F]{32}$/

/**
 * The app's MIFARE blocks for the tap whose serial number is `serial`, taken once: the app sets
 * `lastMifare` just before it hands the page the reading, and a later tap of another tag must not
 * post them. Null on a browser without the app, for an NDEF tag, or when the blocks are not the
 * shape the server takes; the read then posts its UID and records only. It records no span:
 * `NfcSession` records the tap's span with `mifareSpan` when it reads the tap.
 */
export function takeMifare(serial: string): MifareRead | null {
  const bridge = typeof window === 'undefined' ? undefined : window.ScadBuddyNfc
  const last = mifareFor(serial)
  if (!bridge || !last) return null
  bridge.lastMifare = null
  const blocks = wellFormedBlocks(last)
  if (!usable(blocks)) return null
  return { uid: last.uid, tag_type: 'mifare_classic', mifare_blocks: blocks.map((block) => ({ index: block.index, data_hex: block.dataHex })) }
}

/** The blocks of the shape the server takes: an index from 0 to 63 and 16 bytes of hex. */
function wellFormedBlocks(last: BridgeMifare): BridgeBlock[] {
  return last.blocks.filter(
    (block) => Number.isInteger(block?.index) && block.index >= 0 && block.index < 64 && typeof block.dataHex === 'string' && BLOCK.test(block.dataHex),
  )
}

/** Whether the server takes this many blocks: at least 1 and at most 64. */
function usable(blocks: BridgeBlock[]): boolean {
  return blocks.length > 0 && blocks.length <= 64
}

/** The app's MIFARE read for the tap whose serial number is `serial`, left in place; null when there is none. */
function mifareFor(serial: string): BridgeMifare | null {
  const last = typeof window === 'undefined' ? undefined : window.ScadBuddyNfc?.lastMifare
  if (!last || typeof last.uid !== 'string' || !Array.isArray(last.blocks)) return null
  if (cleanTagUid(last.uid) === null || cleanTagUid(last.uid) !== cleanTagUid(serial)) return null
  return last
}

/**
 * #9097: the `nfc.read` span of the tap whose serial number is `serial` when the app read it as
 * MIFARE Classic, or null when the app gave no blocks for this tap. It leaves the blocks in
 * place for `takeMifare`. The outcome is partial when the server would not take every block the
 * app gave, and an error when `takeMifare` would give no blocks.
 */
export function mifareSpan(serial: string): NfcRead | null {
  const last = mifareFor(serial)
  if (!last) return null
  const blocks = wellFormedBlocks(last)
  if (!usable(blocks)) return { kind: 'mifare_classic', outcome: 'error', blocks: blocks.length, error: 'no_usable_blocks' }
  return { kind: 'mifare_classic', outcome: blocks.length < last.blocks.length ? 'partial' : 'complete', blocks: blocks.length }
}
