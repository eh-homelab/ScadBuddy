import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { QueryBox, type QueryField } from './QueryBox'

/**
 * A list's search row: the `key:value` query box, then `children` (a time range, a view
 * switch), then "Clear filters" while anything is in force.
 */
export function ListSearch({
  label,
  boxLabel,
  placeholder = 'Search, or key:value',
  value,
  fields,
  onChange,
  filtered = false,
  onClear,
  children,
}: {
  /** The search landmark's name. */
  label: string
  /** The box's own name. */
  boxLabel: string
  placeholder?: string
  value: string
  fields: QueryField[]
  onChange: (text: string, opts: { typing: boolean }) => void
  filtered?: boolean
  onClear?: () => void
  children?: ReactNode
}) {
  return (
    <div role="search" aria-label={label} className="flex flex-wrap items-center gap-2">
      <div className="w-full min-w-0 sm:w-auto sm:flex-1">
        <QueryBox value={value} fields={fields} onChange={onChange} label={boxLabel} placeholder={placeholder} />
      </div>
      {children}
      {filtered && onClear && (
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          Clear filters
        </Button>
      )}
    </div>
  )
}
