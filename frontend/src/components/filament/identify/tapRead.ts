import { ApiError } from '../../../api/client'
import { postTagRead, type NdefRecord, type TagReadResult } from '../../../api/filament'
import { takeMifare } from '../../../lib/nativeMifare'

/** A 4-byte UID with no NDEF records, as a Bambu tag's side gives: a browser reads no more of it (Web NFC is NDEF only). */
export const bambuSide = (uid: string, records: NdefRecord[]) => records.length === 0 && uid.replace(/[^0-9a-f]/gi, '').length === 8

/**
 * One tap's read. In the ScadBuddy app a Bambu tag's MIFARE blocks come with the tap, and core
 * finds the spool by its tray UUID, so either side names it (#8148). A server that does not
 * decode them (503 `mifare_needs_core`, 422 `mifare_unreadable` or `mifare_invalid`, refused
 * before anything is recorded) gets the plain read, as the scan page does it. `blocks` says
 * whether the answer came from the blocks.
 */
export async function postTap(uid: string, records: NdefRecord[]): Promise<{ result: TagReadResult; blocks: boolean }> {
  const plain = { uid: uid || null, tag_type: null, records }
  const mifare = takeMifare(uid)
  if (!mifare) return { result: await postTagRead(plain), blocks: false }
  try {
    return { result: await postTagRead({ ...mifare, records: [] }), blocks: true }
  } catch (cause) {
    const undecoded = cause instanceof ApiError && ((cause.status === 422 && (cause.problem.code === 'mifare_unreadable' || cause.problem.code === 'mifare_invalid')) || (cause.status === 503 && cause.problem.code === 'mifare_needs_core'))
    if (!undecoded) throw cause
    return { result: await postTagRead(plain), blocks: false }
  }
}
