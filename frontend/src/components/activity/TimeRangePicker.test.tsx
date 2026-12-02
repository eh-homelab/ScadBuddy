import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { shiftRange } from '../../lib/timeRange'
import { TimeRangePicker } from './TimeRangePicker'

const value = { from: 'now-7d', to: 'now' }

async function open(onChange = vi.fn(), v = value) {
  const user = userEvent.setup()
  render(<TimeRangePicker value={v} onChange={onChange} />)
  await user.click(screen.getByRole('button', { name: /Last 7 days/, expanded: false }))
  return { user, onChange }
}

describe('TimeRangePicker', () => {
  beforeEach(() => localStorage.clear())

  it('picks a quick range', async () => {
    const { user, onChange } = await open()
    await user.click(screen.getByRole('button', { name: 'Last 6 hours' }))
    expect(onChange).toHaveBeenCalledWith({ from: 'now-6h', to: 'now' })
  })

  it('marks the active quick range', async () => {
    await open()
    expect(within(screen.getByRole('list', { name: 'Quick ranges' })).getByRole('button', { name: 'Last 7 days' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('applies typed times', async () => {
    const { user, onChange } = await open()
    const from = screen.getByLabelText('From')
    const to = screen.getByLabelText('To')
    await user.clear(from)
    await user.type(from, 'now-2h')
    await user.clear(to)
    await user.type(to, 'now')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    expect(onChange).toHaveBeenCalledWith({ from: 'now-2h', to: 'now' })
  })

  it('rejects a bad time', async () => {
    const { user, onChange } = await open()
    const from = screen.getByLabelText('From')
    await user.clear(from)
    await user.type(from, 'nope')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    expect(screen.getByText('Enter a time like now-6h or 2026-12-01 09:00')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('rejects from not before to', async () => {
    const { user, onChange } = await open()
    const from = screen.getByLabelText('From')
    await user.clear(from)
    await user.type(from, 'now')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    expect(screen.getByText('From must be before To')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shifts earlier', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
    const onChange = vi.fn()
    render(<TimeRangePicker value={value} onChange={onChange} />)
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: 'Earlier' }))
    expect(onChange).toHaveBeenCalledWith(shiftRange(value, -1, new Date('2026-12-01T12:00:00Z')))
    vi.useRealTimers()
  })

  it('filters quick ranges', async () => {
    const { user } = await open()
    await user.type(screen.getByRole('searchbox', { name: 'Search quick ranges' }), '90')
    const list = screen.getByRole('list', { name: 'Quick ranges' })
    expect(within(list).getAllByRole('button')).toHaveLength(1)
    expect(within(list).getByRole('button', { name: 'Last 90 days' })).toBeInTheDocument()
  })

  it('remembers a pick', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Last 6 hours' }))
    expect(localStorage.getItem('scadbuddy.activity.recentRanges')).toContain('now-6h')
  })
})
