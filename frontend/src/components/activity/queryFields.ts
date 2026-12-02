import type { ActivityFacets } from '../../api/types'
import { ACTIVITY_KEYS } from '../../lib/queryTokens'
import { statusLabel } from '../prints/status'
import { principalLabel, subjectLabel } from './labels'
import type { QueryField, Suggestion } from './QueryBox'

function fixed(list: Suggestion[]): QueryField['values'] {
  return () => Promise.resolve(list)
}

/**
 * The Activity query box's fields, each serving its values from the facets endpoint. With
 * exactly one kind selected, that kind's filterable facets are fields too, with the facet's
 * `options` as values (none for a facet without options). The box filters by the prefix.
 */
export function activityFields(facets: ActivityFacets | undefined, selectedKinds: string[]): QueryField[] {
  const fields: QueryField[] = [
    { key: 'kind', label: 'Kind', values: fixed((facets?.kinds ?? []).map((k) => ({ value: k.key, label: k.label }))) },
    { key: 'status', label: 'Status', values: fixed((facets?.statuses ?? []).map((s) => ({ value: s, label: statusLabel(s) }))) },
    {
      key: 'by',
      label: 'Started by',
      values: fixed((facets?.principals ?? []).map((p) => ({ value: p.value, label: principalLabel(p.value, facets), detail: String(p.count) }))),
    },
    {
      key: 'tool',
      label: 'Tool',
      values: fixed((facets?.tools ?? []).map((t) => ({ value: t.value, label: t.label ?? t.value, detail: String(t.count) }))),
    },
    {
      key: 'subject',
      label: 'Subject',
      values: fixed(
        (facets?.subjects ?? []).map((s) => ({ value: s.value, label: subjectLabel(s, facets?.subject_name_chars), detail: String(s.count) })),
      ),
    },
  ]
  const single = selectedKinds.length === 1 ? facets?.kinds.find((k) => k.key === selectedKinds[0]) : undefined
  for (const facet of single?.facets ?? []) {
    // A facet named like a fixed key could never be typed: the fixed key wins in `queryFromText`.
    if (!facet.filterable || Object.hasOwn(ACTIVITY_KEYS, facet.name)) continue
    fields.push({ key: facet.name, label: facet.label, values: fixed((facet.options ?? []).map((o) => ({ value: o.value, label: o.label }))) })
  }
  return fields
}
