// The settings groups and pages, and where a hash or path lands, with no import: the agent's
// navigate (entry chunk) needs these, and the registry's eager glob would put every Settings
// section in that chunk (#5016). The e2e specs read the page list from here too.

/** The section a `#hash` names, decoded; a malformed escape is taken as written (#2113). */
export function sectionId(hash: string): string {
  const raw = hash.slice(1)
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export type GroupId =
  | 'printers'
  | 'printing'
  | 'bambuddy'
  | 'filament'
  | 'shop'
  | 'library'
  | 'assistant'
  | 'tools'
  | 'access'
  | 'system'

export const GROUPS: readonly { id: GroupId; title: string }[] = [
  { id: 'printers', title: 'Printers' },
  { id: 'printing', title: 'Printing' },
  { id: 'bambuddy', title: 'Bambuddy' },
  { id: 'filament', title: 'Filament' },
  { id: 'shop', title: 'Shop' },
  { id: 'library', title: 'Library' },
  { id: 'assistant', title: 'Assistant' },
  { id: 'tools', title: 'Tools & plugins' },
  { id: 'access', title: 'Access & security' },
  { id: 'system', title: 'System' },
]

/**
 * A page of a group: `/settings/<group>/<id>`. `servedByAgent`: its sections read the agent's routes, so the
 * shell hides it while the service is not set up. Status & model is not one: its credential form sets it up.
 */
export type SettingsPage = {
  group: GroupId
  id: string
  title: string
  order: number
  servedByAgent: boolean
  /** Why the page can show nothing: shown when every section on it hid itself. */
  emptyNote?: string
}

const page = (
  group: GroupId,
  id: string,
  title: string,
  order: number,
  servedByAgent = false,
  emptyNote?: string,
): SettingsPage => ({ group, id, title, order, servedByAgent, ...(emptyNote ? { emptyNote } : {}) })

/** Every page, by group in `GROUPS` order, then by `order`. */
export const PAGES: readonly SettingsPage[] = [
  page('printers', 'printers', 'Printers', 10),
  page('printers', 'hotend-usage', 'Hotend usage', 20, false, 'Nothing here yet: hotend usage shows once Bambuddy is connected and reports a printer with a hotend rack.'),
  page('printing', 'defaults', 'Print defaults', 10),
  page('printing', 'print-watcher', 'Print watcher', 20),
  page('printing', 'remembered', 'Remembered choices', 30),
  page('bambuddy', 'connection', 'Connection', 10),
  page('bambuddy', 'filament-sync', 'Filament sync', 20),
  page('bambuddy', 'imports', 'Imports', 30),
  page('filament', 'filament', 'Filament', 10),
  page('shop', 'orders', 'Orders', 10),
  page('shop', 'pricing', 'Pricing', 20),
  page('shop', 'payments', 'Payments', 30),
  page('shop', 'customer-mail', 'Customer mail', 40),
  page('library', 'projects', 'Projects & files', 10),
  page('library', 'uploads', 'Uploads', 20),
  page('library', 'fonts', 'Fonts', 30),
  page('library', 'libraries', 'Libraries', 40),
  page('library', 'rendering', 'Rendering & preview', 50),
  page('library', 'history', 'Off-box history', 60),
  page('assistant', 'status', 'Status & model', 10),
  page('assistant', 'sessions', 'Sessions & limits', 20, true),
  page('assistant', 'memory', 'Memory & notifications', 30, true),
  page('assistant', 'flow-answerers', 'Flow answerers', 40),
  page('tools', 'builtin', 'Built-in', 10, true),
  page('tools', 'packages', 'Packages', 20, true),
  page('tools', 'hosted', 'Hosted plugins', 30, true),
  page('tools', 'remote', 'Remote MCP plugins', 40, true),
  page('access', 'sign-in', 'Sign-in', 10),
  page('access', 'tokens', 'Tokens', 20),
  page('access', 'sessions', 'Signed-in sessions', 30),
  page('access', 'service-credentials', 'Service credentials', 40),
  page('access', 'mcp', 'MCP access', 50, true),
  page('access', 'audit-log', 'Audit log', 60, true),
  page('system', 'server-address', 'Server address', 10),
  page('system', 'diagnostics', 'Diagnostics', 20),
  page('system', 'administration', 'Administration', 30),
  page('system', 'about', 'About', 40),
]

/** How long a deep link keeps its section in view while the sections above it load (#2345). */
export const SETTLE_MS = 4000

/** The most sections one page holds; a page that needs more splits in two (`registry.test.ts`). */
export const MAX_SECTIONS_PER_PAGE = 5

export type PageRef = { group: GroupId; page: string }

export function isGroupId(value: string | undefined): value is GroupId {
  return GROUPS.some((group) => group.id === value)
}

export function groupOf(id: GroupId): { id: GroupId; title: string } {
  return GROUPS.find((group) => group.id === id)!
}

/** The pages of `group`, in order. */
export function pagesOf(group: GroupId): SettingsPage[] {
  return PAGES.filter((p) => p.group === group).sort((a, b) => a.order - b.order)
}

export function pageOf({ group, page: id }: PageRef): SettingsPage | undefined {
  return PAGES.find((p) => p.group === group && p.id === id)
}

/** A page's address, with `#<section>` when a section is named. */
export function pageHref({ group, page: id }: PageRef, section?: string): string {
  return `/settings/${group}/${id}${section ? `#${section}` : ''}`
}

/** The page each address of the old areas opens when it names no section. */
export const OLD_AREA_PAGE: Readonly<Record<string, PageRef>> = {
  general: { group: 'bambuddy', page: 'connection' },
  printing: { group: 'printing', page: 'defaults' },
  library: { group: 'library', page: 'projects' },
  assistant: { group: 'assistant', page: 'status' },
  tools: { group: 'tools', page: 'builtin' },
  mcp: { group: 'access', page: 'mcp' },
  audits: { group: 'access', page: 'audit-log' },
  system: { group: 'system', page: 'server-address' },
}

/** Where the anchors of the one long page (and the assistant's old sections) now live. */
export const LEGACY_ANCHORS: Readonly<Record<string, PageRef & { section: string }>> = {
  assistant: { group: 'assistant', page: 'status', section: 'assistant-credentials' },
  'assistant-browser': { group: 'tools', page: 'builtin', section: 'builtin' },
  'assistant-tools': { group: 'tools', page: 'builtin', section: 'builtin' },
  'assistant-model': { group: 'assistant', page: 'status', section: 'model' },
  'assistant-sessions': { group: 'assistant', page: 'sessions', section: 'session-limits' },
  'assistant-mcp': { group: 'access', page: 'mcp', section: 'mcp-auth-mode' },
  'assistant-plugins': { group: 'tools', page: 'packages', section: 'packages' },
  plugins: { group: 'tools', page: 'packages', section: 'packages' },
  // #6262 — the spool inventory and ScadBuddy's spools editor moved to the Filament page;
  // what stays in Settings is configuration.
  inventory: { group: 'filament', page: 'filament', section: 'filament' },
  'native-spools': { group: 'filament', page: 'filament', section: 'filament' },
  'assistant-audit': { group: 'access', page: 'audit-log', section: 'audit-log' },
}

export type SettingsLocation = { group: GroupId; page: string; hash: string }

export type SectionRef = { id: string; group: GroupId; page: string }

let known: readonly SectionRef[] = []

/** The registry tells this module its sections when it loads (the Settings page chunk). */
export function registerSections(sections: readonly SectionRef[]): void {
  known = sections
}

/**
 * Whether the registry has told this module its sections. Until then `known` is empty, so
 * a call without a `sections` argument resolves legacy anchors only (#5021).
 */
export function sectionsLoaded(): boolean {
  return known.length > 0
}

export function settingsTarget(hash: string, sections: readonly SectionRef[] = known): SettingsLocation | null {
  let id = sectionId(hash)
  // An old anchor names its section; the registry, once loaded, says where that section is.
  const legacy = Object.hasOwn(LEGACY_ANCHORS, id) ? LEGACY_ANCHORS[id] : undefined
  if (legacy) id = legacy.section
  const found = sections.find((section) => section.id === id) ?? legacy
  return found ? { group: found.group, page: found.page, hash: `#${id}` } : null
}

/**
 * The page an address opens. A hash that names a section (or an old anchor) wins over the
 * path. `/settings/<group>` opens the group's first page that `hidden` does not hide; a page
 * the path names opens even when hidden. An old area's address opens `OLD_AREA_PAGE`'s page.
 */
export function resolveLocation(
  pathname: string,
  hash: string,
  sections: readonly SectionRef[] = known,
  hidden: (page: SettingsPage) => boolean = () => false,
): SettingsLocation {
  const target = settingsTarget(hash, sections)
  if (target) return target
  const [, , first, second] = pathname.split('/')
  if (isGroupId(first)) {
    const pages = pagesOf(first)
    const named = pages.find((p) => p.id === second)
    const opened = named ?? pages.find((p) => !hidden(p)) ?? pages[0]!
    return { group: first, page: opened.id, hash }
  }
  if (first && Object.hasOwn(OLD_AREA_PAGE, first)) return { ...OLD_AREA_PAGE[first]!, hash }
  return { group: GROUPS[0]!.id, page: pagesOf(GROUPS[0]!.id)[0]!.id, hash }
}
