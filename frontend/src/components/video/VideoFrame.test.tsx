import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VideoFrame } from './VideoFrame'

/** jsdom lays nothing out: the picture's box is 400 x 225 at the page's origin. */
function show(children = <video />) {
  const view = render(
    <VideoFrame label="Live camera of Spare" overlay={<span>WebRTC</span>} data-testid="player">
      {children}
    </VideoFrame>,
  )
  const viewport = screen.getByTestId('video-viewport')
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, width: 400, height: 225, right: 400, bottom: 225, x: 0, y: 0, toJSON: () => ({}),
  })
  // jsdom's `setPointerCapture` throws for a pointer that no real input made active.
  viewport.setPointerCapture = () => {}
  return { ...view, viewport, frame: screen.getByRole('group', { name: 'Live camera of Spare' }) }
}

function view(): { x: number; y: number; scale: number } {
  const style = screen.getByTestId('video-stage').style.transform
  // jsdom writes a `translate` whose y is 0 without it.
  const [, x, y] = /translate\((-?[\d.]+)px(?:, (-?[\d.]+)px)?\)/.exec(style)!
  return { x: Number(x), y: Number(y ?? 0), scale: Number(/scale\(([\d.]+)\)/.exec(style)![1]) }
}

/** Whether the page keeps the event: nothing prevented its default. */
const pageScrolls = (viewport: HTMLElement, init: WheelEventInit) => fireEvent.wheel(viewport, { clientX: 200, clientY: 112, ...init })

describe('VideoFrame zoom (#11644)', () => {
  it('leaves a plain wheel to the page until the picture is pressed or zoomed', () => {
    const { viewport } = show()
    expect(pageScrolls(viewport, { deltaY: -200 })).toBe(true)
    expect(view().scale).toBe(1)

    expect(pageScrolls(viewport, { deltaY: -200, ctrlKey: true })).toBe(false)
    const zoomed = view().scale
    expect(zoomed).toBeGreaterThan(1)
    // Zoomed, the plain wheel is the picture's.
    expect(pageScrolls(viewport, { deltaY: -200 })).toBe(false)
    expect(view().scale).toBeGreaterThan(zoomed)
    pageScrolls(viewport, { deltaY: 9000 })
    expect(view().scale).toBe(1)
    expect(pageScrolls(viewport, { deltaY: -200 })).toBe(true)

    fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, pointerType: 'mouse' })
    fireEvent.pointerUp(viewport, { pointerId: 1, pointerType: 'mouse' })
    expect(pageScrolls(viewport, { deltaY: -200 })).toBe(false)
  })

  it('lets one finger scroll the page over the whole picture, and moves a zoomed one', () => {
    const { viewport } = show()
    expect(viewport.style.touchAction).toBe('pan-x pan-y')
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(viewport.style.touchAction).toBe('none')
  })

  it('zooms on a double tap about the finger, and back on the next, without the browser’s dblclick', () => {
    const { viewport } = show()
    const doubleTap = (x: number, y: number) => {
      for (const _ of [1, 2]) {
        fireEvent.pointerDown(viewport, { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y })
        fireEvent.pointerUp(viewport, { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y })
      }
      fireEvent.doubleClick(viewport, { clientX: x, clientY: y })
    }
    doubleTap(300, 112.5)
    expect(view()).toEqual({ x: -150, y: 0, scale: 2.5 })
    doubleTap(300, 112.5)
    expect(view()).toEqual({ x: 0, y: 0, scale: 1 })
  })

  it('zooms with two fingers about their middle, and moves with them', () => {
    const { viewport } = show()
    const finger = (pointerId: number, clientX: number, clientY = 112.5) => ({ pointerId, pointerType: 'touch', clientX, clientY })
    fireEvent.pointerDown(viewport, finger(1, 150))
    fireEvent.pointerDown(viewport, finger(2, 250))
    fireEvent.pointerMove(viewport, finger(1, 100))
    fireEvent.pointerMove(viewport, finger(2, 300))
    // Twice as far apart, about the picture's centre.
    expect(view()).toEqual({ x: 0, y: 0, scale: 2 })
    fireEvent.pointerMove(viewport, finger(1, 140))
    fireEvent.pointerMove(viewport, finger(2, 340))
    expect(view()).toEqual({ x: 40, y: 0, scale: 2 })
    fireEvent.pointerUp(viewport, finger(1, 140))
    fireEvent.pointerUp(viewport, finger(2, 340))
    expect(view().scale).toBe(2)
  })

  it('holds a narrow camera’s letterboxed picture at its own edge once its size is known', () => {
    const { viewport, container } = show()
    const video = container.querySelector('video')!
    fireEvent.doubleClick(viewport, { clientX: 400, clientY: 112.5 })
    expect(view().x).toBe(-300)
    // 4:3 in a 16:9 box: 300 px wide at 1x, 750 px at 2.5x, so 175 px to each side.
    Object.defineProperties(video, { videoWidth: { value: 400 }, videoHeight: { value: 300 } })
    fireEvent(video, new Event('resize'))
    expect(view().x).toBe(-175)
  })

  it('keeps the overlay out of the zoomed stage', () => {
    show()
    expect(screen.getByTestId('video-stage')).not.toContainElement(screen.getByText('WebRTC'))
  })

  it('has the zoom’s other buttons only while zoomed, and gives the focus back to the frame', async () => {
    const user = userEvent.setup()
    const { frame } = show()
    expect(screen.queryByRole('button', { name: 'Zoom out' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByRole('button', { name: 'Show the whole picture, zoomed to 150%' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Zoom out' }))
    expect(screen.queryByRole('button', { name: 'Zoom out' })).toBeNull()
    expect(frame).toHaveFocus()
  })

  it('zooms, moves and resets with keys while the focus is in the frame, and only then', async () => {
    const user = userEvent.setup()
    const { frame } = show()
    await user.keyboard('+')
    expect(view().scale).toBe(1)

    frame.focus()
    // Not zoomed, an arrow is the page's.
    expect(fireEvent.keyDown(frame, { key: 'ArrowRight' })).toBe(true)
    await user.keyboard('++')
    expect(view().scale).toBe(2.25)
    await user.keyboard('{ArrowRight}{ArrowDown}')
    expect(view()).toMatchObject({ x: -40, y: -40 })
    await user.keyboard('-')
    expect(view().scale).toBe(1.5)
    await user.keyboard('0')
    expect(view()).toEqual({ x: 0, y: 0, scale: 1 })
    // A shortcut of the browser's stays its own.
    expect(fireEvent.keyDown(frame, { key: '+', ctrlKey: true })).toBe(true)
  })
})

describe('VideoFrame in a narrow place (#11644)', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(144)
  })
  afterEach(() => vi.restoreAllMocks())

  it('has full screen but no zoom', async () => {
    const user = userEvent.setup()
    const { frame, viewport } = show()
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull()
    fireEvent.doubleClick(viewport, { clientX: 200, clientY: 112 })
    frame.focus()
    await user.keyboard('+')
    expect(view().scale).toBe(1)
  })
})

describe('VideoFrame full screen (#11644)', () => {
  const popover = { show: vi.fn(), attribute: '' }
  beforeEach(() => {
    popover.show.mockReset()
    HTMLElement.prototype.showPopover = function (this: HTMLElement) {
      popover.attribute = this.getAttribute('popover') ?? ''
      popover.show(this)
    }
  })

  it('covers the window where the browser refuses full screen, keeps the same picture and its place, and leaves on Escape', async () => {
    const user = userEvent.setup()
    const { frame, container } = show()
    const video = container.querySelector('video')
    Object.defineProperty(frame.parentElement!, 'offsetHeight', { value: 225 })
    await user.click(screen.getByRole('button', { name: 'Zoom in' }))
    await user.click(screen.getByRole('button', { name: 'Full screen' }))
    expect(frame).toHaveAttribute('data-fullscreen', 'window')
    expect(popover.show).toHaveBeenCalledWith(frame)
    expect(popover.attribute).toBe('manual')
    expect(frame.parentElement!.style.height).toBe('225px')
    expect(container.querySelector('video')).toBe(video)
    expect(view().scale).toBe(1.5)
    expect(screen.getByText('WebRTC')).toBeInTheDocument()
    // Nothing scrolls behind it: the plain wheel and one finger are the picture's.
    expect(screen.getByTestId('video-viewport').style.touchAction).toBe('none')

    await user.keyboard('{Escape}')
    expect(frame).not.toHaveAttribute('data-fullscreen')
    expect(frame).not.toHaveAttribute('popover')
    expect(container.querySelector('video')).toBe(video)
  })

  it('takes the frame, not the video, full screen with F', async () => {
    const user = userEvent.setup()
    const { frame } = show()
    const request = vi.fn(() => Promise.resolve())
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true })
    frame.requestFullscreen = request
    try {
      frame.focus()
      await user.keyboard('f')
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      Reflect.deleteProperty(document, 'fullscreenEnabled')
    }
  })
})
