import type { ReactNode } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { cn } from '@/lib/utils'

/**
 * #8523 — an array's options as checkboxes, any number ticked. `value` holds the ticked
 * options one per line, in the options' order, as the typed array does. Rows as tall as
 * `Segmented`'s buttons: the station page draws it on a shop-floor screen.
 */
export function Choices({
  labelledBy,
  options,
  value,
  invalid,
  describedBy,
  onChange,
}: {
  labelledBy: string
  options: readonly string[]
  value: string
  invalid?: boolean
  describedBy?: string
  onChange: (next: string) => void
}): ReactNode {
  const ticked = new Set(value.split('\n'))
  const tick = (option: string, on: boolean) => {
    const next = new Set(ticked)
    if (on) next.add(option)
    else next.delete(option)
    onChange(options.filter((one) => next.has(one)).join('\n'))
  }
  return (
    <div role="group" aria-labelledby={labelledBy} aria-describedby={describedBy} className="flex w-full flex-wrap gap-2">
      {options.map((option) => {
        const on = ticked.has(option)
        return (
          <label
            key={option}
            className={cn(
              'flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 text-sm break-words has-focus-visible:ring-3 has-focus-visible:ring-ring/50',
              on ? 'border-primary bg-primary/10' : 'bg-background hover:bg-muted',
              invalid && !on && 'border-destructive',
            )}
          >
            <Checkbox
              className="size-5 shrink-0 focus-visible:ring-0"
              checked={on}
              aria-invalid={invalid ? true : undefined}
              onCheckedChange={(next) => tick(option, next === true)}
            />
            <span className="min-w-0">{option}</span>
          </label>
        )
      })}
    </div>
  )
}
