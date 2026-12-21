import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState, type ReactNode } from 'react'
import { BrowserRouter, Link, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAvailability } from '../../agent/chat/availability'
import { emitRealtime } from '../../mocks/realtime'
import { Section } from './controls'
import { useDirtySections, useHoldLeave, useReportDirty } from './dirty'
import type { SettingsSection } from './registry'
import { SettingsProviders, SettingsShell } from './SettingsShell'
import { enter, renderSettingsShell } from './testing'

// #2171, #9493 — Settings by group and page: one address per page, each page mounted once
// opened so drafts survive a switch, and the leave guard asking only when Settings is left.

const availability = vi.hoisted((): AiAvailability => ({ available: true, state: 'configured' }))
vi.mock('../../agent/chat/availability', () => ({ useAiAvailability: () => availability }))

/** The current address, path and hash, as the router has it. */
function Where() {
  const { pathname, hash } = useLocation()
  return <span data-testid="where">{`${pathname}${hash}`}</span>
}

/** Each mounted fake section has a `Where`; a page mounts only once opened. */
const where = () => screen.getAllByTestId('where')[0]?.textContent

/** A fake section with a text field that reports a draft. */
function draftSection(id: string, label: string, links?: () => ReactNode) {
  return function Draft() {
    const [value, setValue] = useState('')
    useReportDirty(id, value !== '')
    return (
      // Its heading is not the field's label: the section is labelled by it.
      <Section id={id} title={`${label} section`}>
        <label htmlFor={`${id}-input`}>{label}</label>
        <input id={`${id}-input`} value={value} onChange={(event) => setValue(event.target.value)} />
        <Where />
        {links?.()}
      </Section>
    )
  }
}

const Alpha = draftSection('alpha', 'Alpha', () => (
  <>
    <Link to="/">Leave</Link>
    <Link to="/settings#beta">To Beta</Link>
    <Link to="/settings#assistant-model">Old link</Link>
  </>
))
const Beta = draftSection('beta', 'Beta')
const Gamma = draftSection('gamma', 'Gamma')

function Packages() {
  return (
    <Section id="packages" title="Packages">
      <p>Plugin packages</p>
      <Where />
    </Section>
  )
}

/** A section whose body is empty, so a `hideWhenEmpty` one hides. */
function empty(id: string, title: string) {
  return function Empty() {
    return (
      <Section id={id} title={title}>
        {null}
      </Section>
    )
  }
}

/** #7192 — unsaved work that is no settings form: it holds a leave, never a dirty section. */
function Holder() {
  const [held, setHeld] = useState(false)
  useHoldLeave('holder', held ? "shop-notes's skills/a.md" : null)
  const dirty = useDirtySections()
  return (
    <Section id="holder" title="Holder">
      <button type="button" onClick={() => setHeld(!held)}>
        {held ? 'Let go' : 'Hold'}
      </button>
      <span data-testid="dirty">{dirty.join(',')}</span>
      <Link to="/">Leave from holder</Link>
    </Section>
  )
}

const fakes: readonly SettingsSection[] = [
  { id: 'alpha', group: 'printers', page: 'printers', title: 'Alpha', order: 10, Component: Alpha },
  { id: 'beta', group: 'library', page: 'projects', title: 'Beta', order: 10, Component: Beta },
  { id: 'gamma', group: 'library', page: 'fonts', title: 'Gamma', order: 10, Component: Gamma },
  { id: 'packages', group: 'tools', page: 'packages', title: 'Packages', order: 10, Component: Packages },
  { id: 'ghost', group: 'tools', page: 'packages', title: 'Ghost', order: 20, Component: empty('ghost', 'Ghost'), hideWhenEmpty: true },
]

function Timeout() {
  return (
    <Section id="rendering" title="Rendering">
      <label htmlFor="setting-render_timeout">Render timeout</label>
      <input id="setting-render_timeout" type="number" />
    </Section>
  )
}

const timeoutSections: readonly SettingsSection[] = [
  ...fakes,
  { id: 'rendering', group: 'library', page: 'rendering', title: 'Rendering', order: 10, Component: Timeout },
]

/** A section holding an element whose id is an old anchor's: a stale hash must not reach it. */
function Decoy() {
  return (
    <Section id="decoy" title="Decoy">
      <label htmlFor="assistant-model">Decoy field</label>
      <input id="assistant-model" />
    </Section>
  )
}

function Model() {
  return (
    <Section id="model" title="Model">
      <p>The model</p>
    </Section>
  )
}

const withDecoy: readonly SettingsSection[] = [
  ...fakes,
  { id: 'decoy', group: 'printers', page: 'printers', title: 'Decoy', order: 20, Component: Decoy },
  { id: 'model', group: 'assistant', page: 'status', title: 'Model', order: 10, Component: Model },
]

const withGhostMcp: readonly SettingsSection[] = [
  ...fakes,
  { id: 'ghost-mcp', group: 'access', page: 'mcp', title: 'Ghost MCP', order: 10, Component: empty('ghost-mcp', 'Ghost MCP'), hideWhenEmpty: true },
  { id: 'signin', group: 'access', page: 'sign-in', title: 'Sign-in', order: 10, Component: Model },
]

const tree = () => screen.getByRole('navigation', { name: 'Settings pages' })
const linkIn = (container: HTMLElement, name: string | RegExp) => within(container).getByRole('link', { name })

/** The page's one status once its settings are read: until then the shell's "Loading settings"
 * (`aria-busy`) is a status too. */
function settledStatus(): Promise<HTMLElement> {
  return waitFor(() => {
    const shown = screen.getAllByRole('status').filter((status) => status.getAttribute('aria-busy') !== 'true')
    expect(shown).toHaveLength(1)
    return shown[0]!
  })
}

describe('SettingsShell (#2171, #9493)', () => {
  afterEach(() => {
    Object.assign(availability, { available: true, state: 'configured' })
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('mounts a page when it is first opened, and keeps it mounted after', async () => {
    const user = userEvent.setup()
    renderSettingsShell(fakes, { route: '/settings/printers/printers' })
    await screen.findByLabelText('Alpha')
    // Not mounted, hidden or not: Tools & plugins and System are thousands of rows.
    expect(screen.queryByText('Plugin packages')).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Beta', hidden: true })).toBeNull()
    await user.click(linkIn(tree(), 'Tools & plugins'))
    await user.click(linkIn(tree(), 'Packages'))
    expect(await screen.findByText('Plugin packages')).toBeVisible()
    await user.click(linkIn(tree(), 'Printers'))
    await waitFor(() => expect(where()).toBe('/settings/printers/printers'))
    expect(screen.getByText('Plugin packages')).not.toBeVisible()
  })

  it("mounts the agent's field pages at once, so set_field finds them", async () => {
    const withProjects: readonly SettingsSection[] = [
      ...fakes,
      { id: 'projects', group: 'library', page: 'uploads', title: 'Projects', order: 20, Component: Model },
    ]
    renderSettingsShell(withProjects, { route: '/settings/printers/printers' })
    await screen.findByLabelText('Alpha')
    expect(screen.getByText('The model')).not.toBeVisible()
  })

  it('redirects /settings to the first page of the first group', async () => {
    renderSettingsShell(fakes, { route: '/settings' })
    await waitFor(() => expect(where()).toBe('/settings/printers/printers'))
  })

  it('opens the page that holds a /settings#<section> link, unfolded', async () => {
    localStorage.setItem('scadbuddy.settings.collapsed', JSON.stringify(['beta']))
    renderSettingsShell(fakes, { route: '/settings#beta' })
    await waitFor(() => expect(where()).toBe('/settings/library/projects#beta'))
    expect(screen.getByRole('button', { name: 'Beta section' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('sends an old anchor to its new section', async () => {
    renderSettingsShell(fakes, { route: '/settings#assistant-plugins' })
    await waitFor(() => expect(where()).toBe('/settings/tools/packages#packages'))
  })

  it('lands on the first page for a hash no page holds, and for a malformed escape', async () => {
    const first = renderSettingsShell(fakes, { route: '/settings#nope' })
    await waitFor(() => expect(where()).toBe('/settings/printers/printers#nope'))
    first.unmount()
    renderSettingsShell(fakes, { route: '/settings#%E0%A4%A' })
    await waitFor(() => expect(where()).toBe('/settings/printers/printers#%E0%A4%A'))
  })

  it("lists every group, and the current group's pages under it", async () => {
    renderSettingsShell(fakes, { route: '/settings/library/fonts' })
    await screen.findByLabelText('Gamma')
    expect(within(tree()).getAllByRole('link').map((link) => link.textContent)).toEqual([
      'Printers',
      'Printing',
      'Bambuddy',
      'Filament',
      'Shop',
      'Library',
      'Projects & files',
      'Uploads',
      'Fonts',
      'Libraries',
      'Rendering & preview',
      'Off-box history',
      'Assistant',
      'Tools & plugins',
      'Access & security',
      'System',
    ])
    expect(linkIn(tree(), 'Fonts')).toHaveAttribute('aria-current', 'page')
    expect(linkIn(tree(), 'Fonts')).toHaveAttribute('href', '/settings/library/fonts')
    // A title that may not fit says itself in full on hover.
    expect(linkIn(tree(), 'Rendering & preview')).toHaveAttribute('title', 'Rendering & preview')
  })

  it('opens the first page of a closed group from its row', async () => {
    const { user } = renderSettingsShell(fakes, { route: '/settings/printers/printers' })
    await screen.findByLabelText('Alpha')
    expect(within(tree()).queryByRole('link', { name: 'Projects & files' })).toBeNull()
    await user.click(linkIn(tree(), 'Library'))
    await waitFor(() => expect(where()).toBe('/settings/library/projects'))
    expect(linkIn(tree(), 'Projects & files')).toHaveAttribute('aria-current', 'page')
    expect(within(tree()).queryByRole('link', { name: 'Hotend usage' })).toBeNull()
  })

  it('heads the page with its group and page, and has no strip of section links', async () => {
    renderSettingsShell(fakes, { route: '/settings/library/fonts' })
    await screen.findByLabelText('Gamma')
    expect(screen.getByRole('heading', { level: 1, name: 'Library › Fonts' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Settings sections' })).toBeNull()
  })

  it('dots a page with a draft, and its group', async () => {
    const { user } = renderSettingsShell(fakes, { route: '/settings/library/projects' })
    await enter(user, await screen.findByLabelText('Beta'), 'draft')
    const dotted = (name: RegExp) => within(linkIn(tree(), name)).queryByLabelText('unsaved')
    expect(dotted(/^Projects & files/)).not.toBeNull()
    expect(dotted(/^Library/)).not.toBeNull()
    expect(dotted(/^Fonts/)).toBeNull()
    expect(within(tree()).getAllByLabelText('unsaved')).toHaveLength(2)
    await user.click(linkIn(tree(), 'Printers'))
    // The group stays dotted while closed.
    expect(dotted(/^Library/)).not.toBeNull()
  })

  it('keeps a draft across page switches, and asks only when leaving Settings', async () => {
    const { user } = renderSettingsShell(fakes, { route: '/settings/library/projects' })
    await enter(user, await screen.findByLabelText('Beta'), 'draft')
    await user.click(linkIn(tree(), 'Fonts'))
    expect(where()).toBe('/settings/library/fonts')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await user.click(linkIn(tree(), 'Printers'))
    await user.click(linkIn(tree(), /Library/))
    expect(screen.getByLabelText('Beta')).toHaveValue('draft')
    await user.click(linkIn(tree(), 'Printers'))
    await user.click(screen.getByRole('link', { name: 'Leave' }))
    expect(await screen.findByRole('alertdialog', { name: 'Leave without saving?' })).toHaveTextContent('Beta')
  })

  it('asks before leaving while a hold is set, naming it, though no section is dirty (#7192)', async () => {
    const { user } = renderSettingsShell([
      ...fakes,
      { id: 'holder', group: 'printers', page: 'printers', title: 'Holder', order: 30, Component: Holder },
    ])
    await user.click(await screen.findByRole('button', { name: 'Hold' }))
    // Not a dirty section: the reload, the tree's dots and the agent's flag read those only.
    expect(screen.getByTestId('dirty')).toHaveTextContent('')
    expect(within(tree()).queryByLabelText('unsaved')).toBeNull()
    await user.click(screen.getByRole('link', { name: 'Leave from holder' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave without saving?' })
    expect(dialog).toHaveTextContent("Unsaved changes in shop-notes's skills/a.md will be lost. Save each section and file first")
    await user.click(within(dialog).getByRole('button', { name: 'Stay' }))
    expect(where()).toBe('/settings/printers/printers')
    // Let go: leaving no longer asks.
    await user.click(screen.getByRole('button', { name: 'Let go' }))
    await user.click(screen.getByRole('link', { name: 'Leave from holder' }))
    await waitFor(() => expect(screen.queryByTestId('where')).toBeNull())
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('names every section with a draft, on any page, in the changed-elsewhere notice', async () => {
    const { user } = renderSettingsShell(fakes)
    await enter(user, await screen.findByLabelText('Alpha'), 'draft')
    await user.click(linkIn(tree(), 'Library'))
    await enter(user, screen.getByRole('textbox', { name: 'Beta' }), 'draft')
    // The first event may land before the subscription is live.
    await waitFor(() => {
      emitRealtime('settings.changed', ['settings'], { section: 'connection' })
      expect(screen.getByText(/Settings were changed elsewhere/)).toHaveTextContent(
        'Settings were changed elsewhere. Your unsaved changes in Alpha, Beta are kept; Load the latest discards them.',
      )
    })
  })

  it('keeps drafts through a redirect', async () => {
    const { user } = renderSettingsShell(fakes)
    await enter(user, await screen.findByLabelText('Alpha'), 'draft')
    await user.click(screen.getByRole('link', { name: 'To Beta' }))
    await waitFor(() => expect(where()).toBe('/settings/library/projects#beta'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByLabelText('Alpha')).toHaveValue('draft')
  })

  it('hides an empty hideWhenEmpty section', async () => {
    renderSettingsShell(fakes, { route: '/settings/tools/packages' })
    await screen.findByText('Plugin packages')
    await waitFor(() => expect(document.getElementById('ghost')).not.toBeVisible())
    expect(document.getElementById('packages')).toBeVisible()
  })

  it('keeps a page whose sections all hid themselves, and says why', async () => {
    const withWatcher: readonly SettingsSection[] = [
      ...fakes,
      { id: 'watcher', group: 'printing', page: 'print-watcher', title: 'Watcher', order: 10, Component: empty('watcher', 'Watcher'), hideWhenEmpty: true },
    ]
    renderSettingsShell(withWatcher, { route: '/settings/printing/print-watcher' })
    expect(await screen.findByText('Nothing to set on this page yet.')).toHaveAttribute('role', 'status')
    expect(linkIn(tree(), 'Print watcher')).toHaveAttribute('aria-current', 'page')
  })

  describe('while the assistant service is not set up', () => {
    afterEach(() => Object.assign(availability, { available: true, state: 'configured' }))

    it('leaves the pages it serves out of the tree, and a group with none left', async () => {
      Object.assign(availability, { available: false, state: 'not_configured' })
      const { user } = renderSettingsShell(withGhostMcp, { route: '/settings/printers/printers' })
      await screen.findByLabelText('Alpha')
      expect(within(tree()).queryByRole('link', { name: 'Tools & plugins' })).toBeNull()
      await user.click(linkIn(tree(), 'Access & security'))
      expect(within(tree()).queryByRole('link', { name: 'MCP access' })).toBeNull()
      expect(linkIn(tree(), 'Sign-in')).toBeInTheDocument()
    })

    it('leaves the sections of the pages it serves out of search', async () => {
      const { user } = renderSettingsShell(withGhostMcp, { route: '/settings/printers/printers' })
      await screen.findByLabelText('Alpha')
      await user.type(screen.getByRole('combobox', { name: 'Search settings' }), 'Ghost MCP')
      expect(await screen.findByRole('option', { name: /Ghost MCP/ })).toBeInTheDocument()
      await user.clear(screen.getByRole('combobox', { name: 'Search settings' }))
      Object.assign(availability, { available: false, state: 'not_configured' })
      await user.click(linkIn(tree(), 'Library'))
      await user.type(screen.getByRole('combobox', { name: 'Search settings' }), 'Ghost MCP')
      expect(await screen.findByText('No setting matches “Ghost MCP”.')).toBeInTheDocument()
    })

    it('opens a group at its first page the rule does not hide', async () => {
      Object.assign(availability, { available: false, state: 'not_configured' })
      const first = renderSettingsShell(withGhostMcp, { route: '/settings/access' })
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Access & security › Sign-in'))
      first.unmount()
      // Status & model holds the form that sets the service up: it stays in the tree and opens.
      renderSettingsShell(withGhostMcp, { route: '/settings/assistant' })
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Assistant › Status & model'))
      expect(linkIn(tree(), 'Status & model')).toHaveAttribute('aria-current', 'page')
      expect(within(tree()).queryByRole('link', { name: 'Sessions & limits' })).toBeNull()
    })

    it('opens a direct link to a hidden page, and says where to look', async () => {
      Object.assign(availability, { available: false, state: 'not_configured' })
      renderSettingsShell(withGhostMcp, { route: '/settings/access/mcp' })
      const notice = await settledStatus()
      expect(notice).toHaveTextContent('Nothing here until the assistant service is set up. Status & model says what it needs.')
      expect(within(notice).getByRole('link', { name: 'Status & model' })).toHaveAttribute(
        'href',
        '/settings/assistant/status#assistant-credentials',
      )
      // The page shown stays in the tree, marked.
      expect(linkIn(tree(), 'MCP access')).toHaveAttribute('aria-current', 'page')
    })
  })

  it.each(['unavailable', 'unreachable'] as const)(
    'shows one notice on a page the agent serves while the assistant is %s',
    async (state) => {
      Object.assign(availability, { available: false, state })
      const notice = 'The assistant service is not answering: the settings it serves are hidden until it does.'
      const { user } = renderSettingsShell(fakes, { route: '/settings/tools/packages' })
      expect(await settledStatus()).toHaveTextContent(notice)
      expect(screen.getAllByRole('status')).toHaveLength(1)
      // Kept in the tree: the service is set up.
      expect(linkIn(tree(), 'Packages')).toHaveAttribute('aria-current', 'page')
      await user.click(linkIn(tree(), 'Printers'))
      expect(screen.queryByRole('status')).toBeNull()
    },
  )

  it.each(['checking', 'not_configured'] as const)(
    'shows no "not answering" notice on a page the agent serves while the assistant is %s (#2171)',
    async (state) => {
      Object.assign(availability, { available: false, state })
      renderSettingsShell(fakes, { route: '/settings/tools/packages' })
      await screen.findByText('Plugin packages')
      expect(screen.queryByText(/The assistant service is not answering/)).toBeNull()
    },
  )

  it('says why a page the agent serves is empty while the assistant is set up', async () => {
    renderSettingsShell(withGhostMcp, { route: '/settings/access/mcp' })
    expect(await settledStatus()).toHaveTextContent('Nothing to set on this page yet.')
  })

  it('says it waits on a page the agent serves while the first answer is out', async () => {
    Object.assign(availability, { available: false, state: 'checking' })
    renderSettingsShell(withGhostMcp, { route: '/settings/access/mcp' })
    expect(await settledStatus()).toHaveTextContent('Waiting for the assistant service to answer…')
  })

  it.each(['unavailable', 'unreachable'] as const)(
    'shows no "nothing here" notice on an emptied page the agent serves while the assistant is %s',
    async (state) => {
      Object.assign(availability, { available: false, state })
      renderSettingsShell(withGhostMcp, { route: '/settings/access/mcp' })
      await settledStatus()
      expect(screen.queryByText(/Nothing here/)).toBeNull()
    },
  )

  describe('on a phone', () => {
    it('opens the tree in a sheet from the page button, and closes it on a page choice', async () => {
      const { user } = renderSettingsShell(fakes, { route: '/settings/library/fonts' })
      await screen.findByLabelText('Gamma')
      await user.click(screen.getByRole('button', { name: 'Library › Fonts' }))
      const sheet = await screen.findByRole('dialog', { name: 'Settings' })
      expect(within(sheet).getByRole('combobox', { name: 'Search settings' })).toBeInTheDocument()
      const pages = within(sheet).getByRole('navigation', { name: 'Settings pages' })
      await user.click(within(pages).getByRole('link', { name: 'Uploads' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(where()).toBe('/settings/library/uploads')
      // Focus goes back to the page button, now naming the page chosen, not to the body.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Library › Uploads' })).toHaveFocus())
    })

    it('closes the sheet when a section result opens, and returns the focus to the page button', async () => {
      const { user } = renderSettingsShell(fakes, { route: '/settings/library/fonts' })
      await screen.findByLabelText('Gamma')
      await user.click(screen.getByRole('button', { name: 'Library › Fonts' }))
      const sheet = await screen.findByRole('dialog', { name: 'Settings' })
      await user.type(within(sheet).getByRole('combobox', { name: 'Search settings' }), 'Beta')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      await waitFor(() => expect(where()).toBe('/settings/library/projects#beta'))
      // No control is there to take the focus, so it goes back to the button, not to the body.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Library › Projects & files' })).toHaveFocus())
    })

    it('closes the sheet when a setting result opens, and leaves the focus on its control', async () => {
      const { user } = renderSettingsShell(timeoutSections, { route: '/settings/library/fonts' })
      await screen.findByLabelText('Gamma')
      await user.click(screen.getByRole('button', { name: 'Library › Fonts' }))
      const sheet = await screen.findByRole('dialog', { name: 'Settings' })
      await user.type(within(sheet).getByRole('combobox', { name: 'Search settings' }), 'render timeout')
      await user.keyboard('{Enter}')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const control = await screen.findByLabelText('Render timeout')
      await waitFor(() => expect(control).toHaveFocus())
      expect(screen.getByRole('button', { name: 'Library › Rendering & preview' })).not.toHaveFocus()
    })
  })

  it('scrolls the pane to the top on a page switch', async () => {
    const { user, container } = renderSettingsShell(fakes)
    await screen.findByLabelText('Alpha')
    const pane = container.querySelector<HTMLElement>('.sb-settings')!
    const tops: number[] = []
    pane.scrollTo = ((options: ScrollToOptions) => tops.push(options.top ?? -1)) as typeof pane.scrollTo
    await user.click(linkIn(tree(), 'Library'))
    expect(tops).toEqual([0])
  })

  it('Back across pages while dirty asks nothing and keeps the draft', async () => {
    window.history.replaceState(null, '', '/settings/printers/printers')
    const user = userEvent.setup()
    render(
      <BrowserRouter>
        <Routes>
          <Route
            path="/settings/*"
            element={
              <SettingsProviders sections={fakes}>
                <SettingsShell sections={fakes} />
              </SettingsProviders>
            }
          />
        </Routes>
      </BrowserRouter>,
    )
    await screen.findByLabelText('Alpha')
    await user.click(linkIn(tree(), 'Library'))
    await enter(user, screen.getByRole('textbox', { name: 'Beta' }), 'draft')
    window.history.back()
    await waitFor(() => expect(where()).toBe('/settings/printers/printers'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    // Its page is hidden now, and still mounted.
    expect(screen.getByRole('textbox', { name: 'Beta', hidden: true })).toHaveValue('draft')
    expect(linkIn(tree(), /Library/)).toContainElement(within(tree()).getByLabelText('unsaved'))
  })

  it('never scrolls to, or unfolds around, an element named by the hash before its redirect', async () => {
    localStorage.setItem('scadbuddy.settings.collapsed', JSON.stringify(['decoy']))
    const tops: number[] = []
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = this.id === 'assistant-model' ? 500 : this.id === 'model' ? 300 : 0
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) }
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: (options: ScrollToOptions) => tops.push(options.top ?? -1),
    })
    try {
      const { user } = renderSettingsShell(withDecoy)
      await screen.findByLabelText('Alpha')
      // Followed once the page is loaded: the stale hash is in the address for one render.
      await user.click(screen.getByRole('link', { name: 'Old link' }))
      await waitFor(() => expect(where()).toBe('/settings/assistant/status#model'))
      await waitFor(() => expect(tops).toContain(292))
      expect(tops).not.toContain(492)
      expect(screen.getByRole('button', { name: 'Decoy', hidden: true })).toHaveAttribute('aria-expanded', 'false')
    } finally {
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo
    }
  })
})
