import { useMemo } from 'react'
import { readQueryText, writeQueryText } from '../../lib/queryTokens'
import {
  clearPrintFilters,
  isFiltered,
  PRINTS_ID,
  toPrintsParams,
  type PrintsGroupBy,
  type PrintsQuery,
  type PrintsView,
} from '../../lib/printsQuery'
import { fixed, withCurrent } from '../search/fields'
import { ListSearch } from '../search/ListSearch'
import type { QueryField } from '../search/QueryBox'
import { TimeRangePicker } from '../search/TimeRangePicker'
import { useQueryText } from '../search/useQueryText'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { printerLabel } from './prints'
import { STATUS_LABELS } from './status'

const VIEWS: Array<{ value: PrintsView; label: string }> = [
  { value: 'cards', label: 'Cards' },
  { value: 'list', label: 'List' },
]

const GROUPS: Array<{ value: PrintsGroupBy; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'file', label: 'Same file' },
  { value: 'family', label: 'Family' },
]

interface Props {
  query: PrintsQuery
  /** `replace` is set while typing, so each key does not fill the history. */
  onChange: (next: PrintsQuery, options?: { replace?: boolean }) => void
  /** The template key's values; absent on a template's own Prints tab, which has no
   * template or file key. */
  templates?: Array<{ slug: string; name: string }>
  /** Printers to offer by id, with Bambuddy's name where it gave one, besides the one
   * selected. */
  printers: Map<number, string | null>
  /** #1755 — the name of the library file `query.file` names, once a print of it says. */
  fileName?: string | null
  /** #9561 — offer "Group by": false where core serves no stacks. */
  canGroup?: boolean
}

/** The box's text for the history's filters. */
function printsText(query: PrintsQuery): string {
  return writeQueryText(
    [
      ['template', query.slug],
      ['file', query.file],
      ['status', query.status],
      ['printer', query.printer],
    ],
    query.q,
  )
}

/**
 * #310, #9487 — the print history's filters: one query box (`template:`, `file:`, `status:`,
 * `printer:` and free text over names and parameters), the date range, the Cards/List
 * view, and #9561's "Group by" (None, Same file, Family). A key's value the box does not
 * offer (a half-typed one) filters nothing, except the value already in force.
 */
export function PrintFilterBar({ query, onChange, templates, printers, fileName, canGroup = false }: Props) {
  const box = useQueryText(toPrintsParams(query).toString(), printsText(query))

  const fields = useMemo<QueryField[]>(() => {
    const printerIds = [...new Set([...printers.keys(), ...(query.printer ? [Number(query.printer)] : [])])].sort((a, b) => a - b)
    const list: QueryField[] = [
      {
        key: 'status',
        label: 'Status',
        values: fixed(withCurrent(Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label })), query.status)),
      },
      {
        key: 'printer',
        label: 'Printer',
        values: fixed(printerIds.map((id) => ({ value: String(id), label: printers.get(id) ?? printerLabel(id) }))),
      },
    ]
    if (!templates) return list
    return [
      { key: 'template', label: 'Template', values: fixed(withCurrent(templates.map((t) => ({ value: t.slug, label: t.name })), query.slug)) },
      ...(query.file ? [{ key: 'file', label: 'Library file', values: fixed([{ value: query.file, label: fileName ?? 'Bambuddy library file' }]) }] : []),
      ...list,
    ]
  }, [printers, query.printer, query.status, query.slug, query.file, templates, fileName])

  function onText(text: string, { typing }: { typing: boolean }) {
    const keys = new Set(fields.map((f) => f.key))
    const { values, free } = readQueryText(text, keys)
    const last = (key: string) => values.get(key)?.at(-1) ?? ''
    const known = (key: string, current: string, offered: (value: string) => boolean) => {
      const value = last(key)
      return value === current || offered(value) ? value : ''
    }
    const slug = templates ? known('template', query.slug, (v) => templates.some((t) => t.slug === v)) : query.slug
    const next: PrintsQuery = {
      ...query,
      q: free,
      slug,
      // A print is of a template's output or of a library file: a template drops the file.
      file: templates && !slug && last('file') === query.file ? query.file : '',
      status: known('status', query.status, (v) => Object.hasOwn(STATUS_LABELS, v)),
      printer: known('printer', query.printer, (v) => PRINTS_ID.test(v) && printers.has(Number(v))),
    }
    box.typed(text, toPrintsParams(next).toString())
    onChange(next, { replace: typing })
  }

  return (
    <div className="mb-4">
      <ListSearch
        label="Print filters"
        boxLabel="Search prints"
        placeholder="Search names and parameters, or key:value"
        value={box.text}
        fields={fields}
        onChange={onText}
        filtered={isFiltered(query)}
        onClear={() => {
          box.reset()
          onChange(clearPrintFilters(query))
        }}
      >
        <TimeRangePicker
          anyTime
          value={{ from: query.from, to: query.to }}
          onChange={(range) => {
            const next = { ...query, ...range }
            box.keep(toPrintsParams(next).toString())
            onChange(next)
          }}
        />
        <ToggleGroup
          type="single"
          aria-label="View"
          variant="outline"
          size="sm"
          spacing={0}
          value={query.view}
          // Radix answers '' for a click on the pressed one: one stays pressed.
          onValueChange={(next) => {
            if (!next) return
            const changed = { ...query, view: next as PrintsView }
            box.keep(toPrintsParams(changed).toString())
            onChange(changed)
          }}
        >
          {VIEWS.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value} className="px-3 text-xs">
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {canGroup && (
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="text-xs text-muted-foreground">
              Group by
            </span>
            <ToggleGroup
              type="single"
              aria-label="Group by"
              variant="outline"
              size="sm"
              spacing={0}
              value={query.group}
              onValueChange={(next) => {
                if (!next) return
                const changed = { ...query, group: next as PrintsGroupBy }
                box.keep(toPrintsParams(changed).toString())
                onChange(changed)
              }}
            >
              {GROUPS.map((option) => (
                <ToggleGroupItem key={option.value} value={option.value} className="px-3 text-xs">
                  {option.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        )}
      </ListSearch>
    </div>
  )
}
