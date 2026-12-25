import { fireEvent, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '../../mocks/server'
import { REREAD_AFTER_MS, createRecordedEngine } from './recordedEngine'

const fake = vi.hoisted(() => ({
  players: [] as { config: { startPosition: number }; source?: string; destroyed: boolean; fatal: () => void }[],
}))

vi.mock('hls.js', () => {
  class FakeHls {
    static isSupported = () => true
    static Events = { ERROR: 'hlsError' }
    destroyed = false
    source?: string
    handler?: (event: string, data: unknown) => void
    config: { startPosition: number }
    constructor(config: { startPosition: number }) {
      this.config = config
      fake.players.push(this)
    }
    fatal = () => this.handler?.('hlsError', { fatal: true })
    loadSource(url: string) {
      this.source = url
    }
    video?: HTMLVideoElement
    attachMedia(video: HTMLVideoElement) {
      this.video = video
    }
    on(_event: string, handler: (event: string, data: unknown) => void) {
      this.handler = handler
    }
    destroy() {
      this.destroyed = true
      // It lets go of the video with `load()`, which resets the speed.
      if (this.video) this.video.playbackRate = this.video.defaultPlaybackRate
    }
  }
  return { default: FakeHls }
})

const SRC = '/api/v1/prints/recordings/r1/index.m3u8'

describe('createRecordedEngine', () => {
  beforeEach(() => {
    fake.players = []
    server.use(http.get(SRC, () => HttpResponse.json({ detail: 'The footage is gone.' }, { status: 404 })))
  })
  afterEach(() => vi.restoreAllMocks())

  it('reads the playlist again when its signed URLs ran out, and goes on from its place (#11644)', async () => {
    const start = Date.now()
    const engine = createRecordedEngine(SRC, false)
    await waitFor(() => expect(fake.players).toHaveLength(1))
    fireEvent(engine.video, new Event('playing'))
    engine.video.currentTime = 754
    engine.video.playbackRate = 4

    vi.spyOn(Date, 'now').mockReturnValue(start + 7 * 3600_000)
    fake.players[0]!.fatal()
    await waitFor(() => expect(fake.players).toHaveLength(2))
    expect(fake.players[0]!.destroyed).toBe(true)
    expect(fake.players[1]).toMatchObject({ source: SRC, config: { startPosition: 754 } })
    // It was paused, and stays so, at the speed it had.
    expect(engine.video.autoplay).toBe(false)
    expect(engine.video.defaultPlaybackRate).toBe(4)
    expect(engine.now.get().state).toBe('playing')

    // Broken again at once: the playlist is what is wrong.
    fake.players[1]!.fatal()
    expect(engine.now.get().state).toBe('failed')
    await waitFor(() => expect(engine.now.get().problem).toBe('The footage is gone.'))
    expect(fake.players).toHaveLength(2)
    engine.destroy()
  })

  it('fails when the first video never came, and starts over on retry', async () => {
    const engine = createRecordedEngine(SRC, false)
    await waitFor(() => expect(fake.players).toHaveLength(1))
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * REREAD_AFTER_MS)
    fake.players[0]!.fatal()
    expect(engine.now.get().state).toBe('failed')
    engine.retry()
    expect(engine.now.get()).toEqual({ state: 'loading', problem: null, at: null })
    await waitFor(() => expect(fake.players).toHaveLength(2))
    engine.destroy()
    expect(fake.players[1]!.destroyed).toBe(true)
  })
})
