import { Suspense, lazy, useCallback, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import { getSpool, type Spool } from '../../api/filament'
import type { BoxOffer } from '../../api/spoolOffers'
import { toast } from '../../lib/toast'

// The shell is on every page: the dialog loads only when a person opens one.
const HomeReturnDialog = lazy(async () => ({ default: (await import('./HomeReturnDialog')).HomeReturnDialog }))

/**
 * #7167 — the one home-return dialog of "Needs you", owned by the shell (and the test harness),
 * as `useUnknownSpoolDialog` is: the row goes away once the prompt is answered, and the open
 * dialog must stay. It holds the spool as it was when the person opened it. Opening asks for a
 * fresh poll; a done move reads the list again.
 *
 * #11554: `openOffer` opens it on an offer's box with the offered spool filled in, once that spool
 * is read.
 */
export function useHomeReturnDialog(refresh: () => void): {
  open: (spool: Spool, onDone?: () => void) => void
  openOffer: (offer: BoxOffer) => void
  dialog: ReactNode
} {
  const [opened, setOpened] = useState<{ spool: Spool; offer?: BoxOffer; after?: (() => void) | undefined } | null>(null)
  const close = useCallback((open: boolean) => {
    if (!open) setOpened(null)
  }, [])
  const dialog = opened && (
    <Suspense fallback={null}>
      <HomeReturnDialog
        spool={opened.spool}
        offer={opened.offer}
        open
        onOpenChange={close}
        onDone={(done) => {
          setOpened(null)
          refresh()
          toast({ title: done })
          opened.after?.()
        }}
      />
    </Suspense>
  )
  const open = useCallback(
    (spool: Spool, after?: () => void) => {
      setOpened({ spool, after })
      refresh()
    },
    [refresh],
  )
  const openOffer = useCallback(
    (offer: BoxOffer) => {
      getSpool(offer.spool.id).then(
        (spool) => setOpened({ spool, offer }),
        (cause: unknown) =>
          toast({ title: `${offer.spool.code} could not be read`, detail: cause instanceof ApiError ? cause.detail : 'The server could not be reached. Try again.' }),
      )
      refresh()
    },
    [refresh],
  )
  return { open, openOffer, dialog }
}
