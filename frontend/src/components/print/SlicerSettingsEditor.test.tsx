import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { loadSettingsCatalogue, wikiUrl } from '../../api/settingsCatalogue'
import { sameOverrides, sentOverrides, settingText, withText } from '../../lib/processOverrides'
import { setSettingsCatalogueServed } from '../../mocks/features/settingsCatalogue'
import type { FileChanges } from '../../lib/fileSettings'
import { FilamentSettingsEditor, SHOWN_ROWS, SlicerSettingsEditor, WHOLE_PRINT_NOTE } from './SlicerSettingsEditor'

// #2998 — the generic "Slicer settings" list: every key of the process, searchable, with
// any other key added by name; only a change is kept, and nothing is refused.

const BASELINE = { skirt_loops: '0', enable_prime_tower: '1', outer_wall_speed: ['200', '200'], brim_type: 'auto_brim' }

function Harness({
  onValue,
  baseline = BASELINE,
  only = null,
  initial = {},
  perPart = false,
  loading = false,
  file = null,
}: {
  onValue: (v: Record<string, unknown>) => void
  baseline?: Record<string, unknown> | null
  loading?: boolean
  only?: { keys: readonly string[]; note: string } | null
  initial?: Record<string, unknown>
  perPart?: boolean
  file?: FileChanges | null
}) {
  const [value, setValue] = useState<Record<string, unknown>>(initial)
  return (
    <SlicerSettingsEditor
      id="slicer-settings"
      title="Slicer settings"
      value={value}
      baseline={baseline}
      loading={loading}
      only={only}
      perPart={perPart}
      file={file}
      onChange={(next) => {
        setValue(next)
        onValue(next)
      }}
    />
  )
}

function open() {
  fireEvent.click(screen.getByTestId('slicer-settings-toggle'))
  return screen.getByTestId('slicer-settings')
}

describe('SlicerSettingsEditor (#2998)', () => {
  it('lists every key with its process value and narrows them by search', () => {
    render(<Harness onValue={vi.fn()} />)
    const list = open()
    expect(within(list).getAllByRole('listitem')).toHaveLength(4)
    // A per-extruder value the same on both sides reads as one value.
    expect(within(list).getByTestId('slicer-settings-outer_wall_speed-value')).toHaveAttribute('placeholder', '200')
    fireEvent.change(within(list).getByTestId('slicer-settings-search'), { target: { value: 'SKIRT' } })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByText('skirt_loops')).toBeInTheDocument()
  })

  it('keeps only a change, counts it, and shows it under Changed only', () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} />)
    const list = open()
    fireEvent.change(within(list).getByTestId('slicer-settings-skirt_loops-value'), { target: { value: '2' } })
    expect(onValue).toHaveBeenLastCalledWith({ skirt_loops: '2' })
    // The process's own value is no change.
    fireEvent.change(within(list).getByTestId('slicer-settings-enable_prime_tower-value'), { target: { value: '1' } })
    expect(onValue).toHaveBeenLastCalledWith({ skirt_loops: '2' })
    expect(screen.getByTestId('slicer-settings-toggle')).toHaveTextContent('(1 changed)')
    fireEvent.click(within(list).getByTestId('slicer-settings-changed-only'))
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    fireEvent.click(within(list).getByTestId('slicer-settings-skirt_loops-reset'))
    expect(onValue).toHaveBeenLastCalledWith({})
  })

  it('adds any key by name, with a note when the process has no value for it', () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} />)
    const list = open()
    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'my_own_key' } })
    fireEvent.change(within(list).getByTestId('slicer-settings-new-value'), { target: { value: 'anything' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(onValue).toHaveBeenLastCalledWith({ my_own_key: 'anything' })
    expect(within(list).getByTestId('slicer-settings-my_own_key-unknown')).toBeInTheDocument()
  })

  it('with `only`, lists and adds only those keys, and flags one set outside them (#10024)', () => {
    const onValue = vi.fn()
    const only = { keys: ['outer_wall_speed'], note: 'Not per part.' }
    render(<Harness onValue={onValue} only={only} initial={{ skirt_loops: '3' }} />)
    const list = open()
    // The process's other keys are not listed; the one set outside `only` is, with the note.
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(within(list).queryByTestId('slicer-settings-brim_type-value')).toBeNull()
    expect(within(list).getByTestId('slicer-settings-skirt_loops-outside')).toHaveTextContent('Not per part.')
    fireEvent.click(within(list).getByTestId('slicer-settings-skirt_loops-reset'))
    expect(onValue).toHaveBeenLastCalledWith({})

    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'layer_height' } })
    fireEvent.change(within(list).getByTestId('slicer-settings-new-value'), { target: { value: '0.1' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(within(list).getByTestId('slicer-settings-refused')).toHaveTextContent('layer_height: Not per part.')
    expect(onValue).toHaveBeenCalledTimes(1)
    // Editing the key clears the refusal.
    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'outer_wall_speed' } })
    expect(within(list).queryByTestId('slicer-settings-refused')).toBeNull()
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(onValue).toHaveBeenLastCalledWith({ outer_wall_speed: '0.1' })
  })

  it('with `only` and no baseline read yet, still refuses a key outside them and adds one inside (#10087)', () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} baseline={null} only={{ keys: ['outer_wall_speed'], note: 'Not per part.' }} />)
    const list = open()
    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'layer_height' } })
    fireEvent.change(within(list).getByTestId('slicer-settings-new-value'), { target: { value: '0.1' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(within(list).getByTestId('slicer-settings-refused')).toHaveTextContent('layer_height: Not per part.')
    expect(onValue).not.toHaveBeenCalled()
    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'outer_wall_speed' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(onValue).toHaveBeenLastCalledWith({ outer_wall_speed: '0.1' })
  })

  it('draws at most SHOWN_ROWS rows, and says so', () => {
    const many = Object.fromEntries(Array.from({ length: SHOWN_ROWS + 5 }, (_, n) => [`key_${n}`, '1']))
    render(<Harness onValue={vi.fn()} baseline={many} />)
    const list = open()
    expect(within(list).getAllByRole('listitem')).toHaveLength(SHOWN_ROWS)
    expect(within(list).getByText(`Showing ${SHOWN_ROWS} of ${SHOWN_ROWS + 5}. Search to narrow them.`)).toBeInTheDocument()
  })
})

describe('SlicerSettingsEditor with a library file\'s own settings (#11654)', () => {
  const FILE: FileChanges = {
    settings: { skirt_loops: '2', outer_wall_speed: '60' },
    leftOut: [
      { key: 'inner_wall_speed', value: '150', note: 'Not used: the file set it for a Bambu Lab A1 mini.', usable: true },
      { key: 'post_process', value: '/bin/sh', note: 'Never used: it runs a script on the computer that slices.', usable: false },
    ],
  }

  it('counts what the file changed and opens on it, until a search or "Changed only" says otherwise', () => {
    render(<Harness onValue={vi.fn()} file={FILE} />)
    expect(screen.getByTestId('slicer-settings-toggle')).toHaveTextContent('Slicer settings (2 changed in the file)')
    const list = open()
    expect(within(list).getByTestId('slicer-settings-changed-only')).toBeChecked()
    expect(within(list).getAllByRole('listitem')).toHaveLength(4)
    const row = within(list).getByText('skirt_loops').closest('[role=listitem]') as HTMLElement
    expect(row).toHaveTextContent('skirt_loops · changed in the file')
    expect(within(row).getByTestId('slicer-settings-skirt_loops-value')).toHaveAttribute('placeholder', '2')
    expect(within(row).getByTestId('slicer-settings-skirt_loops-from')).toHaveTextContent('File: 2 · Process: 0')

    fireEvent.change(within(list).getByTestId('slicer-settings-search'), { target: { value: 'brim' } })
    expect(within(list).getByText('brim_type')).toBeInTheDocument()
    fireEvent.change(within(list).getByTestId('slicer-settings-search'), { target: { value: '' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-changed-only'))
    expect(within(list).getAllByRole('listitem')).toHaveLength(6)
  })

  it('takes the process\'s value back, and the file\'s own by a reset', () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} file={FILE} />)
    const list = open()
    fireEvent.click(within(list).getByTestId('slicer-settings-skirt_loops-use-process'))
    expect(onValue).toHaveBeenLastCalledWith({ skirt_loops: '0' })
    expect(screen.getByTestId('slicer-settings-toggle')).toHaveTextContent('(1 changed, 1 changed in the file)')
    fireEvent.click(within(list).getByTestId('slicer-settings-skirt_loops-reset'))
    expect(onValue).toHaveBeenLastCalledWith({})
    // The file's value typed again is no change.
    fireEvent.change(within(list).getByTestId('slicer-settings-skirt_loops-value'), { target: { value: '2' } })
    expect(onValue).toHaveBeenLastCalledWith({})
  })

  it('says why a setting is left out, and sets it when asked, but never a script', () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} file={FILE} />)
    const list = open()
    expect(within(list).getByTestId('slicer-settings-inner_wall_speed-left-out')).toHaveTextContent(
      'File: 150. Not used: the file set it for a Bambu Lab A1 mini.',
    )
    expect(within(list).queryByTestId('slicer-settings-post_process-use-file')).not.toBeInTheDocument()
    fireEvent.click(within(list).getByTestId('slicer-settings-inner_wall_speed-use-file'))
    expect(onValue).toHaveBeenLastCalledWith({ inner_wall_speed: '150' })
    expect(within(list).queryByTestId('slicer-settings-inner_wall_speed-left-out')).not.toBeInTheDocument()
  })

  it('with `only`, lists just the file\'s keys inside it', () => {
    render(<Harness onValue={vi.fn()} file={{ ...FILE, leftOut: [] }} only={{ keys: ['skirt_loops'], note: 'no' }} />)
    expect(screen.getByTestId('slicer-settings-toggle')).toHaveTextContent('(1 changed in the file)')
    expect(within(open()).getAllByRole('listitem')).toHaveLength(1)
  })

  it('lists a filament slot\'s own, whose preset is not read', () => {
    render(
      <FilamentSettingsEditor
        slots={[{ slot_id: 1, material: 'PLA', colour: '#FF0000' } as never]}
        value={{}}
        file={{ '1': { settings: { nozzle_temperature: '225' }, leftOut: [] } }}
        onChange={vi.fn()}
      />,
    )
    expect(screen.getByTestId('filament-settings-toggle')).toHaveTextContent('(1 changed in the file)')
    fireEvent.click(screen.getByTestId('filament-settings-toggle'))
    fireEvent.click(screen.getByTestId('filament-settings-1-toggle'))
    expect(screen.getByTestId('filament-settings-1-nozzle_temperature-from')).toHaveTextContent('File: 225')
    expect(screen.queryByTestId('filament-settings-1-nozzle_temperature-unknown')).not.toBeInTheDocument()
  })
})

describe('SlicerSettingsEditor with the settings catalogue (#6281)', () => {
  const PROCESS = { ...BASELINE, layer_height: '0.2', wipe_tower_no_sparse_layers: '0' }

  it('shows Bambu Studio label and section, in Bambu Studio order', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    expect(await within(list).findByText('Skirt loops')).toBeInTheDocument()
    const skirt = within(list).getByTestId('slicer-settings-skirt_loops-value').closest('[role="listitem"]') as HTMLElement
    expect(skirt).toHaveTextContent('skirt_loops in Others › Bed adhension')
    expect(skirt).toHaveTextContent('Number of loops for the skirt. Zero means disabling skirt')
    // The field is named by its label.
    expect(within(list).getByLabelText(/^Skirt loops/)).toBe(within(list).getByTestId('slicer-settings-skirt_loops-value'))
    // Layer height is first on Bambu Studio's Quality page.
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(/^Layer height/)
  })

  it('search finds a key by its label', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    await within(list).findByText('Skirt loops')
    fireEvent.change(within(list).getByTestId('slicer-settings-search'), { target: { value: 'outer wall' } })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByTestId('slicer-settings-outer_wall_speed-value')).toBeInTheDocument()
    // Every word must match; "prime enable" is the tower's Enable in the Prime tower group.
    fireEvent.change(within(list).getByTestId('slicer-settings-search'), { target: { value: 'prime enable' } })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByTestId('slicer-settings-enable_prime_tower-value')).toBeInTheDocument()
  })

  it('filter by section', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    const sections = await within(list).findByTestId('slicer-settings-sections')
    expect(within(sections).getAllByRole('radio').map((item) => item.textContent)).toEqual(['All', 'Quality', 'Speed', 'Others'])
    fireEvent.click(within(sections).getByRole('radio', { name: 'Speed' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByTestId('slicer-settings-outer_wall_speed-value')).toBeInTheDocument()
    fireEvent.click(within(sections).getByRole('radio', { name: 'All' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(Object.keys(PROCESS).length)
  })

  it('shows every section again when another baseline has no key on the chosen one (#10787)', async () => {
    const { rerender } = render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    const sections = await within(list).findByTestId('slicer-settings-sections')
    fireEvent.click(within(sections).getByRole('radio', { name: 'Speed' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    const { outer_wall_speed: _speed, ...noSpeed } = PROCESS
    rerender(<Harness onValue={vi.fn()} baseline={noSpeed} />)
    expect(within(list).getAllByRole('listitem')).toHaveLength(Object.keys(noSpeed).length)
    expect(within(sections).getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
  })

  it('keeps every section when a later baseline has the dropped section again (#10808)', async () => {
    const { rerender } = render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    const sections = await within(list).findByTestId('slicer-settings-sections')
    fireEvent.click(within(sections).getByRole('radio', { name: 'Speed' }))
    const { outer_wall_speed: _speed, ...noSpeed } = PROCESS
    rerender(<Harness onValue={vi.fn()} baseline={noSpeed} />)
    rerender(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    expect(within(list).getAllByRole('listitem')).toHaveLength(Object.keys(PROCESS).length)
    expect(within(sections).getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
  })

  it('keeps the chosen section while the baseline is read again (#10818)', async () => {
    const { rerender } = render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    const sections = await within(list).findByTestId('slicer-settings-sections')
    fireEvent.click(within(sections).getByRole('radio', { name: 'Speed' }))
    rerender(<Harness onValue={vi.fn()} baseline={null} loading />)
    rerender(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByTestId('slicer-settings-outer_wall_speed-value')).toBeInTheDocument()
    expect(within(sections).getByRole('radio', { name: 'Speed' })).toHaveAttribute('aria-checked', 'true')
  })

  it('shows every section again when a null baseline that is not being read loses the chosen one (#10831)', async () => {
    render(<Harness onValue={vi.fn()} baseline={null} initial={{ outer_wall_speed: '100', skirt_loops: '1' }} />)
    const list = open()
    const sections = await within(list).findByTestId('slicer-settings-sections')
    fireEvent.click(within(sections).getByRole('radio', { name: 'Speed' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    fireEvent.click(within(list).getByTestId('slicer-settings-outer_wall_speed-reset'))
    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'outer_wall_speed' } })
    fireEvent.change(within(list).getByTestId('slicer-settings-new-value'), { target: { value: '120' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(within(list).getByRole('radio', { name: 'Speed' })).toHaveAttribute('aria-checked', 'false')
    expect(within(list).getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
  })

  it('shows every section again when a re-read of the baseline fails and the chosen section is left empty (#10841)', async () => {
    const { rerender } = render(<Harness onValue={vi.fn()} baseline={PROCESS} initial={{ skirt_loops: '1' }} />)
    const list = open()
    const sections = await within(list).findByTestId('slicer-settings-sections')
    fireEvent.click(within(sections).getByRole('radio', { name: 'Speed' }))
    rerender(<Harness onValue={vi.fn()} baseline={null} loading initial={{ skirt_loops: '1' }} />)
    // The read failed: the baseline stays null, and the one override is in another section.
    rerender(<Harness onValue={vi.fn()} baseline={null} initial={{ skirt_loops: '1' }} />)
    expect(within(list).getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
    // The choice went back to every section, so a later read that has Speed again filters nothing.
    rerender(<Harness onValue={vi.fn()} baseline={PROCESS} initial={{ skirt_loops: '1' }} />)
    expect(within(list).getByRole('radio', { name: 'All' })).toHaveAttribute('aria-checked', 'true')
    expect(within(list).getByRole('radio', { name: 'Speed' })).toHaveAttribute('aria-checked', 'false')
  })

  it('help link opens the wiki path', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    const wiki = await within(list).findByTestId('slicer-settings-enable_prime_tower-wiki')
    expect(wiki).toHaveAttribute('href', 'https://wiki.bambulab.com/en/software/bambu-studio/parameter/prime-tower')
    expect(wiki).toHaveAttribute('target', '_blank')
    // A key the process tab gives no wiki path has no link.
    expect(within(list).queryByTestId('slicer-settings-skirt_loops-wiki')).toBeNull()
  })

  it('develop-mode key has a badge', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    expect(await within(list).findByTestId('slicer-settings-wipe_tower_no_sparse_layers-develop')).toHaveTextContent('Develop')
    expect(within(list).queryByTestId('slicer-settings-layer_height-develop')).toBeNull()
  })

  it('unknown key still editable', async () => {
    const onValue = vi.fn()
    render(<Harness onValue={onValue} baseline={{ ...PROCESS, my_own_key: '1' }} />)
    const list = open()
    await within(list).findByText('Skirt loops')
    fireEvent.change(within(list).getByTestId('slicer-settings-search'), { target: { value: 'my_own' } })
    expect(within(list).getByText('my_own_key')).toBeInTheDocument()
    fireEvent.change(within(list).getByTestId('slicer-settings-my_own_key-value'), { target: { value: '2' } })
    expect(onValue).toHaveBeenLastCalledWith({ my_own_key: '2' })
    // A key added by name that neither the process nor the catalogue has.
    fireEvent.change(within(list).getByTestId('slicer-settings-new-key'), { target: { value: 'not_a_bambu_key' } })
    fireEvent.change(within(list).getByTestId('slicer-settings-new-value'), { target: { value: 'x' } })
    fireEvent.click(within(list).getByTestId('slicer-settings-add'))
    expect(onValue).toHaveBeenLastCalledWith({ my_own_key: '2', not_a_bambu_key: 'x' })
  })

  it('warns that a print-wide key applies to the whole print only, on a part', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} perPart />)
    const list = open()
    expect(await within(list).findByTestId('slicer-settings-skirt_loops-whole-print')).toHaveTextContent(WHOLE_PRINT_NOTE)
    // An object's and a region's keys are taken per part.
    expect(within(list).queryByTestId('slicer-settings-layer_height-whole-print')).toBeNull()
    expect(within(list).queryByTestId('slicer-settings-outer_wall_speed-whole-print')).toBeNull()
  })

  it('says nothing of the whole print on the whole print\'s own list', async () => {
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    await within(list).findByText('Skirt loops')
    expect(within(list).queryByTestId('slicer-settings-skirt_loops-whole-print')).toBeNull()
  })

  it('lists every key by its key where core does not serve the catalogue', async () => {
    setSettingsCatalogueServed(false)
    render(<Harness onValue={vi.fn()} baseline={PROCESS} />)
    const list = open()
    await act(async () => {
      expect(await loadSettingsCatalogue()).toBeNull()
    })
    expect(within(list).getAllByRole('listitem')).toHaveLength(Object.keys(PROCESS).length)
    expect(within(list).getByText('skirt_loops')).toBeInTheDocument()
    expect(within(list).queryByText('Skirt loops')).toBeNull()
    expect(within(list).queryByTestId('slicer-settings-sections')).toBeNull()
  })

  it('builds the wiki URL as Bambu Studio does, the anchor in lower case with hyphens', () => {
    expect(wikiUrl('auto-brim')).toBe('https://wiki.bambulab.com/en/software/bambu-studio/auto-brim')
    expect(wikiUrl('fill-patterns#Infill of the top surface and bottom surface')).toBe(
      'https://wiki.bambulab.com/en/software/bambu-studio/fill-patterns#infill-of-the-top-surface-and-bottom-surface',
    )
  })
})

describe('processOverrides (#2998)', () => {
  it('writes values as a Bambu config does and sends none for nothing set', () => {
    expect(settingText(true)).toBe('1')
    expect(settingText(['0.2', '0.3'])).toBe('0.2,0.3')
    expect(sentOverrides({ b: '1', a: null, c: 2 })).toEqual({ b: '1', c: 2 })
    expect(sentOverrides({})).toBeNull()
    expect(sameOverrides({ a: 1 }, { a: '1' })).toBe(true)
    expect(sameOverrides({ a: '1' }, null)).toBe(false)
  })

  it('sends a list over a list baseline, so each extruder variant gets its own value', () => {
    const baseline = ['150', '200']
    // Shown as `150,200`; the edit to `150,250` goes as a list, never one joined string.
    expect(withText({}, 'outer_wall_speed', '150, 250', baseline)).toEqual({ outer_wall_speed: ['150', '250'] })
    // One value with no comma stays a string, which sets every position.
    expect(withText({}, 'outer_wall_speed', '180', baseline)).toEqual({ outer_wall_speed: '180' })
    // The baseline's own text is no change.
    expect(withText({ outer_wall_speed: '1' }, 'outer_wall_speed', '150,200', baseline)).toEqual({})
    // Over a single value, commas are the value's own.
    expect(withText({}, 'wall_sequence', 'a,b', 'x')).toEqual({ wall_sequence: 'a,b' })
  })
})
