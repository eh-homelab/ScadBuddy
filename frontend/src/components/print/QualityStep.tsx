import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { StepCard } from './StepCard'
import { useEffect, useState } from 'react'
import type { OwnProcessOption, TierOption } from '../../api/types'

type Tier = 'fine' | 'standard' | 'draft'

type Props = {
  size: string
  tiers: TierOption[]
  processes: string[]
  /** #9991 — ScadBuddy's own process presets for this size, each chosen by its `sb-<id>` ref. */
  ownProcesses: OwnProcessOption[]
  /** Whether this print applies them: the choices' `own_process_presets_applied`. */
  ownApplied: boolean
  /** Every size's own process presets, to name a remembered one this size drops; else `ownProcesses`. */
  allOwnProcesses?: OwnProcessOption[]
  tier: Tier | null
  processName: string | null
  onChange: (next: { tier: Tier | null; processName: string | null }) => void
}

export const OWN_PROCESSES_OFF_TEXT =
  "ScadBuddy's own process presets apply only when ScadBuddy slices, on a printer it reaches over the LAN."

/** A process as a person reads it: a ScadBuddy preset's ref by its name, else the value. */
export function processLabel(processName: string | null, own: OwnProcessOption[]): string | null {
  if (processName === null) return null
  return own.find((option) => option.ref === processName)?.name ?? processName
}

/**
 * The quality step (#6885): Simple opens it from the summary row's quality cell, and
 * Advanced shows it in its "Quality and plate" section. It opens on the tier the dialog
 * opened on (this model's last, else Standard). Here the tier shows as its process, and
 * any of Bambu's processes for the size, or of ScadBuddy's own (#9991), can be chosen instead.
 */
export function QualityStep({
  size,
  tiers,
  processes,
  ownProcesses,
  ownApplied,
  allOwnProcesses = ownProcesses,
  tier,
  processName,
  onChange,
}: Props) {
  const selectedProcess = processName ?? tiers.find((t) => t.tier === tier)?.process_name ?? ''
  // A process this size does not offer (remembered from another size, gone from
  // Bambuddy, or a ScadBuddy preset this print cannot apply) would be sent unseen; fall
  // back to the tier. An empty list is "not read yet", not "nothing offered".
  const stale =
    processName !== null &&
    processes.length > 0 &&
    !processes.includes(processName) &&
    !ownProcesses.some((option) => option.ref === processName)
  // The ScadBuddy preset the fallback dropped (`ref`), and the tier it fell back to. It is
  // named while that fallback stands: until a process is chosen or the tier changes.
  const [dropped, setDropped] = useState<{ ref: string; label: string; tier: Tier } | null>(null)
  useEffect(() => {
    if (!stale) return
    const fallback = tier ?? 'standard'
    if (processName.startsWith('sb-')) {
      const label = processLabel(processName, allOwnProcesses) ?? processName
      // The same note keeps its object, so a list passed anew each render sets no state.
      setDropped((prev) =>
        prev?.ref === processName && prev.label === label && prev.tier === fallback
          ? prev
          : { ref: processName, label, tier: fallback },
      )
    }
    onChange({ tier: fallback, processName: null })
  }, [stale, processName, allOwnProcesses, tier, onChange])
  // Until the dialog applies the fallback, `processName` is still the dropped ref.
  const droppedStands =
    dropped !== null && (processName === dropped.ref || (processName === null && tier === dropped.tier))
  useEffect(() => {
    if (dropped !== null && !droppedStands) setDropped(null)
  }, [dropped, droppedStands])

  return (
    <StepCard title={`Quality — ${size} mm nozzle`}>
      <div className="grid gap-1.5">
        <Label htmlFor="quality-process" className="text-xs font-normal text-muted-foreground">
          Process
        </Label>
        <Select
          value={selectedProcess}
          onValueChange={(next) => {
            setDropped(null)
            onChange({ tier: null, processName: next })
          }}
        >
          <SelectTrigger id="quality-process" aria-label="Process" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {processes.length > 0 && (
              <SelectGroup>
                <SelectLabel>Bambu</SelectLabel>
                {processes.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectGroup>
            )}
            {ownProcesses.length > 0 && (
              <SelectGroup>
                <SelectLabel>ScadBuddy</SelectLabel>
                {ownProcesses.map((option) => (
                  <SelectItem key={option.ref} value={option.ref}>
                    {option.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            )}
          </SelectContent>
        </Select>
      </div>
      {dropped !== null && droppedStands && processName === null && (
        <p role="status" className="text-xs text-muted-foreground">
          The remembered process {dropped.label} is not applied here, so this print uses the {dropped.tier} tier.
        </p>
      )}
      {!ownApplied && <p className="text-xs text-muted-foreground">{OWN_PROCESSES_OFF_TEXT}</p>}
    </StepCard>
  )
}
