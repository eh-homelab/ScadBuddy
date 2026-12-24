import { useState } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Link, Outlet, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearSignedOut, noteSignedOut, setEnforced } from '../../lib/signedOut'
import { EnginePlayer, EngineStage, type EngineView } from './EnginePlayer'
import { MiniPlayer } from './MiniPlayer'
import { VideoFrame } from './VideoFrame'
import { carryOn, makeStage, makeVideo, type VideoEngine } from './engine'

interface Fake extends VideoEngine {
  name: string
  video: HTMLVideoElement
  destroyed: boolean
  /** Has yet to start by itself. */
  starting: boolean
}
let made: Fake[] = []

/** A `<video>` that plays until it is paused, as a browser pauses one that leaves the page. */
function createFake(name: string): Fake {
  const video = makeVideo()
  let paused = false
  Object.defineProperty(video, 'paused', { get: () => paused })
  video.play = vi.fn(() => {
    paused = false
    return Promise.resolve()
  })
  const engine: Fake = {
    name,
    video,
    stage: makeStage(video),
    destroyed: false,
    starting: false,
    ...carryOn(video, () => engine.starting),
    destroy: () => {
      engine.destroyed = true
    },
  }
  const { moving } = engine
  engine.moving = () => {
    moving()
    paused = true
  }
  made.push(engine)
  return engine
}

const View: EngineView<Fake> = ({ engine, ...frame }) => (
  <VideoFrame {...frame}>
    <EngineStage engine={engine} />
  </VideoFrame>
)

const Player = ({ name }: { name: string }) => (
  <EnginePlayer id={name} label={`Camera of ${name}`} create={() => createFake(name)} View={View} />
)

function Turning() {
  const [name, setName] = useState('Spare')
  return (
    <>
      <button onClick={() => setName('Bench')}>Turn</button>
      <Player name={name} />
    </>
  )
}

/** The app: pages under a shell that has the mini player, as `AppShell` has it. */
function open(at = '/spare') {
  window.history.replaceState(null, '', at)
  const user = userEvent.setup()
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route
          element={
            <>
              <Link to="/spare">Spare</Link>
              <Link to="/bench">Bench</Link>
              <Link to="/orders">Orders</Link>
              <main tabIndex={-1}>
                <Outlet />
                <MiniPlayer />
              </main>
            </>
          }
        >
          <Route path="spare" element={<Player name="Spare" />} />
          <Route path="bench" element={<Player name="Bench" />} />
          <Route path="twice" element={<><Player name="Spare" /><Player name="Spare" /></>} />
          <Route path="both" element={<><Player name="Spare" /><Player name="Bench" /></>} />
          <Route path="turning" element={<Turning />} />
          <Route path="orders" element={<p>No orders</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
  return user
}

const mini = () => screen.queryByRole('region', { name: 'Mini player' })

describe('the mini player (#11644)', () => {
  beforeEach(() => {
    made = []
    localStorage.clear()
  })

  it('takes the page’s own stream, keeps it playing on other pages, and gives it back', async () => {
    const user = open()
    const engine = made[0]!
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    expect(within(mini()!).getByRole('group', { name: 'Camera of Spare' })).toContainElement(engine.video)
    expect(engine.video.paused).toBe(false)
    expect(screen.getByText('Playing in the mini player')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Bring it back' })).toHaveFocus()
    // One mini player: it offers no other.
    expect(screen.queryByRole('button', { name: 'Mini player' })).toBeNull()

    await user.click(screen.getByRole('link', { name: 'Orders' }))
    expect(screen.getByText('No orders')).toBeInTheDocument()
    expect(mini()).toContainElement(engine.video)
    expect(engine).toMatchObject({ destroyed: false })
    expect(within(mini()!).getByRole('link', { name: 'Camera of Spare' })).toHaveAttribute('href', '/spare')

    await user.click(within(mini()!).getByRole('link', { name: 'Camera of Spare' }))
    await user.click(screen.getByRole('button', { name: 'Bring it back' }))
    expect(mini()).toBeNull()
    const frame = screen.getByRole('group', { name: 'Camera of Spare' })
    expect(frame).toContainElement(engine.video)
    expect(frame).toHaveFocus()
    expect(engine.video.paused).toBe(false)
    expect(engine.destroyed).toBe(false)
    // No other stream was ever opened for it.
    expect(made).toHaveLength(1)
  })

  it('ends the stream when it is closed on another page', async () => {
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    await user.click(screen.getByRole('link', { name: 'Orders' }))
    await user.click(screen.getByRole('button', { name: 'Close the mini player' }))
    expect(mini()).toBeNull()
    expect(made[0]!.destroyed).toBe(true)
    expect(screen.getByRole('main')).toHaveFocus()
  })

  it('goes back into its page when it is closed there, with no second stream', async () => {
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    await user.click(screen.getByRole('button', { name: 'Close the mini player' }))
    expect(screen.getByRole('group', { name: 'Camera of Spare' })).toContainElement(made[0]!.video)
    expect(made).toHaveLength(1)
    expect(made[0]!.destroyed).toBe(false)
  })

  it('floats one video: the next ends the first', async () => {
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    await user.click(screen.getByRole('link', { name: 'Bench' }))
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    expect(within(mini()!).getByRole('group', { name: 'Camera of Bench' })).toBeInTheDocument()
    expect(made.map((one) => [one.name, one.destroyed])).toEqual([
      ['Spare', true],
      ['Bench', false],
    ])
  })

  it('ends a page’s stream that does not float when the page goes', async () => {
    const user = open()
    await user.click(screen.getByRole('link', { name: 'Orders' }))
    expect(made[0]!.destroyed).toBe(true)
  })

  it('leaves a paused video paused', async () => {
    const user = open()
    act(() => made[0]!.moving())
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    expect(made[0]!.video.paused).toBe(true)
  })

  it('moves to another corner and changes width from the keyboard, and remembers both', async () => {
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    expect(mini()).toHaveAttribute('data-corner', 'bottom-left')
    act(() => screen.getByRole('button', { name: 'Move the mini player, now bottom left' }).focus())
    await user.keyboard('{ArrowUp}{ArrowRight}')
    expect(mini()).toHaveAttribute('data-corner', 'top-right')
    // It hangs from its right corner, so its left edge is the one that moves.
    const edge = screen.getByRole('separator', { name: 'Resize the mini player' })
    const before = Number(edge.getAttribute('aria-valuenow'))
    act(() => edge.focus())
    fireEvent.keyDown(edge, { key: 'ArrowLeft' })
    expect(Number(edge.getAttribute('aria-valuenow'))).toBe(before + 16)
    expect(JSON.parse(localStorage.getItem('scadbuddy.miniPlayer')!)).toEqual({ corner: 'top-right', width: before + 16 })
  })

  it('shows the engine that comes back, not the page’s own ended one', async () => {
    const user = open('/twice')
    const [first, second] = made as [Fake, Fake]
    await user.click(screen.getAllByRole('button', { name: 'Mini player' })[1]!)
    expect(first.destroyed).toBe(true)
    await user.click(within(mini()!).getByRole('button', { name: 'Close the mini player' }))
    const [page, other] = screen.getAllByRole('group', { name: 'Camera of Spare' })
    expect(page).toContainElement(second.video)
    expect(page).not.toContainElement(first.video)
    expect(other!.querySelectorAll('video')).toHaveLength(1)
    expect(made).toHaveLength(3)
  })

  it('leaves the floating video alone when its page’s player turns to another', async () => {
    const user = open('/turning')
    const spare = made[0]!
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    await user.click(screen.getByRole('button', { name: 'Turn' }))
    expect(mini()).toContainElement(spare.video)
    expect(spare).toMatchObject({ destroyed: false })
    const group = screen.getByRole('group', { name: 'Camera of Bench' })
    expect(group.querySelectorAll('video')).toHaveLength(1)
    expect(group).toContainElement(made[1]!.video)
  })

  it('leaves the focus with the video that floats last', async () => {
    const user = open('/both')
    await user.click(screen.getAllByRole('button', { name: 'Mini player' })[0]!)
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    expect(screen.getByRole('button', { name: 'Bring it back' })).toHaveFocus()
  })

  it('starts one that floats before its first picture', async () => {
    const user = open()
    const { video } = made[0]!
    // As a browser has one until its first picture.
    made[0]!.moving()
    vi.mocked(video.play).mockClear()
    made[0]!.starting = true
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    expect(video.play).toHaveBeenCalled()
  })

  it('closes when the page is signed out', async () => {
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    await user.click(screen.getByRole('link', { name: 'Orders' }))
    act(() => {
      setEnforced(true)
      noteSignedOut()
    })
    expect(mini()).toBeNull()
    expect(made[0]).toMatchObject({ destroyed: true })
    act(() => {
      clearSignedOut()
      setEnforced(false)
    })
  })

  it('stays open on Escape', async () => {
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Mini player' }))
    await user.keyboard('{Escape}')
    expect(mini()).toBeInTheDocument()
  })
})

it('offers no mini player where the page has none', () => {
  made = []
  render(<Player name="Spare" />)
  expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Mini player' })).toBeNull()
})
