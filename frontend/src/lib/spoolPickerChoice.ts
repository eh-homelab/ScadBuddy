import { useEffect, useSyncExternalStore } from 'react'
import { api } from '../api/client'

/**
 * #8704 — the shared spool picker's remembered style and way in. Both live in the
 * `spool_picker` setting, so the choice follows the person to every screen and device.
 *
 * One store serves every picker on the page. The first picker that mounts starts one
 * read; the others share its answer and see each change at once. The read never writes.
 */

export type PickerStyle = 'list' | 'tiles' | 'palette'
export type PickerWay = 'pick' | 'scan'

/** Each style's name, as the style switch and Settings show it. */
export const PICKER_STYLE_LABELS: Record<PickerStyle, string> = { list: 'List', tiles: 'Tiles', palette: 'Palette' }

type Choice = {
  style: PickerStyle
  way: PickerWay | null
  remember: boolean
}

const DEFAULT: Choice = { style: 'list', way: null, remember: true }

/** How long a forget waits for the saves ahead of it. A request has no timeout of its own. */
const FORGET_WAIT_MS = 25_000

let choice: Choice = DEFAULT
/** Counts changes. */
let tick = 0
/** The fields a person changed, each with the count of its last change. A late read does not overwrite them. */
let touchedAt = new Map<keyof Choice, number>()
let read: Promise<void> | undefined
/** Whether the read has answered (or failed). A picker takes the remembered way once, then. */
let loaded = false
/** A failed read leaves the stored row unknown, so no save may overwrite it, until a read succeeds. */
let readFailed = false
/** A save was dropped because the read had failed. The next read that succeeds saves again. */
let unsaved = false
let writes: Promise<void> = Promise.resolve()
/** Counts successful forgets: a read that began before one publishes nothing. */
let generation = 0
/** Counts saves. Each save keeps its own number. */
let saveSeq = 0
/** A save with this number or less is dropped: a forget that came after it succeeded. */
let droppedThrough = 0
/** The forgets not yet settled. Each holds back the saves numbered up to its `cut`. */
let forgets = new Set<{ cut: number; skipped: boolean }>()
/** Counts test resets. Work that began before a reset changes nothing. */
let page = 0
const listeners = new Set<() => void>()

let snap: Loaded = { ...DEFAULT, loaded }

type Loaded = Choice & { loaded: boolean }

function publish(next: Choice): void {
  choice = next
  snap = { ...next, loaded }
  for (const listener of listeners) listener()
}

function startRead(): void {
  if (read) return
  const started = generation
  const at = page
  const mine: Promise<void> = api
    .getSettings()
    .then(
      (settings) => {
        if (at !== page) return
        readFailed = false
        // A forget since the read began made the row it answers with stale.
        if (started !== generation) return
        const stored = settings.spool_picker
        // No row: remember is on and nothing is stored yet.
        const fresh: Choice = stored
          ? stored.remember === false
            ? { style: 'list', way: null, remember: false }
            : { style: stored.style, way: stored.way ?? null, remember: true }
          : DEFAULT
        publish({
          style: touchedAt.has('style') ? choice.style : fresh.style,
          way: touchedAt.has('way') ? choice.way : fresh.way,
          remember: touchedAt.has('remember') ? choice.remember : fresh.remember,
        })
        // The changes made while the read had failed are saved now.
        if (unsaved) {
          unsaved = false
          if (touchedAt.size > 0) save(++saveSeq)
        }
      },
      // A failed read keeps what the picker shows, says nothing and blocks writes. The next
      // change, or the next picker to mount, reads again.
      () => {
        if (at !== page) return
        if (read === mine) read = undefined
        // A forget since the read began deleted the row, so the row is known.
        if (started === generation) readFailed = true
      },
    )
    .then(() => {
      if (at !== page) return
      loaded = true
      publish(choice)
    })
  read = mine
}

/**
 * Saves the value as it is when the turn comes: after the read, in the order made. The save
 * is dropped when a forget that came after it succeeded, or when the read failed. A forget
 * not yet settled holds it back, and a failed forget queues it again.
 */
function save(seq: number): void {
  const at = page
  writes = writes.then(async () => {
    await read
    if (at !== page || seq <= droppedThrough) return
    let held = false
    for (const forget of forgets) {
      if (seq <= forget.cut) {
        forget.skipped = true
        held = true
      }
    }
    if (held) return
    if (readFailed) {
      unsaved = true
      return
    }
    const now = choice
    const row = now.remember
      ? { style: now.style, way: now.way, remember: true }
      : { style: 'list' as const, way: null, remember: false }
    try {
      await api.putSettings({ spool_picker: row })
    } catch {
      // A failed write keeps the local value, and says nothing.
    }
  })
}

function change(patch: Partial<Choice>): void {
  tick += 1
  for (const key of Object.keys(patch) as (keyof Choice)[]) touchedAt.set(key, tick)
  const was = choice.remember
  publish({ ...choice, ...patch })
  if (readFailed) startRead()
  // Off writes the off row once; nothing is written while it stays off. One case writes
  // the off row again: a change made before the read, when the read then says off. The
  // save reads the value after the read, so it writes the same off row. That is safe.
  if (choice.remember || was) save(++saveSeq)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const snapshot = () => snap

const setStyle = (style: PickerStyle) => change({ style })
const setWay = (way: PickerWay | null) => change({ way })
const setRemember = (remember: boolean) => change({ remember })

export function useSpoolPickerChoice() {
  const value = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(startRead, [])
  return { ...value, setStyle, setWay, setRemember }
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/**
 * A forget in Settings (#8704): runs `action`, which deletes the row, after every save already
 * queued or in flight, and ahead of any save made after it. `wait` bounds the wait for those
 * saves: when it aborts, the delete goes at once. A save queued before the forget is held
 * back. When the delete succeeds, the held saves are dropped, a read that began before the
 * forget publishes nothing, and each field not changed since the forget goes back to its
 * default. A failed delete changes nothing: the held saves are queued again.
 */
export function forgetSpoolPickerChoice(
  action: () => Promise<unknown>,
  wait: AbortSignal = AbortSignal.timeout(FORGET_WAIT_MS),
): Promise<void> {
  const at = page
  const mark = tick
  const forget = { cut: saveSeq, skipped: false }
  forgets.add(forget)
  const done = Promise.race([writes, aborted(wait)])
    .then(action)
    .then(
      () => {
        if (at !== page) return
        forgets.delete(forget)
        droppedThrough = Math.max(droppedThrough, forget.cut)
        generation += 1
        readFailed = false
        unsaved = false
        const kept = (key: keyof Choice) => (touchedAt.get(key) ?? 0) > mark
        for (const key of [...touchedAt.keys()]) if (!kept(key)) touchedAt.delete(key)
        publish({
          style: kept('style') ? choice.style : DEFAULT.style,
          way: kept('way') ? choice.way : DEFAULT.way,
          remember: kept('remember') ? choice.remember : DEFAULT.remember,
        })
      },
      (cause: unknown) => {
        if (at === page) {
          forgets.delete(forget)
          if (forget.skipped) save(forget.cut)
        }
        throw cause
      },
    )
  writes = done.then(
    () => undefined,
    () => undefined,
  )
  return done
}

/** For tests only: forgets the shared value and the read, as a new page would. */
export function resetSpoolPickerChoiceForTests(): void {
  choice = DEFAULT
  loaded = false
  readFailed = false
  unsaved = false
  snap = { ...DEFAULT, loaded }
  tick = 0
  touchedAt = new Map()
  read = undefined
  writes = Promise.resolve()
  generation = 0
  saveSeq = 0
  droppedThrough = 0
  forgets = new Set()
  page += 1
  listeners.clear()
}
