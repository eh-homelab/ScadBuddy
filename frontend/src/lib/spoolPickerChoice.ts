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

let choice: Choice = DEFAULT
/** The fields a person changed. A late read does not overwrite them. */
let touched = new Set<keyof Choice>()
let read: Promise<void> | undefined
/** Whether the read has answered (or failed). A picker takes the remembered way once, then. */
let loaded = false
/** A failed read leaves the stored row unknown, so no save may overwrite it, until a read succeeds. */
let readFailed = false
let writes: Promise<void> = Promise.resolve()
/** Counts forgets: a save queued before one is dropped when its turn comes. */
let generation = 0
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
  read = api
    .getSettings()
    .then((settings) => {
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
        style: touched.has('style') ? choice.style : fresh.style,
        way: touched.has('way') ? choice.way : fresh.way,
        remember: touched.has('remember') ? choice.remember : fresh.remember,
      })
    })
    // A failed read keeps what the picker shows, says nothing and blocks writes. The next
    // picker to mount reads again.
    .catch(() => {
      readFailed = true
      read = undefined
    })
    .then(() => {
      loaded = true
      publish(choice)
    })
}

/** Saves the value as it is when the turn comes: after the read, in the order made. */
function save(): void {
  if (readFailed) return
  const queued = generation
  writes = writes.then(async () => {
    await read
    if (queued !== generation || readFailed) return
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
  for (const key of Object.keys(patch) as (keyof Choice)[]) touched.add(key)
  const was = choice.remember
  publish({ ...choice, ...patch })
  // Off writes the off row once; nothing is written while it stays off. One case writes
  // the off row again: a change made before the read, when the read then says off. The
  // save reads the value after the read, so it writes the same off row. That is safe.
  if (choice.remember || was) save()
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

/**
 * A forget in Settings (#8704): runs `action`, which deletes the row, after every save already
 * queued or in flight, and ahead of any save made after it. Saves queued before the forget are
 * dropped, and a read that began before it publishes nothing. When the delete succeeds, every
 * picker on this page goes back to the defaults.
 */
export function forgetSpoolPickerChoice(action: () => Promise<unknown>): Promise<void> {
  generation += 1
  const done = writes.then(action)
  writes = done.then(
    () => undefined,
    () => undefined,
  )
  return done.then(() => {
    touched = new Set()
    readFailed = false
    publish(DEFAULT)
  })
}

/** For tests only: forgets the shared value and the read, as a new page would. */
export function resetSpoolPickerChoiceForTests(): void {
  choice = DEFAULT
  loaded = false
  readFailed = false
  snap = { ...DEFAULT, loaded }
  touched = new Set()
  read = undefined
  writes = Promise.resolve()
  generation = 0
  listeners.clear()
}
