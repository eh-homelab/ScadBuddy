import { act, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { leaveOnTop, useOnTop } from './useOnTop'

/** jsdom has no picture in picture: a browser's, for one `<video>`. */
let lifted: HTMLVideoElement | null = null
function videoWith(readyState: number) {
  const video = document.createElement('video')
  Object.defineProperty(video, 'readyState', { configurable: true, value: readyState })
  video.requestPictureInPicture = vi.fn(() => {
    lifted = video
    fireEvent(video, new Event('enterpictureinpicture'))
    return Promise.resolve({} as PictureInPictureWindow)
  })
  return video
}

describe('useOnTop (#11644)', () => {
  beforeEach(() => {
    lifted = null
    Object.defineProperties(document, {
      pictureInPictureEnabled: { configurable: true, value: true },
      pictureInPictureElement: { configurable: true, get: () => lifted },
      exitPictureInPicture: {
        configurable: true,
        value: vi.fn(() => {
          const was = lifted
          lifted = null
          if (was) fireEvent(was, new Event('leavepictureinpicture'))
          return Promise.resolve()
        }),
      },
    })
  })
  afterEach(() => {
    for (const name of ['pictureInPictureEnabled', 'pictureInPictureElement', 'exitPictureInPicture']) {
      Reflect.deleteProperty(document, name)
    }
  })

  it('lifts a video that has a picture, and brings it back', () => {
    const video = videoWith(1)
    const { result } = renderHook(() => useOnTop(video))
    expect(result.current).toMatchObject({ can: true, on: false })
    act(() => result.current.toggle())
    expect(result.current.on).toBe(true)
    act(() => result.current.toggle())
    expect(result.current.on).toBe(false)
  })

  it('is offered once the video has a picture, and not while a camera plays as MJPEG', () => {
    const video = videoWith(0)
    const { result } = renderHook(() => useOnTop(video))
    expect(result.current.can).toBe(false)
    Object.defineProperty(video, 'readyState', { configurable: true, value: 4 })
    act(() => void fireEvent(video, new Event('loadedmetadata')))
    expect(result.current.can).toBe(true)
    Object.defineProperty(video, 'readyState', { configurable: true, value: 0 })
    act(() => void fireEvent(video, new Event('emptied')))
    expect(result.current.can).toBe(false)
  })

  it('is not offered where the browser has none', () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', { configurable: true, value: false })
    const video = videoWith(4)
    expect(renderHook(() => useOnTop(video)).result.current.can).toBe(false)
    expect(renderHook(() => useOnTop(null)).result.current.can).toBe(false)
  })

  it('leaves another video’s window alone', () => {
    const [one, other] = [videoWith(4), videoWith(4)]
    void one.requestPictureInPicture()
    leaveOnTop(other)
    expect(lifted).toBe(one)
    leaveOnTop(one)
    expect(lifted).toBeNull()
  })
})
