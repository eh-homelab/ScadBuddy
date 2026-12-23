import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { choose, optionsOf } from '../../test/select'
import { NozzleStep } from './NozzleStep'
import { PlateStep } from './PlateStep'
import { processLabel } from './processLabel'
import { OWN_PROCESSES_OFF_TEXT, QualityStep } from './QualityStep'

const installed = [
  { size: '0.2', flow: 'standard' as const, count: 1 },
  { size: '0.4', flow: 'high_flow' as const, count: 2 },
]

// Spec 2026-09-27 §4.1: mixed nozzle sizes are ALWAYS a server-side error, so there is one size
// radiogroup for both sides; only flow (Standard/High Flow) is per-side. Both steps are
// Advanced-only (#768), so neither takes a mode.
describe('NozzleStep', () => {
  // #2166 — only the sizes the printer has, and the one chosen.
  it('offers only installed sizes and warns on a chosen one that is not', () => {
    render(
      <NozzleStep sizes={['0.2', '0.4', '0.6', '0.8']} installed={installed}
        value={[{ size: '0.8', flow: 'standard' }, { size: '0.8', flow: 'standard' }]} onChange={vi.fn()} />,
    )
    expect(screen.getByRole('radio', { name: /0\.2 mm/i })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: /0\.6 mm/i })).toBeNull()
    expect(screen.getByText(/No 0\.8 mm nozzle is installed/i)).toBeInTheDocument()
  })

  it('sets one size for both sides', () => {
    const onChange = vi.fn()
    render(
      <NozzleStep sizes={['0.2', '0.4']} installed={installed}
        value={[{ size: '0.4', flow: 'standard' }, { size: '0.4', flow: 'standard' }]} onChange={onChange} />,
    )
    fireEvent.click(screen.getByRole('radio', { name: /0\.2 mm/i }))
    expect(onChange).toHaveBeenLastCalledWith([
      { size: '0.2', flow: 'standard' }, { size: '0.2', flow: 'standard' },
    ])
  })

  it('offers Standard/High Flow per side, with no per-side size, and no longer says High Flow slices as Standard (#484)', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <NozzleStep sizes={['0.2', '0.4']} installed={installed}
        value={[{ size: '0.4', flow: 'standard' }, { size: '0.4', flow: 'standard' }]} onChange={onChange} />,
    )
    fireEvent.click(screen.getByRole('radio', { name: /left.*high flow/i }))
    expect(onChange).toHaveBeenLastCalledWith([
      { size: '0.4', flow: 'high_flow' }, { size: '0.4', flow: 'standard' },
    ])
    expect(screen.queryByRole('combobox', { name: /nozzle size/i })).toBeNull()

    rerender(
      <NozzleStep sizes={['0.2', '0.4']} installed={installed}
        value={[{ size: '0.4', flow: 'high_flow' }, { size: '0.4', flow: 'standard' }]} onChange={onChange} />,
    )
    expect(screen.getByRole('radio', { name: /left.*high flow/i })).toBeChecked()
    expect(screen.queryByText(/slices this as Standard flow/)).toBeNull()
  })

  it('offers one flow, set on every entry, for a printer with one extruder', () => {
    const onChange = vi.fn()
    render(
      <NozzleStep sizes={['0.2', '0.4']} installed={installed} oneExtruder
        value={[{ size: '0.4', flow: 'standard' }, { size: '0.4', flow: 'standard' }]} onChange={onChange} />,
    )
    expect(screen.queryByRole('radio', { name: /left|right/i })).toBeNull()
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Nozzle flow' })).getByRole('radio', { name: /high flow/i }))
    expect(onChange).toHaveBeenLastCalledWith([
      { size: '0.4', flow: 'high_flow' }, { size: '0.4', flow: 'high_flow' },
    ])
  })
})

describe('QualityStep', () => {
  const tiers = [
    { tier: 'fine' as const, process_name: '0.08mm High Quality @BBL H2C 0.2 nozzle' },
    { tier: 'standard' as const, process_name: '0.10mm Standard @BBL H2C 0.2 nozzle' },
    { tier: 'draft' as const, process_name: '0.12mm Balanced Quality @BBL H2C 0.2 nozzle' },
  ]

  it('lists every process, preselecting the tier', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<QualityStep size="0.2" tiers={tiers} tier="fine" processName={null}
      processes={tiers.map((t) => t.process_name)} ownProcesses={[]} ownApplied onChange={onChange} />)
    const select = screen.getByRole('combobox', { name: /process/i })
    expect(select).toHaveTextContent('0.08mm High Quality @BBL H2C 0.2 nozzle')
    await choose(user, select, '0.10mm Standard @BBL H2C 0.2 nozzle')
    expect(onChange).toHaveBeenLastCalledWith({
      tier: null, processName: '0.10mm Standard @BBL H2C 0.2 nozzle',
    })
  })

  it('clears a process this size does not offer, falling back to the tier', () => {
    // Final review 6: a remembered process from another size, or one Bambuddy no
    // longer lists, must not be sent unseen.
    const onChange = vi.fn()
    render(<QualityStep size="0.2" tiers={tiers} tier={null}
      processName="0.20mm Standard @BBL H2C" processes={tiers.map((t) => t.process_name)}
      ownProcesses={[]} ownApplied onChange={onChange} />)
    expect(onChange).toHaveBeenCalledWith({ tier: 'standard', processName: null })
  })

  it('drops a remembered ScadBuddy process this size does not offer when only its own list is read', () => {
    const onChange = vi.fn()
    render(<QualityStep size="0.2" tiers={tiers} tier={null} processName="sb-7" processes={[]}
      ownProcesses={[{ ref: 'sb-8', name: 'Other' }]} ownApplied onChange={onChange} />)
    expect(onChange).toHaveBeenCalledWith({ tier: 'standard', processName: null })
  })

  it('leaves a listed process alone, and waits for the list before judging', () => {
    const onChange = vi.fn()
    const { rerender } = render(<QualityStep size="0.2" tiers={tiers} tier={null}
      processName="0.08mm High Quality @BBL H2C 0.2 nozzle" processes={[]} ownProcesses={[]} ownApplied
      onChange={onChange} />)
    rerender(<QualityStep size="0.2" tiers={tiers} tier={null}
      processName="0.08mm High Quality @BBL H2C 0.2 nozzle"
      processes={tiers.map((t) => t.process_name)} ownProcesses={[]} ownApplied onChange={onChange} />)
    expect(onChange).not.toHaveBeenCalled()
  })

  // #9991 Ruling 3: a ScadBuddy process preset is chosen by its `sb-<id>` ref.
  it("offers ScadBuddy's processes beside Bambu's and sends the ref", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<QualityStep size="0.2" tiers={tiers} tier="standard" processName={null}
      processes={tiers.map((t) => t.process_name)} ownProcesses={[{ ref: 'sb-7', name: 'Mine 0.2' }]} ownApplied
      onChange={onChange} />)
    const select = screen.getByRole('combobox', { name: /process/i })
    await user.click(select)
    const bambu = await screen.findByRole('group', { name: 'Bambu' })
    expect(within(bambu).getAllByRole('option').map((option) => option.textContent)).toEqual(
      tiers.map((t) => t.process_name),
    )
    const own = screen.getByRole('group', { name: 'ScadBuddy' })
    expect(within(own).getAllByRole('option').map((option) => option.textContent)).toEqual(['Mine 0.2'])
    await user.click(within(own).getByRole('option', { name: 'Mine 0.2' }))
    expect(onChange).toHaveBeenLastCalledWith({ tier: null, processName: 'sb-7' })
    expect(screen.queryByText(OWN_PROCESSES_OFF_TEXT)).toBeNull()
  })

  // #9991 Review Focus 2: the ref stays, the name moves with a rename.
  it('shows a chosen ScadBuddy process by its name', () => {
    const onChange = vi.fn()
    const own = [{ ref: 'sb-7', name: 'Renamed' }]
    render(<QualityStep size="0.2" tiers={tiers} tier={null} processName="sb-7"
      processes={tiers.map((t) => t.process_name)} ownProcesses={own} ownApplied onChange={onChange} />)
    expect(screen.getByRole('combobox', { name: /process/i })).toHaveTextContent('Renamed')
    expect(onChange).not.toHaveBeenCalled()
    expect(processLabel('sb-7', own)).toBe('Renamed')
    expect(processLabel('0.20mm Standard @BBL H2C', own)).toBe('0.20mm Standard @BBL H2C')
    expect(processLabel(null, own)).toBeNull()
  })

  // #9991 Review Focus 1: Bambuddy's path cannot apply one, so the step falls back to the
  // tier, says which process it dropped, and never sends the ref.
  it('says a remembered ScadBuddy process is not applied when Bambuddy slices', () => {
    const onChange = vi.fn()
    const props = {
      size: '0.2', tiers, processes: tiers.map((t) => t.process_name), ownProcesses: [], ownApplied: false, onChange,
    }
    const { rerender } = render(<QualityStep {...props} tier={null} processName="sb-7" />)
    expect(onChange).toHaveBeenCalledWith({ tier: 'standard', processName: null })
    rerender(<QualityStep {...props} tier="standard" processName={null} />)
    expect(screen.getByText(OWN_PROCESSES_OFF_TEXT)).toBeInTheDocument()
    expect(
      screen.getByText('The remembered process sb-7 is not applied here, so this print uses the standard tier.'),
    ).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalledWith(expect.objectContaining({ processName: 'sb-7' }))
    expect(screen.getByRole('combobox', { name: /process/i })).toHaveTextContent('0.10mm Standard @BBL H2C 0.2 nozzle')
  })

  // #9991 review: a preset for another nozzle size is named from every size's list.
  it('names a remembered ScadBuddy process of another nozzle size', () => {
    const onChange = vi.fn()
    const props = {
      size: '0.2', tiers, processes: tiers.map((t) => t.process_name), ownProcesses: [], ownApplied: true,
      allOwnProcesses: [{ ref: 'sb-9', name: 'Mine for 0.4' }], onChange,
    }
    const { rerender } = render(<QualityStep {...props} tier={null} processName="sb-9" />)
    expect(onChange).toHaveBeenCalledWith({ tier: 'standard', processName: null })
    rerender(<QualityStep {...props} tier="standard" processName={null} />)
    expect(
      screen.getByText('The remembered process Mine for 0.4 is not applied here, so this print uses the standard tier.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(OWN_PROCESSES_OFF_TEXT)).toBeNull()
  })

  // #9991 review: the note names the dropped process only while the fallback's tier stands.
  it('drops the note once the tier or the process changes outside the step', () => {
    const props = {
      size: '0.2', tiers, processes: tiers.map((t) => t.process_name), ownProcesses: [], ownApplied: false,
      onChange: vi.fn(),
    }
    const note = /The remembered process sb-7 is not applied here/
    const { rerender } = render(<QualityStep {...props} tier={null} processName="sb-7" />)
    rerender(<QualityStep {...props} tier="standard" processName={null} />)
    expect(screen.getByText(note)).toBeInTheDocument()
    rerender(<QualityStep {...props} tier="fine" processName={null} />)
    expect(screen.queryByText(note)).toBeNull()
    rerender(<QualityStep {...props} tier="standard" processName={null} />)
    expect(screen.queryByText(note)).toBeNull()

    // A process chosen elsewhere (a size change, the agent) ends it too.
    rerender(<QualityStep {...props} tier={null} processName="sb-7" />)
    rerender(<QualityStep {...props} tier="standard" processName={null} />)
    expect(screen.getByText(note)).toBeInTheDocument()
    rerender(<QualityStep {...props} tier={null} processName="0.10mm Standard @BBL H2C 0.2 nozzle" />)
    rerender(<QualityStep {...props} tier="standard" processName={null} />)
    expect(screen.queryByText(note)).toBeNull()
  })

  it('shows no ScadBuddy group when there are none', async () => {
    const user = userEvent.setup()
    render(<QualityStep size="0.2" tiers={tiers} tier="standard" processName={null}
      processes={tiers.map((t) => t.process_name)} ownProcesses={[]} ownApplied onChange={vi.fn()} />)
    await user.click(screen.getByRole('combobox', { name: /process/i }))
    expect(await screen.findByRole('group', { name: 'Bambu' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'ScadBuddy' })).toBeNull()
    expect(screen.queryByText(OWN_PROCESSES_OFF_TEXT)).toBeNull()
    expect(screen.queryByText(/The remembered process/)).toBeNull()
  })
})

describe('PlateStep', () => {
  it('names the last plate as a guess and reminds to swap when it differs', () => {
    render(<PlateStep bedTypes={['Textured PEI Plate', 'Cool Plate']} value="Cool Plate"
      lastBedType="Textured PEI Plate" printerName="H2C" onChange={vi.fn()} />)
    expect(screen.getByText(/Last print used: Textured PEI Plate/)).toBeInTheDocument()
    expect(screen.getByText(/Swap to Cool Plate before this starts/)).toBeInTheDocument()
  })

  it('falls back to "printer" when no printer is named yet, the way hardware.py does', () => {
    // Fix round 1, important #1: printerName can be null before a printer is chosen;
    // it must read as a sentence ("The printer's…"), never "The 's…".
    render(<PlateStep bedTypes={['Textured PEI Plate', 'Cool Plate']} value="Cool Plate"
      lastBedType="Textured PEI Plate" printerName={null} onChange={vi.fn()} />)
    expect(screen.getByText(/The printer's last print used Textured PEI Plate\./)).toBeInTheDocument()
  })

  it("names each plate by Bambu Studio's label, and a remembered one outside the list as it is (#2366)", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <PlateStep
        bedTypes={['Cool Plate', 'Textured PEI Plate', 'Supertack Plate']}
        labels={{ 'Textured PEI Plate': 'Textured PEI Plate', 'Supertack Plate': 'Bambu Cool Plate SuperTack' }}
        value="Cool Plate"
        lastBedType={null}
        printerName="H2C"
        onChange={onChange}
      />,
    )
    const select = screen.getByRole('combobox', { name: 'Plate' })
    expect(await optionsOf(user, select)).toEqual(['Cool Plate', 'Textured PEI Plate', 'Bambu Cool Plate SuperTack'])
    await choose(user, select, 'Bambu Cool Plate SuperTack')
    expect(onChange).toHaveBeenLastCalledWith('Supertack Plate')
  })
})
