import { useCallback, useMemo, useState } from 'react'
import type { Capabilities } from './capabilities'

/** What the selection holds: whole objects, or parts (spec §4.2; Bambu Studio's instance and volume modes). */
export type SelectionMode = 'object' | 'part'

export interface PickOptions {
  /** Add the pick to the selection, or take it out (Shift). */
  shift?: boolean
  /** Pick the part directly (Alt). */
  alt?: boolean
  /** The part under the pointer, when the pick came from the viewport. */
  partId?: string
}

export interface Selection {
  selected: ReadonlySet<string>
  mode: SelectionMode
  /** What the host lets the selection hold (`Capabilities.select`). */
  select: Capabilities['select']
  /** A click on an object, with the part under the pointer when there is one. */
  click: (objectId: string, pick?: PickOptions) => void
  /** A click on a part in the object list. */
  clickPart: (partId: string, pick?: PickOptions) => void
  /** The objects a box drag covered; Shift adds them to the selection. */
  box: (objectIds: readonly string[], pick?: PickOptions) => void
  clear: () => void
}

interface State {
  selected: ReadonlySet<string>
  mode: SelectionMode
}

const EMPTY: State = { selected: new Set(), mode: 'object' }

/** `state` with `id` of `mode` added or taken out, or `id` alone when the mode changes. */
function toggle(state: State, id: string, mode: SelectionMode): State {
  if (state.mode !== mode) return { selected: new Set([id]), mode }
  const next = new Set(state.selected)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return { selected: next, mode }
}

/**
 * #6277 — one selection for the viewport and the object list (spec §4.2). A click selects an
 * object; a second click on a selected object selects the part under the pointer; Alt selects
 * a part directly; Shift adds or removes (only with `multiSelect`). `select: 'objects'` never
 * selects a part and `'parts'` never an object; `false` selects nothing.
 */
export function useSelection(capabilities: Pick<Capabilities, 'select' | 'multiSelect'>): Selection {
  const [state, setState] = useState<State>(EMPTY)
  const allowed = capabilities.select ?? false
  const multi = capabilities.multiSelect ?? false

  const choose = useCallback(
    (id: string, mode: SelectionMode, shift: boolean) =>
      setState((current) => (shift && multi ? toggle(current, id, mode) : { selected: new Set([id]), mode })),
    [multi],
  )

  const click = useCallback(
    (objectId: string, pick: PickOptions = {}) => {
      if (allowed === false) return
      const shift = pick.shift ?? false
      if (allowed === 'parts' || (allowed === 'both' && pick.alt)) {
        if (pick.partId) choose(pick.partId, 'part', shift)
        return
      }
      if (allowed === 'objects' || !pick.partId) {
        choose(objectId, 'object', shift)
        return
      }
      // 'both': the second click on a selected object goes down to its part.
      setState((current) => {
        const again = !shift && current.mode === 'object' && current.selected.has(objectId)
        if (again) return { selected: new Set([pick.partId!]), mode: 'part' }
        return shift && multi ? toggle(current, objectId, 'object') : { selected: new Set([objectId]), mode: 'object' }
      })
    },
    [allowed, choose, multi],
  )

  const clickPart = useCallback(
    (partId: string, pick: PickOptions = {}) => {
      if (allowed === 'parts' || allowed === 'both') choose(partId, 'part', pick.shift ?? false)
    },
    [allowed, choose],
  )

  const box = useCallback(
    (objectIds: readonly string[], pick: PickOptions = {}) => {
      if (allowed !== 'objects' && allowed !== 'both') return
      setState((current) => {
        const keep = pick.shift && multi && current.mode === 'object' ? current.selected : new Set<string>()
        const picked = multi ? objectIds : objectIds.slice(0, 1)
        return { selected: new Set([...keep, ...picked]), mode: 'object' }
      })
    },
    [allowed, multi],
  )

  const clear = useCallback(() => setState(EMPTY), [])

  return useMemo(
    () => ({ selected: state.selected, mode: state.mode, select: allowed, click, clickPart, box, clear }),
    [state, allowed, click, clickPart, box, clear],
  )
}
