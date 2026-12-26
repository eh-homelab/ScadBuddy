import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { VideoFile } from './VideoFile'
import { clockText } from './usePlayback'

/** jsdom plays nothing: a `<video>` whose play, pause and time are kept as a browser keeps them. */
function playable(video: HTMLVideoElement, seconds: number) {
  let paused = true
  let at = 0
  Object.defineProperties(video, {
    paused: { configurable: true, get: () => paused },
    ended: { configurable: true, get: () => at >= seconds },
    duration: { configurable: true, get: () => seconds },
    readyState: { configurable: true, get: () => 4 },
    currentTime: {
      configurable: true,
      get: () => at,
      set: (to: number) => {
        at = to
        fireEvent(video, new Event('timeupdate'))
        fireEvent(video, new Event('seeked'))
      },
    },
  })
  video.play = vi.fn(() => {
    paused = false
    fireEvent(video, new Event('play'))
    return Promise.resolve()
  })
  video.pause = vi.fn(() => {
    paused = true
    fireEvent(video, new Event('pause'))
  })
  fireEvent(video, new Event('loadedmetadata'))
  return video
}

function show(seconds = 125) {
  const view = render(<VideoFile src="/timelapse.mp4" label="Timelapse of Nova" />)
  const frame = screen.getByRole('group', { name: 'Timelapse of Nova' })
  const video = playable(view.container.querySelector('video')!, seconds)
  const viewport = screen.getByTestId('video-viewport')
  viewport.setPointerCapture = () => {}
  return { frame, video, viewport, controls: within(screen.getByRole('group', { name: 'Playback' })) }
}

describe('clockText', () => {
  it('writes minutes, and hours from an hour on', () => {
    expect(clockText(0)).toBe('0:00')
    expect(clockText(65.9)).toBe('1:05')
    expect(clockText(3725)).toBe('1:02:05')
  })
})

describe('the controls of a timelapse (#11644)', () => {
  beforeEach(() => vi.restoreAllMocks())

  it('plays and pauses with its button, a click on the picture and Space, and reads the time', async () => {
    const user = userEvent.setup()
    const { frame, video, viewport, controls } = show()
    expect(video).not.toHaveAttribute('controls')
    expect(video).toHaveAttribute('preload', 'metadata')
    expect(screen.getByTestId('video-time')).toHaveTextContent('0:00 / 2:05')

    await user.click(controls.getByRole('button', { name: 'Play' }))
    expect(video.paused).toBe(false)
    await user.click(viewport)
    expect(video.paused).toBe(true)
    frame.focus()
    await user.keyboard(' ')
    expect(video.paused).toBe(false)
    expect(controls.getByRole('button', { name: 'Pause' })).toBeInTheDocument()

    act(() => {
      video.currentTime = 61
    })
    expect(controls.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-valuetext', '1:01 of 2:05')
  })

  it('takes neither a drag nor a tap for a click', () => {
    const { video, viewport } = show()
    fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, pointerType: 'mouse', clientX: 10, clientY: 10 })
    fireEvent.pointerMove(viewport, { pointerId: 1, pointerType: 'mouse', clientX: 60, clientY: 10 })
    fireEvent.pointerUp(viewport, { pointerId: 1, pointerType: 'mouse', clientX: 60, clientY: 10 })
    fireEvent.click(viewport)
    fireEvent.pointerDown(viewport, { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10 })
    fireEvent.pointerUp(viewport, { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10 })
    fireEvent.click(viewport)
    expect(video.play).not.toHaveBeenCalled()
  })

  it('seeks with the arrows while the whole picture shows, and moves a zoomed one instead', async () => {
    const user = userEvent.setup()
    const { frame, video } = show()
    frame.focus()
    await user.keyboard('{ArrowRight}{ArrowRight}')
    expect(video.currentTime).toBe(10)
    await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}')
    expect(video.currentTime).toBe(0)
    await user.keyboard('+{ArrowRight}')
    expect(video.currentTime).toBe(0)
  })

  it('zooms on a double click and plays on, or stays paused, as it was', () => {
    const { video, viewport } = show()
    const doubleClick = () => {
      for (const _ of [1, 2]) {
        fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, pointerType: 'mouse' })
        fireEvent.pointerUp(viewport, { pointerId: 1, pointerType: 'mouse' })
        fireEvent.click(viewport)
      }
      fireEvent.doubleClick(viewport)
    }
    doubleClick()
    expect(video.paused).toBe(true)
    expect(screen.getByRole('button', { name: 'Zoom out' })).toBeInTheDocument()
    void video.play()
    doubleClick()
    expect(video.paused).toBe(false)
    expect(screen.queryByRole('button', { name: 'Zoom out' })).toBeNull()
  })

  it('tells a tap from a click in a frame too narrow to zoom', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(144)
    const { video, viewport } = show()
    const press = (pointerType: string) => {
      fireEvent.pointerDown(viewport, { pointerId: 1, button: 0, pointerType })
      fireEvent.pointerUp(viewport, { pointerId: 1, pointerType })
      fireEvent.click(viewport)
    }
    press('touch')
    expect(video.play).not.toHaveBeenCalled()
    press('mouse')
    expect(video.play).toHaveBeenCalledTimes(1)
  })

  it('leaves Space on a button, and the arrows on the line, to them', async () => {
    const user = userEvent.setup()
    const { video, controls } = show()
    screen.getByRole('button', { name: 'Zoom in' }).focus()
    await user.keyboard(' ')
    expect(video.play).not.toHaveBeenCalled()
    controls.getByRole('slider', { name: 'Seek' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(video.currentTime).toBe(1)
  })

  it('keeps the line where it was put until the video has come to it', async () => {
    const user = userEvent.setup()
    const { video, controls } = show()
    // A seek that takes a while: the video still says the old time.
    let asked = 0
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 0, set: (to: number) => (asked = to) })
    controls.getByRole('slider', { name: 'Seek' }).focus()
    await user.keyboard('{End}{PageDown}')
    expect(asked).toBe(115)
    expect(controls.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-valuetext', '1:55 of 2:05')
  })

  it('goes on after a drag that ends where it began', () => {
    const { video, controls } = show(100)
    video.currentTime = 12
    const line = controls.getByRole('slider', { name: 'Seek' }).closest<HTMLElement>('[data-slot="slider"]')!
    line.getBoundingClientRect = () => new DOMRect(0, 0, 100, 10)
    line.hasPointerCapture = () => true
    const at = (clientX: number) => ({ pointerId: 1, button: 0, clientX, clientY: 5 })
    fireEvent.pointerDown(line, at(12))
    fireEvent.pointerMove(line, at(40))
    expect(video.currentTime).toBe(40)
    fireEvent.pointerMove(line, at(12))
    fireEvent.pointerUp(line, at(12))
    fireEvent.lostPointerCapture(line, at(12))
    act(() => void (video.currentTime = 30))
    expect(controls.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-valuetext', '0:30 of 1:40')
  })

  it('offers its speeds', async () => {
    const user = userEvent.setup()
    const { video, controls } = show()
    await user.click(controls.getByRole('combobox', { name: 'Speed' }))
    await user.click(await screen.findByRole('option', { name: '0.25×' }))
    expect(video.playbackRate).toBe(0.25)
  })

  it('has a sound button only for a file with sound', async () => {
    const user = userEvent.setup()
    const { video, controls } = show()
    expect(controls.queryByRole('button', { name: /^Sound/ })).toBeNull()
    Object.defineProperty(video, 'webkitAudioDecodedByteCount', { configurable: true, value: 512 })
    fireEvent(video, new Event('timeupdate'))
    await user.click(controls.getByRole('button', { name: 'Sound off' }))
    expect(video.muted).toBe(true)
    fireEvent(video, new Event('volumechange'))
    expect(controls.getByRole('button', { name: 'Sound on' })).toBeInTheDocument()
  })

  // `onVideo` hands the element over before any effect of `VideoFile` can put a poster on it.
  it('makes the video with its poster, so the first picture is not an empty frame (#11723)', () => {
    const posters: (string | null)[] = []
    const onVideo = (video: HTMLVideoElement | null) => {
      if (video) posters.push(video.getAttribute('poster'))
    }
    render(<VideoFile src="/timelapse.mp4" poster="/one.jpg" label="Timelapse" onVideo={onVideo} />)
    expect(posters).toEqual(['/one.jpg'])
  })

  it('follows a new poster of the same file', () => {
    const { container, rerender } = render(<VideoFile src="/timelapse.mp4" poster="/one.jpg" label="Timelapse" />)
    const video = container.querySelector('video')!
    expect(video).toHaveAttribute('poster', '/one.jpg')
    rerender(<VideoFile src="/timelapse.mp4" poster="/two.jpg" label="Timelapse" />)
    expect(container.querySelector('video')).toBe(video)
    expect(video).toHaveAttribute('poster', '/two.jpg')
    rerender(<VideoFile src="/timelapse.mp4" label="Timelapse" />)
    expect(video).not.toHaveAttribute('poster')
  })

  it('says when the file cannot be played', () => {
    const { video } = show()
    fireEvent.error(video)
    expect(screen.getByRole('status')).toHaveTextContent('The video could not be played')
  })
})
