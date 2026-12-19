import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlateDocument } from '../../api/plateDocument'
import { PlateViewport } from './PlateViewport'

// jsdom has no WebGL: the scene is left out, and only the viewport's box drag is drawn.
vi.mock('@react-three/fiber', () => ({
  Canvas: () => <div data-testid="canvas" />,
  useLoader: Object.assign(() => null, { clear: () => {} }),
  useThree: () => null,
}))
vi.mock('@react-three/drei', () => ({ Html: () => null, OrbitControls: () => null }))

const DOC = { plates: [], objects: {}, parts: {}, groups: {}, filaments: [], process_overrides: {} } as unknown as PlateDocument

function renderViewport() {
  render(
    <PlateViewport
      doc={DOC}
      objects={[]}
      selected={new Set()}
      mode="object"
      onPick={() => {}}
      onBox={() => {}}
      onMiss={() => {}}
      background="#000"
    />,
  )
  return screen.getByTestId('plate-viewport')
}

const drawnBox = (viewport: HTMLElement) => viewport.querySelector('[aria-hidden]')

describe('PlateViewport box drag (#10793)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('captures the pointer while a box is drawn, so a release outside still ends it', () => {
    const viewport = renderViewport()
    const capture = vi.fn()
    const release = vi.fn()
    viewport.setPointerCapture = capture
    viewport.releasePointerCapture = release
    viewport.hasPointerCapture = () => capture.mock.calls.length > release.mock.calls.length

    fireEvent.pointerDown(viewport, { shiftKey: true, button: 0, pointerId: 7, clientX: 10, clientY: 10 })
    expect(capture).toHaveBeenCalledWith(7)
    expect(drawnBox(viewport)).not.toBeNull()

    fireEvent.pointerUp(viewport, { pointerId: 7, clientX: 90, clientY: 90 })
    expect(release).toHaveBeenCalledWith(7)
    expect(drawnBox(viewport)).toBeNull()
  })

  it('drops the box when the pointer is cancelled', () => {
    const viewport = renderViewport()
    viewport.setPointerCapture = vi.fn()
    viewport.hasPointerCapture = () => false

    fireEvent.pointerDown(viewport, { shiftKey: true, button: 0, pointerId: 3, clientX: 10, clientY: 10 })
    expect(drawnBox(viewport)).not.toBeNull()
    fireEvent.pointerCancel(viewport, { pointerId: 3 })
    expect(drawnBox(viewport)).toBeNull()
  })

  it('captures nothing for a plain drag, which turns the view', () => {
    const viewport = renderViewport()
    const capture = vi.fn()
    viewport.setPointerCapture = capture
    fireEvent.pointerDown(viewport, { button: 0, pointerId: 1, clientX: 10, clientY: 10 })
    expect(capture).not.toHaveBeenCalled()
    expect(drawnBox(viewport)).toBeNull()
  })
})
