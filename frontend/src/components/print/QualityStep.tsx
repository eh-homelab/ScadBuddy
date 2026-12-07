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
export function QualityStep({ size, tiers, processes, ownProcesses, ownApplied, tier, processName, onChange }: Props) {
  const selectedProcess = processName ?? tiers.find((t) => t.tier === tier)?.process_name ?? ''
  // A process this size does not offer (remembered from another size, gone from
  // Bambuddy, or a ScadBuddy preset this print cannot apply) would be sent unseen; fall
  // back to the tier. An empty list is "not read yet", not "nothing offered".
  const stale =
    processName !== null &&
    processes.length > 0 &&
    !processes.includes(processName) &&
    !ownProcesses.some((option) => option.ref === processName)
  // The ScadBuddy preset the fallback dropped, named until a process is chosen by hand.
  const [dropped, setDropped] = useState<string | null>(null)
  useEffect(() => {
    if (!stale) return
    if (processName.startsWith('sb-')) setDropped(processLabel(processName, ownProcesses))
    onChange({ tier: tier ?? 'standard', processName: null })
  }, [stale, processName, ownProcesses, tier, onChange])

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
      {dropped !== null && processName === null && (
        <p role="status" className="text-xs text-muted-foreground">
          The remembered process {dropped} is not applied here, so this print uses the {tier ?? 'standard'} tier.
        </p>
      )}
      {!ownApplied && <p className="text-xs text-muted-foreground">{OWN_PROCESSES_OFF_TEXT}</p>}
    </StepCard>
  )
}
