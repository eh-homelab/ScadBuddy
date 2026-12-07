import type { OwnProcessOption } from '../../api/types'

/** #9991 — a process as a person reads it: a ScadBuddy preset's ref by its name, else the value. */
export function processLabel(processName: string | null, own: OwnProcessOption[]): string | null {
  if (processName === null) return null
  return own.find((option) => option.ref === processName)?.name ?? processName
}
