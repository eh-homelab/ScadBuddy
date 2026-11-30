import { Button } from '@/components/ui/button'

/**
 * One filter of a spool list as a row of small toggle buttons, "All" first: the colour picker's
 * and the quick find's material filter (#6894), and the spool picker's filters (#8699). `value`
 * null is "All". Each choice is a `[value, text]` pair, or a string that is both.
 */
export function FilterChips({
  label,
  choices,
  value,
  onChange,
}: {
  label: string
  choices: readonly (string | readonly [string, string])[]
  value: string | null
  onChange: (next: string | null) => void
}) {
  const pairs = choices.map((choice): readonly [string, string] => (typeof choice === 'string' ? [choice, choice] : choice))
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      {[[null, 'All'] as const, ...pairs].map(([choice, text]) => (
        <Button key={choice ?? ''} type="button" size="xs" variant={choice === value ? 'secondary' : 'ghost'} aria-pressed={choice === value} onClick={() => onChange(choice)}>
          {text}
        </Button>
      ))}
    </div>
  )
}
