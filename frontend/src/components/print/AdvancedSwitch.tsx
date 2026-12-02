import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'

type Props = {
  value: boolean
  onToggle: () => void
  /** A project create is in flight; switching would unmount the picker running it. */
  disabled?: boolean
  /** #3818 — a native print is filed in a folder: projects are Bambuddy's (D6). */
  native?: boolean
  /** #9476 — a quote or an item's print: no options, project or copies are chosen. */
  handing?: boolean
  /** #9476 — a sliced file: no sides, supports, tower or slicer settings are chosen. */
  sliced?: boolean
}

/**
 * Simple shows what the user has to choose (#768): the summary row (the printer, the
 * nozzle, the bed plate and the quality, #6885), the spools and Print. Advanced adds the
 * side and rack choices, supports, the prime tower, the print sequence, the print
 * options, the project, copies and any slicer
 * setting, in sections; Simple sends their defaults. The help names only the sections
 * this dialog shows (#9476).
 */
export function AdvancedSwitch({ value, onToggle, disabled, native = false, handing = false, sliced = false }: Props) {
  const shown = [
    ...(sliced ? [] : ['sides', 'supports', 'prime tower']),
    ...(handing ? [] : ['options', native ? 'folder' : 'project', 'copies']),
    ...(sliced ? [] : ['slicer settings']),
  ]
  const help =
    shown.length === 0
      ? null
      : `Choose the ${shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`}.`
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Switch
        id="print-advanced"
        checked={value}
        onCheckedChange={onToggle}
        disabled={disabled}
        aria-describedby={help === null ? undefined : 'print-advanced-help'}
      />
      <Label htmlFor="print-advanced">Advanced</Label>
      {help !== null && (
        <span id="print-advanced-help" className="text-xs text-muted-foreground">
          {help}
        </span>
      )}
    </div>
  )
}
