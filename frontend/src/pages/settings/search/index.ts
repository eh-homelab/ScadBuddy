import type { Settings } from '../../../api/types'
import { RUNTIME_FIELDS } from '../fields'
import { AREAS, type SettingsSection } from '../registry'
import { HAND_LAID } from '../values'
import { EDITED_ELSEWHERE } from './coverage'

export type SearchEntry = {
  kind: 'setting' | 'control' | 'section' | 'elsewhere'
  title: string
  help?: string
  key?: string
  sectionId?: string
  /** "<Area> › <Section>": where the entry lives. */
  where: string
  /** The address that opens the entry. */
  href: string
}

const KIND_RANK: Record<SearchEntry['kind'], number> = { setting: 0, control: 1, section: 2, elsewhere: 3 }

/** The keys a section saves: its `HAND_LAID` and `RUNTIME_FIELDS` keys and its own `keys`. */
export function keysOf(section: { id: string; keys?: readonly string[] }): string[] {
  const hand: readonly string[] = (HAND_LAID as Record<string, readonly string[] | undefined>)[section.id] ?? []
  const runtime = RUNTIME_FIELDS.filter((spec) => spec.section === section.id).map((spec) => spec.name as string)
  return [...new Set([...hand, ...runtime, ...(section.keys ?? [])])]
}

/** The element id of a setting's control in its section. */
export function controlId(section: Pick<SettingsSection, 'id' | 'fieldIds'>, key: string): string {
  return section.fieldIds?.[key] ?? 'setting-' + key
}

function placeOf(section: SettingsSection): { where: string; path: string } {
  const area = AREAS.find((a) => a.id === section.area)
  return {
    where: `${area?.title ?? section.area} › ${section.title}`,
    path: `/settings/${section.area}`,
  }
}

export function buildIndex(
  sections: readonly SettingsSection[],
  docs: Settings['docs'],
  hidden: (sectionId: string) => boolean,
): SearchEntry[] {
  const index: SearchEntry[] = []
  for (const section of sections) {
    if (hidden(section.id)) continue
    const { where, path } = placeOf(section)
    const href = `${path}#${section.id}`
    index.push({ kind: 'section', title: section.title, sectionId: section.id, where, href })
    for (const key of keysOf(section)) {
      const doc = docs?.[key]
      index.push({
        kind: 'setting',
        title: doc?.title ?? key,
        ...(doc?.description ? { help: doc.description } : {}),
        key,
        sectionId: section.id,
        where,
        href,
      })
    }
    for (const entry of section.entries ?? []) {
      index.push({
        kind: 'control',
        title: entry.title,
        ...(entry.help ? { help: entry.help } : {}),
        sectionId: section.id,
        where,
        href,
      })
    }
  }
  for (const [key, place] of Object.entries(EDITED_ELSEWHERE)) {
    const doc = docs?.[key]
    index.push({
      kind: 'elsewhere',
      title: doc?.title ?? key,
      help: doc?.description ? `${doc.description} ${place.reason}` : place.reason,
      key,
      where: place.where,
      href: place.href,
    })
  }
  return index
}

export function searchSettings(index: readonly SearchEntry[], query: string): SearchEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  const ranked: { entry: SearchEntry; titleHit: boolean; order: number }[] = []
  index.forEach((entry, order) => {
    const title = entry.title.toLowerCase()
    const text = [title, entry.help ?? '', entry.key ?? '', entry.where].join('\n').toLowerCase()
    if (!words.every((word) => text.includes(word))) return
    ranked.push({ entry, titleHit: words.every((word) => title.includes(word)), order })
  })
  ranked.sort(
    (a, b) =>
      Number(b.titleHit) - Number(a.titleHit) || KIND_RANK[a.entry.kind] - KIND_RANK[b.entry.kind] || a.order - b.order,
  )
  return ranked.map((r) => r.entry)
}
