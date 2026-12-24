import { Checkbox } from '@/components/ui/checkbox'

/** The ticked rows of the page's lists, by key, and how a list ticks some of its own. */
export interface Picks {
  picked: ReadonlySet<string>
  pick: (keys: readonly string[], on: boolean) => void
}

/** A row's checkbox, level with the row's title. A finger's reach on a phone, as the row's buttons have. */
export function SelectRow({ label, rowKey, picks }: { label: string; rowKey: string; picks: Picks }) {
  return (
    <Checkbox
      aria-label={label}
      checked={picks.picked.has(rowKey)}
      onCheckedChange={(next) => picks.pick([rowKey], next === true)}
      className="mt-0.5 phone:after:-inset-3"
    />
  )
}

/** The line over a list that ticks every row it shows, or unticks them once all are. */
export function SelectAll({ label, keys, picks }: { label: string; keys: readonly string[]; picks: Picks }) {
  const count = keys.filter((key) => picks.picked.has(key)).length
  const all = count > 0 && count === keys.length
  return (
    <div className="flex px-4">
      <label className="flex items-center gap-3 py-2 text-xs text-muted-foreground">
        <Checkbox aria-label={label} checked={all ? true : count > 0 ? 'indeterminate' : false} onCheckedChange={() => picks.pick(keys, !all)} />
        {count > 0 ? `${count} of ${keys.length} selected` : `Select all ${keys.length}`}
      </label>
    </div>
  )
}
