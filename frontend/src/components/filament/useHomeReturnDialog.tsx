import { Suspense, lazy, useCallback, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import { getSpool, type Spool } from '../../api/filament'
import type { BoxOffer } from '../../api/spoolOffers'
import { boxOfferTitle } from '../../lib/spoolOffers'
import { toast } from '../../lib/toast'
import { offerUndo } from '../../lib/undo'
import { OpeningDialog } from './OpeningDialog'

// The shell is on every page: the dialog loads only when a person opens one.
const HomeReturnDialog = lazy(async () => ({ default: (await import('./HomeReturnDialog')).HomeReturnDialog }))

/**
 * #7167 — the one home-return dialog of "Needs you", owned by the shell (and the test harness),
 * as `useUnknownSpoolDialog` is: the row goes away once the prompt is answered, and the open
 * dialog must stay. It holds the spool as it was when the person opened it. Opening asks for a
 * fresh poll; a done move reads the list again.
 *
 * #11554: `openOffer` opens it on an offer's box with the offered spool filled in. #11792: until
 * that spool is read, an `OpeningDialog` shows. An offer that is still read when the person closes
 * it or opens another is dropped.
 */
export function useHomeReturnDialog(refresh: () => void): {
  open: (spool: Spool, onDone?: () => void) => void
  openOffer: (offer: BoxOffer) => void
  dialog: ReactNode
} {
  const [opened, setOpened] = useState<{ spool: Spool | null; offer?: BoxOffer; after?: (() => void) | undefined } | null>(null)
  /** Counts what the person opened: a read that is not the last one's opens nothing. */
  const asked = useRef(0)
  const close = useCallback((open: boolean) => {
    if (open) return
    asked.current += 1
    setOpened(null)
  }, [])
  const opening = opened?.offer ? <OpeningDialog title={boxOfferTitle(opened.offer)} onOpenChange={close} /> : null
  const dialog = opened && (opened.spool === null ? opening : (
    <Suspense fallback={opening}>
      <HomeReturnDialog
        spool={opened.spool}
        offer={opened.offer}
        open
        onOpenChange={close}
        onDone={(done, steps) => {
          setOpened(null)
          const after = () => {
            refresh()
            opened.after?.()
          }
          after()
          offerUndo(done, steps, after)
        }}
      />
    </Suspense>
  ))
  const open = useCallback(
    (spool: Spool, after?: () => void) => {
      asked.current += 1
      setOpened({ spool, after })
      refresh()
    },
    [refresh],
  )
  const openOffer = useCallback(
    (offer: BoxOffer) => {
      const mine = ++asked.current
      setOpened({ spool: null, offer })
      getSpool(offer.spool.id).then(
        (spool) => {
          if (asked.current === mine) setOpened({ spool, offer })
        },
        (cause: unknown) => {
          if (asked.current !== mine) return
          setOpened(null)
          toast({ title: `${offer.spool.code} could not be read`, detail: cause instanceof ApiError ? cause.detail : 'The server could not be reached. Try again.' })
        },
      )
      refresh()
    },
    [refresh],
  )
  return { open, openOffer, dialog }
}
