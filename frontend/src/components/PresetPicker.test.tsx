import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridge } from '../agent/bridge'
import { fillableOf } from '../agent/fillable'
import { useGlobalAgentTools } from '../agent/global'
import { api } from '../api/client'
import type { Job } from '../api/types'
import { MAX_PRESET_DESCRIPTION } from '../lib/presets'
import { BUILTIN_SLUG, keychainSchema, versionIds } from '../mocks/fixtures'
import { mockSettings, resetMockState, setMockPresets, setMockSettings } from '../mocks/handlers'
import { emitRealtime } from '../mocks/realtime'
import { presets as fixturePresets } from '../mocks/fixtures'
import { server } from '../mocks/server'
import { CustomizePage } from '../pages/CustomizePage'
import { optionNames, selectOption } from '../test/select'
import { renderPage } from '../test/utils'
import type { InputsExtra } from '../lib/inputs'
import { defaultValues, type ParamValues } from '../lib/params'
import { PresetPicker } from './PresetPicker'

// WebGL does not exist in jsdom; the page is under test here, not the viewer.
vi.mock('./Preview', () => ({
  Preview: ({ job }: { job?: Job }) => (
    <div data-testid="preview">{job?.bbox_mm && <span data-testid="bbox">rendered</span>}</div>
  ),
}))

function render(slug = 'name-keychain') {
  return renderPage(<CustomizePage />, { route: `/m/${slug}`, path: '/m/:slug' })
}

async function picker() {
  const select = await screen.findByRole('combobox', { name: 'Preset' })
  // Disabled until the presets are in.
  await waitFor(() => expect(select).toBeEnabled())
  return select
}

/** Every render request's params, so what was ASKED of the server can be asserted. */
function watchRenders(): Promise<{ inputs: { params: Record<string, unknown> } }>[] {
  const bodies: Promise<{ inputs: { params: Record<string, unknown> } }>[] = []
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/render')) {
      bodies.push(request.clone().json() as Promise<{ inputs: { params: Record<string, unknown> } }>)
    }
  })
  return bodies
}

/** Moves the tag's name off its default, so a preset saved now holds something (#360). */
async function changeAValue(user: ReturnType<typeof renderPage>['user']) {
  await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'x')
}

/** Opens Save as preset, names it and saves. */
async function savePresetNamed(user: ReturnType<typeof renderPage>['user'], name: string) {
  await user.click(await screen.findByRole('button', { name: 'Save as preset…' }))
  const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
  await user.type(within(dialog).getByRole('textbox', { name: 'Preset name' }), name)
  await user.click(within(dialog).getByRole('button', { name: 'Save' }))
}

/** The picker with values that follow each apply, as the customize page's do. */
function Harness({
  onApply,
  seed,
}: {
  onApply: (values: ParamValues, extra: InputsExtra) => void
  /** Given a setter a test calls as a template UI does, with no user event (#1775). */
  seed?: (set: (update: (current: InputsExtra) => InputsExtra) => void) => void
}) {
  const [values, setValues] = useState(() => defaultValues(keychainSchema))
  const [extra, setExtra] = useState<InputsExtra>({ tab: 'lid' })
  seed?.(setExtra)
  return (
    <>
      <PresetPicker
        slug="name-keychain"
        schema={keychainSchema}
        values={values}
        extra={extra}
        onApply={(next, nextExtra) => {
          setValues(next)
          setExtra(nextExtra)
          onApply(next, nextExtra)
        }}
      />
      {/* A template UI's own state changing, with no parameter touched. */}
      <button type="button" onClick={() => setExtra((current) => ({ ...current, tab: 'base' }))}>
        Change the UI state
      </button>
    </>
  )
}

/** The app shell's agent tools (`fill`, `click`), which the page itself does not register. */
function AgentTools({ children }: { children: React.ReactNode }) {
  useGlobalAgentTools()
  return <>{children}</>
}

function presetId(name: string): string {
  const preset = [...(fixturePresets['name-keychain'] ?? [])].find((candidate) => candidate.name === name)
  if (!preset) throw new Error(`no preset ${name}`)
  return preset.id
}

/** Opens the menu of the picked preset's own actions and presses one (#3672). */
async function presetAction(user: ReturnType<typeof renderPage>['user'], preset: string, action: string) {
  await user.click(screen.getByRole('button', { name: `More for preset ${preset}` }))
  await user.click(await screen.findByRole('menuitem', { name: `${action} ${preset}` }))
  // Its dialog opens once the menu has closed.
  await waitFor(() => expect(document.querySelector('[data-modal]')).not.toBeNull())
}

/** The picked preset's menu, open: the names of what it offers. */
async function presetMenu(user: ReturnType<typeof renderPage>['user'], preset: string): Promise<string[]> {
  await user.click(screen.getByRole('button', { name: `More for preset ${preset}` }))
  const menu = await screen.findByRole('menu')
  const names = within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.getAttribute('aria-label') ?? '')
  await user.keyboard('{Escape}')
  return names
}

/** No dialog of any kind is open. */
function noDialog() {
  expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull()
}

/** What the select shows with no preset picked. */
const NONE_SHOWN = 'Choose a preset…'

describe('PresetPicker', () => {
  // Saves and deletes write the mock's state, which no global hook resets.
  beforeEach(() => resetMockState())

  it('lists the template\'s presets apart from the saved ones', async () => {
    const { user } = render()
    await user.click(await picker())
    const shipped = await screen.findByRole('group', { name: 'From the template' })
    const saved = screen.getByRole('group', { name: 'Saved' })
    expect(within(shipped).getAllByRole('option').map((o) => o.textContent)).toEqual(['Tiny'])
    expect(within(saved).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Mum',
      'Old engraving',
    ])
  })

  it('names the preset on Update, and says "Changed from" in a live region (#351)', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Old engraving')
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'm')

    expect(screen.getByRole('button', { name: 'Update preset Old engraving' })).toBeInTheDocument()
    expect(screen.getByTestId('preset-modified').closest('[role="status"]')).toHaveTextContent(
      'Changed from Old engraving',
    )
  })

  it('opens Save as preset with its name field focused, and gives focus back on closing (#351)', async () => {
    const { user } = render()
    await picker()
    const saveAs = screen.getByRole('button', { name: 'Save as preset…' })
    await user.click(saveAs)
    const dialog = screen.getByRole('dialog')
    const field = within(dialog).getAllByRole('textbox')[0]
    expect(field).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(saveAs).toHaveFocus()
  })

  it('applies a preset over the defaults and renders it', async () => {
    const renders = watchRenders()
    const { user } = render()
    const select = await picker()
    // Another preset first, whose values the next one drops: it starts from the defaults.
    await selectOption(user, select, 'Tiny')
    expect(screen.getByText('2 changed from defaults')).toBeInTheDocument()

    await selectOption(user, select, 'Mum')
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Mum')
    expect(screen.getByText('3 changed from defaults')).toBeInTheDocument()

    await waitFor(async () => {
      const last = await renders.at(-1)
      expect(last?.inputs.params).toMatchObject({ name: 'Mum', body_color: '#222222' })
    }, { timeout: 4000 })
  })

  it('asks before a pick replaces edits no preset holds (#359)', async () => {
    const { user } = render()
    const select = await picker()
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Emmalina')

    await selectOption(user, select, 'Mum')
    const dialog = screen.getByRole('alertdialog', { name: 'Apply preset Mum?' })
    expect(dialog).toHaveTextContent('The values on screen have changes no preset holds.')
    expect(dialog).toHaveTextContent('To keep them, cancel and save them as a preset first.')
    // Nothing is replaced while it asks, and the picker still shows no preset.
    expect(name).toHaveValue('Emmalina')
    expect(select).toHaveTextContent(NONE_SHOWN)

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    noDialog()
    expect(name).toHaveValue('Emmalina')

    // Escape closes it the same way, applying nothing.
    await selectOption(user, select, 'Mum')
    expect(screen.getByRole('alertdialog', { name: 'Apply preset Mum?' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    noDialog()
    expect(name).toHaveValue('Emmalina')
    expect(select).toHaveTextContent(NONE_SHOWN)

    await selectOption(user, select, 'Mum')
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'Apply preset Mum?' })).getByRole('button', {
        name: 'Replace my changes',
      }),
    )
    expect(name).toHaveValue('Mum')
    expect(select).toHaveTextContent('Mum')
  })

  it('asks before leaving a preset that was changed since it was picked (#359)', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Tiny')
    // Moving between unchanged presets loses nothing, so it does not ask.
    await selectOption(user, select, 'Mum')
    noDialog()

    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')
    await selectOption(user, select, 'Tiny')
    const dialog = screen.getByRole('alertdialog', { name: 'Apply preset Tiny?' })
    // The edits are changes to Mum, a saved preset, so Update is the way to keep them.
    expect(dialog).toHaveTextContent('You changed Mum since you picked it.')
    expect(dialog).toHaveTextContent('To keep them, cancel and update Mum or save them as a preset first.')
    // Behind the dialog, so out of the accessibility tree while it is open.
    expect(screen.getByRole('textbox', { name: 'Name on the tag', hidden: true })).toHaveValue('Mummy')
  })

  it('keeps asking about the first preset picked while the dialog is open (#1475)', async () => {
    const { user } = render()
    const select = await picker()
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'x')

    // Two picks before the first is answered (a key held down on the old native select;
    // the assistant's fill now): the dialog stays on the first.
    act(() => fillableOf(select)?.set(presetId('Tiny')))
    act(() => fillableOf(select)?.set(presetId('Mum')))
    const dialog = screen.getByRole('alertdialog', { name: 'Apply preset Tiny?' })
    await user.click(within(dialog).getByRole('button', { name: 'Replace my changes' }))
    expect(select).toHaveTextContent('Tiny')
  })

  it('clears the selection without asking when "Choose a preset…" is picked over edits (#1475)', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.type(name, 'my')

    await selectOption(user, select, 'No preset')
    noDialog()
    expect(select).toHaveTextContent(NONE_SHOWN)
    expect(name).toHaveValue('Mummy')
  })

  it("lets the assistant's fill apply a preset over edits once it confirms (#1445)", async () => {
    const { user } = renderPage(
      <AgentTools>
        <CustomizePage />
      </AgentTools>,
      { route: '/m/name-keychain', path: '/m/:slug' },
    )
    const select = await picker()
    await waitFor(() => expect(bridge.liveNames()).toContain('fill'))
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.type(name, 'x')
    const edited = (name as HTMLInputElement).value

    // The pick asks first, and fill says so rather than returning the old value bare.
    const filled = await bridge.call('fill', { label: 'Preset', value: 'Mum' })
    expect(filled).toEqual({
      ok: true,
      result: {
        filled: 'Preset',
        value: '',
        confirm: expect.stringContaining('"Apply preset Mum?" opened instead') as unknown,
      },
    })
    expect(name).toHaveValue(edited)
    expect(select).toHaveTextContent(NONE_SHOWN)

    // Replacing the values on screen stays in the page, so the assistant may confirm it.
    expect(await bridge.call('click', { role: 'button', name: 'Replace my changes' })).toMatchObject({ ok: true })
    expect(name).toHaveValue('Mum')
    expect(select).toHaveTextContent('Mum')
  })

  it('says which values it skipped because the template dropped them', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Old engraving')
    // The page's action bar has its own live region (#967), so this one is found by its text.
    const skipped = screen.getByText(/^Skipped /)
    expect(skipped).toHaveAttribute('role', 'status')
    expect(skipped).toHaveTextContent('engrave_depth')
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Ada')
  })

  it('shows each skipped value with what the preset stored (#358)', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Old engraving')
    expect(screen.getByText(/^Skipped /)).toHaveTextContent('engrave_depth = 2')
  })

  it('asks before an Update drops the values this template no longer has (#358)', async () => {
    const update = vi.spyOn(api, 'updatePreset')
    const { user } = render()
    await selectOption(user, await picker(), 'Old engraving')
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'm')
    await user.click(screen.getByRole('button', { name: /^Update preset / }))

    const dialog = screen.getByRole('alertdialog', { name: 'Update preset Old engraving' })
    expect(dialog).toHaveTextContent('engrave_depth = 2')
    expect(update).not.toHaveBeenCalled()

    // Cancel keeps the stored preset as it is.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    noDialog()
    expect(update).not.toHaveBeenCalled()
    expect(screen.getByText(/^Skipped /)).toHaveTextContent('engrave_depth')

    await user.click(screen.getByRole('button', { name: /^Update preset / }))
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'Update preset Old engraving' })).getByRole('button', {
        name: 'Update and drop them',
      }),
    )
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('name-keychain', 'b1b2c3d4e5f60718293a4b5c6d7e8f90', {
        inputs: { params: { name: 'Adam' } },
      }),
    )
  })

  it('saves what differs from the defaults as a new preset', async () => {
    const create = vi.spyOn(api, 'createPreset')
    const { user } = render()
    await picker()
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Nova')

    await savePresetNamed(user, 'Nova tag')

    await waitFor(() => noDialog())
    expect(create).toHaveBeenCalledWith('name-keychain', {
      name: 'Nova tag',
      inputs: { params: { name: 'Nova' } },
      description: '',
      tags: [],
    })
    const select = screen.getByRole('combobox', { name: 'Preset' })
    expect(select).toHaveTextContent('Nova tag')
    await user.click(select)
    expect(await screen.findByRole('group', { name: 'Saved' })).toHaveTextContent('Nova tag')
  })

  it('keeps the dialog open with the server\'s reason when the name is taken', async () => {
    const { user } = render()
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    const name = within(dialog).getByRole('textbox', { name: 'Preset name' })
    await user.type(name, 'mum')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A preset named "Mum" already exists.')
    // The server's reason is about the name, so the Name field is marked with it.
    expect(name).toHaveAttribute('aria-invalid', 'true')
    expect(name).toHaveAccessibleDescription(/already exists/)
  })

  it('updates a saved preset once its values are changed', async () => {
    const update = vi.spyOn(api, 'updatePreset')
    const { user } = render()
    await selectOption(user, await picker(), 'Mum')
    expect(screen.queryByRole('button', { name: /^Update preset / })).not.toBeInTheDocument()

    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')
    expect(screen.getByTestId('preset-modified')).toHaveTextContent('Changed from Mum')
    await user.click(screen.getByRole('button', { name: /^Update preset / }))

    await waitFor(() => expect(screen.queryByTestId('preset-modified')).not.toBeInTheDocument())
    expect(update).toHaveBeenCalledWith('name-keychain', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', {
      inputs: { params: { name: 'Mummy', body_color: '#222222', text_color: '#FFFFFF' } },
    })
  })

  it('puts "Changed from" on its own line, truncated, as a status (#352)', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Mum')
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')

    const note = screen.getByTestId('preset-modified')
    // Not squeezed into the buttons' row, where it wrapped word by word.
    const update = screen.getByRole('button', { name: /^Update preset / })
    expect(note.parentElement).not.toBe(update.parentElement)
    // Below the select's row (#1023), so it appearing moves neither the select nor the
    // buttons; one line, the whole name kept for the eye that hovers.
    expect(note.compareDocumentPosition(update) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(note).toHaveClass('truncate')
    expect(note).toHaveAttribute('role', 'status')
    expect(note).toHaveTextContent('Changed from Mum')
  })

  it('keeps Save as preset on the select\'s row, with no row of its own (#1023)', async () => {
    const { user } = render()
    const select = await picker()
    const saveAs = screen.getByRole('button', { name: 'Save as preset…' })
    const row = screen.getByTestId('preset-bar')
    expect(row.contains(select)).toBe(true)
    expect(row.contains(saveAs)).toBe(true)
    // Picked and changed, the preset's actions join the same bar (in a narrow panel they
    // wrap to its second line, together: e2e/presets.spec.ts).
    await selectOption(user, select, 'Mum')
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')
    expect(row.contains(screen.getByRole('button', { name: /^Update preset / }))).toBe(true)
    expect(row.contains(screen.getByRole('button', { name: 'More for preset Mum' }))).toBe(true)
  })

  it('offers neither Update nor Delete on a preset the template ships', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Tiny')
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'x')
    expect(screen.getByTestId('preset-modified')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Update preset / })).not.toBeInTheDocument()
    expect(await presetMenu(user, 'Tiny')).toEqual(['Copy link to preset Tiny', 'Duplicate preset Tiny'])
  })

  it('deletes a saved preset after confirming, leaving the values on screen', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    await presetAction(user, 'Mum', 'Delete preset')
    const dialog = screen.getByRole('alertdialog', { name: 'Delete preset Mum' })
    await user.click(within(dialog).getByRole('button', { name: 'Delete preset' }))

    await waitFor(() =>
      expect(select).toHaveTextContent(NONE_SHOWN),
    )
    expect(select).toHaveTextContent(NONE_SHOWN)
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Mum')
  })

  it('saves presets on a built-in template too', async () => {
    const { user } = render(BUILTIN_SLUG)
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Preset name' }), 'Mine')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Preset' })).toHaveTextContent('Mine'),
    )
  })

  it('duplicates a preset the template ships into one of the user\'s own', async () => {
    const duplicate = vi.spyOn(api, 'duplicatePreset')
    const { user } = render()
    await selectOption(user, await picker(), 'Tiny')

    await presetAction(user, 'Tiny', 'Duplicate preset')
    const dialog = screen.getByRole('dialog', { name: 'Duplicate Tiny' })
    const field = within(dialog).getByRole('textbox', { name: 'Preset name' })
    expect(field).toHaveValue('Tiny copy')
    await user.clear(field)
    await user.type(field, 'Tiny for Bo')
    await user.click(within(dialog).getByRole('button', { name: 'Duplicate' }))

    await waitFor(() => noDialog())
    expect(duplicate).toHaveBeenCalledWith('name-keychain', 'template-tiny', { name: 'Tiny for Bo' })
    const select = screen.getByRole('combobox', { name: 'Preset' })
    expect(select).toHaveTextContent('Tiny for Bo')
    await user.click(select)
    expect(await screen.findByRole('group', { name: 'Saved' })).toHaveTextContent('Tiny for Bo')
    await user.keyboard('{Escape}')
    // The copy is the user's, so it can be changed and deleted, unlike the original.
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'x')
    expect(screen.getByRole('button', { name: /^Update preset / })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More for preset Tiny for Bo' }))
    expect(await screen.findByRole('menuitem', { name: 'Delete preset Tiny for Bo' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
  })

  it('keeps edits made before duplicating on screen, as a change to the copy', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Mum')
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Dad')

    await presetAction(user, 'Mum', 'Duplicate preset')
    await user.click(
      within(screen.getByRole('dialog', { name: 'Duplicate Mum' })).getByRole('button', {
        name: 'Duplicate',
      }),
    )

    await waitFor(() => noDialog())
    expect(name).toHaveValue('Dad')
    expect(screen.getByTestId('preset-modified')).toHaveTextContent('Changed from Mum copy')
  })

  it('shows the picked preset\'s tags and description under the picker', async () => {
    const { user } = render()
    const select = await picker()
    expect(screen.queryByTestId('preset-details')).not.toBeInTheDocument()
    await selectOption(user, select, 'Tiny')
    const details = screen.getByTestId('preset-details')
    const tags = within(details).getByRole('list', { name: 'Preset tags' })
    expect(within(tags).getAllByRole('listitem').map((t) => t.textContent)).toEqual([
      'small',
      'zip pull',
    ])
    // Markdown, rendered as elements: the bold is a <strong>, not asterisks.
    expect(within(details).getByText('zip pull', { selector: 'strong' })).toBeInTheDocument()
    // A preset with neither shows nothing.
    await selectOption(user, select, 'Old engraving')
    expect(screen.queryByTestId('preset-details')).not.toBeInTheDocument()
  })

  it("loads a shipped preset's relative images from the template, never a saved one's (#1074)", async () => {
    const [tiny, mum] = fixturePresets['name-keychain']!
    setMockPresets('name-keychain', [
      { ...tiny!, description: '![Front view](images/front.png)' },
      { ...mum!, description: '![Mine](images/front.png)' },
    ])
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Tiny')
    expect(
      within(screen.getByTestId('preset-details')).getByRole('img', { name: 'Front view' }),
    ).toHaveAttribute('src', '/api/v1/models/name-keychain/images/images/front.png')
    await selectOption(user, select, 'Mum')
    // A saved preset's text is no file of the template's: its image stays its alt text.
    const details = screen.getByTestId('preset-details')
    expect(within(details).queryByRole('img')).not.toBeInTheDocument()
    expect(details).toHaveTextContent('Mine')
  })

  it('saves a description and tags with a new preset', async () => {
    const create = vi.spyOn(api, 'createPreset')
    const { user } = render()
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Preset name' }), 'Bag tag')
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Description (optional, Markdown)' }),
      '  For **bags**. ',
    )
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Tags (optional, comma-separated)' }),
      'bags, Bags,  big  tag ,',
    )
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => noDialog())
    expect(create).toHaveBeenCalledWith('name-keychain', {
      name: 'Bag tag',
      inputs: { params: { name: 'Reaganx' } },
      description: 'For **bags**.',
      tags: ['bags', 'big tag'],
    })
    const details = screen.getByTestId('preset-details')
    expect(within(details).getAllByRole('listitem').map((t) => t.textContent)).toEqual([
      'bags',
      'big tag',
    ])
  })

  it('edits a saved preset\'s name and details, leaving its values alone', async () => {
    const update = vi.spyOn(api, 'updatePreset')
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    // An edit made first stays a change to the preset, for Update to save.
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')

    await presetAction(user, 'Mum', 'Edit details of preset')
    const dialog = screen.getByRole('dialog', { name: 'Edit details of Mum' })
    const tags = within(dialog).getByRole('textbox', { name: 'Tags (optional, comma-separated)' })
    expect(tags).toHaveValue('gift')
    const name = within(dialog).getByRole('textbox', { name: 'Preset name' })
    await user.clear(name)
    await user.type(name, 'Mum (black)')
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Description (optional, Markdown)' }),
      'Black with white text.',
    )
    await user.clear(tags)
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => noDialog())
    expect(update).toHaveBeenCalledWith('name-keychain', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', {
      name: 'Mum (black)',
      description: 'Black with white text.',
      tags: [],
    })
    expect(select).toHaveTextContent('Mum (black)')
    expect(screen.getByTestId('preset-details')).toHaveTextContent('Black with white text.')
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Mummy')
    expect(screen.getByTestId('preset-modified')).toHaveTextContent('Changed from Mum (black)')
  })

  it('says why tags are refused before sending them', async () => {
    const create = vi.spyOn(api, 'createPreset')
    const { user } = render()
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Preset name' }), 'Many')
    await user.type(
      within(dialog).getByRole('textbox', { name: 'Tags (optional, comma-separated)' }),
      Array.from({ length: 21 }, (_, n) => `t${n}`).join(','),
    )
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('At most 20 tags.')
    // The error is tied to the field it is about.
    const tags = within(dialog).getByRole('textbox', { name: 'Tags (optional, comma-separated)' })
    expect(tags).toHaveAttribute('aria-invalid', 'true')
    expect(tags).toHaveAccessibleDescription('At most 20 tags.')
    expect(tags).toHaveFocus()
    expect(create).not.toHaveBeenCalled()
  })

  it('says why a description is refused before sending it, counting as the server does', async () => {
    const create = vi.spyOn(api, 'createPreset')
    const { user } = render()
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Preset name' }), 'Long')
    const description = within(dialog).getByRole('textbox', {
      name: 'Description (optional, Markdown)',
    })
    // No `maxLength` on the field: it would count UTF-16 units, cutting an emoji short
    // of the server's bound, which is in code points, as the Tags field counts.
    expect(description).not.toHaveAttribute('maxlength')
    await user.click(description)
    await user.paste('\u{1F600}'.repeat(MAX_PRESET_DESCRIPTION))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(create).toHaveBeenCalledOnce())
    expect(create.mock.calls[0]?.[1]?.description).toBe(
      '\u{1F600}'.repeat(MAX_PRESET_DESCRIPTION),
    )
    await waitFor(() => noDialog())

    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const again = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(again).getByRole('textbox', { name: 'Preset name' }), 'Longer')
    const tooLong = within(again).getByRole('textbox', { name: 'Description (optional, Markdown)' })
    await user.click(tooLong)
    await user.paste('d'.repeat(MAX_PRESET_DESCRIPTION + 1))
    await user.click(within(again).getByRole('button', { name: 'Save' }))
    const alert = await within(again).findByRole('alert')
    expect(alert).toHaveTextContent(
      `The description is longer than ${MAX_PRESET_DESCRIPTION} characters.`,
    )
    expect(tooLong).toHaveAttribute('aria-invalid', 'true')
    expect(tooLong).toHaveAccessibleDescription(/longer than/)
    expect(tooLong).toHaveFocus()
    expect(create).toHaveBeenCalledOnce()
  })

  it('leaves the tags out of an Edit details save that did not touch them', async () => {
    const update = vi.spyOn(api, 'updatePreset')
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    await presetAction(user, 'Mum', 'Edit details of preset')
    const dialog = screen.getByRole('dialog', { name: 'Edit details of Mum' })
    const name = within(dialog).getByRole('textbox', { name: 'Preset name' })
    await user.clear(name)
    await user.type(name, 'Mother')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => noDialog())
    expect(update).toHaveBeenCalledWith('name-keychain', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', {
      name: 'Mother',
      description: '',
    })
  })

  it('offers Edit details only on a saved preset', async () => {
    const { user } = render()
    await selectOption(user, await picker(), 'Tiny')
    expect(await presetMenu(user, 'Tiny')).not.toContain('Edit details of preset Tiny')
    await selectOption(user, screen.getByRole('combobox', { name: 'Preset' }), 'Mum')
    expect(await presetMenu(user, 'Mum')).toContain('Edit details of preset Mum')
  })

  it('offers no Duplicate until a preset is picked', async () => {
    render()
    await picker()
    expect(screen.queryByRole('button', { name: /^More for preset/ })).not.toBeInTheDocument()
  })

  it('saves the UI state with the preset and hands it back on apply', async () => {
    let saved: unknown
    server.use(
      http.post('/api/v1/models/:slug/presets', async ({ request }) => {
        saved = await request.json()
        return HttpResponse.json(
          {
            id: 'e'.repeat(32),
            name: 'Lid',
            origin: 'mine',
            params: {},
            inputs: { params: {}, tab: 'lid', v: 0 },
            description: '',
            tags: [],
          },
          { status: 201 },
        )
      }),
    )
    const onApply = vi.fn()
    const { user } = renderPage(<Harness onApply={onApply} />)
    // The list's first read, answered after the save, would replace the list the save added to.
    const select = await picker()
    await savePresetNamed(user, 'Lid')
    await waitFor(() => expect(saved).toEqual({ name: 'Lid', inputs: { params: {}, tab: 'lid' }, description: '', tags: [] }))
    // Away by way of another preset and back: the harness's values follow each pick.
    await selectOption(user, select, 'Tiny')
    await selectOption(user, select, 'Lid')
    noDialog()
    expect(onApply).toHaveBeenLastCalledWith(expect.anything(), { tab: 'lid', v: 0 })
  })

  it('counts a change to the UI state alone as unsaved (#1484)', async () => {
    const { user } = renderPage(<Harness onApply={vi.fn()} />)
    const select = await picker()
    // Nothing picked yet: the UI's own starting state is no edit, so this does not ask.
    await user.click(screen.getByRole('button', { name: 'Change the UI state' }))
    await selectOption(user, select, 'Tiny')
    noDialog()

    await user.click(screen.getByRole('button', { name: 'Change the UI state' }))
    expect(screen.getByTestId('preset-modified')).toHaveTextContent('Changed from Tiny')
    await selectOption(user, select, 'Mum')
    expect(screen.getByRole('alertdialog', { name: 'Apply preset Mum?' })).toBeInTheDocument()
  })

  it('on a pinned revision, applies presets but saves none (#355)', async () => {
    const writes: string[] = []
    server.events.on('request:start', ({ request }) => {
      if (request.method !== 'GET') writes.push(`${request.method} ${new URL(request.url).pathname}`)
    })
    const { user } = render(`name-keychain?version=${versionIds.added}`)
    const select = await picker()
    expect(screen.getByText('Presets are saved against the current version.')).toBeInTheDocument()

    await selectOption(user, select, 'Mum')
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    expect(name).toHaveValue('Mum')
    await user.type(name, 'my')
    expect(screen.getByTestId('preset-modified')).toBeInTheDocument()
    // The server checks a preset against the current revision, which refuses this
    // one's own parameters: neither is offered.
    expect(screen.queryByRole('button', { name: /^Update preset / })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save as preset…' })).toBeDisabled()
    expect(writes.filter((write) => write.includes('/presets'))).toEqual([])
  })

  it('follows a preset deleted in another tab (#357)', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    // Another tab deletes it: the server says the template's presets changed.
    setMockPresets(
      'name-keychain',
      (fixturePresets['name-keychain'] ?? []).filter((preset) => preset.name !== 'Mum'),
    )
    emitRealtime('presets.changed', ['model:name-keychain'], { slug: 'name-keychain' })

    await waitFor(() => expect(select).toHaveTextContent(NONE_SHOWN))
    expect(await optionNames(user, select)).not.toContain('Mum')
    expect(select).toHaveTextContent(NONE_SHOWN)
    expect(screen.getByRole('alert')).toHaveTextContent('That preset was deleted elsewhere.')
    // The values it put on screen stay.
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Mum')
  })

  it('lists a preset saved elsewhere, the assistant\'s included (#357)', async () => {
    const { user } = render()
    const select = await picker()
    setMockPresets('name-keychain', [
      ...(fixturePresets['name-keychain'] ?? []),
      { id: 'c'.repeat(32), name: 'From the assistant', origin: 'mine', params: {}, description: '', tags: [] },
    ])
    emitRealtime('presets.changed', ['model:name-keychain'], { slug: 'name-keychain' })
    await waitFor(async () => expect(await optionNames(user, select)).toContain('From the assistant'))
  })

  it.each(['Update', 'Delete'])(
    'drops a preset that %s finds deleted elsewhere, without its id (#357)',
    async (action) => {
      const { user } = render()
      const select = await picker()
      await selectOption(user, select, 'Mum')
      // Gone on the server, and this tab was not told.
      setMockPresets(
        'name-keychain',
        (fixturePresets['name-keychain'] ?? []).filter((preset) => preset.name !== 'Mum'),
      )
      if (action === 'Update') {
        await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')
        await user.click(screen.getByRole('button', { name: 'Update preset Mum' }))
      } else {
        await presetAction(user, 'Mum', 'Delete preset')
        await user.click(
          within(screen.getByRole('alertdialog', { name: 'Delete preset Mum' })).getByRole('button', {
            name: 'Delete preset',
          }),
        )
      }

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('That preset was deleted elsewhere.')
      expect(alert).not.toHaveTextContent('a1b2c3d4')
      expect(select).toHaveTextContent(NONE_SHOWN)
      expect(select).toHaveTextContent(NONE_SHOWN)
    },
  )

  it('Reset to defaults clears the selected preset, so Update cannot empty it (#350)', async () => {
    const patches: unknown[] = []
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'PATCH') patches.push(request.url)
    })
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    const reset = screen.getByRole('button', { name: 'Reset to defaults' })
    await waitFor(() => expect(reset).toBeEnabled())
    await user.click(reset)

    expect(select).toHaveTextContent(NONE_SHOWN)
    expect(screen.queryByTestId('preset-modified')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Delete preset/ })).not.toBeInTheDocument()
    // Nor does Save as offer the values as a variant of the preset they no longer are.
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    expect(within(dialog).getByRole('textbox', { name: 'Preset name' })).toHaveValue('')
    expect(patches).toEqual([])
  })

  it('prefills a variant\'s name within the limit, selected, and drops a stale error (#350)', async () => {
    const long = 'A'.repeat(78)
    const preset = {
      id: 'e'.repeat(32),
      name: long,
      origin: 'mine',
      params: { name: 'Kai' },
      description: '',
      tags: [],
    }
    server.use(
      http.get('/api/v1/models/:slug/presets', () => HttpResponse.json([preset])),
      http.post('/api/v1/models/:slug/presets', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Conflict', status: 409, detail: 'Name taken' },
          { status: 409 },
        ),
      ),
    )
    const { user } = render()
    const select = await screen.findByRole('combobox', { name: 'Preset' })
    await waitFor(() => expect(select).toHaveTextContent(NONE_SHOWN))
    await selectOption(user, select, long)
    await user.clear(screen.getByRole('textbox', { name: 'Name on the tag' }))
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'Bo')

    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    const input = within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Preset name' })
    expect([...input.value].length).toBeLessThanOrEqual(80)
    expect(input.value).toMatch(/ \(variant\)$/)
    // Selected, so typing replaces the prefill rather than appending to it.
    await waitFor(() => expect(input).toHaveFocus())
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])

    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Name taken')
    // At the limit already, so the edit is a deletion.
    await user.type(input, '{Backspace}')
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('Reset to defaults clears the UI state a preset brought', async () => {
    const lid = {
      id: 'f'.repeat(32),
      name: 'Lid',
      origin: 'mine',
      params: { name: 'Kai' },
      inputs: { params: { name: 'Kai' }, tab: 'lid', v: 0 },
      description: '',
      tags: [],
    }
    const saved: { inputs: Record<string, unknown> }[] = []
    server.use(
      http.get('/api/v1/models/:slug/presets', () => HttpResponse.json([lid])),
      http.post('/api/v1/models/:slug/presets', async ({ request }) => {
        const body = (await request.json()) as { name: string; inputs: Record<string, unknown> }
        saved.push(body)
        return HttpResponse.json(
          { ...lid, id: String(saved.length).repeat(32), name: body.name, inputs: body.inputs },
          { status: 201 },
        )
      }),
    )
    const { user } = render()
    const select = await screen.findByRole('combobox', { name: 'Preset' })
    await waitFor(() => expect(select).toHaveTextContent(NONE_SHOWN))
    await selectOption(user, select, 'Lid')
    await savePresetNamed(user, 'With lid')
    await waitFor(() => expect(saved[0]?.inputs).toMatchObject({ tab: 'lid' }))
    const reset = screen.getByRole('button', { name: 'Reset to defaults' })
    await waitFor(() => expect(reset).toBeEnabled())
    await user.click(reset)
    await changeAValue(user)
    await savePresetNamed(user, 'After reset')
    await waitFor(() => expect(saved).toHaveLength(2))
    expect(saved[1]?.inputs).not.toHaveProperty('tab')
  })
})

describe('PresetPicker: the smaller gaps (#360)', () => {
  beforeEach(() => resetMockState())

  it('holds Save as preset until the presets are read, and says so (#11138)', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('/api/v1/models/:slug/presets', async () => {
        await held
        return HttpResponse.json(fixturePresets['name-keychain'] ?? [])
      }),
    )
    renderPage(<Harness onApply={vi.fn()} />)
    const save = screen.getByRole('button', { name: 'Save as preset…' })
    expect(save).toBeDisabled()
    expect(screen.getByText('Loading the presets…')).toBeInTheDocument()
    release()
    await waitFor(() => expect(save).toBeEnabled())
    expect(screen.queryByText('Loading the presets…')).toBeNull()
  })

  it('will not save a preset that holds nothing, and says why', async () => {
    const create = vi.spyOn(api, 'createPreset')
    const { user } = render()
    await picker()
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(dialog).getByRole('textbox', { name: 'Preset name' }), 'Plain')
    expect(within(dialog).getByTestId('preset-nothing-differs')).toHaveTextContent(
      'Nothing differs from the defaults',
    )
    const save = within(dialog).getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    await user.keyboard('{Enter}')
    expect(create).not.toHaveBeenCalled()

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const again = screen.getByRole('dialog', { name: 'Save as preset' })
    await user.type(within(again).getByRole('textbox', { name: 'Preset name' }), 'Plain')
    expect(within(again).queryByTestId('preset-nothing-differs')).not.toBeInTheDocument()
    expect(within(again).getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('says a preset was saved, until the next change', async () => {
    const { user } = render()
    await picker()
    await changeAValue(user)
    await savePresetNamed(user, 'Nova tag')

    const notice = await screen.findByTestId('preset-notice')
    expect(notice).toHaveAttribute('role', 'status')
    expect(notice).toHaveTextContent('Saved as Nova tag.')
    await changeAValue(user)
    expect(screen.queryByTestId('preset-notice')).not.toBeInTheDocument()
    expect(screen.getByTestId('preset-modified')).toHaveTextContent('Changed from Nova tag')
  })

  it('shows Update busy while it runs, then says it updated the preset', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // Held until released, then answered by the mock's own handler (no response here).
    server.use(
      http.patch('/api/v1/models/:slug/presets/:id', async () => {
        await gate
      }),
    )
    const { user } = render()
    await selectOption(user, await picker(), 'Mum')
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), 'my')
    const update = screen.getByRole('button', { name: 'Update preset Mum' })
    await user.click(update)

    expect(update).toHaveAttribute('aria-busy', 'true')
    expect(update).toBeDisabled()
    expect(update.querySelector('svg.animate-spin')).not.toBeNull()
    // The spinner is decorative: the name stays what the e2e tests and agent tools use.
    expect(update).toHaveAccessibleName('Update preset Mum')

    release()
    expect(await screen.findByTestId('preset-notice')).toHaveTextContent('Updated Mum.')
    expect(screen.queryByTestId('preset-modified')).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Name on the tag' }), '!')
    expect(screen.queryByTestId('preset-notice')).not.toBeInTheDocument()
  })

  it('reverts the edits to the selected preset from beside "Changed from"', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.type(name, 'my')
    const note = screen.getByTestId('preset-modified')
    const revert = screen.getByRole('button', { name: 'Revert to preset Mum' })
    expect(note.parentElement).toBe(revert.parentElement)

    await user.click(revert)
    expect(name).toHaveValue('Mum')
    expect(select).toHaveTextContent('Mum')
    expect(screen.queryByTestId('preset-modified')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Revert to preset / })).not.toBeInTheDocument()
  })

  it('says the values stay as they are when "No preset" is chosen', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Mum')
    await selectOption(user, select, 'No preset')

    expect(select).toHaveTextContent(NONE_SHOWN)
    expect(screen.getByTestId('preset-notice')).toHaveTextContent(
      'No preset selected. The values on screen stay as they are.',
    )
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Mum')
  })

  it('names the selected preset in a tooltip on the select', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Old engraving')
    fireEvent.focus(select)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Old engraving')
  })

  it('leaves no tooltip open on the select after a pick, while focus still opens it', async () => {
    const { user } = render()
    const select = await picker()
    await selectOption(user, select, 'Old engraving')
    // Radix Select puts the focus back on its trigger as it closes: no tooltip for that.
    expect(select).toHaveFocus()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    fireEvent.blur(select)
    fireEvent.focus(select)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Old engraving')
  })

  it('says how a name is stored, with the whitespace the server collapses (#6456)', async () => {
    const { user } = render()
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    const field = within(dialog).getByRole('textbox', { name: 'Preset name' })
    // Python's str.split() splits on U+001C-U+001F and U+0085, which JS's \s does not.
    fireEvent.change(field, { target: { value: 'Mum\u001cand\u001f\u0085Dad' } })
    expect(within(dialog).getByTestId('preset-name-normalised')).toHaveTextContent(
      'Saved as “Mum and Dad”: each run of spaces, tabs or line breaks becomes one space.',
    )
    // ...and keeps U+FEFF, which JS's \s would split on.
    fireEvent.change(field, { target: { value: 'Mum\ufeffDad' } })
    expect(within(dialog).queryByTestId('preset-name-normalised')).not.toBeInTheDocument()
    fireEvent.change(field, { target: { value: 'Mum\ufeff \tDad' } })
    // Read raw: toHaveTextContent folds the text by JS's \s, U+FEFF included.
    expect(within(dialog).getByTestId('preset-name-normalised').textContent).toContain('Saved as “Mum\ufeff Dad”')
  })

  it('reverts a preset with UI state, taking what the template UI seeds after as the preset\'s', async () => {
    setMockPresets('name-keychain', [
      ...(fixturePresets['name-keychain'] ?? []),
      {
        id: 'f'.repeat(32),
        name: 'Lid',
        origin: 'mine',
        params: {},
        inputs: { params: {}, tab: 'lid', v: 0 },
        description: '',
        tags: [],
      },
    ])
    let setExtra!: (update: (current: InputsExtra) => InputsExtra) => void
    const onApply = vi.fn()
    const { user } = renderPage(<Harness onApply={onApply} seed={(set) => (setExtra = set)} />)
    await selectOption(user, await picker(), 'Lid')
    await user.click(screen.getByRole('button', { name: 'Change the UI state' }))
    expect(screen.getByTestId('preset-modified')).toHaveTextContent('Changed from Lid')

    await user.click(screen.getByRole('button', { name: 'Revert to preset Lid' }))
    expect(onApply).toHaveBeenLastCalledWith(expect.anything(), { tab: 'lid', v: 0 })
    expect(screen.queryByTestId('preset-modified')).not.toBeInTheDocument()
    // The template UI answers the reverted inputs by seeding its own state, with no user event.
    act(() => setExtra((current) => ({ ...current, seeded: true })))
    expect(screen.queryByTestId('preset-modified')).not.toBeInTheDocument()
  })

  it('shows the name as it will be stored, and says defaults are not stored', async () => {
    const { user } = render()
    await picker()
    await changeAValue(user)
    await user.click(screen.getByRole('button', { name: 'Save as preset…' }))
    const dialog = screen.getByRole('dialog', { name: 'Save as preset' })
    expect(dialog).toHaveAccessibleDescription(/so the preset follows later changes to the defaults/)
    const field = within(dialog).getByRole('textbox', { name: 'Preset name' })
    await user.type(field, '  Mum   and  Dad ')
    expect(within(dialog).getByTestId('preset-name-normalised')).toHaveTextContent('Saved as “Mum and Dad”')

    await user.clear(field)
    await user.type(field, 'Mum and Dad')
    expect(within(dialog).queryByTestId('preset-name-normalised')).not.toBeInTheDocument()
  })
})

describe('a preset a link offers (#1022)', () => {
  const TINY = { id: 'template-tiny', name: 'Tiny', origin: 'template' as const, params: {}, description: '', tags: [] }

  it('lets the link go when the picker goes while it asks', async () => {
    const onDeclined = vi.fn()
    const edited = { ...defaultValues(keychainSchema), name: 'Edited' }
    const view = renderPage(
      <PresetPicker
        slug="name-keychain"
        schema={keychainSchema}
        values={edited}
        extra={{}}
        onApply={() => {}}
        offered={{ preset: TINY, ask: true, onDeclined }}
      />,
    )
    await screen.findByRole('alertdialog', { name: 'Apply preset Tiny?' })
    expect(onDeclined).not.toHaveBeenCalled()
    view.unmount()
    expect(onDeclined).toHaveBeenCalledTimes(1)
  })
})

// #6232 — the copied link is on the host the user is on, never the public URL's.
describe('PresetPicker copy link', () => {
  const INTERNAL = 'https://scadbuddy.internal.nullreference.io'
  const SSO = 'https://scadbuddy.sso.nullreference.io'

  beforeEach(() => {
    resetMockState()
    // The server builds each preset's `url` on the public URL.
    setMockSettings({ ...mockSettings(), public_url: INTERNAL })
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each([INTERNAL, SSO])('copies the link on %s when the page is there', async (host) => {
    vi.stubGlobal('location', new URL(`${host}/m/name-keychain`))
    const { user } = render()
    await selectOption(user, await picker(), 'Mum')
    await user.click(screen.getByRole('button', { name: 'More for preset Mum' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Copy link to preset Mum' }))
    await screen.findByTestId('preset-link-copy')
    expect(await navigator.clipboard.readText()).toBe(`${host}/m/name-keychain?preset=${presetId('Mum')}`)
  })
})
