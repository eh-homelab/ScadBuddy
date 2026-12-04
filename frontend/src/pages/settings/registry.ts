import type { ComponentType } from 'react'
import {
  GROUPS,
  groupOf,
  isGroupId,
  LEGACY_ANCHORS,
  MAX_SECTIONS_PER_PAGE,
  OLD_AREA_PAGE,
  pageHref,
  pageOf,
  PAGES,
  pagesOf,
  registerSections,
  resolveLocation,
  sectionId,
  settingsTarget,
  type GroupId,
  type PageRef,
  type SettingsLocation,
  type SettingsPage,
} from './areas'

// The groups, pages, legacy anchors and location resolving live in ./areas, which imports no
// section, so the agent's entry-chunk code can use them without pulling every section in.
export {
  GROUPS,
  groupOf,
  isGroupId,
  LEGACY_ANCHORS,
  MAX_SECTIONS_PER_PAGE,
  OLD_AREA_PAGE,
  pageHref,
  pageOf,
  PAGES,
  pagesOf,
  resolveLocation,
  sectionId,
  settingsTarget,
}
export type { GroupId, PageRef, SettingsLocation, SettingsPage }

export type SettingsSection = {
  id: string
  group: GroupId
  /** The id of its page in `group` (`PAGES`). */
  page: string
  title: string
  /** Its place on its page. */
  order: number
  Component: ComponentType
  hideWhenEmpty?: boolean
  /** Setting keys the section shows a control for beyond `HAND_LAID` and `RUNTIME_FIELDS`, for search. */
  keys?: readonly string[]
  /** Controls with no setting key (buttons, panels) that search lists. */
  entries?: readonly { title: string; help?: string }[]
  /** Element ids of keys whose control is not `setting-<key>`. */
  fieldIds?: Readonly<Record<string, string>>
}

export function loadSections(modules: Record<string, unknown>): SettingsSection[] {
  const sections: SettingsSection[] = []
  const seen = new Set<string>()
  for (const [path, module] of Object.entries(modules)) {
    const m = module as Partial<SettingsSection>
    if (
      typeof m.id !== 'string' ||
      typeof m.group !== 'string' ||
      !isGroupId(m.group) ||
      typeof m.page !== 'string' ||
      typeof m.title !== 'string' ||
      typeof m.order !== 'number' ||
      typeof m.Component !== 'function'
    ) {
      throw new Error(`settings section ${path} must export id, group, page, title, order and Component`)
    }
    if (!pageOf({ group: m.group, page: m.page })) {
      throw new Error(`settings section ${path} names page ${m.group}/${m.page}, which PAGES does not hold`)
    }
    if (seen.has(m.id)) throw new Error(`duplicate settings section id "${m.id}"`)
    if (m.keys !== undefined && !Array.isArray(m.keys)) {
      throw new Error(`settings section ${path} keys must be an array`)
    }
    if (m.entries !== undefined && !Array.isArray(m.entries)) {
      throw new Error(`settings section ${path} entries must be an array`)
    }
    seen.add(m.id)
    sections.push({
      id: m.id,
      group: m.group,
      page: m.page,
      title: m.title,
      order: m.order,
      Component: m.Component,
      ...(m.hideWhenEmpty === undefined ? {} : { hideWhenEmpty: m.hideWhenEmpty }),
      ...(m.keys === undefined ? {} : { keys: m.keys }),
      ...(m.entries === undefined ? {} : { entries: m.entries }),
      ...(m.fieldIds === undefined ? {} : { fieldIds: m.fieldIds }),
    })
  }
  const groupRank = (section: SettingsSection) => GROUPS.findIndex((g) => g.id === section.group)
  const pageRank = (section: SettingsSection) => pageOf(section)!.order
  return sections.sort((a, b) => groupRank(a) - groupRank(b) || pageRank(a) - pageRank(b) || a.order - b.order)
}

export const SECTION_REGISTRY: readonly SettingsSection[] = loadSections(
  import.meta.glob(['./sections/*.tsx', '!./sections/*.test.tsx'], { eager: true }),
)

export function foldIdsOf(sections: readonly SettingsSection[]): string[] {
  return sections.map((section) => section.id)
}

registerSections(SECTION_REGISTRY)
