import { NfcIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../../api/client'
import { postTagRead, type NdefRecord, type Spool, type TagReadResult } from '../../../api/filament'
import { takeMifare } from '../../../lib/nativeMifare'
import type { nfcSupport, Reading } from '../../../lib/webNfc'
import { DefinedFields } from '../../entities/DefinedFields'
import { useSpoolFromTag } from '../scan/useSpoolFromTag'
import { SPOOL_FORMATS } from './camera'
import { CodeWay, Said, type CodeCopy, type CodeSearch, type CodeTools } from './CodeWay'
import { PhoneRow } from './PhoneRow'
import { reasonOf } from './reason'
import { usable } from './usable'
import { useTagReads } from './useTagReads'
import { Button } from '@/components/ui/button'

type OnIdentified = (spool: Spool | null) => void

const SPOOL_COPY: CodeCopy = { label: 'Spool code', placeholder: 'S-142', noLabel: 'No spool label or barcode was found in the photo. Take it again, or type the code.' }

/** A 4-byte UID with no NDEF records, as a Bambu tag's side gives: a browser reads no more of it (Web NFC is NDEF only). */
const bambuSide = (uid: string, records: NdefRecord[]) => records.length === 0 && uid.replace(/[^0-9a-f]/gi, '').length === 8

/**
 * One tap's read. In the ScadBuddy app a Bambu tag's MIFARE blocks come with the tap, and core
 * finds the spool by its tray UUID, so either side names it (#8148). A server that does not
 * decode them (503 `mifare_needs_core`, 422 `mifare_unreadable` or `mifare_invalid`, refused
 * before anything is recorded) gets the plain read, as the scan page does it. `blocks` says
 * whether the answer came from the blocks.
 */
async function postTap(uid: string, records: NdefRecord[]): Promise<{ result: TagReadResult; blocks: boolean }> {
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

/** One tag read's answer: the spool or the sentence why none (`found`, null when the read names nothing), and the read. */
interface TapAnswer {
  uid: string
  records: NdefRecord[]
  result: TagReadResult
  blocks: boolean
  found: Spool | string | null
}

/** A Web NFC tap's answer, and the read number the tap got at its start. */
interface TapRead {
  answer: TapAnswer
  mine: number
}

/** What a tag read names: the spool that holds the tag, or the code its records hold. */
async function answerOf(read: Omit<TapAnswer, 'found'>, allowArchived: boolean, fromCode: (code: string) => Promise<Spool | string>): Promise<TapAnswer> {
  const { result } = read
  const found =
    result.next === 'open_spool' && result.spool
      ? usable(result.spool, allowArchived)
      : result.next === 'open_code' && result.resolved
        ? await fromCode(result.resolved.code)
        : null
  return { ...read, found }
}

/**
 * #8758 — the picker's one Scan way, as `ScanButton` (#8550) does it: everything that can read
 * a label, a barcode or a tag listens at once, and the newest read wins.
 * - The phone app first (#8704, `PhoneRow`): its tag read takes the Web NFC tag's path below,
 *   and its code scan takes the photo's path (`CodeWay`'s `takeScan`).
 * - The code way (`CodeWay`): a typed code, the live camera where `BarcodeDetector` is (not in a
 *   frame), and "Attach a photo" on every device. It reads a ScadBuddy QR label or the maker's
 *   barcode (`SPOOL_FORMATS`); a barcode that names no spool becomes a "Pick by hand" search
 *   (`onSearch`, #8372).
 * - Web NFC where the browser has it (`nfc` is `ok`): each tap posts to `POST /filament/tags/reads`.
 * A known tag names its spool; an unknown tag offers a new spool (`UnknownTag`).
 */
export function SpoolScanWay({
  onIdentified,
  onPickByHand,
  onSearch,
  allowArchived,
  nfc,
  fromText,
  fromCode,
}: {
  onIdentified: OnIdentified
  onPickByHand: () => void
  onSearch: (search: string) => void
  allowArchived: boolean
  nfc: ReturnType<typeof nfcSupport>
  fromText: (text: string) => Promise<Spool | string | CodeSearch>
  fromCode: (code: string) => Promise<Spool | string>
}) {
  const [unknown, setUnknown] = useState<{ key: number; uid: string; records: NdefRecord[]; result: TagReadResult } | null>(null)
  const [unseenSide, setUnseenSide] = useState(false)
  const [tagSaid, setTagSaid] = useState<string | null>(null)
  const unknowns = useRef(0)
  /**
   * The newest read's number: a tag's answer names a spool only while no read began after it
   * (the code way's own reads bump it through `onRead`). Each read keeps the number it got at
   * its start and gives it back with its answer.
   */
  const reads = useRef(0)
  const code = useRef<CodeTools>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** A new read: until it answers, the last tag's answer goes, and an older tag read names nothing. */
  function newRead(): number {
    reads.current += 1
    setUnknown(null)
    setUnseenSide(false)
    setTagSaid(null)
    return reads.current
  }

  function take({ uid, records, result, blocks, found }: TapAnswer, mine: number) {
    if (!mounted.current || mine !== reads.current) return
    if (found !== null) return typeof found === 'string' ? setTagSaid(found) : onIdentified(found)
    // A 4-byte UID with no records, read without the app: no spool holds it, and making one could duplicate a spool.
    if (result.next === 'bind_or_create' && !blocks && bambuSide(uid, records)) return setUnseenSide(true)
    if (result.next === 'bind_or_create') return setUnknown({ key: (unknowns.current += 1), uid, records, result })
    setTagSaid('This tag has no serial number. Pick the spool by hand.')
  }

  /** The phone's tag read: core read the whole tag (a Bambu tag's blocks too), so there is no unseen side. */
  async function phoneTag(result: TagReadResult, mine: number) {
    // A read with no tag has no serial number: offer no new spool for it, as `take` does. Its records
    // can still name a code (`open_code`), and that code still names its spool.
    const uid = result.tag?.tag_uid ?? ''
    if (!uid && result.next !== 'open_code') return take({ uid, records: [], result: { ...result, next: 'none' }, blocks: true, found: null }, mine)
    try {
      take(await answerOf({ uid, records: [], result, blocks: true }, allowArchived, fromCode), mine)
    } catch (cause) {
      if (mounted.current && mine === reads.current) setTagSaid(`ScadBuddy could not look up the tag: ${reasonOf(cause, 'try the tag again')}.`)
    }
  }

  return (
    <CodeWay
      kind="spool"
      copy={SPOOL_COPY}
      fromText={fromText}
      fromCode={fromCode}
      onIdentified={onIdentified}
      onSearch={onSearch}
      camera={nfc !== 'embedded'}
      formats={SPOOL_FORMATS}
      live
      onRead={() => void newRead()}
      control={code}
      lead={
        <PhoneRow
          onStart={() => ({ tag: newRead(), code: code.current?.start() ?? 0 })}
          onTag={(result, run) => void phoneTag(result, run.tag)}
          onCodes={(scan, run) => void code.current?.takeScan(scan, run.code)}
          onFail={(message, run) => code.current?.say(message, run.code)}
        />
      }
    >
      {nfc === 'ok' && (
        <NfcListen
          read={async (reading) => {
            // `useTagReads` calls `onTap` just before `read`: this is the tap's number.
            const mine = reads.current
            const { result, blocks } = await postTap(reading.uid, reading.records)
            return { answer: await answerOf({ uid: reading.uid, records: reading.records, result, blocks }, allowArchived, fromCode), mine }
          }}
          onTap={() => {
            newRead()
            // The code way's reads that are out no longer name a spool either.
            code.current?.start()
          }}
          onAnswer={({ answer, mine }) => take(answer, mine)}
        />
      )}
      {unseenSide && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Said>This side of the Bambu tag is on no spool yet. Tap the other side, scan the label, or pick the spool by hand.</Said>
          <Button type="button" size="sm" variant="link" className="h-auto px-0" onClick={onPickByHand}>
            Pick it by hand
          </Button>
        </div>
      )}
      {unknown && (
        <UnknownTag
          key={unknown.key}
          uid={unknown.uid}
          records={unknown.records}
          result={unknown.result}
          onMade={(spool) => {
            setUnknown(null)
            onIdentified(spool)
          }}
          onPickByHand={onPickByHand}
        />
      )}
      {tagSaid && <Said>{tagSaid}</Said>}
    </CodeWay>
  )
}

/** Web NFC while the Scan way is open (`useTagReads`): the newest tap's answer names the spool. */
function NfcListen({ read, onTap, onAnswer }: { read: (reading: Reading) => Promise<TapRead>; onTap: () => void; onAnswer: (read: TapRead) => void }) {
  const { error } = useTagReads({ read, onTap, onAnswer })
  return (
    <>
      <p className="flex items-center gap-2 text-[13px]">
        <span className="relative flex size-4 items-center justify-center" aria-hidden="true">
          {!error && <span className="absolute inset-0 rounded-full bg-primary/40 motion-safe:animate-ping" />}
          <NfcIcon className="relative size-4 text-primary" />
        </span>
        Or hold the spool's tag to this phone.
      </p>
      {error && <Said>{error}</Said>}
    </>
  )
}

/**
 * A tag no spool holds: make a spool from its draft (with the spool's required properties) and
 * bind the tag, as the scan page does (`useSpoolFromTag`). A failed bind keeps the made spool,
 * and "Bind to spool #N" binds that one: a retry makes no second spool. A phone read binds by
 * its UID alone: core keeps what the phone read.
 */
function UnknownTag({ uid, records, result, onMade, onPickByHand }: { uid: string; records: NdefRecord[]; result: TagReadResult; onMade: (spool: Spool) => void; onPickByHand: () => void }) {
  const { schema, defined, setDefined, fieldErrors, made, busy, error, create } = useSpoolFromTag(uid, records, result.draft)
  /** Whether the card is still on the page: a spool made after the person moved on (another way, a suggestion) names nothing. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function make() {
    const bound = await create()
    if (bound?.spool && mounted.current) onMade(bound.spool)
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-[13px] font-medium">This tag is not on a spool yet.</p>
      {!made && result.draft && <DefinedFields schema={schema} values={defined} onChange={setDefined} errors={fieldErrors} />}
      <div className="flex flex-wrap items-center gap-2">
        {(made || result.draft) && (
          <Button type="button" size="sm" disabled={busy} onClick={() => void make()}>
            {made ? `Bind to spool #${made.number}` : 'Make a spool from this tag'}
          </Button>
        )}
        <Button type="button" size="sm" variant="link" className="px-0" onClick={onPickByHand}>
          Pick it by hand
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
    </div>
  )
}
