import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { getSpool } from '../../api/filament'
import type { UnknownSpoolTray } from '../../api/unknownTrays'
import { toast } from '../../lib/toast'
import { offerUndo } from '../../lib/undo'
import type { NeedsYouItem } from '../../lib/needsYou'
import type { OfferedForTray } from './UnknownSpoolDialog'

// The shell is on every page: the dialog loads once a tray waits for an answer (#11792), or when a person opens one.
const loadDialog = () => import('./UnknownSpoolDialog')
const UnknownSpoolDialog = lazy(async () => ({ default: (await loadDialog()).UnknownSpoolDialog }))

/**
 * #7143 — the one resolve dialog of "Needs you", owned by the shell (and the test harness), not by a
 * row: a row goes away when its tray does, and the open dialog must stay. It holds the tray as it
 * was when the person opened it. `gone` says that the list no longer has that tray (another client
 * linked it, or the slot was emptied): only after the shell's items have held the tray once since it
 * opened, because the shell's last poll may be older than the row. Opening asks for a fresh poll.
 *
 * #11554: a tray whose item has an offer opens with the offered spool filled in, wherever it is
 * opened from. #11792: the dialog opens on the click, and the offered spool's record follows when
 * its read answers. A spool that cannot be read is left out: the dialog is then as for any tray.
 * One that is still read when the person closes the dialog or opens another tray is dropped.
 */
export function useUnknownSpoolDialog(items: readonly NeedsYouItem[] | null, refresh: () => void): {
  open: (tray: UnknownSpoolTray, onResolved?: () => void) => void
  dialog: ReactNode
} {
  const [opened, setOpened] = useState<{ tray: UnknownSpoolTray; after: (() => void) | undefined; offered?: OfferedForTray | undefined } | null>(null)
  const tray = opened?.tray ?? null
  const listed = tray !== null && items !== null && items.some((item) => item.key === `unknown_spool:${tray.id}`)
  const waiting = items?.some((item) => item.kind === 'unknown_spool') ?? false
  useEffect(() => {
    // A failed load is tried again, and reported, when a person opens the dialog.
    if (waiting) loadDialog().catch(() => {})
  }, [waiting])
  const [heldFor, setHeldFor] = useState<string | null>(null)
  useEffect(() => {
    if (tray && listed) setHeldFor(tray.id)
  }, [tray, listed])
  const gone = tray !== null && items !== null && heldFor === tray.id && !listed
  /** Counts what the person opened: a read that is not the last one's fills nothing in. */
  const asked = useRef(0)
  const close = useCallback((open: boolean) => {
    if (!open) setOpened(null)
  }, [])
  const dialog = tray && (
    <Suspense fallback={null}>
      <UnknownSpoolDialog
        tray={tray}
        gone={gone}
        offered={opened?.offered}
        open
        onOpenChange={close}
        onResolved={(resolved, from) => {
          setOpened(null)
          const after = () => {
            refresh()
            opened?.after?.()
          }
          after()
          const title = `Linked S-${resolved.number} to ${tray.slot}`
          // The weight the person gave stays: it is a reading of the spool, wherever it is.
          if (from !== undefined && resolved.location_id) offerUndo(title, [{ kind: 'move', spoolId: resolved.id, from, to: resolved.location_id }], after)
          else toast({ title })
        }}
      />
    </Suspense>
  )
  const open = useCallback(
    (next: UnknownSpoolTray, after?: () => void) => {
      const mine = ++asked.current
      const item = items?.find((one) => one.key === `unknown_spool:${next.id}`)
      const offer = item?.kind === 'unknown_spool' ? item.offer : undefined
      setHeldFor(null)
      setOpened({ tray: next, after, offered: offer && { offer } })
      if (offer) {
        /** Only into the dialog this click opened, while it is still open. */
        const fill = (offered: OfferedForTray | undefined) => setOpened((now) => (now !== null && asked.current === mine ? { ...now, offered } : now))
        getSpool(offer.spool.id).then(
          (spool) => fill({ offer, spool }),
          () => fill(undefined),
        )
      }
      refresh()
    },
    [items, refresh],
  )
  return { open, dialog }
}
