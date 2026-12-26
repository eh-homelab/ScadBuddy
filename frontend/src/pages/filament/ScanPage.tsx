import { ChevronDownIcon, CopyIcon, NfcIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ApiError } from '../../api/client'
import { getSpool, postTagRead, type TagReadIn, type TagReadResult } from '../../api/filament'
import { scanImageUrl } from '../../api/scan'
import { PHONE_METHODS, usePhones, type Phones } from '../../components/devices/phoneReads'
import { UseMyPhone } from '../../components/devices/UseMyPhone'
import { BambuFields, type BambuTag } from '../../components/filament/scan/BambuFields'
import { CodeCard } from '../../components/filament/scan/CodeCard'
import { KnownTag, TagChipLine } from '../../components/filament/scan/KnownTag'
import { NfcJobBanner } from '../../components/filament/scan/NfcJobBanner'
import { OpenPrintTagFields, type OpenPrintTag } from '../../components/filament/scan/OpenPrintTagFields'
import { WriteConsumedWeight } from '../../components/filament/scan/WriteConsumedWeight'
import { DecodedFields, NewTag } from '../../components/filament/scan/NewTag'
import { ScanCameraProvider } from '../../components/filament/scan/ScanCameraProvider'
import { ScanCode } from '../../components/filament/scan/ScanCode'
import { readLog, type ReadEntry, useShowCard } from '../../components/filament/scan/scanLog'
import { ScanLogRow, SpoolChips, ThingChips } from '../../components/filament/scan/ScanLogRow'
import { type ReadScan, scanOfRead, useScanCamera } from '../../components/filament/scan/scanCamera'
import { ScanRouterContext, useScanRouter, useScanRouterState } from '../../components/filament/scan/scanRouter'
import { type ScanSpool, ScanSpoolContext, spoolOfResolved, useScanSpool } from '../../components/filament/scan/scanSpool'
import { useKeptGeneration, useKeptLog } from '../../lib/keptLog'
import { codeLabel } from '../../lib/resolvedCode'
import { hitOfTagRead } from '../../lib/scanOutcome'
import { takeMifare } from '../../lib/nativeMifare'
import { chipFields, NfcSession, nfcRefusal, nfcSupport, type Reading, type WireRecord } from '../../lib/webNfc'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

const timeOf = (at: Date) => at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const outcomeOf = (result: TagReadResult) =>
  result.spool ? `Spool #${result.spool.number}` : result.resolved ? codeLabel(result.resolved) : result.next === 'none' ? 'No serial number' : 'New tag'
/** What the live region says of a read, for a person who cannot see the list change. */
const announcementOf = (uid: string, result: TagReadResult) =>
  uid ? `Read ${uid}: ${outcomeOf(result).replace(/^\w/, (first) => first.toLowerCase())}` : 'Read a tag with no serial number'
const UNREADABLE = 'This tag could not be read. Hold it to the phone again.'

/** Core's 500 when it could not look up the photo's key (`tools/go/core/internal/tagreads/image.go` `imageOf`). */
const PHOTO_CHECK_FAILED = 'the photo could not be checked'

/**
 * Whether the server refused a read's photo or place. Core checks both before it records
 * anything (`tagreads.go` `serve`), so these answers recorded nothing: a 422 of either, and
 * the 500 of its photo check. Any other 5xx can come after core recorded the read.
 */
function refusesScan(cause: unknown): boolean {
  if (!(cause instanceof ApiError)) return false
  if (cause.status === 500) return cause.problem.detail === PHOTO_CHECK_FAILED
  if (cause.status !== 422) return false
  if (cause.problem.code === 'image_not_found') return true
  const errors = cause.problem.errors
  return Array.isArray(errors) && errors.some((one: { loc?: unknown[] }) => one.loc?.[1] === 'image' || one.loc?.[1] === 'location')
}

/**
 * Posts a tap's reads with its photo and place (#8271). When the server refuses either, it
 * posts that read once more without them, and the tap's later reads go without them too.
 */
function scanPoster(scan: Pick<ReadScan, 'image' | 'location'>): (body: TagReadIn) => Promise<TagReadResult> {
  let extra = scan.image || scan.location ? scan : null
  return (body) => {
    if (!extra) return postTagRead(body)
    return postTagRead({ ...body, ...extra }).catch((cause: unknown) => {
      if (!refusesScan(cause)) throw cause
      extra = null
      return postTagRead(body)
    })
  }
}

/** "Open what I scan at once", remembered on this phone: `"1"` when on; off when unset or storage is blocked. */
export const OPEN_AT_ONCE_KEY = 'scadbuddy.scan.openAtOnce'
function readOpenAtOnce(): boolean {
  try {
    return localStorage.getItem(OPEN_AT_ONCE_KEY) === '1'
  } catch {
    return false
  }
}
function writeOpenAtOnce(on: boolean) {
  try {
    if (on) localStorage.setItem(OPEN_AT_ONCE_KEY, '1')
    else localStorage.removeItem(OPEN_AT_ONCE_KEY)
  } catch {
    // A blocked storage keeps the switch for this page only.
  }
}

/**
 * #7273 — the phone page (spec 2026-11-23-web-nfc-tags-design.md, screens 1 to 4). One Web NFC
 * scan runs from the first "Scan" until the page goes; each tap is posted to `POST /tags/reads`
 * and listed newest first, and the newest opens: its spool (screen 2), a new tag (screen 3), or a
 * tag with no serial number, or the thing a code on a tag or label names (`CodeCard`, #6955). An
 * agent's NFC job shows on top until the person arms or declines it (`NfcJobBanner`). With "Open
 * what I scan at once" on, a read that opens something navigates there, and the page starts
 * the scan by itself when it opens. A browser without Web NFC gets the page's address to open
 * elsewhere, under "Help". #8470: the spool a read or a scan opened last is the page's open spool
 * (`ScanSpoolContext`), which a code that names nothing can be added to.
 *
 * #9825: every reader's hit takes one way on (`ScanRouterContext`, `lib/scanOutcome.ts`): a
 * task that waits for it first, else the thing at once with the switch on, else its card here.
 * One way is the primary (`primaryWay`), the others are "Other ways to scan", and the Web NFC
 * set-up is under "Help".
 */
export function ScanPage() {
  const [support] = useState(nfcSupport)
  const phones = usePhones(PHONE_METHODS)
  const [spool, setSpool] = useState<ScanSpool | null>(null)
  const openSpool = useMemo(() => ({ spool, open: setSpool }), [spool])
  const [openAtOnce, setOpenAtOnce] = useState(readOpenAtOnce)
  const openAtOnceId = useId()
  const router = useScanRouterState(openAtOnce)
  const primary = primaryWay(support, phones)
  // A phone shows among the other ways once its list is read, unless it is the primary.
  const otherPhone = primary !== 'phone' && !phones.hidden
  const otherCamera = primary !== 'camera'
  // The scan toggle sits in the title row, which stays at the top, so it never covers the reads.
  const [toggleSlot, setToggleSlot] = useState<HTMLElement | null>(null)
  const setOpenAtOnceAndRemember = (on: boolean) => {
    setOpenAtOnce(on)
    writeOpenAtOnce(on)
  }
  // The shell's <main> clips overflow, so the page scrolls itself, as every page does; the sticky
  // title row sticks to the top of this pane.
  return (
    <div data-testid="scan-page" className="h-full overflow-y-auto">
    <div className="mx-auto flex min-h-full w-full max-w-md min-w-0 flex-col gap-5 px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-[13px]">
      {/* A child of the page column itself, so it stays at the top for the whole page. */}
      <div className="sticky top-0 z-10 -mx-4 -mb-4 flex min-h-11 items-center justify-between gap-3 bg-background/95 px-4 py-1.5 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <h1 className="text-lg font-semibold tracking-tight">Scan</h1>
        <div ref={setToggleSlot} data-testid="scan-toggle-slot" className="flex items-center" />
      </div>
      <p className="text-muted-foreground">Hold a tag or a label to the phone: a spool's tag, a place's tag, or a label with a code such as L-12 or S-142.</p>
      <ScanRouterContext.Provider value={router}>
        <ScanSpoolContext.Provider value={openSpool}>
          <ScanCameraProvider>
            {/*
              #9836: "Use my phone" and "Scan code" each keep one place in the tree, and CSS `order`
              draws them first or under "Other ways to scan". A change of the primary way then keeps
              a read on screen and an open call (`DeviceCall` cancels its call when it unmounts).
              Each margin tops `gap-3` up to the old spacing: `gap-5` between groups, `gap-4` among the other ways.
            */}
            <div className="flex flex-col gap-3">
              <div data-testid="scan-way-phone" data-place={wayPlace(primary === 'phone')} className={cn('empty:hidden', primary === 'phone' ? 'order-1' : 'order-5 mt-1')}>
                <UseMyPhone phones={phones} secondary={primary !== 'phone'} />
              </div>
              <div data-testid="scan-way-camera" data-place={wayPlace(primary === 'camera')} className={cn('empty:hidden', primary === 'camera' ? 'order-1' : 'order-6 mt-1')}>
                <ScanCode secondary={primary !== 'camera'} />
              </div>
              {support === 'ok' && (
                <div className="order-2">
                  <Scanner toggleSlot={toggleSlot} primary={primary === 'nfc'} />
                </div>
              )}
              <div className="order-3 mt-2 flex items-center gap-3">
                <Switch id={openAtOnceId} checked={openAtOnce} onCheckedChange={setOpenAtOnceAndRemember} />
                <label htmlFor={openAtOnceId} className="font-medium">
                  Open what I scan at once
                </label>
              </div>
              {(otherPhone || otherCamera) && (
                <h2 className="order-4 mt-2 border-t border-border pt-4 text-xs font-medium text-muted-foreground">Other ways to scan</h2>
              )}
            </div>
          </ScanCameraProvider>
        </ScanSpoolContext.Provider>
      </ScanRouterContext.Provider>
      <Help support={support} />
    </div>
    </div>
  )
}

/** Where a way shows: first (`primary`), or under "Other ways to scan" (`other`). */
const wayPlace = (first: boolean) => (first ? 'primary' : 'other')

/** Whether the page runs in the ScadBuddy app, whose own NFC reader is this phone's (`nativeMifare.ts`). */
const inApp = () => window.ScadBuddyNfc?.native === true

/**
 * #9825 — the one way the page puts first: the ScadBuddy app's own reader when the page runs in
 * it, else a paired phone core can call, else this browser's Web NFC (Chrome on Android), else
 * the camera or a photo, which every browser has.
 */
function primaryWay(support: ReturnType<typeof nfcSupport>, phones: Pick<Phones, 'device'>): 'phone' | 'nfc' | 'camera' {
  if (support === 'ok' && inApp()) return 'nfc'
  if (phones.device) return 'phone'
  if (support === 'ok') return 'nfc'
  return 'camera'
}

/** "Help": where Web NFC works, and how to turn NFC on (#9825: out of the way of the scan). */
function Help({ support }: { support: ReturnType<typeof nfcSupport> }) {
  return (
    <Collapsible className="group pb-4">
      <CollapsibleTrigger className="inline-flex cursor-pointer items-center gap-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        <ChevronDownIcon aria-hidden="true" className="size-4 transition-transform group-data-[state=open]:rotate-180" />
        Help
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-3 flex flex-col gap-4">
        {support !== 'ok' && <Unsupported embedded={support === 'embedded'} />}
        <section aria-label="Turn NFC on" className="flex flex-col gap-1">
          <h2 className="font-medium">Turn NFC on</h2>
          <ol className="list-decimal space-y-1 pl-5">
            <li>On the phone, open Settings and search for “NFC”.</li>
            <li>Turn NFC on.</li>
            <li>Open this page in Chrome and tap Scan. Chrome asks once to allow NFC for the site.</li>
          </ol>
        </section>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Screen 4: this browser cannot read tags itself. */
function Unsupported({ embedded }: { embedded: boolean }) {
  const href = window.location.href
  const [copied, setCopied] = useState<boolean | null>(null)
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <p className="text-base font-medium">Open this page in Chrome on Android</p>
        {embedded && <p>Open it in its own tab, not inside Bambuddy: the browser lets only a page in its own tab use NFC.</p>}
        <p className="text-muted-foreground">Copy this address, then open it on the phone.</p>
      </div>
      <div className="flex gap-2">
        <Input readOnly value={href} aria-label="This page's address" className="h-11 text-base" onFocus={(event) => event.target.select()} />
        <Button
          type="button"
          variant="outline"
          className="h-11"
          onClick={() =>
            void navigator.clipboard.writeText(href).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          <CopyIcon /> Copy
        </Button>
      </div>
      <p aria-live="polite" className={cn(copied === false && 'text-warn')}>
        {copied === true && 'Copied'}
        {copied === false && 'The address was not copied. Select it and copy it by hand.'}
      </p>
    </div>
  )
}

/** Every read of this UID, with the change; the others as they are. */
const forTag = (entries: ReadEntry[], uid: string, change: Partial<ReadEntry>) => entries.map((one) => (one.uid === uid ? { ...one, ...change } : one))

/** Screens 1 to 3. `primary`: Web NFC is the page's primary way, so its Scan button is filled. */
function Scanner({ toggleSlot, primary }: { toggleSlot: HTMLElement | null; primary: boolean }) {
  const [session] = useState(() => new NfcSession())
  // The scan may be started here, by an agent job's Arm or by a write: the button follows the session.
  const scanning = useSyncExternalStore(
    useCallback((changed: () => void) => session.onActiveChange(changed), [session]),
    () => session.active,
  )
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // #11551: the log outlives the page, as its links leave it.
  const entries = useKeptLog(readLog)
  // #11586: what a card of this render does is this person's: an answer after their sign-out changes nothing in the next log.
  const person = useKeptGeneration(readLog)
  const write = (next: (now: ReadEntry[]) => ReadEntry[]) => readLog.set(next, person)
  const [openKey, setOpenKey] = useState<number | null>(null)
  const [announcement, setAnnouncement] = useState('')
  // The log is newest first, so its first row has the highest key.
  const nextKey = useRef(entries[0]?.key ?? 0)
  const { card, show } = useShowCard()
  const camera = useScanCamera()
  const router = useScanRouter()
  // Taps whose photo, place or answer the page still waits for.
  const [pending, setPending] = useState(0)
  // The reading handler is bound once (below); these refs give it the current camera and router.
  const cameraRef = useRef(camera)
  const routerRef = useRef(router)
  useEffect(() => {
    cameraRef.current = camera
    routerRef.current = router
  }, [camera, router])

  useEffect(() => {
    const nfc = session
    // The session never changes (`useState`'s initialiser), so this runs once.
    // A read's answer that lands after the page is gone (a tap while an earlier tap's answer
    // navigated away) is dropped; the page's router navigates at most once.
    let alive = true
    const off = nfc.onReading((reading: Reading) => {
      // #11586: an answer that lands after the person who tapped signed out is dropped too.
      const from = readLog.generation()
      const wanted = () => alive && from === readLog.generation()
      // In the ScadBuddy app a Bambu tag's blocks come with the tap; the server decodes them (#8148).
      // A server that does not decode them yet (core's area off, 503 mifare_needs_core), or
      // that cannot take these (core's 422 mifare_unreadable or mifare_invalid, a 7-byte UID
      // say, both before it records anything),
      // still finds the tag by its UID and records, as before. Any other refusal is the answer:
      // core may have recorded the read, so a second post would record the tap twice.
      // #8271: while the camera is on, the read goes with its photo and the phone's place
      // (`scanOfRead`), each only when the page got it in time.
      const mifare = takeMifare(reading.uid)
      const plain = { uid: reading.uid || null, tag_type: null, records: reading.records, ...chipFields(reading.tag) }
      setPending((now) => now + 1)
      const read = scanOfRead(cameraRef.current).then(({ scanId, ...scan }) => {
        const post = scanPoster(scan)
        const answer = mifare
          ? post({ ...mifare, records: [] }).catch((cause: unknown) => {
              if (cause instanceof ApiError && ((cause.status === 422 && (cause.problem.code === 'mifare_unreadable' || cause.problem.code === 'mifare_invalid')) || (cause.status === 503 && cause.problem.code === 'mifare_needs_core'))) return post(plain)
              throw cause
            })
          : post(plain)
        return answer.then((result) => ({ result, scanId }))
      })
      const done = () => {
        if (alive) setPending((now) => now - 1)
      }
      read.then(done, done)
      read.then(
        ({ result, scanId }) => {
          if (!wanted()) return
          const key = (nextKey.current += 1)
          readLog.set((now) => [{ key, at: new Date(), uid: reading.uid, records: reading.records, result, held: {}, ...(reading.tag ? { tag: reading.tag } : {}), ...(scanId ? { photo: scanId } : {}) }, ...now])
          setOpenKey(key)
          setError(null)
          // The read's number makes each announcement new: a live region says nothing when its text stays the same.
          setAnnouncement(`${announcementOf(reading.uid, result)} (read ${key})`)
          // #9825: the page's way on, as for every reader: a task that waits for the spool or
          // place first (#8550), else the thing at once with the switch on.
          routerRef.current?.route(hitOfTagRead(result))
        },
        (cause: unknown) => {
          if (wanted()) setError(`ScadBuddy could not look up the tag: ${cause instanceof ApiError ? cause.detail : 'try the tag again'}.`)
        },
      )
    })
    const offError = nfc.onReadingError(() => setError(UNREADABLE))
    return () => {
      alive = false
      off()
      offError()
      nfc.stop()
    }
  }, [session])

  // A spool may have moved, or been weighed, since the page was left: each one is read again, once.
  useEffect(() => {
    let alive = true
    const before = new Map(readLog.get().map((one) => [one.key, one.result.spool]))
    for (const id of new Set([...before.values()].flatMap((spool) => (spool ? [spool.id] : [])))) {
      getSpool(id).then(
        (spool) => {
          // A weighing or a bind made here meanwhile is newer than this read.
          const unchanged = (one: ReadEntry) => one.result.spool?.id === id && one.result.spool === before.get(one.key)
          if (alive) readLog.set((now) => now.map((one) => (unchanged(one) ? { ...one, result: { ...one.result, spool } } : one)))
        },
        // The log keeps what it knew; the spool's own page says what became of it.
        () => undefined,
      )
    }
    return () => {
      alive = false
    }
  }, [])

  async function start() {
    if (scanning || starting) return
    setStarting(true)
    setError(null)
    try {
      await session.start()
    } catch (cause) {
      setError(nfcRefusal(cause))
    } finally {
      setStarting(false)
    }
  }

  // With the switch on, the page scans as soon as it opens (coming back from a thing it opened
  // included); a refusal is worded as the button's would be, and the button stays to try again.
  const autoStarted = useRef(false)
  useEffect(() => {
    if (autoStarted.current || !readOpenAtOnce()) return
    autoStarted.current = true
    void start()
    // Once, on mount: `start` reads the session, which never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const update = (key: number, change: Partial<ReadEntry>) => write((now) => now.map((one) => (one.key === key ? { ...one, ...change } : one)))
  /**
   * A new answer for one read (a bind, a weighing) is the answer for every read of the same tag
   * this session: an older read of it must not offer "Create" again, nor show old grams.
   */
  const answer = (key: number, result: TagReadResult) =>
    write((now) => {
      const uid = now.find((one) => one.key === key)?.uid
      return uid ? forTag(now, uid, { result }) : now.map((one) => (one.key === key ? { ...one, result } : one))
    })
  /**
   * A checked write from the opened read `from`: every read of the written UID takes the
   * answer and the records it holds now. A write onto another tag (a rebind) opens that tag's
   * newest read, or adds the tag as a read when the list has none, and the tag `from` read is
   * looked up again, as it no longer holds the spool.
   */
  const written = (from: ReadEntry, uid: string, records: WireRecord[], result: TagReadResult) => {
    if (person !== readLog.generation()) return
    if (from.uid === uid) {
      write((now) => forTag(now, uid, { records, result }))
      return
    }
    // `entries` is newest first, so the first read of the UID is its newest.
    const listed = entries.find((one) => one.uid === uid)
    if (listed) {
      write((now) => forTag(now, uid, { records, result }))
      setOpenKey(listed.key)
    } else {
      const key = (nextKey.current += 1)
      write((now) => [{ key, at: new Date(), uid, records, result, held: {} }, ...now])
      setOpenKey(key)
    }
    // A lookup of a tag read before, not a tap: no scan history row.
    postTagRead({ uid: from.uid || null, tag_type: null, records: from.records, tap: false }).then(
      (old) => write((now) => forTag(now, from.uid, { result: old })),
      (cause: unknown) => {
        if (person === readLog.generation()) setError(`ScadBuddy could not look up the old tag again: ${cause instanceof ApiError ? cause.detail : 'read it again'}.`)
      },
    )
  }
  const opened = entries.find((one) => one.key === openKey) ?? null
  // #8470: a read that opened a spool, or a code on a tag that named one, is the page's open spool.
  const openSpool = useScanSpool()?.open
  const readSpool = opened?.result.spool ?? spoolOfResolved(opened?.result.resolved)
  const readId = readSpool?.id
  const readNumber = readSpool?.number
  useEffect(() => {
    if (openSpool && readId && readNumber) openSpool({ id: readId, number: readNumber })
  }, [openSpool, readId, readNumber])

  return (
    <>
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
      <p role="status" aria-label="Last read" className="sr-only">
        {announcement}
      </p>
      <NfcJobBanner session={session} onAnnounce={setAnnouncement} />
      {opened && (
        <div ref={card} tabIndex={-1} className="flex scroll-mt-14 flex-col gap-5 outline-none">
          {/* A tag no spool holds shows its Bambu fields in the New tag card, below the spools it may belong to (#8472). */}
          {opened.result.bambu && opened.result.next !== 'bind_or_create' && <BambuFields bambu={opened.result.bambu as BambuTag} />}
          {opened.result.openprinttag && opened.result.next !== 'bind_or_create' && <OpenPrintTagFields tag={opened.result.openprinttag as unknown as OpenPrintTag} />}
          <ReadView
            key={opened.key}
            entry={opened}
            session={session}
            onChange={(change) => update(opened.key, change)}
            onResult={(result) => answer(opened.key, result)}
            onWritten={(uid, records, result) => written(opened, uid, records, result)}
            onAnnounce={setAnnouncement}
          />
        </div>
      )}
      <section aria-labelledby="scan-reads" className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="scan-reads" className="font-medium">
            This session's reads
          </h2>
          {pending > 0 && (
            <p role="status" aria-label="Reading the tag" className="inline-flex items-center gap-2 text-muted-foreground">
              <span aria-hidden="true" className="size-2 rounded-full bg-primary motion-safe:animate-pulse" />
              Reading the tag…
            </p>
          )}
        </div>
        {entries.length === 0 ? (
          <p className="text-muted-foreground">{scanning ? 'Hold a tag to the back of the phone.' : 'Tap Scan, then hold a tag to the back of the phone.'}</p>
        ) : (
          <ul aria-label="This session's reads" className="flex flex-col divide-y divide-border rounded-lg border border-border">
            {entries.map((entry) => (
              <ScanLogRow
                key={entry.key}
                time={timeOf(entry.at)}
                note={entry.uid || '—'}
                outcome={outcomeOf(entry.result)}
                current={entry.key === openKey}
                onDetails={() => {
                  setOpenKey(entry.key)
                  show()
                }}
                picture={
                  // The photo taken with the tap; a tap with none shows the NFC mark in the same place.
                  entry.photo ? (
                    <img src={scanImageUrl(entry.photo)} alt="" className="size-8 shrink-0 rounded-md bg-muted object-cover" />
                  ) : (
                    <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                      <NfcIcon className="size-4" />
                    </span>
                  )
                }
              >
                {entry.result.spool ? (
                  <SpoolChips id={entry.result.spool.id} label={outcomeOf(entry.result)} spool={entry.result.spool} />
                ) : entry.result.resolved ? (
                  <ThingChips resolved={entry.result.resolved} />
                ) : null}
              </ScanLogRow>
            ))}
          </ul>
        )}
      </section>
      {toggleSlot &&
        createPortal(
          <button
            type="button"
            disabled={starting}
            onClick={() => void start()}
            aria-label={scanning ? 'Scanning — hold a tag to the phone' : 'Scan'}
            className={cn(
              'inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-[13px] font-semibold transition-colors focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60',
              scanning
                ? 'border border-primary/60 bg-primary/10 text-foreground'
                : primary
                  ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                  : 'border border-border bg-background text-foreground hover:bg-muted',
            )}
          >
            <span className="relative flex size-4 items-center justify-center" aria-hidden="true">
              {scanning && <span className="absolute inset-0 rounded-full bg-primary/40 motion-safe:animate-ping" />}
              <NfcIcon className="relative size-4" />
            </span>
            {scanning ? 'Scanning' : 'Scan'}
          </button>,
          toggleSlot,
        )}
    </>
  )
}

/** The read's OpenPrintTag fields with the aux `consumed_weight` the app wrote to the tag (#8067). */
function withConsumed(tag: TagReadResult['openprinttag'], grams: number): TagReadResult['openprinttag'] {
  if (!tag) return tag
  const aux = (tag as unknown as OpenPrintTag).aux
  return { ...tag, aux: { ...(aux ?? {}), consumed_weight: grams } }
}

/** The opened read: screen 2 (with "Write tag", screens 5 and 6), screen 3, or a tag with no serial number. */
function ReadView({
  entry,
  session,
  onChange,
  onResult,
  onWritten,
  onAnnounce,
}: {
  entry: ReadEntry
  session: NfcSession
  onChange: (change: Partial<ReadEntry>) => void
  onResult: (result: TagReadResult) => void
  onWritten: (uid: string, records: WireRecord[], result: TagReadResult) => void
  onAnnounce: (text: string) => void
}) {
  const { result } = entry
  if (result.next === 'open_spool' && result.spool) {
    return (
      <>
        {/* An OpenPrintTag tag holds the weight used; the app writes the spool's to it (#8067). */}
        {result.openprinttag && (
          <WriteConsumedWeight
            spoolId={result.spool.id}
            onWritten={(grams) => onResult({ ...result, openprinttag: withConsumed(result.openprinttag, grams) })}
          />
        )}
        <KnownTag
          spool={result.spool}
          tag={result.tag}
          tagInfo={entry.tag}
          session={session}
          held={entry.held}
          onHeld={(held) => onChange({ held })}
          onSpool={(spool) => onResult({ ...result, spool })}
          onWritten={onWritten}
          onAnnounce={onAnnounce}
        />
      </>
    )
  }
  if (result.next === 'open_code' && result.resolved) {
    return <CodeCard resolved={result.resolved} />
  }
  if (result.next === 'bind_or_create') {
    return (
      <>
      <TagChipLine info={entry.tag} />
      <NewTag
        uid={entry.uid}
        records={entry.records}
        result={result}
        held={entry.held}
        onHeld={(held) => onChange({ held })}
        onBound={onResult}
      />
      </>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      {result.decoded && <DecodedFields decoded={result.decoded} />}
      <p className="font-medium">This tag gave no serial number, so ScadBuddy cannot keep it.</p>
    </div>
  )
}
