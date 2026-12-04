import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { useState } from 'react'
import { useLocation } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { recheckAiAvailability, resetAiAvailability } from '../../../agent/chat/availability'
import { server } from '../../../mocks/server'
import { Section } from '../controls'
import { useReportDirty } from '../dirty'
import type { SettingsSection } from '../registry'
import { renderSettingsSection, renderSettingsShell } from '../testing'
import { SettingsSearch } from './SettingsSearch'

// The search field in the Settings column: results replace the tree, Enter opens a
// result, and a setting's own control is focused and marked once it is in the page.

function Where() {
  const { pathname, hash } = useLocation()
  return <span data-testid="where">{`${pathname}${hash}`}</span>
}

function Draft() {
  const [value, setValue] = useState('')
  useReportDirty('draft', value !== '')
  return (
    <Section id="draft" title="Draft">
      <label htmlFor="draft-input">Draft text</label>
      <input id="draft-input" value={value} onChange={(event) => setValue(event.target.value)} />
    </Section>
  )
}

function Rendering() {
  return (
    <Section id="rendering" title="Rendering">
      <label htmlFor="setting-render_timeout">Render timeout</label>
      <input id="setting-render_timeout" type="number" />
      <Where />
    </Section>
  )
}

const sections: readonly SettingsSection[] = [
  { id: 'draft', group: 'bambuddy', page: 'connection', title: 'Draft', order: 10, Component: Draft },
  { id: 'rendering', group: 'library', page: 'rendering', title: 'Rendering', order: 10, Component: Rendering },
]

const tree = () => screen.queryByRole('navigation', { name: 'Settings pages' })
const field = () => screen.findByRole('combobox', { name: 'Search settings' })

describe('SettingsSearch', () => {
  afterEach(() => {
    localStorage.clear()
    resetAiAvailability()
  })

  it('lists a match with its place, in place of the tree', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'render timeout')
    const list = await screen.findByRole('listbox')
    const first = within(list).getAllByRole('option')[0]
    expect(first).toHaveTextContent('Render timeout')
    expect(first).toHaveTextContent('Library › Rendering & preview')
    expect(tree()).toBeNull()
  })

  it('opens the result with Enter: the address, then the control focused and marked', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'render timeout')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/library/rendering#rendering'))
    const control = await screen.findByLabelText('Render timeout')
    await waitFor(() => expect(control).toHaveFocus())
    expect(control).toHaveAttribute('data-search-hit')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(tree()).not.toBeNull()
    await waitFor(() => expect(control).not.toHaveAttribute('data-search-hit'), { timeout: 3500 })
  })

  it('moves with the arrow keys', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'render')
    const options = within(await screen.findByRole('listbox')).getAllByRole('option')
    expect(options.length).toBeGreaterThan(1)
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{ArrowDown}')
    expect(options[1]).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{ArrowUp}')
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
  })

  it('clears with Escape and shows the tree again', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    const input = await field()
    await user.type(input, 'render')
    await screen.findByRole('listbox')
    await user.keyboard('{Escape}')
    expect(input).toHaveValue('')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(tree()).not.toBeNull()
  })

  it('says when nothing matches', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'zzzzqq')
    expect(await screen.findByText('No setting matches “zzzzqq”.')).toBeInTheDocument()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('keeps a dirty section dirty and asks nothing when a result opens another page', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await screen.findByLabelText('Draft text'), 'x')
    await user.type(await field(), 'render timeout')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/library/rendering#rendering'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    const bambuddy = within(tree()!).getByRole('link', { name: /Bambuddy/ })
    expect(within(bambuddy).getByLabelText('unsaved')).toBeInTheDocument()
  })

  it('leaves Settings for an entry edited elsewhere', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'filament_label_template')
    const option = within(await screen.findByRole('listbox')).getAllByRole('option')[0]
    expect(option).toHaveTextContent('Filament › Labels')
    await user.keyboard('{Enter}')
    expect(await screen.findByText('Outside Settings')).toBeInTheDocument()
  })

  it('unfolds a folded section whose address is already open, then focuses the control', async () => {
    const user = userEvent.setup()
    renderSettingsShell(sections, { route: '/settings/library/rendering#rendering' })
    const control = await screen.findByLabelText('Render timeout')
    await waitFor(() => expect(control).toBeVisible())
    await user.click(screen.getByText('Rendering', { selector: 'h3 button' }))
    expect(control).not.toBeVisible()
    await user.type(await field(), 'render timeout')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(control).toBeVisible())
    await waitFor(() => expect(control).toHaveFocus())
    expect(control).toHaveAttribute('data-search-hit')
  })

  // #9493 — on a phone the search is in a sheet that unmounts as it closes; the control it
  // opened may mount after that, and must still be focused and marked.
  it('focuses and marks a control that mounts after the search has unmounted', async () => {
    const user = userEvent.setup()
    function Late() {
      const [there, setThere] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setThere(true)}>
            Mount the control
          </button>
          {there && <input id="setting-render_timeout" aria-label="Late render timeout" />}
        </>
      )
    }
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          {open && <SettingsSearch sections={sections} onOpen={() => setOpen(false)} />}
          <Late />
        </>
      )
    }
    renderSettingsSection(<Harness />, { sections })
    await user.type(await field(), 'render timeout')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Search settings' })).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Mount the control' }))
    const control = screen.getByLabelText('Late render timeout')
    await waitFor(() => expect(control).toHaveFocus())
    expect(control).toHaveAttribute('data-search-hit')
  })

  it('stops a highlight under way when Settings unmounts', async () => {
    const user = userEvent.setup()
    const { unmount } = renderSettingsShell(sections, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'render timeout')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await screen.findByLabelText('Render timeout')
    unmount()
    const late = document.createElement('input')
    late.id = 'setting-render_timeout'
    document.body.append(late)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(late).not.toHaveFocus()
    late.remove()
  })

  it('focuses a heading that names the control, so the focus is not lost', async () => {
    const user = userEvent.setup()
    function Headed() {
      return (
        <Section id="rendering" title="Rendering">
          <h4 id="render-timeout-heading">Render timeout</h4>
          <p>No field here.</p>
        </Section>
      )
    }
    const headed: readonly SettingsSection[] = [
      {
        id: 'rendering',
        group: 'library',
        page: 'rendering',
        title: 'Rendering',
        order: 10,
        Component: Headed,
        fieldIds: { render_timeout: 'render-timeout-heading' },
      },
    ]
    renderSettingsShell(headed, { route: '/settings/library/rendering' })
    await user.type(await field(), 'render timeout')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    const heading = await screen.findByRole('heading', { name: 'Render timeout' })
    await waitFor(() => expect(heading).toHaveFocus())
  })

  it('focuses a read-only value that has no control, so the focus is not lost', async () => {
    const user = userEvent.setup()
    function ReadOnly() {
      return (
        <Section id="administration" title="Administration">
          <label htmlFor="setting-person_routes_anonymous_as">Anonymous requests act as</label>
          <output id="setting-person_routes_anonymous_as">No one</output>
        </Section>
      )
    }
    const readOnly: readonly SettingsSection[] = [
      {
        id: 'administration',
        group: 'access',
        page: 'sign-in',
        title: 'Administration',
        order: 10,
        Component: ReadOnly,
        keys: ['person_routes_anonymous_as'],
      },
    ]
    renderSettingsShell(readOnly, { route: '/settings/bambuddy/connection' })
    await user.type(await field(), 'person_routes_anonymous_as')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    const value = await screen.findByText('No one', { selector: 'output' })
    await waitFor(() => expect(value).toHaveFocus())
    expect(value).toHaveAttribute('data-search-hit')
  })

  it('lists no section the agent serves while the assistant is not configured', async () => {
    server.use(
      http.get('/api/v1/ai/status', () =>
        HttpResponse.json({
          available: false,
          state: 'disabled',
          ai: 'disabled',
          reason: 'No Claude credential is configured yet.',
        }),
      ),
    )
    resetAiAvailability()
    const user = userEvent.setup()
    const mixed: readonly SettingsSection[] = [
      { id: 'zebra-packages', group: 'tools', page: 'packages', title: 'Zebra packages', order: 10, Component: () => null },
      { id: 'zebra-fonts', group: 'library', page: 'fonts', title: 'Zebra fonts', order: 10, Component: () => null },
    ]
    renderSettingsSection(<SettingsSearch sections={mixed} />)
    await user.type(await field(), 'zebra')
    // `checking` hides an agent-served section too, so the status read must settle first.
    const settled = await act(() => recheckAiAvailability())
    expect(settled.state).toBe('not_configured')
    const list = await screen.findByRole('listbox')
    expect(within(list).queryByText('Zebra packages')).toBeNull()
    expect(within(list).getByText('Zebra fonts')).toBeInTheDocument()
  })

  it('lists a section the agent serves once the assistant answers configured', async () => {
    resetAiAvailability()
    const user = userEvent.setup()
    const mixed: readonly SettingsSection[] = [
      { id: 'zebra-packages', group: 'tools', page: 'packages', title: 'Zebra packages', order: 10, Component: () => null },
    ]
    renderSettingsSection(<SettingsSearch sections={mixed} />)
    await user.type(await field(), 'zebra')
    const list = await screen.findByRole('listbox')
    expect(await within(list).findByText('Zebra packages')).toBeInTheDocument()
  })

  it('keeps the active row inside the list when the index shrinks under the same query', async () => {
    const user = userEvent.setup()
    const two: readonly SettingsSection[] = [
      { id: 'zebra-a', group: 'bambuddy', page: 'connection', title: 'Zebra one', order: 10, Component: () => null },
      { id: 'zebra-b', group: 'bambuddy', page: 'connection', title: 'Zebra two', order: 20, Component: () => null },
    ]
    function Harness() {
      const [list, setList] = useState(two)
      return (
        <>
          <button onClick={() => setList(two.slice(0, 1))}>Shrink</button>
          <SettingsSearch sections={list} />
        </>
      )
    }
    renderSettingsSection(<Harness />)
    const input = await field()
    await user.type(input, 'zebra')
    const before = within(await screen.findByRole('listbox')).getAllByRole('option')
    await user.keyboard('{ArrowUp}')
    expect(before.at(-1)).toHaveAttribute('aria-selected', 'true')
    expect(before.length).toBeGreaterThan(1)
    await user.click(screen.getByRole('button', { name: 'Shrink' }))
    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    expect(options).toHaveLength(before.length - 1)
    expect(input).toHaveAttribute('aria-activedescendant', options.at(-1)?.id)
    expect(options.at(-1)).toHaveAttribute('aria-selected', 'true')
    await user.click(input)
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})
