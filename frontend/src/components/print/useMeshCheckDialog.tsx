import { Suspense, lazy, useCallback, useState, type ReactNode } from 'react'
import type { RenderCheck } from '../../api/types'
import { meshCheckName } from '../../lib/meshChecks'
import { toast } from '../../lib/toast'

// The shell is on every page: the dialogs load only when a person opens one.
const MeshCheckDialog = lazy(async () => ({ default: (await import('./MeshCheckDialog')).MeshCheckDialog }))
const PrintPicker = lazy(async () => ({ default: (await import('../PrintPicker')).PrintPicker }))

/**
 * #10216 — the one mesh-check dialog of "Needs you", owned by the shell (and the test
 * harness), as `useHomeReturnDialog` is: the row goes away once the notice is dismissed, and
 * the open dialog must stay. It holds the check as it was when the person opened it. "Open
 * the print dialog" replaces it with the output's print dialog, which the shell owns too.
 */
export function useMeshCheckDialog(refresh: () => void): {
  open: (check: RenderCheck) => void
  dialog: ReactNode
} {
  const [opened, setOpened] = useState<RenderCheck | null>(null)
  const [printing, setPrinting] = useState<RenderCheck | null>(null)
  const close = useCallback((open: boolean) => {
    if (!open) setOpened(null)
  }, [])
  const dialog = (
    <>
      {opened && (
        <Suspense fallback={null}>
          <MeshCheckDialog
            check={opened}
            open
            onOpenChange={close}
            onDismissed={(closed) => {
              setOpened(null)
              refresh()
              toast({
                title: closed
                  ? `Dismissed the mesh check of ${meshCheckName(opened)}`
                  : `The mesh check of ${meshCheckName(opened)} was already dismissed`,
              })
            }}
            onPrint={() => {
              setPrinting(opened)
              setOpened(null)
            }}
          />
        </Suspense>
      )}
      {printing && (
        <Suspense fallback={null}>
          <PrintPicker
            open
            source={{ kind: 'output', output: { id: printing.output_id, slug: printing.slug } }}
            onClose={() => setPrinting(null)}
            onRan={() => {}}
          />
        </Suspense>
      )}
    </>
  )
  const open = useCallback(
    (check: RenderCheck) => {
      setOpened(check)
      refresh()
    },
    [refresh],
  )
  return { open, dialog }
}
