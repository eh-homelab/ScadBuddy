import { useEffect, useSyncExternalStore } from 'react'
import { api } from '../api/client'
import type { Settings } from '../api/types'

/**
 * #8704 — the shared spool picker's remembered style and way in. Both live in the
 * `spool_picker` setting, so the choice follows the person to every screen and device.
 *
 * One store serves every picker on the page. Its read, its saves and a forget's delete
 * run in one queue, one at a time, in the order they were asked for. A change shows at
 * once; a save sends the choice as it is when the save's turn comes.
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

type Loaded = Choice & { loaded: boolean }

const DEFAULT: Choice = { style: 'list', way: null, remember: true }

/**
 * How long the store's read may take; a read that takes longer fails. A write has no time
 * limit: a write the browser stopped waiting for could still land later, after a newer one.
 */
const REQUEST_MS = 30_000

/** The read's time limit. `clear` stops its timer when the read ends. */
type Deadline = { signal: AbortSignal; clear: () => void }

function timeLimit(): Deadline {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new DOMException('The request took too long.', 'TimeoutError')),
    REQUEST_MS,
  )
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

let deadline: () => Deadline = timeLimit

/** What changed while a forget is asked for and not yet settled. */
type Since = { keys: Set<keyof Choice>; dirty: boolean }

function freshStore() {
  return {
    choice: DEFAULT,
    snap: { ...DEFAULT, loaded: false } as Loaded,
    /** Whether a read has answered (or failed). A picker takes the remembered way once, then. */
    loaded: false,
    /** Whether the stored row is known: a read succeeded, or a forget deleted the row. A save sends nothing before. */
    known: false,
    /** A read is in the queue, or running. */
    reading: false,
    /** The fields a person changed. A read does not overwrite them. */
    touched: new Set<keyof Choice>(),
    /** A change that no save has sent. */
    dirty: false,
    /** The saves in the queue that have not started. */
    waitingSaves: 0,
    /** The save at the end of the queue, while it has not started. A change joins it. */
    lastSave: undefined as object | undefined,
    forgets: new Set<Since>(),
    queue: Promise.resolve() as Promise<void>,
  }
}

type Store = ReturnType<typeof freshStore>

/** A test reset replaces the store, so work that began before it changes only the old one. */
let store: Store = freshStore()
const listeners = new Set<() => void>()

function publish(st: Store, next: Choice): void {
  st.choice = next
  st.snap = { ...next, loaded: st.loaded }
  if (st === store) for (const listener of listeners) listener()
}

function enqueue(st: Store, op: () => Promise<void>): Promise<void> {
  const run = st.queue.then(op)
  st.queue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function storedChoice(stored: Settings['spool_picker']): Choice {
  // No row: remember is on and nothing is stored yet.
  if (!stored) return DEFAULT
  if (stored.remember === false) return { style: 'list', way: null, remember: false }
  return { style: stored.style, way: stored.way ?? null, remember: true }
}

/** Queues a read, when the stored row is not known and no read is queued. */
function startRead(st: Store): void {
  if (st.known || st.reading) return
  st.reading = true
  st.lastSave = undefined
  void enqueue(st, async () => {
    // A forget queued ahead of this read deleted the row, so the row is known.
    if (st.known) {
      st.reading = false
      return
    }
    const limit = deadline()
    try {
      const settings = await api.getSettings(limit.signal)
      st.known = true
      const fresh = storedChoice(settings.spool_picker)
      const pick = <K extends keyof Choice>(key: K) => (st.touched.has(key) ? st.choice[key] : fresh[key])
      st.loaded = true
      publish(st, { style: pick('style'), way: pick('way'), remember: pick('remember') })
      // A change that a save skipped while the row was unknown is saved now, unless a save is still to come.
      if (st.dirty && st.waitingSaves === 0) save(st)
    } catch {
      // A failed read keeps what the picker shows and says nothing. The saves send nothing
      // until a read succeeds: the next change, or the next picker to mount, queues one.
      st.loaded = true
      publish(st, st.choice)
    } finally {
      limit.clear()
      st.reading = false
    }
  })
}

/** Queues a save, or joins the save at the end of the queue when that save has not started. */
function save(st: Store): void {
  if (st.lastSave) return
  const token = {}
  st.lastSave = token
  st.waitingSaves += 1
  void enqueue(st, async () => {
    st.waitingSaves -= 1
    if (st.lastSave === token) st.lastSave = undefined
    if (!st.known || !st.dirty) return
    st.dirty = false
    const now = st.choice
    const row = now.remember
      ? { style: now.style, way: now.way, remember: true }
      : { style: 'list' as const, way: null, remember: false }
    try {
      await api.putSettings({ spool_picker: row })
    } catch {
      // A failed write keeps the local value and says nothing. The next save sends it again.
      st.dirty = true
    }
  })
}

function change(patch: Partial<Choice>): void {
  const st = store
  const was = st.choice.remember
  const keys = Object.keys(patch) as (keyof Choice)[]
  for (const key of keys) st.touched.add(key)
  publish(st, { ...st.choice, ...patch })
  startRead(st)
  // Off writes the off row once; nothing is written while it stays off.
  const saves = st.choice.remember || was
  // A change while a forget waits is saved after the delete, even with remember off now:
  // the delete turns remember back on, and the changed field stays.
  for (const since of st.forgets) {
    for (const key of keys) since.keys.add(key)
    since.dirty = true
  }
  if (!saves) return
  st.dirty = true
  save(st)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const snapshot = () => store.snap

const setStyle = (style: PickerStyle) => change({ style })
const setWay = (way: PickerWay | null) => change({ way })
const setRemember = (remember: boolean) => change({ remember })

export function useSpoolPickerChoice() {
  const value = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(() => startRead(store), [])
  return { ...value, setStyle, setWay, setRemember }
}

/**
 * A forget in Settings (#8704): runs `action`, which deletes the row, in the store's queue:
 * after the read and saves asked for before it, and ahead of those asked for after it. When
 * the delete succeeds, each field not changed since the forget was asked for goes back to its
 * default. A failed delete changes nothing, and the promise rejects with its error.
 */
export function forgetSpoolPickerChoice(action: () => Promise<unknown>): Promise<void> {
  const st = store
  const since: Since = { keys: new Set(), dirty: false }
  st.forgets.add(since)
  st.lastSave = undefined
  return enqueue(st, async () => {
    try {
      await action()
    } finally {
      st.forgets.delete(since)
    }
    st.known = true
    st.loaded = true
    st.touched = since.keys
    st.dirty = since.dirty
    const pick = <K extends keyof Choice>(key: K) => (since.keys.has(key) ? st.choice[key] : DEFAULT[key])
    publish(st, { style: pick('style'), way: pick('way'), remember: pick('remember') })
    // A change made with remember off queued no save; send it now, unless a save is still to come.
    if (st.dirty && st.waitingSaves === 0) save(st)
  })
}

/**
 * For tests only: forgets the shared value and the queue, as a new page would. `limit`
 * replaces the read's time limit.
 */
export function resetSpoolPickerChoiceForTests({ limit }: { limit?: () => Deadline } = {}): void {
  store = freshStore()
  deadline = limit ?? timeLimit
  listeners.clear()
}

/** For tests only: settles when every queued read, save and forget has finished. */
export async function spoolPickerChoiceIdleForTests(): Promise<void> {
  const st = store
  let last: Promise<void>
  do {
    last = st.queue
    await last
  } while (last !== st.queue)
}
