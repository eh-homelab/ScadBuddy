import { useCallback, useMemo, useState } from 'react'

/**
 * One edit of the plate document (spec §4.3). The operations and their fields are the save
 * route's (#6276); the editor keeps them in order and does not read them.
 */
export type PlateOp = { op: string } & Record<string, unknown>

export interface PendingOps {
  /** The edits not yet saved, oldest first. */
  ops: readonly PlateOp[]
  push: (op: PlateOp) => void
  undo: () => void
  redo: () => void
  canUndo: boolean
  canRedo: boolean
  /** Drops every edit, after a save or a discard. */
  reset: () => void
}

interface Stacks {
  done: readonly PlateOp[]
  undone: readonly PlateOp[]
}

const NONE: Stacks = { done: [], undone: [] }

/** #6277 — the editor's unsaved edits, with undo and redo. A new edit drops what was undone. */
export function usePendingOps(): PendingOps {
  const [stacks, setStacks] = useState<Stacks>(NONE)
  const push = useCallback((op: PlateOp) => setStacks(({ done }) => ({ done: [...done, op], undone: [] })), [])
  const undo = useCallback(
    () =>
      setStacks((current) =>
        current.done.length === 0
          ? current
          : { done: current.done.slice(0, -1), undone: [current.done[current.done.length - 1]!, ...current.undone] },
      ),
    [],
  )
  const redo = useCallback(
    () =>
      setStacks((current) =>
        current.undone.length === 0
          ? current
          : { done: [...current.done, current.undone[0]!], undone: current.undone.slice(1) },
      ),
    [],
  )
  const reset = useCallback(() => setStacks(NONE), [])
  return useMemo(
    () => ({
      ops: stacks.done,
      push,
      undo,
      redo,
      canUndo: stacks.done.length > 0,
      canRedo: stacks.undone.length > 0,
      reset,
    }),
    [stacks, push, undo, redo, reset],
  )
}
