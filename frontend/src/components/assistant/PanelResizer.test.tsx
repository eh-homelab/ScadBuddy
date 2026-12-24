import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { PanelResizer } from './PanelResizer'
import { PANEL_DEFAULT, PANEL_MIN, widthStyle } from './panelWidth'

/** The shell's row: a page and the panel in 1400 px, of which the panel may take 1000. */
function Row({ first = PANEL_DEFAULT, onResize }: { first?: number; onResize?: (width: number) => void }) {
  const [panel, setPanel] = useState<HTMLElement | null>(null)
  const [width, setWidth] = useState(first)
  return (
    <div
      ref={(row) => {
        if (row) Object.defineProperty(row, 'clientWidth', { configurable: true, value: 1400 })
      }}
    >
      <aside ref={setPanel} id="panel">
        <PanelResizer
          panel={panel}
          width={width}
          onResize={(next) => {
            setWidth(next)
            onResize?.(next)
          }}
        />
      </aside>
    </div>
  )
}

const edge = () => screen.getByRole('separator', { name: 'Resize the assistant' })
const panel = () => screen.getByRole('complementary')

describe('the assistant panel’s edge (#11491)', () => {
  it('names itself, the panel it sizes and its bounds', () => {
    render(<Row />)
    expect(edge()).toHaveAttribute('aria-orientation', 'vertical')
    expect(edge()).toHaveAttribute('aria-controls', 'panel')
    expect(edge()).toHaveAttribute('aria-valuemin', String(PANEL_MIN))
    expect(edge()).toHaveAttribute('aria-valuemax', '1000')
    expect(edge()).toHaveAttribute('aria-valuenow', String(PANEL_DEFAULT))
  })

  it('widens as it is dragged left, on the panel itself, and reports the width once it is let go', () => {
    const onResize = vi.fn()
    render(<Row onResize={onResize} />)
    fireEvent.pointerDown(edge(), { button: 0, pointerId: 1, clientX: 1000 })
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 900 })
    expect(panel().style.getPropertyValue('--assistant-width')).toBe(widthStyle(480))
    expect(edge()).toHaveAttribute('aria-valuenow', '480')
    // Past the widest: held there.
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 100 })
    expect(edge()).toHaveAttribute('aria-valuenow', '1000')
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 880 })
    expect(onResize).not.toHaveBeenCalled()
    fireEvent.pointerUp(edge(), { pointerId: 1 })
    expect(onResize.mock.calls).toEqual([[500]])
    // Let go: moving over it changes nothing.
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 700 })
    expect(edge()).toHaveAttribute('aria-valuenow', '500')
  })

  it('keeps the saved width when a drag ends where it began, or another button is pressed', () => {
    const onResize = vi.fn()
    render(<Row onResize={onResize} />)
    fireEvent.pointerDown(edge(), { button: 0, pointerId: 1, clientX: 1000 })
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 950 })
    fireEvent.pointerMove(edge(), { pointerId: 1, clientX: 1000 })
    fireEvent.pointerUp(edge(), { pointerId: 1 })
    expect(panel().style.getPropertyValue('--assistant-width')).toBe(widthStyle(PANEL_DEFAULT))
    fireEvent.pointerDown(edge(), { button: 2, pointerId: 2, clientX: 1000 })
    fireEvent.pointerMove(edge(), { pointerId: 2, clientX: 900 })
    fireEvent.pointerUp(edge(), { pointerId: 2 })
    expect(onResize).not.toHaveBeenCalled()
  })

  it('moves with the keys, and goes back to the first width on a double click', async () => {
    const user = userEvent.setup()
    render(<Row />)
    edge().focus()
    await user.keyboard('{ArrowLeft}')
    expect(edge()).toHaveAttribute('aria-valuenow', '396')
    await user.keyboard('{Shift>}{ArrowLeft}{/Shift}')
    expect(edge()).toHaveAttribute('aria-valuenow', '460')
    await user.keyboard('{ArrowRight}')
    expect(edge()).toHaveAttribute('aria-valuenow', '444')
    await user.keyboard('{End}')
    expect(edge()).toHaveAttribute('aria-valuenow', '1000')
    await user.keyboard('{Home}')
    expect(edge()).toHaveAttribute('aria-valuenow', String(PANEL_MIN))
    await user.dblClick(edge())
    expect(edge()).toHaveAttribute('aria-valuenow', String(PANEL_DEFAULT))
  })
})
