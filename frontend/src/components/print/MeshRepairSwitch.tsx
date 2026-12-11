import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { PrintCheck } from '../../api/types'
import { SWITCH_HELP, SWITCH_ROW } from './switchRow'

type Props = {
  checked: boolean
  onChange: (on: boolean) => void
  /** The check's `mesh_repair`: what the repair changes in this file; `null` until it is read. */
  report?: PrintCheck['mesh_repair']
  /** The check's `mesh_repair_pending`: the repair of this file is still running. */
  pending?: boolean
  /**
   * The check's `mesh_repair_running_s`: how long the repair's run had run when the check
   * answered. The time shown counts on from it. `null` or absent counts from when this
   * component first saw `pending`.
   */
  runningSeconds?: number | null | undefined
  /** #10219 — why the repair of a slice of these choices could not run (`usePreviewSlice` `repairFailure`). */
  failure?: string | null
  /** #10219 — reads the check again, for a repair that could not run. */
  onRetry?: () => void
}

export const MESH_REPAIR_ON_TEXT =
  'Before the slice, ScadBuddy closes each part, removes loose specks and small floating starts, and trims what dips below the bed.'

export const MESH_REPAIR_OFF_TEXT = 'The file is sliced as it is.'

export const MESH_REPAIR_PENDING_TEXT =
  'ScadBuddy is repairing this file to see what changes. The time depends on the size of the file. The prime tower is checked after that.'

/** "0:07", "2:15": the time a repair has run so far. */
function elapsedText(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Whole seconds a run has run; 0 while `running` is false. `ranAlready` is how long the
 * run had run when the server last said so (#10194): the count goes on from it, so a
 * dialog opened again, or a check that reads the same run again, does not go back to
 * zero. Each new value sets the count again. Only this browser's clock measures the
 * time after it, so the server's clock need not agree with it.
 */
function useElapsedSeconds(running: boolean, ranAlready: number | null): number {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!running) return
    const started = Date.now() - Math.max(0, ranAlready ?? 0) * 1000
    const tick = () => setSeconds(Math.floor((Date.now() - started) / 1000))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => {
      window.clearInterval(timer)
      // A later run starts at zero in its first render, not at this run's last value.
      setSeconds(0)
    }
  }, [running, ranAlready])
  return running ? seconds : 0
}

/**
 * #10166 — the request's `repair_mesh`. Off (the default), the file is sliced as it is;
 * on, the backend repairs the mesh first (`backend/scadbuddy/render/repair.py`) and the
 * check says what that changes in this file, or that the repair still runs
 * (`pending`), with the time its run has run so far (`runningSeconds`, from the run's own
 * start) and no promise of a time (#10194).
 * A repair that could not run (the check's `skipped: unavailable`, or a slice that ended
 * on it, `failure`) is said here with its reason and both ways on (#10219).
 * Remembered per model or library file.
 */
export function MeshRepairSwitch({
  checked,
  onChange,
  report = null,
  pending = false,
  runningSeconds = null,
  failure = null,
  onRetry,
}: Props) {
  // The check could not run the repair (`skipped: unavailable`), or a slice ended on it.
  const unavailable = report?.skipped === 'unavailable'
  const failed = checked ? (unavailable ? (report.detail ?? 'the repair could not be run') : failure) : null
  const steps = checked && report && !unavailable ? report.summary.split('; ') : []
  const repairing = checked && pending && steps.length === 0 && failed === null
  const elapsed = useElapsedSeconds(repairing, runningSeconds ?? null)
  return (
    <div className={SWITCH_ROW}>
      <Switch
        id="print-mesh-repair"
        checked={checked}
        onCheckedChange={onChange}
        aria-describedby="print-mesh-repair-help"
        data-testid="mesh-repair"
      />
      <Label htmlFor="print-mesh-repair">Repair the mesh</Label>
      <span id="print-mesh-repair-help" className={SWITCH_HELP}>
        {checked ? MESH_REPAIR_ON_TEXT : MESH_REPAIR_OFF_TEXT}
      </span>
      {repairing && (
        <>
          <span className="col-start-2 text-xs text-muted-foreground" role="status" data-testid="mesh-repair-pending">
            {MESH_REPAIR_PENDING_TEXT}
          </span>
          {/* Outside the status: a screen reader hears the text once, not each second. */}
          <span
            className="col-start-2 text-xs tabular-nums text-muted-foreground"
            aria-live="off"
            data-testid="mesh-repair-elapsed"
          >
            Running for {elapsedText(elapsed)}
          </span>
        </>
      )}
      {failed !== null && (
        <p className="col-start-2 text-xs text-warn" role="alert" data-testid="mesh-repair-failed">
          The mesh repair could not run: {failed}. A print with the repair on cannot start. Turn this switch off to
          print the file as it is, or{' '}
          {onRetry ? (
            <Button type="button" variant="link" onClick={onRetry} className="h-auto p-0 text-xs text-inherit underline">
              Check again
            </Button>
          ) : (
            'check again'
          )}
          {' '}in a minute.
        </p>
      )}
      {steps.length > 0 && (
        <div className="col-start-2 grid gap-0.5 text-xs" role="status" data-testid="mesh-repair-report">
          <span className="text-foreground">In this file</span>
          <ul className="grid gap-0.5 text-muted-foreground">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
