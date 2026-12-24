import { ApiError } from '../api/client'
import { archiveSpool, moveSpool } from '../api/filament'
import { toast } from './toast'

/**
 * #11547 — undo for what a person just did to a spool. Each step says what was done, in the order
 * it was done; the undo takes them back newest first. Every one names where the spool is now, so a
 * spool that has gone on since is refused by the server and nothing is moved from under anyone.
 */
export type DoneStep =
  /** Moved `from` a place (null: none) `to` a place. `home` is the home it had (null: none), when `to` may be a dry box, which became its home. */
  | { kind: 'move'; spoolId: string; from: string | null; to: string | null; home?: string | null }
  | { kind: 'archive'; spoolId: string }
  /** The home-return prompt of an unloaded spool was answered. */
  | { kind: 'answer'; spoolId: string }

/** How long the Undo stays on the screen. */
export const UNDO_MS = 30_000

export async function undoSteps(steps: readonly DoneStep[]): Promise<void> {
  for (const step of [...steps].reverse()) {
    if (step.kind === 'move') await moveSpool(step.spoolId, step.from, { ifOccupied: 'refuse', expectedLocationId: step.to, ...(step.home !== undefined ? { restoresHome: step.home } : {}) })
    else if (step.kind === 'archive') await archiveSpool(step.spoolId, { archived: false, undo: true })
    else await moveSpool(step.spoolId, null, { ifOccupied: 'refuse', expectedLocationId: null, reopens: step.spoolId })
  }
}

/** A toast that says what was done and offers to undo it (with no steps, only what was done). `after` runs once the undo ended; `whole` is false when it stopped part way. */
export function offerUndo(title: string, steps: readonly DoneStep[], after?: (whole: boolean) => void): number {
  if (steps.length === 0) return toast({ title })
  return toast({
    title,
    ms: UNDO_MS,
    actions: [
      {
        label: 'Undo',
        onClick: () => {
          undoSteps(steps)
            .then(
              () => {
                toast({ title: `Undone: ${title}` })
                return true
              },
              (cause: unknown) => {
                toast({ title: 'The undo stopped', detail: cause instanceof ApiError ? cause.detail : 'The server could not be reached. Check where the spools are.' })
                return false
              },
            )
            .then(after)
        },
      },
    ],
  })
}
