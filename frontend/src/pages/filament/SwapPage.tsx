import { ArrowDownIcon, ExternalLinkIcon, NfcIcon, PackageIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import { getLocation, getSpool, listCatalog, moveSpool, staleOf, upsertLocation, type LocationDetail, type Spool } from '../../api/filament'
import { problemCode } from '../../api/filamentPresets'
import { IdentifyPlace } from '../../components/filament/IdentifyPlace'
import { IdentifySpool } from '../../components/filament/IdentifySpool'
import { RgbaSwatch } from '../../components/filament/RgbaSwatch'
import { WritePlaceTag } from '../../components/filament/WritePlaceTag'
import { EntityChip } from '../../components/filament/scan/ScanLogRow'
import { WriteTag } from '../../components/filament/scan/WriteTag'
import { openExternal } from '../../lib/embed'
import { spoolCode } from '../../lib/homeReturns'
import { useKeptGeneration, useKeptLog } from '../../lib/keptLog'
import { KINDS_WAIT_MS, afterMove, isWaiting, moveFirst, nameTarget, reread, takeOutFirst, type Chain, type Held, type Next, type Waiting } from '../../lib/swapChain'
import { swapLog, type SwapPart } from '../../lib/swapLog'
import { offerUndo } from '../../lib/undo'
import { useLeaveGuard } from '../../lib/useLeaveGuard'
import { NfcSession, nfcSupport } from '../../lib/webNfc'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

type Move = Extract<Next, { kind: 'move' }>
type Support = ReturnType<typeof nfcSupport>

/** Where the page is: the step the person answers, or the answer of the last move. */
type Phase =
  | { kind: 'spool' }
  /** `forId`: a waiting spool whose place the person names now, after its take-out did not go through. */
  | { kind: 'place'; forId?: string }
  | { kind: 'sending' }
  /** A dry box waits to be placed and the location kinds are not read yet (`nextBox`). */
  | { kind: 'checking' }
  | { kind: 'stale'; next: Move; said: string }
  | { kind: 'full'; next: Move; occupant: Spool; cycle: boolean }
  | { kind: 'conflict'; next: Move; archives?: string }
  | { kind: 'failed'; next: Move; said: string; retry: boolean; archives?: string }
  /** #11263: the dry box of `id` that a spool went into this chain, and where the person puts it now. */
  | { kind: 'box'; id: string }

const EMPTY: Chain = { current: null, waiting: [] }
const grams = (value: number) => `${Number(value.toFixed(1))} g`
const reasonOf = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The server could not be reached.')
/** True when the request got no answer (the client's status 0): the same move may go through when sent again. */
const unanswered = (cause: unknown) => !(cause instanceof ApiError) || cause.status === 0
const colourOf = (spool: Spool) => spool.effective?.colour_name ?? spool.colour_name ?? spool.names?.material ?? 'No colour yet'

/** The entry of `id` in the chain, current or waiting. */
const entryOf = (chain: Chain, id: string): Held | null => (chain.current?.spool.id === id ? chain.current : (chain.waiting.find((one) => one.spool.id === id) ?? null))
/** The spool of `id` in the chain, current or waiting. */
const heldOf = (chain: Chain, id: string): Spool | null => entryOf(chain, id)?.spool ?? null

/** The chain without an archived spool: when it was current, the newest waiting spool is current. */
function without(chain: Chain, id: string): Chain {
  if (chain.current?.spool.id === id) return { current: chain.waiting.at(-1) ?? null, waiting: chain.waiting.slice(0, -1) }
  return { current: chain.current, waiting: chain.waiting.filter((one) => one.spool.id !== id) }
}

const HEADINGS: Record<Phase['kind'], string> = {
  spool: 'Which spool?',
  place: 'Where does it go?',
  sending: 'Moving…',
  checking: 'Checking the dry boxes…',
  stale: 'The spool moved meanwhile',
  full: 'The box is full',
  conflict: 'The move did not go through',
  failed: 'The move did not go through',
  box: 'Where does the dry box go?',
}

/**
 * The swap of the person signed in: a sign-out with the page open (`swapLog`'s `generation`) starts it over, so the
 * spools, the places named and the step go with the person (#11586).
 */
export function SwapPage() {
  const person = useKeptGeneration(swapLog)
  return <Swap key={person} person={person} />
}

/**
 * #7168 — the swap wizard: the person names a spool, then its new place, and the page moves it;
 * then the next spool. Each step is a tag, a QR code or a pick by hand, never a default (R4).
 * Each move carries where the spool was read (`expected_location_id`); a stale one is shown and
 * waits for the person (D5). A full dry box asks: archive its spool, move that spool first (the
 * chain of `lib/swapChain.ts`), or choose another place. `nfcSupport()` is read once and passed
 * down: in a frame the page offers its own tab and uses no tag and no camera. A move's answer that
 * comes after `person` signed out sends no further move and lists nothing.
 */
function Swap({ person }: { person: number }) {
  const [nfc] = useState<Support>(nfcSupport)
  const [session] = useState(() => (nfc === 'ok' ? new NfcSession() : null))
  const [chain, setChainState] = useState<Chain>(EMPTY)
  const chainRef = useRef(chain)
  const [phase, setPhase] = useState<Phase>({ kind: 'spool' })
  const [place, setPlace] = useState<LocationDetail | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [writing, setWriting] = useState<'spool' | 'place' | null>(null)
  const log = useKeptLog(swapLog)
  const logKey = useRef(log[0]?.key ?? 0)
  // The names of the places this visit has seen, for the ticket and the stack.
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const addName = (id: string, name: string) => setNames((known) => (known.get(id) === name ? known : new Map(known).set(id, name)))
  // #11263: the places named this visit, and the kinds that are dry storage, so a move into a dry box is known.
  const placesSeen = useRef(new Map<string, LocationDetail>())
  // Null until the read answers; a move can answer first, so the box steps wait for it (`nextBox`).
  const dryKinds = useRef<ReadonlySet<string> | null>(null)
  const kindsRead = useRef<Promise<void> | null>(null)
  // The places of one spool a spool went into since the chain began, in order; each one of a dry-storage kind is
  // offered a new place once the chain ends.
  const boxes = useRef<string[]>([])

  useEffect(() => {
    const read = listCatalog('location-kinds').then(
      (kinds) => {
        dryKinds.current = new Set(kinds.filter((kind) => kind.dry_storage).map((kind) => kind.id))
      },
      // With no kinds, no move is known as one into a dry box, and the swap ends as it did.
      () => {
        dryKinds.current ??= new Set()
      },
    )
    // A read that does not answer in time is no kinds too, so a box step never holds the swap; a later answer still counts.
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, KINDS_WAIT_MS)))
    kindsRead.current = Promise.race([read, late]).then(() => {
      dryKinds.current ??= new Set()
    })
    return () => clearTimeout(timer)
  }, [])

  useEffect(() => () => session?.stop(), [session])

  // A new step moves focus to its heading, so a screen reader reads the step; the first view keeps the page's focus.
  // "Sending" and "checking" are only for a moment: the focus stays, and moves to the step that comes after it, the same kind too.
  const heading = useRef<HTMLHeadingElement>(null)
  // Each dry box is a step of its own, so the next box moves the focus too.
  const step = phase.kind === 'box' ? `box:${phase.id}` : phase.kind
  const shown = useRef<string>(step)
  const sent = useRef(false)
  useLayoutEffect(() => {
    if (step === 'sending' || step === 'checking') {
      sent.current = true
      return
    }
    if (shown.current === step && !sent.current) return
    shown.current = step
    sent.current = false
    heading.current?.focus()
  }, [step])

  const setChain = (next: Chain) => {
    chainRef.current = next
    setChainState(next)
  }
  const placeName = (id: string | null, fallback?: string | null) => (id === null ? 'no place' : (names.get(id) ?? fallback ?? 'a place'))
  const note = (parts: SwapPart[]) => swapLog.set((rows) => [{ key: (logKey.current += 1), parts }, ...rows], person)
  const signedOut = () => person !== swapLog.generation()
  /** Lists a move that went through, and the spool it archived; `there` is the place's name. */
  const noteMove = (next: Move, code: string, there: string, archives?: string) => {
    note([{ kind: 'spool', id: next.spoolId, label: code }, '→', next.target === null ? there : { kind: 'location', id: next.target, label: there }])
    if (archives) note([next.expectedOccupantId ? { kind: 'spool', id: next.expectedOccupantId, label: archives } : archives, 'archived'])
  }

  /** The next step; `said` is the notice shown with it. Once the chain is done, each dry box a spool went into comes first. */
  function toStep(next: Next, said?: string) {
    setPlace(null)
    setWriting(null)
    if (next.kind === 'move') void send(next, undefined, said)
    else {
      if (said) setNotice(said)
      if (next.kind === 'done') nextBox()
      else setPhase({ kind: 'place' })
    }
  }

  /** A move went into `target`: a place of one spool waits; `nextBox` asks a new place for it if it is a dry box (#7167). */
  function movedInto(target: string | null) {
    const there = target === null ? undefined : placesSeen.current.get(target)
    if (there && there.capacity === 1 && !boxes.current.includes(there.id)) boxes.current.push(there.id)
  }

  /**
   * The next dry box to place, else the next spool. While a box waits and the location kinds are not read, the page
   * shows the checking step, which has no action, so no step the person moved on to is replaced.
   */
  function nextBox() {
    const dry = dryKinds.current
    if (dry === null && boxes.current.length > 0) {
      setPhase({ kind: 'checking' })
      void kindsRead.current?.then(nextBox)
      return
    }
    let id = boxes.current.shift()
    while (id !== undefined && !dry?.has(placesSeen.current.get(id)?.kind_id ?? '')) id = boxes.current.shift()
    setPhase(id === undefined ? { kind: 'spool' } : { kind: 'box', id })
  }

  /** Leaves a box step: the notice the chain ended with was for the first step after it. */
  function leaveBox() {
    setNotice(null)
    nextBox()
  }

  async function send(next: Move, archives?: string, said?: string) {
    if (signedOut()) return
    setPhase({ kind: 'sending' })
    setNotice(said ?? null)
    const held = heldOf(chainRef.current, next.spoolId)
    const code = spoolCode(held ?? { number: 0 })
    try {
      const moved = await moveSpool(
        next.spoolId,
        next.target,
        next.ifOccupied === 'replace' && next.expectedOccupantId
          ? { ifOccupied: 'replace', expectedOccupantId: next.expectedOccupantId, expectedLocationId: next.expectedLocationId }
          : { ifOccupied: 'refuse', expectedLocationId: next.expectedLocationId },
      )
      if (signedOut()) return
      // The server's name of the place the spool is in now.
      noteMove(next, code, next.target === null ? 'no place' : (moved.names?.location ?? placeName(next.target)), archives)
      const from = next.expectedLocationId
      const spool = { kind: 'spool' as const, id: next.spoolId, label: code }
      offerUndo(
        `Moved ${code}`,
        [
          ...(archives && next.expectedOccupantId ? [{ kind: 'archive' as const, spoolId: next.expectedOccupantId }] : []),
          { kind: 'move', spoolId: next.spoolId, from, to: next.target, ...(held ? { home: held.home_location_id ?? null } : {}) },
        ],
        (whole) => note(whole ? [spool, 'is back in', from === null ? 'no place' : { kind: 'location', id: from, label: placeName(from) }] : [spool, 'did not go back: the undo stopped']),
      )
      movedInto(next.target)
      const after = afterMove(chainRef.current, moved)
      setChain(after.chain)
      toStep(after.next)
    } catch (cause) {
      await refused(next, code, cause, archives)
    }
  }

  async function refused(next: Move, code: string, cause: unknown, archives?: string) {
    const failed = (again: unknown) => setPhase({ kind: 'failed', next, said: reasonOf(again), retry: unanswered(again), archives })
    const stale = staleOf(cause)
    if (stale) {
      try {
        const spool = await getSpool(next.spoolId)
        // The spool is in the target already (a move whose answer was lost went through): the move is done.
        if (!stale.archived && !spool.archived_at && (spool.location_id ?? null) === next.target) {
          const there = next.target === null ? 'no place' : (spool.names?.location ?? placeName(next.target))
          noteMove(next, code, there, archives)
          movedInto(next.target)
          const after = afterMove(chainRef.current, spool)
          setChain(after.chain)
          toStep(after.next, `${code} is already in ${there}.`)
          return
        }
        if (stale.archived || spool.archived_at) {
          const left = without(chainRef.current, next.spoolId)
          setChain(left)
          setPlace(null)
          if (!left.current) {
            setNotice(`${code} was archived.`)
            nextBox()
            return
          }
          // A move goes out only after its target is named, so the spool left current has one; its move waits for the person too.
          const waits = left.current as Waiting
          setPhase({ kind: 'stale', next: { kind: 'move', spoolId: waits.spool.id, target: waits.target, expectedLocationId: waits.readIn, ifOccupied: 'refuse' }, said: `${code} was archived.` })
          return
        }
        const again = reread(chainRef.current, spool)
        setChain(again.chain)
        const where = spool.location_id ? `${code} is now in ${spool.names?.location ?? 'another place'}.` : `${code} is in no place now.`
        if (spool.location_id && spool.names?.location) addName(spool.location_id, spool.names.location)
        if (again.next.kind === 'move') setPhase({ kind: 'stale', next: again.next, said: where })
        else {
          setNotice(where)
          setPhase({ kind: 'place' })
        }
      } catch (again) {
        failed(again)
      }
      return
    }
    const code409 = problemCode(cause)
    if (code409 === 'box_full') {
      const occupantId = (cause as ApiError).problem.occupant_id
      try {
        const occupant = await getSpool(String(occupantId))
        setPhase({ kind: 'full', next, occupant, cycle: isWaiting(chainRef.current, occupant.id) })
      } catch (again) {
        failed(again)
      }
      return
    }
    if (code409 === 'move_conflict') setPhase({ kind: 'conflict', next, archives })
    else failed(cause)
  }

  function spoolNamed(spool: Spool | null) {
    if (!spool) return
    if (spool.location_id && spool.names?.location) addName(spool.location_id, spool.names.location)
    setChain({ current: { spool, readIn: spool.location_id ?? null }, waiting: chainRef.current.waiting })
    setNotice(null)
    setPhase({ kind: 'place' })
  }

  function placeNamed(named: LocationDetail | null) {
    if (!named) return
    addName(named.id, named.name)
    placesSeen.current.set(named.id, named)
    setPlace(named)
  }

  function moveTo(target: LocationDetail) {
    const waits = phase.kind === 'place' && phase.forId ? chainRef.current.waiting.find((one) => one.spool.id === phase.forId) : undefined
    // A waiting spool goes to the place named instead of to no place; its own target and the chain stay.
    if (waits) return void send({ kind: 'move', spoolId: waits.spool.id, target: target.id, expectedLocationId: waits.readIn, ifOccupied: 'refuse' })
    const { chain: named, next } = nameTarget(chainRef.current, target.id)
    setChain(named)
    if (next.kind === 'move') void send(next)
  }

  /** "Choose another place" names a place for the spool whose move did not go through, current or waiting. */
  function chooseAnother(spoolId: string) {
    setPlace(null)
    setPhase(isWaiting(chainRef.current, spoolId) ? { kind: 'place', forId: spoolId } : { kind: 'place' })
  }

  /** Drops the chain; a dry box its moves filled is still asked about. */
  function clear() {
    setChain(EMPTY)
    setPlace(null)
    setWriting(null)
    setNotice(null)
    nextBox()
  }

  // #11551: the log's links leave the page; while a spool or a dry box waits, leaving asks first.
  const guard = useLeaveGuard(chain.waiting.length > 0 || phase.kind === 'box')

  const current = chain.current
  // The spool the place step names a place for.
  const subject = phase.kind === 'place' && phase.forId ? (entryOf(chain, phase.forId) ?? current) : current
  const busy = phase.kind === 'sending' || phase.kind === 'checking'
  // The text that says why the step is shown, read with its heading.
  const described = phase.kind === 'stale' || phase.kind === 'full' || phase.kind === 'conflict' || phase.kind === 'failed'

  return (
    <div className="h-full overflow-y-auto" data-testid="swap-page">
      <div className="mx-auto flex min-h-full w-full max-w-md min-w-0 flex-col gap-5 px-4 pt-4 pb-8">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold tracking-tight">Swap spools</h1>
          <p className="text-sm text-muted-foreground">Name a spool, then the place it goes to. Then the next spool.</p>
        </div>

        {nfc === 'embedded' && (
          <div className="flex flex-col gap-2 rounded-lg bg-muted px-3 py-2.5">
            <p>Inside Bambuddy the page cannot use tags or the camera. Its own tab can.</p>
            <Button type="button" variant="outline" className="h-11 self-start" onClick={() => openExternal(window.location.href)}>
              <ExternalLinkIcon /> Open the swap page in its own tab
            </Button>
          </div>
        )}
        {nfc === 'no_api' && <p className="text-sm text-muted-foreground">Tags need Chrome on Android or the ScadBuddy app.</p>}

        <section aria-labelledby="swap-step" className="flex flex-col gap-4 rounded-xl border bg-card p-4 shadow-xs">
          {phase.kind !== 'box' && <Ticket spool={subject?.spool ?? null} readIn={subject ? placeName(subject.readIn, subject.spool.names?.location) : null} place={phase.kind === 'place' ? (place?.name ?? null) : null} />}
          <h2 id="swap-step" ref={heading} tabIndex={-1} aria-describedby={described ? 'swap-said' : undefined} className="text-xl font-semibold tracking-tight text-balance outline-none">
            {HEADINGS[phase.kind]}
          </h2>
          {notice && (
            <p role="status" className="border-l-[3px] border-warn py-0.5 pl-3 text-warn">
              {notice}
            </p>
          )}

          {phase.kind === 'spool' && <IdentifySpool nfc={nfc} onIdentified={spoolNamed} />}

          {phase.kind === 'box' && (
            <BoxStep
              key={phase.id}
              id={phase.id}
              nfc={nfc}
              onMoved={(box, target) => {
                note([{ kind: 'location', id: box.id, label: `${box.code} ${box.name}` }, '→', { kind: 'location', id: target.id, label: target.name }])
                leaveBox()
              }}
              onSkip={leaveBox}
            />
          )}

          {phase.kind === 'place' && subject && (
            <>
              <div className="flex flex-wrap gap-2">
                {session && (
                  <Button type="button" variant="outline" className="h-11" aria-label={`Write tag for ${spoolCode(subject.spool)}`} disabled={writing !== null} onClick={() => setWriting('spool')}>
                    <NfcIcon /> Write tag
                  </Button>
                )}
                {chain.waiting.length === 0 && (
                  <Button type="button" variant="ghost" className="h-11" disabled={writing !== null} onClick={clear}>
                    Change spool
                  </Button>
                )}
              </div>
              {session && writing === 'spool' && <WriteTag session={session} spool={subject.spool} onClose={() => setWriting(null)} />}
              {writing === null && !place && <IdentifyPlace nfc={nfc} onIdentified={placeNamed} />}
              {place && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <PackageIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                    <span className="font-medium tabular-nums">{place.code}</span>
                    <span>{place.name}</span>
                    <Button type="button" variant="link" className="ml-auto h-11 px-0" disabled={writing !== null} onClick={() => setPlace(null)}>
                      Change place
                    </Button>
                  </div>
                  {session && writing === null && (
                    <Button type="button" variant="outline" className="h-11" aria-label={`Write tag for ${place.name}`} onClick={() => setWriting('place')}>
                      <NfcIcon /> Write tag
                    </Button>
                  )}
                  {session && writing === 'place' && <WritePlaceTag session={session} place={place} onClose={() => setWriting(null)} />}
                  <Button type="button" className="h-12 text-base" disabled={writing !== null} onClick={() => moveTo(place)}>
                    Move
                  </Button>
                </div>
              )}
            </>
          )}

          {phase.kind === 'sending' && <p role="status" className="text-sm text-muted-foreground">Sending the move…</p>}
          {phase.kind === 'checking' && (
            <p role="status" className="text-sm text-muted-foreground">
              Reading which places are dry boxes, to ask where a box goes now.
            </p>
          )}

          {phase.kind === 'stale' && (
            <div className="flex flex-col gap-3">
              <p id="swap-said">{phase.said}</p>
              <p className="text-sm text-muted-foreground">Check the spool, then move it again.</p>
              <Actions>
                <Button type="button" className="h-12 text-base" onClick={() => void send(phase.next)}>
                  Move {spoolCode(heldOf(chain, phase.next.spoolId) ?? { number: 0 })} to {placeName(phase.next.target)}
                </Button>
                <Button type="button" variant="outline" className="h-11" onClick={() => chooseAnother(phase.next.spoolId)}>
                  Choose another place
                </Button>
              </Actions>
            </div>
          )}

          {phase.kind === 'full' && <FullBox phase={phase} box={placeName(phase.next.target)} chain={chain} send={(next, archives) => void send(next, archives)} setChain={setChain} onMoveFirst={() => toStep({ kind: 'name_target' })} onAnother={() => chooseAnother(phase.next.spoolId)} />}

          {phase.kind === 'conflict' && (
            <div className="flex flex-col gap-3">
              <p id="swap-said">Another move changed the same spools at the same time. Nothing moved.</p>
              <Actions>
                <Button type="button" className="h-12 text-base" onClick={() => void send(phase.next, phase.archives)}>
                  Try again
                </Button>
                <Button type="button" variant="outline" className="h-11" onClick={() => chooseAnother(phase.next.spoolId)}>
                  Choose another place
                </Button>
              </Actions>
            </div>
          )}

          {phase.kind === 'failed' && (
            <div className="flex flex-col gap-3">
              <p id="swap-said" role="alert" className="text-warn">
                {phase.said}
              </p>
              <Actions>
                {phase.retry && (
                  <Button type="button" className="h-12 text-base" onClick={() => void send(phase.next, phase.archives)}>
                    Try again
                  </Button>
                )}
                <Button type="button" variant="outline" className="h-11" onClick={() => chooseAnother(phase.next.spoolId)}>
                  Choose another place
                </Button>
              </Actions>
            </div>
          )}
        </section>

        {chain.waiting.length > 0 && (
          <section aria-labelledby="swap-waiting" className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <h2 id="swap-waiting" className="text-sm font-semibold">
                Waiting
              </h2>
              <Button type="button" variant="ghost" className="h-11" disabled={busy} onClick={clear}>
                Clear
              </Button>
            </div>
            <ol aria-label="Waiting moves" className="flex flex-col gap-1">
              {[...chain.waiting].reverse().map((one) => (
                <li key={one.spool.id} className="flex items-center gap-2 rounded-md bg-muted px-3 py-2">
                  {(one.spool.effective?.rgba ?? one.spool.rgba) && <RgbaSwatch rgba={(one.spool.effective?.rgba ?? one.spool.rgba)!} size="sm" />}
                  <span>
                    {spoolCode(one.spool)} waits for {placeName(one.target)}
                  </span>
                </li>
              ))}
            </ol>
          </section>
        )}

        <section aria-labelledby="swap-log" className="flex flex-col gap-2">
          <h2 id="swap-log" className="text-sm font-semibold">
            Done this visit
          </h2>
          {log.length === 0 && <p className="text-sm text-muted-foreground">No spool moved yet.</p>}
          <ul aria-label="Moves done" className="flex flex-col divide-y">
            {log.map((row) => (
              <li key={row.key} className="flex flex-wrap items-center gap-2 py-2">
                {row.parts.map((part, at) =>
                  typeof part === 'string' ? (
                    <span key={at}>{part}</span>
                  ) : (
                    <EntityChip key={at} kind={part.kind} id={part.id}>
                      {part.label}
                    </EntityChip>
                  ),
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>
      <AlertDialog open={guard.pending !== null} onOpenChange={(next) => !next && guard.stay()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave this swap?</AlertDialogTitle>
            <AlertDialogDescription>
              {chain.waiting.length > 0
                ? `${chain.waiting.map((one) => spoolCode(one.spool)).join(', ')} still ${chain.waiting.length === 1 ? 'waits' : 'wait'} for a move. The page forgets that when you leave.`
                : 'The dry box still waits for its new place. The page forgets that when you leave.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={guard.leave}>
              Leave
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/**
 * #11263 — the dry box a spool just went into, and where it is: the person names its new place
 * (a tag, a QR code or a pick by hand, as for a spool's place), and "Move the box" sends the box's
 * `parent_id` (`PATCH /filament/locations/{id}`, the place editor's own write). "Skip" leaves it.
 */
function BoxStep({ id, nfc, onMoved, onSkip }: { id: string; nfc: Support; onMoved: (box: LocationDetail, target: LocationDetail) => void; onSkip: () => void }) {
  const [box, setBox] = useState<LocationDetail | null>(null)
  const [readFailed, setReadFailed] = useState<string | null>(null)
  const [target, setTarget] = useState<LocationDetail | null>(null)
  const [sending, setSending] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const [reads, setReads] = useState(0)

  useEffect(() => {
    let live = true
    setReadFailed(null)
    getLocation(id).then(
      (read) => live && setBox(read),
      (cause: unknown) => live && setReadFailed(reasonOf(cause)),
    )
    return () => {
      live = false
    }
  }, [id, reads])

  const inside = box?.path.at(-1) ?? null
  // The place editor offers no printer's place and not the box itself as "Inside" (`parentChoices`);
  // IdentifyPlace names no archived place (`usable`).
  const misfit = !target || !box ? null : target.id === box.id ? 'A dry box cannot go inside itself.' : target.printer_id != null ? "A dry box goes on a storage place, not in a printer's place." : target.id === inside?.id ? `${box.name} is in ${target.name} already.` : null

  async function move() {
    if (!box || !target) return
    setSending(true)
    setRefused(null)
    try {
      await upsertLocation({ parent_id: target.id }, box.id)
      onMoved(box, target)
    } catch (cause) {
      setRefused(reasonOf(cause))
      setSending(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col items-stretch gap-1">
        <div className="flex min-h-14 items-center gap-3 rounded-lg bg-muted px-3 py-2">
          <PackageIcon aria-hidden="true" className="size-5 shrink-0" />
          {box ? (
            <span className="flex min-w-0 flex-col">
              <span className="text-lg font-semibold tabular-nums">
                {box.code} {box.name}
              </span>
              <span className="truncate text-sm text-muted-foreground">{inside ? `In ${inside.name}` : 'In no place'}</span>
            </span>
          ) : (
            <span className="text-muted-foreground">{readFailed ? 'The dry box' : 'Reading the dry box…'}</span>
          )}
        </div>
        <ArrowDownIcon aria-hidden="true" className="mx-auto size-4 text-muted-foreground" />
        <div className={cn('flex min-h-14 items-center gap-3 rounded-lg px-3 py-2', target ? 'bg-primary/10' : 'border-2 border-dashed text-muted-foreground')}>
          <PackageIcon aria-hidden="true" className="size-5 shrink-0" />
          <span className={target ? 'text-lg font-semibold' : undefined}>{target?.name ?? 'Its new place'}</span>
        </div>
      </div>
      {readFailed && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-warn">
            Could not read the dry box: {readFailed}
          </p>
          <Button type="button" variant="outline" className="h-11" onClick={() => setReads((n) => n + 1)}>
            Read again
          </Button>
        </div>
      )}
      {box && !target && <IdentifyPlace nfc={nfc} onIdentified={setTarget} />}
      {box && target && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium tabular-nums">{target.code}</span>
            <span>{target.name}</span>
            <Button type="button" variant="link" className="ml-auto h-11 px-0" disabled={sending} onClick={() => setTarget(null)}>
              Change place
            </Button>
          </div>
          {misfit && <p className="text-warn">{misfit}</p>}
          {refused && (
            <p role="alert" className="text-warn">
              {refused}
            </p>
          )}
          <Button type="button" className="h-12 text-base" disabled={sending || misfit !== null} onClick={() => void move()}>
            {sending ? 'Moving the box…' : 'Move the box'}
          </Button>
        </div>
      )}
      <Button type="button" variant="ghost" className="h-11 self-start" disabled={sending} onClick={onSkip}>
        Skip
      </Button>
    </div>
  )
}

function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2">{children}</div>
}

/**
 * The move as far as the person named it: the spool and where it was read, then the place. An
 * empty slot is dashed until it is named; nothing is filled in for the person.
 */
function Ticket({ spool, readIn, place }: { spool: Spool | null; readIn: string | null; place: string | null }) {
  const rgba = spool ? (spool.effective?.rgba ?? spool.rgba) : null
  return (
    <div className="flex flex-col items-stretch gap-1">
      <div className={cn('flex min-h-14 items-center gap-3 rounded-lg px-3 py-2', spool ? 'bg-muted' : 'border-2 border-dashed text-muted-foreground')}>
        {rgba ? <RgbaSwatch rgba={rgba} /> : <span aria-hidden="true" className="size-6 rounded-full border-2 border-dashed" />}
        {spool ? (
          <span className="flex min-w-0 flex-col">
            <span className="text-lg font-semibold tabular-nums">{spoolCode(spool)}</span>
            <span className="truncate text-sm text-muted-foreground">
              {colourOf(spool)}, in {readIn}
              {spool.grams_left != null ? `, ${grams(spool.grams_left)} left` : ''}
            </span>
          </span>
        ) : (
          <span>A spool</span>
        )}
      </div>
      <ArrowDownIcon aria-hidden="true" className="mx-auto size-4 text-muted-foreground" />
      <div className={cn('flex min-h-14 items-center gap-3 rounded-lg px-3 py-2', place ? 'bg-primary/10' : 'border-2 border-dashed text-muted-foreground')}>
        <PackageIcon aria-hidden="true" className="size-5 shrink-0" />
        <span className={place ? 'text-lg font-semibold' : undefined}>{place ?? 'Its new place'}</span>
      </div>
    </div>
  )
}

/**
 * A full dry box (409 `box_full`): its spool, and what the person may do. "Archive" replaces it
 * with the occupant named (`expected_occupant_id`, #7167); "Move first" makes it the next spool to
 * place, and the first one waits; a box whose spool waits in the chain (a cycle) offers to take
 * that spool out first.
 */
function FullBox({
  phase,
  box,
  chain,
  send,
  setChain,
  onMoveFirst,
  onAnother,
}: {
  phase: Extract<Phase, { kind: 'full' }>
  box: string
  chain: Chain
  send: (next: Move, archives?: string) => void
  setChain: (chain: Chain) => void
  onMoveFirst: () => void
  onAnother: () => void
}) {
  const { next, occupant, cycle } = phase
  // Only the current spool can wait for the box: a waiting spool's move offers no "Move first".
  const first = next.spoolId === chain.current?.spool.id
  const code = spoolCode(occupant)
  const rgba = occupant.effective?.rgba ?? occupant.rgba
  return (
    <div className="flex flex-col gap-3">
      <p id="swap-said" className="flex flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2">
        {rgba && <RgbaSwatch rgba={rgba} size="sm" />}
        <span>
          {code} is in {box} now{occupant.grams_left != null ? `, with ${grams(occupant.grams_left)} left` : ''}.
        </span>
      </p>
      <Actions>
        {cycle ? (
          <>
            <p className="text-sm text-muted-foreground">{code} waits to go somewhere else. Take it out of {box} first: it waits in no place, then goes on.</p>
            <Button
              type="button"
              className="h-12 text-base"
              onClick={() => {
                const out = takeOutFirst(chain, occupant.id)
                if (out.kind === 'move') send(out)
              }}
            >
              Take {code} out first
            </Button>
          </>
        ) : (
          <>
            {first && (
              <Button
                type="button"
                className="h-12 text-base"
                onClick={() => {
                  setChain(moveFirst(chain, next.target!, occupant))
                  onMoveFirst()
                }}
              >
                Move {code} first
              </Button>
            )}
            <Button type="button" variant="destructive" className="h-11" onClick={() => send({ ...next, ifOccupied: 'replace', expectedOccupantId: occupant.id }, code)}>
              Archive {code}
            </Button>
            <p className="text-warn">
              Archive takes {code} out of {box} for good: it is archived at 0 g
              {occupant.grams_left != null && occupant.grams_left > 0 ? `, and its ${grams(occupant.grams_left)} are booked as non-print waste.` : '.'}
            </p>
          </>
        )}
        <Button type="button" variant="outline" className="h-11" onClick={onAnother}>
          Choose another place
        </Button>
      </Actions>
    </div>
  )
}
