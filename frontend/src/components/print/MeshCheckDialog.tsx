import { useMemo, useState } from 'react'
import { api, ApiError } from '../../api/client'
import type { AnalysisTarget, RenderCheck } from '../../api/types'
import { meshCheckName } from '../../lib/meshChecks'
import type { Analysis } from '../../lib/useAnalysis'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AnalyzerPanel } from './AnalyzerPanel'

/** Said while the output's check still runs. */
export const MESH_CHECK_PENDING_TEXT = 'ScadBuddy is still checking this mesh. The findings show here when the check ends.'

/** Said for a check of an earlier analysis version, while the current one has no verdict (#10442). */
export const MESH_CHECK_OLDER_TEXT =
  'These counts are from an earlier version of the mesh check, which ScadBuddy no longer keeps findings for. ScadBuddy checks this mesh again, and the findings show here when that check ends.'

/** Said when the model remembers "Repair the mesh". */
export const REPAIR_ON_TEXT = 'Repair the mesh is on for this model. Each print repairs the file before the slice.'

const failureText = (cause: unknown, fallback: string) => (cause instanceof ApiError ? cause.detail : fallback)

interface Props {
  /** The check as the person opened it; the dialog reads its findings itself. */
  check: RenderCheck
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The dismissal was answered: the list reads again and the dialog closes. `closed`
   *  is false when no notice waited (it was closed elsewhere). */
  onDismissed: (closed: boolean) => void
  /** Opens the print dialog for the output. */
  onPrint: () => void
}

/**
 * #10216 — the findings of one output's background mesh check, in the print dialog's own
 * panel (`AnalyzerPanel`, fed the stored report of `GET /render-checks/{output_id}`, so
 * nothing is measured again). A decision recorded here or anywhere reads the report again
 * (the `analyzers` topic). The actions: open the print dialog, remember "Repair the mesh"
 * for the model (#10166), and dismiss the notice.
 */
export function MeshCheckDialog({ check, open, onOpenChange, onDismissed, onPrint }: Props) {
  const outputId = check.output_id
  const view = useAsync(() => api.getRenderCheck(outputId), [outputId], ['analyzers'])
  const choices = useAsync(() => api.getChoices(outputId), [outputId])
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [repairSet, setRepairSet] = useState(false)

  const target = useMemo<AnalysisTarget>(() => ({ output_id: outputId }), [outputId])
  const report = view.data?.report ?? null
  const analysis = useMemo<Analysis>(
    () => ({ report, error: view.error, checking: view.loading, reload: view.reload }),
    [report, view.error, view.loading, view.reload],
  )
  const pending = view.data?.check?.state === 'pending'
  const failed = view.data?.check?.state === 'failed'
  // Only an older verdict is served as older; a pending or failed check says that alone.
  const older = !pending && !failed && view.data?.check?.older_analysis === true
  const remembered = choices.data?.model_choices
  const repairOn = repairSet || remembered?.repair_mesh === true
  const waits = (view.data?.check ?? check).state === 'open'

  function run<T>(action: () => Promise<T>, fallback: string, done: (answer: T) => void) {
    setBusy(true)
    setRefusal(null)
    action()
      .then(done)
      .catch((cause: unknown) => setRefusal(failureText(cause, fallback)))
      .finally(() => setBusy(false))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" data-testid="mesh-check-dialog">
        <DialogHeader>
          <DialogTitle className="text-balance">Mesh check of {meshCheckName(check)}</DialogTitle>
          <DialogDescription>
            ScadBuddy checked this output&rsquo;s mesh after it was saved
            {view.data && view.data.plate > 1 ? `. These are the findings of plate ${view.data.plate}.` : '.'}
          </DialogDescription>
        </DialogHeader>

        {pending && (
          <p role="status" className="text-[13px] text-muted-foreground">
            {MESH_CHECK_PENDING_TEXT}
          </p>
        )}
        {failed && (
          <p role="alert" className="text-[13px] text-destructive">
            The check did not finish{view.data?.check?.detail ? `: ${view.data.check.detail}` : '.'} The print dialog runs
            the checks again.
          </p>
        )}
        {older && (
          <p role="status" data-testid="mesh-check-older" className="text-[13px] text-muted-foreground">
            {MESH_CHECK_OLDER_TEXT}
          </p>
        )}
        {!pending && !failed && !older && <AnalyzerPanel target={target} request={null} analysis={analysis} />}

        <div className="flex flex-col gap-1.5 text-[13px]">
          {repairOn ? (
            <p data-testid="mesh-check-repair-on" className="text-muted-foreground">
              {REPAIR_ON_TEXT}
            </p>
          ) : (
            remembered !== undefined && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    run(
                      // The PUT replaces the model's entry whole: read it again first, so a
                      // choice saved elsewhere while this dialog was open is kept.
                      async () => {
                        const now = (await api.getChoices(outputId)).model_choices
                        return api.putModelChoices(check.slug, { ...now, repair_mesh: true })
                      },
                      'The choice was not saved.',
                      () => setRepairSet(true),
                    )
                  }
                >
                  Turn on Repair the mesh
                </Button>
                <span className="text-muted-foreground">
                  Remembered for this model: each print closes the parts and removes loose specks before the slice.
                </span>
              </div>
            )
          )}
          {choices.error && !repairOn && (
            <p role="alert" data-testid="mesh-check-choices-error" className="text-destructive">
              ScadBuddy could not read this model&rsquo;s remembered print choices, so Repair the mesh is not
              offered here.{' '}
              <button type="button" className="underline underline-offset-2" onClick={choices.reload}>
                Try again
              </button>
            </p>
          )}
          {refusal && (
            <p role="alert" className="text-destructive">
              {refusal}
            </p>
          )}
        </div>

        <DialogFooter>
          {waits && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                run(
                  () => api.dismissRenderCheck(outputId),
                  'The notice was not dismissed.',
                  (answer) => onDismissed(answer.dismissed),
                )
              }
            >
              Dismiss notice
            </Button>
          )}
          <Button type="button" onClick={onPrint}>
            Open the print dialog
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
