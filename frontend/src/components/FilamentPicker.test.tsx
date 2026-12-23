import { render, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FilamentOptions, FilamentWarning, SlotChoice } from '../api/types'
import * as fixtures from '../mocks/fixtures'
import { spoolId } from '../mocks/features/filament/seed'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { SHELF_NUMBER, TAGGED_TRAY, UNTAGGED_TRAY, hotFilaments } from '../mocks/features/hotPath'
import { choose } from '../test/select'
import { renderPage } from '../test/utils'
import { FilamentPicker, WarningList } from './FilamentPicker'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'

/** Controlled the way `PrintPicker` holds it, so a click really moves the selection. */
function Harness({
  options,
  copies = 1,
  onChange,
  offeredTrays,
  showMissing,
  oneExtruder,
}: {
  options: FilamentOptions
  copies?: number
  onChange?: (plan: SlotChoice[]) => void
  offeredTrays?: ReadonlySet<number>
  showMissing?: boolean
  oneExtruder?: boolean
}) {
  const [plan, setPlan] = useState<SlotChoice[]>(options.suggested ?? [])
  return (
    <FilamentPicker
      options={options}
      plan={plan}
      copies={copies}
      offeredTrays={offeredTrays}
      showMissing={showMissing}
      oneExtruder={oneExtruder}
      onChange={(next) => {
        setPlan(next)
        onChange?.(next)
      }}
    />
  )
}

function open(options: FilamentOptions = fixtures.filamentOptions, copies = 1, offeredTrays?: ReadonlySet<number>) {
  const onChange = vi.fn()
  return {
    onChange,
    ...renderPage(<Harness options={options} copies={copies} onChange={onChange} offeredTrays={offeredTrays} />),
  }
}

const slot = (id: number) => screen.getByTestId(`filament-slot-${id}`)

/** Opens a slot's list: a slot with a spool chosen shows only that spool until "Change". */
async function expand(user: { click: (element: Element) => Promise<void> }, id: number) {
  await user.click(screen.getByTestId(`change-slot-${id}`))
}

/** The fixture is printer 1, which has the Filament Track Switch fitted. */
const switched: FilamentOptions = fixtures.filamentOptions
/** The same printer as if each AMS were wired to one side. */
const wired: FilamentOptions = { ...fixtures.filamentOptions, track_switch: false }

describe('FilamentPicker', () => {
  // #469 — the fixture printer has the 0.2 on the right (extruder 0) and the 0.4 on the
  // left (1); spools 9 and 21 are on the right, the HT's spool 22 on the left.
  it('badges each loaded spool with the side it feeds, and the chosen one in the heading', async () => {
    const { user } = open(wired)
    await expand(user, 1)

    expect(within(slot(1)).getByTestId('side-9')).toHaveTextContent('R')
    expect(within(slot(1)).getByTestId('side-22')).toHaveTextContent('L')
    expect(within(slot(1)).queryByTestId('side-27')).toBeNull()
    expect(within(slot(1)).getByTestId('slot-side-1')).toHaveTextContent('R')
  })

  it('rules out no spool for the nozzle mounted on its side (#768)', async () => {
    const { user } = open(wired)
    await expand(user, 2)

    for (const id of [9, 22, 27]) expect(within(slot(2)).getByTestId(`spool-${id}`)).toBeEnabled()
    expect(screen.queryByText(/nozzle is fitted/)).toBeNull()
    expect(screen.queryByText(/Neither nozzle/)).toBeNull()
    expect(screen.queryByText(/spreads a multi-color print/)).toBeNull()
    // Nor does it list the mounted nozzles: nothing is judged by them.
    expect(screen.queryByText(/mounted\./)).toBeNull()
  })

  it('shows no side on a printer with one extruder, though its status names two', async () => {
    const { user } = renderPage(<Harness options={wired} oneExtruder />)
    await expand(user, 1)

    expect(within(slot(1)).getByTestId('spool-22')).toBeEnabled()
    expect(within(slot(1)).queryByTestId('side-9')).toBeNull()
    expect(within(slot(1)).queryByTestId('side-22')).toBeNull()
    expect(screen.queryByTestId('slot-side-1')).toBeNull()
  })

  // #2166 — with the switch any spool reaches either nozzle: the plan says where each
  // prints, so no side is shown at all.
  it('with the track switch, shows no side', async () => {
    const { user } = open(switched)
    await expand(user, 2)

    expect(within(slot(2)).queryByTestId('side-9')).toBeNull()
    expect(screen.queryByTestId('slot-side-1')).toBeNull()
    expect(within(slot(2)).getByTestId('spool-9')).toBeEnabled()
  })

  // #2164 — the tray itself is offered only once the question about it was answered no.
  it('holds a tray-only row back until it is offered', async () => {
    const tray = {
      spool_id: -52,
      material: 'PLA',
      color_name: "what's in AMS-D slot 4",
      colour: '#27272C',
      tray_only: true,
    }
    const options = { ...fixtures.filamentOptions, spools: [...(fixtures.filamentOptions.spools ?? []), tray] }
    const first = open(options)
    await expand(first.user, 2)
    expect(screen.queryByTestId('spool--52')).toBeNull()
    first.unmount()

    const { user } = open(options, 1, new Set([-52]))
    await expand(user, 2)
    expect(within(slot(2)).getByTestId('spool--52')).toBeInTheDocument()
  })

  it('heads each slot with its colour, number, material and the grams it needs', () => {
    open(fixtures.filamentOptions, 3)

    expect(slot(1)).toHaveTextContent('Slot 1')
    expect(slot(1)).toHaveTextContent('PLA')
    // 4.8 g a copy, three copies.
    expect(slot(1)).toHaveTextContent('14 g for 3 copies')
    expect(slot(2)).toHaveTextContent('5.7 g for 3 copies')
  })

  it('says the grams are unknown rather than printing 0 g for an unsliced plate', () => {
    // `filament-requirements` answers `used_grams: 0` for every slot of a plate Bambuddy
    // has not sliced; the backend passes that through as null, and 0 g would read as
    // "this print needs no filament".
    const unsliced: FilamentOptions = {
      ...fixtures.filamentOptions,
      slots: (fixtures.filamentOptions.slots ?? []).map((need) => ({
        ...need,
        used_grams: null,
      })),
    }
    open(unsliced)

    // Scoped to the heading: a spool row may legitimately read "1000 g", and it is the
    // slot's own requirement that must never be spelled as a weight it does not have.
    const heading = (id: number) => document.getElementById(`filament-slot-${id}-heading`) as HTMLElement
    expect(heading(1)).toHaveTextContent('grams unknown until this is sliced')
    expect(heading(1)).not.toHaveTextContent('0 g')
    expect(heading(2)).not.toHaveTextContent('0 g')
  })

  it('shows every spool with its label, remaining grams and where it is loaded', async () => {
    const { user } = open()
    await expand(user, 1)
    const rows = slot(1)

    const misty = within(rows).getByTestId('spool-9').closest('label') as HTMLElement
    expect(misty).toHaveTextContent('Misty Blue')
    expect(misty).toHaveTextContent('PETG · Bambu Lab')
    expect(misty).toHaveTextContent('1000 g')
    // Where it is, as Bambu Studio codes a tray (#6885), and in full in the radio's name.
    // Which tray the print actually draws from is Bambuddy's to decide at dispatch.
    expect(misty).toHaveTextContent('A2')
    expect(within(rows).getByTestId('spool-9')).toHaveAccessibleName(
      'Bambu Lab PETG Basic — Misty Blue, AMS-A · slot 2, 1000 g left',
    )

    // Loaded, but in the other machine — the difference between "ready" and "fetch it".
    const away = within(rows).getByTestId('spool-30').closest('label') as HTMLElement
    expect(away).toHaveTextContent('on 3DP-77A-114')
  })

  it('shows an em dash, never 0 g, for a spool Bambuddy cannot weigh', async () => {
    const { user } = open()
    await expand(user, 1)
    // An untagged spool reports `remain: -1`, which is unknown, not empty.
    const untagged = within(slot(1)).getByTestId('spool-27').closest('label') as HTMLElement
    expect(untagged).toHaveTextContent('\u2014')
    expect(untagged).not.toHaveTextContent('0 g')
  })

  it('starts on the server’s suggestion and moves when a spool is clicked', async () => {
    const { user, onChange } = open()

    expect(within(slot(1)).getByTestId('spool-21')).toBeChecked()
    expect(within(slot(2)).getByTestId('spool-27')).toBeChecked()

    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-22'))

    expect(onChange).toHaveBeenCalledWith([
      { slot_id: 1, spool_id: 21 },
      { slot_id: 2, spool_id: 22 },
    ])
    expect(within(slot(2)).getByTestId('spool-22')).toBeChecked()
    // Picking collapses the list to the spool picked.
    expect(within(slot(2)).queryByTestId('spool-27')).not.toBeInTheDocument()
  })

  it('shows only the chosen spool until Change opens the list, and closes it on a pick', async () => {
    const { user } = open()

    expect(within(slot(1)).getAllByRole('radio')).toHaveLength(1)
    expect(within(slot(1)).getByTestId('spool-21')).toBeChecked()
    // Nothing is open, so there is nothing for the filters to narrow.
    expect(screen.queryByTestId('filter-material')).not.toBeInTheDocument()

    await expand(user, 1)
    expect(within(slot(1)).getAllByRole('radio').length).toBeGreaterThan(1)
    expect(screen.getByTestId('change-slot-1')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('filter-material')).toBeInTheDocument()

    // "Done" keeps the spool and closes the list.
    await user.click(screen.getByTestId('change-slot-1'))
    expect(within(slot(1)).getAllByRole('radio')).toHaveLength(1)

    await expand(user, 1)
    await user.click(within(slot(1)).getByTestId('spool-9'))
    expect(within(slot(1)).getAllByRole('radio')).toHaveLength(1)
    expect(within(slot(1)).getByTestId('spool-9')).toBeChecked()
  })

  it('closes only the open list on Escape, not the print dialog around it (#3636)', async () => {
    const onClose = vi.fn()
    const { user } = renderPage(
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogTitle>Print</DialogTitle>
          <Harness options={fixtures.filamentOptions} />
        </DialogContent>
      </Dialog>,
    )
    await expand(user, 1)
    within(slot(1)).getByTestId('spool-9').focus()

    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(within(slot(1)).getAllByRole('radio')).toHaveLength(1)
    expect(screen.getByTestId('change-slot-1')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('change-slot-1')).toHaveFocus()

    // With nothing open, Escape is the dialog's again.
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps a slot with nothing chosen open', () => {
    open({ ...fixtures.filamentOptions, suggested: [{ slot_id: 1, spool_id: 21 }] })

    expect(within(slot(2)).getAllByRole('radio').length).toBeGreaterThan(1)
    expect(screen.queryByTestId('change-slot-2')).not.toBeInTheDocument()
    expect(screen.getByTestId('filter-material')).toBeInTheDocument()
  })

  it("labels the file's own colour as the original, beside what it prints in", () => {
    open()

    expect(screen.getByTestId('slot-original-1')).toHaveTextContent('original')
    expect(screen.getByTestId('slot-prints-in-1')).toHaveTextContent('prints in')
  })

  it('says which colour each slot will print in, following the spool picked', async () => {
    const { user } = open()
    const spools = fixtures.filamentOptions.spools ?? []
    const named = (id: number) => spools.find((spool) => spool.spool_id === id)?.color_name

    expect(screen.getByTestId('slot-prints-in-2')).toHaveTextContent(`prints in ${named(27)}`)

    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-22'))

    expect(screen.getByTestId('slot-prints-in-2')).toHaveTextContent(`prints in ${named(22)}`)
  })

  it('marks a spool already used by another slot without hiding it', async () => {
    const { user } = open()
    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-21'))

    // Printing two slots from one spool is legitimate; it just should not be a surprise.
    const row = within(slot(1)).getByTestId('spool-21').closest('label') as HTMLElement
    expect(row).toHaveTextContent('used by slot 2')
    expect(within(slot(1)).getByTestId('spool-21')).toBeChecked()
  })

  // #10017 — the footer is one line that does not wrap, so a crowded tile can shrink these
  // spans to an ellipsis; the full text stays reachable through `title`.
  it('keeps the full text of a crowded tile footer in titles (#10017)', async () => {
    const spools = (wired.spools ?? []).map((spool) =>
      spool.spool_id === 21
        ? {
            ...spool,
            sb_number: 7,
            sb_spool_id: 'crowded',
            needs_type: true,
            side: 'L' as const,
            loaded: { printer_id: 99, printer_name: 'Workshop X1C Long Name', ams_id: 0, tray_id: 1 },
          }
        : spool,
    )
    const { user } = open({ ...wired, spools })
    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-21'))

    const tile = within(slot(1)).getByTestId('spool-21').closest('label') as HTMLElement
    expect(within(tile).getByTitle('on Workshop X1C Long Name')).toBeInTheDocument()
    expect(within(tile).getByTitle('used by slot 2')).toBeInTheDocument()

    // Every truncating span in the tile, the colour name and the material · brand line too,
    // carries a title that is exactly the text it renders.
    const clipped = Array.from(tile.querySelectorAll<HTMLElement>('.truncate'))
    expect(clipped.length).toBeGreaterThanOrEqual(4)
    for (const el of clipped) {
      expect(el.textContent).not.toBe('')
      expect(el).toHaveAttribute('title', el.textContent ?? '')
    }
  })

  it('restores the suggested filaments', async () => {
    const { user } = open()
    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-22'))
    expect(within(slot(2)).getByTestId('spool-22')).toBeChecked()

    await user.click(screen.getByTestId('reset-filaments'))

    expect(within(slot(2)).getByTestId('spool-27')).toBeChecked()
  })

  it('filters the list every slot offers, not just one', async () => {
    const { user } = open()
    await expand(user, 1)
    await expand(user, 2)
    expect(within(slot(1)).queryByTestId('spool-9')).toBeInTheDocument()

    await choose(user, screen.getByTestId('filter-material'), 'PLA')

    // The PETG spools go from BOTH slots: one inventory, one filter row.
    expect(within(slot(1)).queryByTestId('spool-9')).not.toBeInTheDocument()
    expect(within(slot(2)).queryByTestId('spool-9')).not.toBeInTheDocument()
    expect(within(slot(1)).queryByTestId('spool-21')).toBeInTheDocument()
  })

  it('searches the colour name and the brand', async () => {
    const { user } = open()
    await expand(user, 1)
    await user.type(screen.getByTestId('filter-search'), 'cookiecad')

    expect(within(slot(1)).queryByTestId('spool-24')).toBeInTheDocument()
    expect(within(slot(1)).queryByTestId('spool-9')).not.toBeInTheDocument()
  })

  it('hides the shelf when only what is loaded will do', async () => {
    const { user } = open()
    await expand(user, 1)
    await user.click(screen.getByTestId('filter-loaded-only'))

    expect(within(slot(1)).queryByTestId('spool-9')).toBeInTheDocument()
    expect(within(slot(1)).queryByTestId('spool-24')).not.toBeInTheDocument()
  })

  it('hides a spool with less than this print needs', async () => {
    const { user } = open()
    await expand(user, 1)
    // Spool 26 has 2 g against slot 1's 4.8 g.
    expect(within(slot(1)).queryByTestId('spool-26')).toBeInTheDocument()

    await user.click(screen.getByTestId('filter-enough'))

    expect(within(slot(1)).queryByTestId('spool-26')).not.toBeInTheDocument()
    // A spool Bambuddy cannot weigh survives: unknown is not empty.
    expect(within(slot(1)).queryByTestId('spool-27')).toBeInTheDocument()
  })

  it('hides nothing behind “enough” when the plate has not been sliced', async () => {
    const unsliced: FilamentOptions = {
      ...fixtures.filamentOptions,
      slots: (fixtures.filamentOptions.slots ?? []).map((need) => ({ ...need, used_grams: null })),
    }
    const { user } = open(unsliced)
    await expand(user, 1)
    await user.click(screen.getByTestId('filter-enough'))

    // There is no figure to compare against, so silently emptying the list would look
    // like a broken inventory rather than an unsliced plate.
    expect(within(slot(1)).queryByTestId('spool-26')).toBeInTheDocument()
    expect(within(slot(1)).queryByTestId('spool-9')).toBeInTheDocument()
  })

  it('keeps the chosen spool on the list even when the filters exclude it', async () => {
    const { user } = open()
    await expand(user, 2)
    // Slot 2 starts on the Elegoo pink, which is PLA; filter to PETG and it must stay,
    // or the radio group would show nothing selected and read as an empty slot.
    await choose(user, screen.getByTestId('filter-material'), 'PETG')

    expect(within(slot(2)).getByTestId('spool-27')).toBeChecked()
  })

  it('shows a slot’s warnings under that slot', () => {
    open()

    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent(
      'Load Elegoo PLA Basic — Deep Pink into the printer',
    )
    expect(screen.queryByTestId('filament-warnings-1')).not.toBeInTheDocument()
  })

  it('reads an instruction as muted and an unfilled slot as a fault', () => {
    renderPage(
      <Harness options={{ ...fixtures.filamentOptions, suggested: [{ slot_id: 1, spool_id: 27 }] }} showMissing />,
    )

    // "Load this spool into AMS-A slot 2" is an instruction, not a fault; colouring it
    // like one trains the user to ignore the colour.
    expect(screen.getByTestId('filament-warnings-1').firstChild).toHaveClass('text-subtle')
    expect(screen.getByTestId('filament-warnings-2').firstChild).toHaveClass('text-warn')
  })

  // #6885 — "Slot 1 has no filament chosen." showed before the user had done anything.
  it('says nothing of an empty slot before the user acts', () => {
    open({ ...fixtures.filamentOptions, suggested: [{ slot_id: 1, spool_id: 21 }] })

    expect(screen.queryByText(/has no filament chosen/)).not.toBeInTheDocument()
    // The slot's grid stays open: the question is asked, not flagged.
    expect(within(slot(2)).getAllByRole('radio').length).toBeGreaterThan(1)
  })

  it('says a slot is empty once the dialog asks, or a reset leaves it empty', async () => {
    const options = { ...fixtures.filamentOptions, suggested: [{ slot_id: 1, spool_id: 21 }] }
    const first = renderPage(<Harness options={options} showMissing />)
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Slot 2 has no filament chosen.')
    first.unmount()

    const { user } = open(options)
    await user.click(screen.getByTestId('reset-filaments'))
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Slot 2 has no filament chosen.')
  })

  it('forgets a reset when the printer changes (#6885 review)', async () => {
    const options = { ...fixtures.filamentOptions, suggested: [{ slot_id: 1, spool_id: 21 }] }
    const { user, rerender } = renderPage(<FilamentPicker options={options} plan={[]} copies={1} onChange={vi.fn()} />)
    await user.click(screen.getByTestId('reset-filaments'))
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Slot 2 has no filament chosen.')

    rerender(<FilamentPicker options={{ ...options, printer_id: 2 }} plan={[]} copies={1} onChange={vi.fn()} />)
    expect(screen.queryByText(/has no filament chosen/)).not.toBeInTheDocument()
  })

  it("keeps a reset through a new slice's grams (#6885 review)", async () => {
    const options = { ...fixtures.filamentOptions, suggested: [{ slot_id: 1, spool_id: 21 }] }
    const { user, rerender } = renderPage(<FilamentPicker options={options} plan={[]} copies={1} onChange={vi.fn()} />)
    await user.click(screen.getByTestId('reset-filaments'))

    const sliced = { ...options, slots: (options.slots ?? []).map((slot) => ({ ...slot, used_grams: 9.9 })) }
    rerender(<FilamentPicker options={sliced} plan={[]} copies={1} onChange={vi.fn()} />)
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Slot 2 has no filament chosen.')
  })

  it('forgets a reset for another output with no library file (#6885 review)', async () => {
    // #2720: an output read from its own 3MF has no library file, so its slots tell it apart.
    const options = { ...fixtures.filamentOptions, library_file_id: null, suggested: [{ slot_id: 1, spool_id: 21 }] }
    const { user, rerender } = renderPage(<FilamentPicker options={options} plan={[]} copies={1} onChange={vi.fn()} />)
    await user.click(screen.getByTestId('reset-filaments'))
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Slot 2 has no filament chosen.')

    const other = {
      ...options,
      slots: (options.slots ?? []).map((slot) => (slot.slot_id === 2 ? { ...slot, colour: '#00FF00' } : slot)),
    }
    rerender(<FilamentPicker options={other} plan={[]} copies={1} onChange={vi.fn()} />)
    expect(screen.queryByText(/has no filament chosen/)).not.toBeInTheDocument()
  })

  // #6885 — the measured case: grey PLA in the file, grey PETG in HT-A suggested.
  it("says why a choice is not the file's material", () => {
    const options = hotFilaments()
    const petg = {
      spool_id: -2049,
      material: 'PETG',
      colour: '#A7AEB2',
      rgba: '#A7AEB2FF',
      colour_word: 'light grey',
      loaded: { printer_id: 1, printer_name: 'H2C', ams_id: 128, tray_id: 0 },
      label: 'HT-A',
      tray_only: true,
    }
    open({
      ...options,
      slots: [{ slot_id: 1, material: 'PLA', colour: '#A7AEB2', used_grams: 5, colour_matches: [-2049] }],
      spools: [...(options.spools ?? []), petg],
      suggested: [{ slot_id: 1, spool_id: -2049 }],
    })
    expect(screen.getByTestId('slot-reason-1')).toHaveTextContent("PETG instead of the file's PLA.")
    expect(screen.getByTestId('slot-prints-in-1')).toHaveTextContent('prints in light grey')
    expect(within(slot(1)).getByTestId('spool--2049').closest('label')!).toHaveTextContent('HT-A')
  })

  it('recomputes a slot’s warnings for the spool the user actually picked', async () => {
    const { user } = open()
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Load Elegoo')

    // Spool 22 is loaded in this printer, so the "load it in" instruction must go —
    // and it must go because it was recomputed, not because warnings were dropped.
    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-22'))
    expect(screen.queryByTestId('filament-warnings-2')).not.toBeInTheDocument()

    // Back to the shelf spool and it comes back, which a dropped list could not do.
    await expand(user, 2)
    await user.click(within(slot(2)).getByTestId('spool-27'))
    expect(screen.getByTestId('filament-warnings-2')).toHaveTextContent('Load Elegoo')
  })

  it('titles a filter with its chosen value (#10220)', async () => {
    const { user } = open()
    await expand(user, 1)
    expect(screen.getByTestId('filter-material')).not.toHaveAttribute('title')
    await choose(user, screen.getByTestId('filter-material'), 'PLA')
    expect(screen.getByTestId('filter-material')).toHaveAttribute('title', 'PLA')
  })

  it('gives every slot a labelled radio group and every filter a label', async () => {
    const { user } = open()
    await expand(user, 1)

    expect(screen.getByRole('group', { name: /Slot 1/ })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: /Slot 2/ })).toBeInTheDocument()
    expect(screen.getByLabelText('Material')).toBe(screen.getByTestId('filter-material'))
    expect(screen.getByLabelText('Subtype')).toBe(screen.getByTestId('filter-subtype'))
    expect(screen.getByLabelText('Brand')).toBe(screen.getByTestId('filter-brand'))
    expect(screen.getByLabelText('Search')).toBe(screen.getByTestId('filter-search'))
    expect(screen.getByLabelText('Loaded in a printer')).toBe(
      screen.getByTestId('filter-loaded-only'),
    )
    expect(screen.getByLabelText('Enough for this print')).toBe(screen.getByTestId('filter-enough'))
  })
})

describe('FilamentPicker · grams from the last slice (#2365)', () => {
  it('marks grams as the last slice’s while a newer one is on its way', () => {
    renderPage(
      <FilamentPicker options={fixtures.filamentOptions} plan={[]} copies={1} onChange={vi.fn()} gramsStale />,
    )
    expect(within(slot(1)).getByText('4.8 g for 1 copy, from the last slice')).toBeInTheDocument()
  })
})

// #3818 (plan 2026-10-18 D1) — a native run's choices are the printer's loaded trays.
describe('FilamentPicker on the native path (source: trays)', () => {
  it('names each tray once, with its code, what is left and the SB spool it holds (#6885)', async () => {
    const { user } = open(hotFilaments())
    const tagged = within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`)
    // The spool's own colour name, not the colour word beside it.
    expect(tagged).toHaveAccessibleName('PLA Blue in AMS-A slot 1, 812 g left')
    const tile = tagged.closest('label')!
    expect(tile).toHaveTextContent('Blue')
    expect(tile).not.toHaveTextContent('blue')
    expect(tile).toHaveTextContent('A1')
    expect(tile).toHaveTextContent('812 g')
    expect(within(slot(1)).getByTestId(`sb-spool-${TAGGED_TRAY}`)).toHaveTextContent('#1')
    // The untagged tray holds no SB spool yet: its colour word names it, and with no
    // percent either, what is left is a dash.
    await expand(user, 2)
    const untagged = within(slot(2)).getByTestId(`spool-${UNTAGGED_TRAY}`)
    expect(untagged).toHaveAccessibleName('PLA pink in AMS-A slot 2, amount left unknown')
    expect(untagged.closest('label')!).toHaveTextContent('—')
    expect(within(slot(2)).queryByTestId(`sb-spool-${UNTAGGED_TRAY}`)).not.toBeInTheDocument()
  })

  it("shows the AMS's percent for a tray that holds no SB spool", () => {
    const options = hotFilaments()
    const spools = (options.spools ?? []).map((spool) =>
      spool.spool_id === TAGGED_TRAY ? { ...spool, remaining_g: null, sb_number: null, sb_spool_id: null } : spool,
    )
    open({ ...options, spools })
    expect(within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`).closest('label')!).toHaveTextContent('81%')
  })

  it('groups the open grid: the close matches first, then each unit (#6885)', async () => {
    const { user } = open(hotFilaments())
    await expand(user, 1)
    expect(within(slot(1)).getByTestId('slot-1-group-best')).toHaveTextContent('Closest to the file')
    expect(within(within(slot(1)).getByTestId('slot-1-group-best')).getAllByRole('radio')).toHaveLength(1)
    expect(within(slot(1)).getByTestId('slot-1-group-unit:1:0')).toHaveTextContent('AMS-A')
    // One radio group for the slot, whatever the headings: the arrow keys cross them.
    expect(within(slot(1)).getAllByRole('radiogroup')).toHaveLength(1)
  })

  it('draws a translucent spool as RGBA with its grams arc (#6262)', () => {
    const options = hotFilaments()
    const spools = (options.spools ?? []).map((spool) =>
      spool.spool_id === TAGGED_TRAY ? { ...spool, rgba: '#0047BB80', label_weight_g: 1000, remaining_g: 250 } : spool,
    )
    open({ ...options, spools })
    const row = within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`).closest('label')!
    const chip = within(row).getByTestId('rgba-swatch')
    expect(chip).toHaveAttribute('data-colour', '#0047BB80')
    expect(chip.querySelector('[data-layer="grams"]')).toHaveAttribute('data-fraction', '0.25')
  })

  it('links a spool with no type to its page in the Filament section (#6262)', () => {
    const options = hotFilaments()
    const spools = (options.spools ?? []).map((spool) =>
      spool.spool_id === TAGGED_TRAY ? { ...spool, needs_type: true } : spool,
    )
    open({ ...options, spools })
    const row = within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`).closest('label')!
    const badge = within(row).getByRole('link', { name: 'Needs type' })
    expect(badge.getAttribute('href')).toMatch(/\/filament\/spools\/[^/]+$/)
    expect(badge).toHaveAttribute('target', '_blank')
    expect(badge).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('shows the badge on a tray line too, and a click on it leaves the choice alone (#6262)', async () => {
    const options = hotFilaments()
    const spools = (options.spools ?? []).map((spool) =>
      spool.spool_id === TAGGED_TRAY
        ? { ...spool, needs_type: true }
        : { ...spool, needs_type: true, sb_spool_id: 'untagged-sb', sb_number: 9 },
    )
    const { user } = open({ ...options, spools })
    const held = within(slot(1)).getByTestId(`sb-spool-${TAGGED_TRAY}`).closest('label')!
    expect(within(held).getAllByRole('link', { name: 'Needs type' })).toHaveLength(1)
    await expand(user, 1)
    const other = within(slot(1)).getByTestId(`spool-${UNTAGGED_TRAY}`).closest('label')!
    const badge = within(other).getByRole('link', { name: 'Needs type' })
    badge.addEventListener('click', (event) => event.preventDefault())
    await user.click(badge)
    expect(within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`)).toBeChecked()
    expect(within(slot(1)).getByTestId(`spool-${UNTAGGED_TRAY}`)).not.toBeChecked()
  })

  it('a click in the middle of a tile picks its tray, never a spool link (#9980)', async () => {
    const options = hotFilaments()
    const spools = (options.spools ?? []).map((spool) =>
      spool.spool_id === UNTAGGED_TRAY ? { ...spool, needs_type: true, sb_spool_id: 'untagged-sb', sb_number: 9 } : spool,
    )
    const { user } = open({ ...options, spools })
    await expand(user, 1)
    const radio = within(slot(1)).getByTestId(`spool-${UNTAGGED_TRAY}`)
    // jsdom lays nothing out, so the middle of the tile is the box the invisible radio
    // fills: its face. A link inside that box sits over the radio and takes the click.
    const face = radio.parentElement!
    expect(within(face).queryAllByRole('link')).toHaveLength(0)
    const tile = radio.closest('label')!
    expect(within(tile).getByRole('link', { name: '#9' })).toBeInTheDocument()
    expect(within(tile).getByRole('link', { name: 'Needs type' })).toBeInTheDocument()

    const followed: Element[] = []
    const watch = (event: MouseEvent) => {
      const link = (event.target as Element).closest('a')
      if (link) followed.push(link)
    }
    document.addEventListener('click', watch, true)
    try {
      await user.click(face)
      expect(radio).toBeChecked()
      expect(followed).toHaveLength(0)
      // The footer's free space picks the tile too, through the label.
      await expand(user, 1)
      await user.click(within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`).parentElement!)
      expect(within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`)).toBeChecked()
      await expand(user, 1)
      await user.click(within(slot(1)).getByTestId(`sb-spool-${UNTAGGED_TRAY}`).parentElement!)
      expect(within(slot(1)).getByTestId(`spool-${UNTAGGED_TRAY}`)).toBeChecked()
      expect(followed).toHaveLength(0)
    } finally {
      document.removeEventListener('click', watch, true)
    }
  })

  it('names an inventory spool by its SB number in RGBA (#6262)', () => {
    const suggested = fixtures.filamentOptions.suggested?.find((choice) => choice.slot_id === 1)?.spool_id
    const options: FilamentOptions = {
      ...fixtures.filamentOptions,
      spools: (fixtures.filamentOptions.spools ?? []).map((spool) =>
        spool.spool_id === suggested ? { ...spool, rgba: '#FF149380', sb_number: 7, sb_spool_id: 'abc', needs_type: true } : spool,
      ),
    }
    open(options)
    const row = within(slot(1)).getByTestId(`spool-${suggested}`).closest('label')!
    expect(within(row).getByTestId('rgba-swatch')).toHaveAttribute('data-colour', '#FF149380')
    expect(within(row).getByText('#7')).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'Needs type' }).getAttribute('href')).toMatch(/\/filament\/spools\/abc$/)
  })

  it('says when the SB spool has no type yet (#6261)', () => {
    const options = hotFilaments()
    const spools = (options.spools ?? []).map((spool) =>
      spool.spool_id === TAGGED_TRAY ? { ...spool, brand: null, needs_type: true, sb_spool_id: 'sb-1' } : spool,
    )
    open({ ...options, spools })
    const tile = within(slot(1)).getByTestId(`sb-spool-${TAGGED_TRAY}`).closest('label')!
    expect(tile).toHaveTextContent('Blue')
    expect(within(tile).getByRole('link', { name: 'Needs type' })).toBeInTheDocument()
  })

  it('offers the trays, then the SB spools in another printer, then the shelf (#8683)', async () => {
    // The backend sends them in `spools` after the trays (`trays.other_options`).
    const options = hotFilaments()
    const shelf = options.shelf?.[0]
    if (!shelf) throw new Error('the fixture has no shelf spool')
    const elsewhere = { ...shelf, spool_id: SHELF_NUMBER + 1, sb_number: SHELF_NUMBER + 1, loaded: { printer_id: -1, printer_name: 'X1C', ams_id: 0, tray_id: 2 } }
    const { user } = open({ ...options, spools: [...(options.spools ?? []), elsewhere, { ...shelf, storage_location: 'Shelf A' }] })
    await expand(user, 1)
    expect(within(slot(1)).getByTestId(`spool-${TAGGED_TRAY}`)).toBeInTheDocument()
    expect(within(slot(1)).getByTestId(`spool-${UNTAGGED_TRAY}`)).toBeInTheDocument()
    const groups = within(slot(1))
      .getAllByTestId(/^slot-1-group-/)
      .map((group) => group.dataset.testid)
    expect(groups.slice(-2)).toEqual(['slot-1-group-elsewhere', 'slot-1-group-shelf'])
    expect(within(within(slot(1)).getByTestId('slot-1-group-shelf')).getByTestId(`spool-${SHELF_NUMBER}`)).toBeInTheDocument()
    expect(within(slot(1)).getByTestId(`spool-${SHELF_NUMBER + 1}`).closest('label')!).toHaveTextContent('on X1C')
    // An inventory now, so it filters as Bambuddy's path does.
    expect(screen.getByTestId('filter-material')).toBeInTheDocument()
  })

  it('says to load a chosen shelf spool by its SB number, and the choice stands (#8683)', async () => {
    const options = hotFilaments()
    const shelf = options.shelf?.[0]
    if (!shelf) throw new Error('the fixture has no shelf spool')
    const suggested = [
      { slot_id: 1, spool_id: SHELF_NUMBER },
      ...(options.suggested ?? []).filter((choice) => choice.slot_id !== 1),
    ]
    open({ ...options, suggested, spools: [...(options.spools ?? []), { ...shelf, storage_location: 'Shelf A' }] })
    expect(within(slot(1)).getByTestId(`spool-${SHELF_NUMBER}`)).toBeChecked()
    expect(screen.getByTestId('filament-warnings-1')).toHaveTextContent(`Load S-${shelf.sb_number}`)
    expect(screen.getByTestId('filament-warnings-1')).toHaveTextContent('stored in Shelf A')
  })

  it('keeps the inventory picker for a Bambuddy answer', async () => {
    const { user } = open(fixtures.filamentOptions)
    await expand(user, 1)
    expect(screen.getByTestId('filter-material')).toBeInTheDocument()
  })
})

// #6748: the run's error and the queued panel both list warnings with `WarningList`. A kind
// this build does not know (a newer API) still shows, in the quiet tone.
describe('WarningList', () => {
  it('gives a warning of an unknown kind the quiet tone', () => {
    const warning = { kind: 'from-a-newer-api', message: 'A newer warning.' } as unknown as FilamentWarning
    render(<WarningList warnings={[warning]} testId="warnings" />)
    expect(within(screen.getByTestId('warnings')).getByText('A newer warning.')).toHaveClass('text-subtle')
  })
})

// #8703 — "Find another spool": the shared spool picker under an open slot. The slot still
// takes only a spool the plan can use, and an archived spool is restored first.
describe('FilamentPicker · Find another spool (#8703)', () => {
  beforeEach(() => resetMockState())

  /** An inventory answer that offers the SB spools S-1 and S-2 (the mock's seed) for one slot. */
  const row = (number: number) => ({ spool_id: number, material: 'PLA', colour: '#FFFFFF', sb_spool_id: spoolId(number), sb_number: number })
  const inventory: FilamentOptions = {
    library_file_id: 1,
    source: 'inventory',
    printer_id: 1,
    slots: [{ slot_id: 1, material: 'PLA', colour: '#FFFFFF', used_grams: 2 }],
    spools: [row(1), row(2)],
    suggested: [],
    track_switch: false,
  }

  function show(options: FilamentOptions) {
    const onChange = vi.fn()
    const onReread = vi.fn()
    const view = renderPage(<FilamentPicker options={options} plan={[]} copies={1} onChange={onChange} onReread={onReread} />)
    return { ...view, onChange, onReread }
  }

  async function typeCode(user: ReturnType<typeof renderPage>['user'], code: string) {
    await user.click(screen.getByTestId('find-spool-1'))
    await user.click(screen.getByRole('radio', { name: 'Scan a label, barcode or tag' }))
    await user.type(screen.getByLabelText('Spool code'), `${code}{Enter}`)
  }

  it('chooses the spool a code names for the slot', async () => {
    const { user, onChange } = show(inventory)
    await typeCode(user, 'S-2')
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([{ slot_id: 1, spool_id: 2 }]))
  })

  it('lists by hand only the spools the plan can use', async () => {
    const { user } = show(inventory)
    await user.click(screen.getByTestId('find-spool-1'))
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    const list = await screen.findByRole('radiogroup', { name: 'Spools' })
    await waitFor(() => expect(within(list).getAllByRole('radio')).toHaveLength(2))
    expect(within(list).getByRole('radio', { name: /^S-1\b/ })).toBeInTheDocument()
  })

  it('reads the choices again for a spool newer than the options', async () => {
    const { user, onChange, onReread } = show(inventory)
    await typeCode(user, 'S-5')
    await waitFor(() => expect(onReread).toHaveBeenCalledWith(1, 5))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('restores an archived spool, then reads the choices again with it in the slot', async () => {
    const { user, onReread } = show(inventory)
    const sent: string[] = []
    const listen = ({ request }: { request: Request }) => void sent.push(`${request.method} ${new URL(request.url).pathname}`)
    server.events.on('request:start', listen)
    try {
      await typeCode(user, 'S-19')
      expect(await screen.findByText(/is archived\. Restore it to use it for slot 1\./)).toBeInTheDocument()
      expect(onReread).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Restore and use' }))
      await waitFor(() => expect(onReread).toHaveBeenCalledWith(1, 19))
      expect(sent).toContain('POST /api/v1/filament/spools/bulk-restore')
    } finally {
      server.events.removeListener('request:start', listen)
    }
  })

  it('reads nothing again when the picker is gone before a restore ends (#8765)', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let answered = false
    server.use(
      http.post('/api/v1/filament/spools/bulk-restore', async () => {
        await gate
        answered = true
        return HttpResponse.json({ changed: [spoolId(19)], unchanged: [], not_found: [] })
      }),
    )
    const { user, onReread, unmount } = show(inventory)
    await typeCode(user, 'S-19')
    await user.click(await screen.findByRole('button', { name: 'Restore and use' }))
    unmount()
    release()
    await waitFor(() => expect(answered).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(onReread).not.toHaveBeenCalled()
  })

  it('says why a restore failed, and reads nothing again', async () => {
    server.use(http.post('/api/v1/filament/spools/bulk-restore', () => HttpResponse.json({ title: 'Error', status: 500, detail: 'boom' }, { status: 500 })))
    const { user, onReread } = show(inventory)
    await typeCode(user, 'S-19')
    await user.click(await screen.findByRole('button', { name: 'Restore and use' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not restore the spool. Try again.')
    expect(onReread).not.toHaveBeenCalled()
  })

  it('on a native run, refuses a spool in no tray of the printer, and takes one that is', async () => {
    const trays: FilamentOptions = {
      ...inventory,
      source: 'trays',
      spools: [{ ...row(4), spool_id: -1, loaded: { printer_id: 0, ams_id: 0, tray_id: 0 }, label: 'AMS-A slot 1' }],
    }
    const { user, onChange, onReread } = show(trays)
    await typeCode(user, 'S-2')
    expect(await screen.findByRole('alert')).toHaveTextContent('S-2 is in no tray of this printer. Load it into a tray, or pick a spool that is loaded.')
    const field = screen.getByLabelText('Spool code')
    await user.clear(field)
    await user.type(field, 'S-4{Enter}')
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([{ slot_id: 1, spool_id: -1 }]))
    expect(onReread).not.toHaveBeenCalled()
  })
})
