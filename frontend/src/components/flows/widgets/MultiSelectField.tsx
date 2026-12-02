import { useId } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'

/**
 * #9484 — a multi-select: an array of `enum` strings, drawn as a check box per option with
 * **Select all** first. The value keeps the ticked options in the order of `options`.
 */
export function MultiSelectField({
  label,
  options,
  value,
  onChange,
  describedBy,
  invalid,
}: {
  label: string
  options: string[]
  value: string[]
  onChange: (next: string[]) => void
  describedBy?: string
  invalid?: boolean
}) {
  const id = useId()
  const all = options.length > 0 && options.every((one) => value.includes(one))
  const some = !all && options.some((one) => value.includes(one))
  const set = (option: string, on: boolean) => onChange(options.filter((one) => (one === option ? on : value.includes(one))))
  return (
    <fieldset aria-label={label} aria-describedby={describedBy} aria-invalid={invalid || undefined} className="flex min-w-0 flex-col gap-2">
      {options.length > 1 && (
        <div className="flex min-h-9 items-center gap-3 border-b border-border pb-2">
          <Checkbox id={`${id}-all`} checked={all ? true : some ? 'indeterminate' : false} onCheckedChange={(on) => onChange(on === true ? [...options] : [])} />
          <Label htmlFor={`${id}-all`} className="font-medium">
            Select all
          </Label>
        </div>
      )}
      {options.map((option, index) => (
        <div key={option} className="flex min-h-9 items-center gap-3">
          <Checkbox id={`${id}-${index}`} checked={value.includes(option)} onCheckedChange={(on) => set(option, on === true)} />
          <Label htmlFor={`${id}-${index}`} className="min-w-0 font-normal break-words">
            {option}
          </Label>
        </div>
      ))}
    </fieldset>
  )
}
