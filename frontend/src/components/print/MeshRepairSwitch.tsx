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
}

export const MESH_REPAIR_ON_TEXT =
  'Before the slice, ScadBuddy closes each part, removes loose specks and small floating starts, and trims what dips below the bed.'

export const MESH_REPAIR_OFF_TEXT = 'The file is sliced as it is.'

export const MESH_REPAIR_PENDING_TEXT =
  'ScadBuddy is repairing this file to see what changes. A large file takes about a minute. The prime tower is checked after that.'

/**
 * #10166 — the request's `repair_mesh`. Off (the default), the file is sliced as it is;
 * on, the backend repairs the mesh first (`backend/scadbuddy/render/repair.py`) and the
 * check says what that changes in this file, or that the repair still runs
 * (`pending`). Remembered per model or library file.
 */
export function MeshRepairSwitch({ checked, onChange, report = null, pending = false }: Props) {
  const steps = checked && report ? report.summary.split('; ') : []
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
      {checked && pending && steps.length === 0 && (
        <span className="col-start-2 text-xs text-muted-foreground" role="status" data-testid="mesh-repair-pending">
          {MESH_REPAIR_PENDING_TEXT}
        </span>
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
