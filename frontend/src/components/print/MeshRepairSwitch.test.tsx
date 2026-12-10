import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ColourMatchSwitch } from './ColourMatchSwitch'
import {
  MESH_REPAIR_OFF_TEXT,
  MESH_REPAIR_ON_TEXT,
  MESH_REPAIR_PENDING_TEXT,
  MeshRepairSwitch,
} from './MeshRepairSwitch'

const REPORT = {
  changed: true,
  skipped: null,
  summary: '2 loose pieces removed; 0.010 mm trimmed at the bed',
  objects: [],
}

describe('MeshRepairSwitch (#10166)', () => {
  it('is off until switched on, and says the file is sliced as it is', async () => {
    const onChange = vi.fn()
    render(<MeshRepairSwitch checked={false} onChange={onChange} report={REPORT} />)
    expect(screen.getByRole('switch', { name: 'Repair the mesh' })).not.toBeChecked()
    expect(screen.getByText(MESH_REPAIR_OFF_TEXT)).toBeInTheDocument()
    // A report of an earlier check is not shown for a switch that is off.
    expect(screen.queryByTestId('mesh-repair-report')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('switch', { name: 'Repair the mesh' }))
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('lists what the repair changes in this file once the check has answered', () => {
    const { rerender } = render(<MeshRepairSwitch checked onChange={vi.fn()} />)
    expect(screen.getByText(MESH_REPAIR_ON_TEXT)).toBeInTheDocument()
    expect(screen.queryByTestId('mesh-repair-report')).not.toBeInTheDocument()
    rerender(<MeshRepairSwitch checked onChange={vi.fn()} report={REPORT} />)
    const items = screen.getAllByRole('listitem').map((item) => item.textContent)
    expect(items).toEqual(['2 loose pieces removed', '0.010 mm trimmed at the bed'])
  })

  it('says the repair still runs until the check has its report, only while on', () => {
    const { rerender } = render(<MeshRepairSwitch checked onChange={vi.fn()} pending />)
    expect(screen.getByRole('status')).toHaveTextContent(MESH_REPAIR_PENDING_TEXT)
    rerender(<MeshRepairSwitch checked onChange={vi.fn()} report={REPORT} />)
    expect(screen.queryByTestId('mesh-repair-pending')).not.toBeInTheDocument()
    expect(screen.getByTestId('mesh-repair-report')).toBeInTheDocument()
    rerender(<MeshRepairSwitch checked={false} onChange={vi.fn()} pending />)
    expect(screen.queryByTestId('mesh-repair-pending')).not.toBeInTheDocument()
  })

  it('shows how long the repair has run and promises no time (#10194)', () => {
    vi.useFakeTimers()
    try {
      const { rerender } = render(<MeshRepairSwitch checked onChange={vi.fn()} pending />)
      expect(MESH_REPAIR_PENDING_TEXT).not.toMatch(/minute|second/)
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 0:00')
      act(() => void vi.advanceTimersByTime(75_000))
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 1:15')
      // Not in the status: a screen reader is not told each second.
      expect(screen.getByRole('status')).not.toHaveTextContent('Running for')
      rerender(<MeshRepairSwitch checked onChange={vi.fn()} report={REPORT} />)
      expect(screen.queryByTestId('mesh-repair-elapsed')).not.toBeInTheDocument()
      rerender(<MeshRepairSwitch checked onChange={vi.fn()} pending />)
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 0:00')
    } finally {
      vi.useRealTimers()
    }
  })

  it("counts on from the time the repair's run has run already, and follows a newer value (#10194)", () => {
    vi.useFakeTimers()
    try {
      // A dialog opened again while the same run goes on: not back to 0:00.
      const { rerender } = render(<MeshRepairSwitch checked onChange={vi.fn()} pending runningSeconds={95.4} />)
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 1:35')
      act(() => void vi.advanceTimersByTime(10_000))
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 1:45')
      // The next check says the run's time again: the count takes it.
      rerender(<MeshRepairSwitch checked onChange={vi.fn()} pending runningSeconds={108} />)
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 1:48')
      act(() => void vi.advanceTimersByTime(2_000))
      expect(screen.getByTestId('mesh-repair-elapsed')).toHaveTextContent('Running for 1:50')
    } finally {
      vi.useRealTimers()
    }
  })

  it('lays out its help as "Wait for the right colour" does: under the label', () => {
    render(<MeshRepairSwitch checked onChange={vi.fn()} />)
    render(<ColourMatchSwitch value onChange={vi.fn()} />)
    const repair = document.getElementById('print-mesh-repair-help')!
    const colour = document.getElementById('print-colour-match-help')!
    expect(repair.parentElement!.className).toBe(colour.parentElement!.className)
    expect(repair.className).toBe(colour.className)
  })
})
