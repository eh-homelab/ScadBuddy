import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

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
  })

  it('turns Later off while the range ends at now or later', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
    const { rerender } = render(<TimeRangePicker value={value} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled()
    rerender(<TimeRangePicker value={{ from: '2026-12-01T09:00:00Z', to: '2026-12-01T13:00:00Z' }} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Later' })).toBeDisabled()
  })

  it('shifts later from a range that ended before now', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
    const onChange = vi.fn()
    const past = { from: '2026-12-01T08:00:00Z', to: '2026-12-01T10:00:00Z' }
    render(<TimeRangePicker value={past} onChange={onChange} />)
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: 'Later' }))
    expect(onChange).toHaveBeenCalledWith({ from: '2026-12-01T10:00:00.000Z', to: 'now' })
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

  it('links each error to its input', async () => {
    const { user } = await open()
    const from = screen.getByLabelText('From')
    await user.clear(from)
    await user.type(from, 'nope')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    expect(from).toHaveAttribute('aria-invalid', 'true')
    const msg = screen.getByText('Enter a time like now-6h or 2026-12-01 09:00')
    expect(from.getAttribute('aria-describedby')).toContain(msg.id)
    await user.type(from, 'x')
    expect(screen.queryByText('Enter a time like now-6h or 2026-12-01 09:00')).not.toBeInTheDocument()
  })

  it('ties the order error to both inputs', async () => {
    const { user } = await open()
    const from = screen.getByLabelText('From')
    await user.clear(from)
    await user.type(from, 'now')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    const msg = screen.getByText('From must be before To')
    for (const input of [from, screen.getByLabelText('To')]) {
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input.getAttribute('aria-describedby')).toContain(msg.id)
    }
  })

  it('fills From from the date input', async () => {
    await open()
    fireEvent.change(screen.getByTestId('from-date'), { target: { value: '2026-12-01T09:30' } })
    expect(screen.getByLabelText('From')).toHaveValue('2026-12-01 09:30')
  })

  it('opens the native picker from the calendar button', async () => {
    const showPicker = vi.fn()
    Object.defineProperty(HTMLInputElement.prototype, 'showPicker', { value: showPicker, configurable: true })
    try {
      const { user } = await open()
      await user.click(screen.getByRole('button', { name: 'Pick from date' }))
      expect(showPicker).toHaveBeenCalledTimes(1)
    } finally {
      delete (HTMLInputElement.prototype as { showPicker?: unknown }).showPicker
    }
  })

  it('shows the date input beside the text when the native picker is refused', async () => {
    const showPicker = vi.fn(() => {
      throw new DOMException('Cross origin', 'SecurityError')
    })
    Object.defineProperty(HTMLInputElement.prototype, 'showPicker', { value: showPicker, configurable: true })
    try {
      const { user } = await open()
      await user.click(screen.getByRole('button', { name: 'Pick from date' }))
      const date = screen.getByLabelText('From date')
      expect(date).toHaveAttribute('type', 'datetime-local')
      expect(date).not.toHaveAttribute('aria-hidden')
      expect(date).toHaveFocus()
      fireEvent.change(date, { target: { value: '2026-12-01T09:30' } })
      expect(screen.getByLabelText('From')).toHaveValue('2026-12-01 09:30')
    } finally {
      delete (HTMLInputElement.prototype as { showPicker?: unknown }).showPicker
    }
  })

  it('shows the date input where the browser has no native picker', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Pick to date' }))
    expect(screen.getByLabelText('To date')).toHaveFocus()
  })

  it('scrolls the range in force into view when it opens', async () => {
    const scrolled: Element[] = []
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value(this: Element) {
        scrolled.push(this)
      },
      configurable: true,
    })
    try {
      const user = userEvent.setup()
      render(<TimeRangePicker value={{ from: 'now-90d', to: 'now' }} onChange={vi.fn()} />)
      await user.click(screen.getByRole('button', { name: /Last 90 days/, expanded: false }))
      const list = screen.getByRole('list', { name: 'Quick ranges' })
      expect(scrolled).toContain(within(list).getByRole('button', { name: 'Last 90 days' }))
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })
})

describe('TimeRangePicker with anyTime (#9487)', () => {
  beforeEach(() => localStorage.clear())

  function openAny(v = { from: '', to: '' }) {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(<TimeRangePicker anyTime value={v} onChange={onChange} />)
    return { user, onChange }
  }

  it('offers Any time as a quick range, and keeps an open range out of the recent ones', async () => {
    const { user, onChange } = openAny({ from: 'now-7d', to: 'now' })
    expect(screen.getByRole('button', { name: 'Earlier' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Last 7 days/ }))
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    expect(onChange).toHaveBeenCalledWith({ from: '', to: '' })
    expect(localStorage.getItem('scadbuddy.activity.recentRanges')).toBeNull()
  })

  it('hides the move and zoom buttons while a side is open', () => {
    openAny({ from: '2026-09-27', to: '' })
    expect(screen.getByRole('button', { name: /^Since / })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Earlier' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Zoom out' })).toBeNull()
  })

  it('applies a range with one side left empty', async () => {
    const { user, onChange } = openAny()
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    await user.type(screen.getByLabelText('From'), '2026-09-27')
    await user.click(screen.getByRole('button', { name: 'Apply time range' }))
    expect(onChange).toHaveBeenCalledWith({ from: '2026-09-27', to: '' })
  })
})
