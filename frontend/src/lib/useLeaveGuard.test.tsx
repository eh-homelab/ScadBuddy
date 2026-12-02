import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { BrowserRouter, Link, MemoryRouter, useLocation, useNavigate } from 'react-router'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { useLeaveGuard } from './useLeaveGuard'

const onSentinel = () => {
  const state: unknown = window.history.state
  return typeof state === 'object' && state !== null && 'scadbuddyLeaveGuard' in state
}

function Page() {
  const [dirty, setDirty] = useState(true)
  const guard = useLeaveGuard(dirty)
  return (
    <>
      <button onClick={() => setDirty(false)}>Save</button>
      <button onClick={() => setDirty(true)}>Edit</button>
      <p data-testid="guard">{guard.pending === null ? 'quiet' : 'asking'}</p>
    </>
  )
}

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

/** The popstate of a `history.back()`: jsdom sends it a task later. */
const popped = () =>
  new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))

describe('useLeaveGuard (#322)', () => {
  it('does not take its own Back for the user’s when the page is dirty again before it lands (#3671)', async () => {
    render(
      <MemoryRouter>
        <Page />
      </MemoryRouter>,
    )
    expect(onSentinel()).toBe(true)

    // Saved, then typed into again at once: the sentinel's own Back is still on its way.
    const pop = popped()
    press('Save')
    press('Edit')
    await act(() => pop)

    expect(screen.getByTestId('guard')).toHaveTextContent('quiet')
    // Re-armed: the page sits on a sentinel again, so the user's Back is still held.
    expect(onSentinel()).toBe(true)
    const back = popped()
    window.history.back()
    await act(() => back)
    await waitFor(() => expect(screen.getByTestId('guard')).toHaveTextContent('asking'))
  })

  it('takes the sentinel off when the page is saved, and then lets Back go', async () => {
    render(
      <MemoryRouter>
        <Page />
      </MemoryRouter>,
    )
    expect(onSentinel()).toBe(true)
    const pop = popped()
    press('Save')
    await act(() => pop)
    expect(onSentinel()).toBe(false)
    expect(screen.getByTestId('guard')).toHaveTextContent('quiet')
  })

  describe('with within', () => {
    function Settings() {
      const guard = useLeaveGuard(true, { within: '/settings' })
      const location = useLocation()
      const navigate = useNavigate()
      return (
        <>
          <Link to="/settings/library/projects">Library</Link>
          <Link to="/settings#fonts">Fonts</Link>
          <Link to="/">Home</Link>
          <button onClick={() => void navigate('/settings#fonts')}>Go fonts</button>
          <button onClick={() => void navigate('/')}>Go home</button>
          <p data-testid="where">{location.pathname + location.hash}</p>
          <p data-testid="pending">{guard.pending === null ? 'none' : String(guard.pending)}</p>
        </>
      )
    }
    const mount = () => {
      window.history.replaceState(null, '', '/settings/bambuddy/connection')
      render(
        <BrowserRouter>
          <Settings />
        </BrowserRouter>,
      )
    }

    it('lets a link to another path under it through while dirty', async () => {
      mount()
      await userEvent.setup().click(screen.getByRole('link', { name: 'Library' }))
      expect(screen.getByTestId('where')).toHaveTextContent('/settings/library/projects')
      expect(screen.getByTestId('pending')).toHaveTextContent('none')
    })

    it('lets a programmatic navigation under it through', () => {
      mount()
      press('Go fonts')
      expect(screen.getByTestId('where')).toHaveTextContent('/settings#fonts')
      expect(screen.getByTestId('pending')).toHaveTextContent('none')
    })

    it('still holds a link out of it', async () => {
      mount()
      await userEvent.setup().click(screen.getByRole('link', { name: 'Home' }))
      expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection')
      expect(screen.getByTestId('pending')).toHaveTextContent('/')
    })

    it('still holds a programmatic navigation out of it', () => {
      mount()
      press('Go home')
      expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection')
      expect(screen.getByTestId('pending')).toHaveTextContent('/')
    })

    it('Back from a second Settings path returns to the first without asking', async () => {
      mount()
      await userEvent.setup().click(screen.getByRole('link', { name: 'Library' }))
      const back = popped()
      window.history.back()
      await act(() => back)
      await waitFor(() => expect(window.location.pathname).toBe('/settings/bambuddy/connection'))
      expect(screen.getByTestId('pending')).toHaveTextContent('none')
    })

    it('with within, Back to another path under it passes while dirty, and Back out of it is still held', async () => {
      // Dirtied only after the move, so the sentinel sits above the second path, not the first.
      function Later() {
        const [dirty, setDirty] = useState(false)
        const guard = useLeaveGuard(dirty, { within: '/settings' })
        const location = useLocation()
        return (
          <>
            <Link to="/settings/library/projects">Library</Link>
            <button onClick={() => setDirty(true)}>Type</button>
            <p data-testid="where">{location.pathname}</p>
            <p data-testid="pending">{guard.pending === null ? 'none' : String(guard.pending)}</p>
          </>
        )
      }
      window.history.replaceState(null, '', '/settings/bambuddy/connection')
      render(
        <BrowserRouter>
          <Later />
        </BrowserRouter>,
      )
      await userEvent.setup().click(screen.getByRole('link', { name: 'Library' }))
      press('Type')
      expect(onSentinel()).toBe(true)

      window.history.back()
      await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection'))
      expect(window.location.pathname).toBe('/settings/bambuddy/connection')
      expect(screen.getByTestId('pending')).toHaveTextContent('none')
      // Re-armed where it landed: Back from here would leave Settings, so it is held.
      await waitFor(() => expect(onSentinel()).toBe(true))

      const out = popped()
      window.history.back()
      await act(() => out)
      await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('Symbol(back)'))
      expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection')
    })

    /**
     * #4840 — areas switched while dirty, from a page outside Settings: each switch takes
     * the sentinel's place, and a sentinel goes on top of it.
     */
    describe('switching areas while dirty (#4840)', () => {
      function Areas() {
        const [dirty, setDirty] = useState(true)
        const guard = useLeaveGuard(dirty, { within: '/settings' })
        const location = useLocation()
        const navigate = useNavigate()
        return (
          <>
            <Link to="/settings/library/projects">Library</Link>
            <Link to="/settings/printers">Printers</Link>
            <button
              onClick={() => {
                // An old section link, and the shell's redirect from it to its page.
                void navigate('/settings#plugins')
                void navigate('/settings/tools/packages#packages', { replace: true })
              }}
            >
              Old link
            </button>
            <button onClick={() => setDirty(false)}>Save</button>
            <p data-testid="where">{location.pathname}</p>
            <p data-testid="pending">{guard.pending === null ? 'none' : String(guard.pending)}</p>
          </>
        )
      }
      const start = () => {
        window.history.replaceState(null, '', '/')
        window.history.pushState(null, '', '/settings/bambuddy/connection')
        render(
          <BrowserRouter>
            <Areas />
          </BrowserRouter>,
        )
        expect(onSentinel()).toBe(true)
      }
      /** `move`, and the popstate it causes. */
      const traverse = async (move: () => void) => {
        const pop = popped()
        act(move)
        await act(() => pop)
      }

      it('keeps the sentinel on top, so history grows only by the areas and saving takes it off', async () => {
        start()
        const user = userEvent.setup()
        const length = window.history.length
        await user.click(screen.getByRole('link', { name: 'Library' }))
        expect(onSentinel()).toBe(true)
        await user.click(screen.getByRole('link', { name: 'Printers' }))
        expect(onSentinel()).toBe(true)
        expect(window.history.length).toBe(length + 2)

        // Saved: the sentinel comes off, and Back walks the areas, then leaves.
        await traverse(() => press('Save'))
        expect(onSentinel()).toBe(false)
        expect(window.location.pathname).toBe('/settings/printers')
        await traverse(() => window.history.back())
        expect(window.location.pathname).toBe('/settings/library/projects')
        await traverse(() => window.history.back())
        await traverse(() => window.history.back())
        expect(window.location.pathname).toBe('/')
      })

      it('marks a redirect within the page as the sentinel, and Back from it returns to where it came from', async () => {
        start()
        const length = window.history.length
        press('Old link')
        expect(screen.getByTestId('where')).toHaveTextContent('/settings/tools/packages')
        expect(onSentinel()).toBe(true)
        expect(window.history.length).toBe(length + 1)
        // Back from the redirect's entry passes, on through the old link's, to General.
        window.history.back()
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection'))
        await waitFor(() => expect(onSentinel()).toBe(true))
        expect(screen.getByTestId('pending')).toHaveTextContent('none')
      })

      it('re-arms where a Back between areas lands, so a Forward has nothing to bounce off', async () => {
        start()
        await userEvent.setup().click(screen.getByRole('link', { name: 'Library' }))
        for (let round = 0; round < 2; round++) {
          window.history.back()
          await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection'))
          await waitFor(() => expect(onSentinel()).toBe(true))
          // Re-armed where it landed: there is no Forward entry left to land on and bounce.
          const length = window.history.length
          act(() => window.history.forward())
          // A Forward with no entry fires no event to wait on: one task is when its popstate
          // would have come, as jsdom traverses history a task later.
          await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
          expect(window.location.pathname).toBe('/settings/bambuddy/connection')
          expect(window.history.length).toBe(length)
          expect(screen.getByTestId('pending')).toHaveTextContent('none')
          await userEvent.setup().click(screen.getByRole('link', { name: 'Library' }))
        }
        // Back out of Settings is still held.
        window.history.back()
        await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection'))
        await waitFor(() => expect(onSentinel()).toBe(true))
        await traverse(() => window.history.back())
        await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('Symbol(back)'))
      })
    })
  })

  it('without options, a move within the page keeps the sentinel on top, and Back walks it before asking (#4840)', async () => {
    function Moving() {
      const guard = useLeaveGuard(true)
      const navigate = useNavigate()
      const { hash } = useLocation()
      return (
        <>
          <button onClick={() => void navigate({ hash: '#fonts' })}>Move</button>
          <button onClick={() => void navigate('/page')}>Here</button>
          <p data-testid="hash">{hash}</p>
          <p data-testid="pending">{guard.pending === null ? 'none' : String(guard.pending)}</p>
        </>
      )
    }
    window.history.replaceState(null, '', '/')
    window.history.pushState(null, '', '/page')
    render(
      <BrowserRouter>
        <Moving />
      </BrowserRouter>,
    )
    press('Move')
    expect(onSentinel()).toBe(true)
    // Back from the move returns to where the page was, without asking.
    window.history.back()
    await waitFor(() => expect(screen.getByTestId('hash')).toBeEmptyDOMElement())
    await waitFor(() => expect(onSentinel()).toBe(true))
    expect(screen.getByTestId('pending')).toHaveTextContent('none')
    // A move to where the page already is, then Back: held, as Back out of the page.
    press('Here')
    expect(onSentinel()).toBe(true)
    // Two pops: the user's onto the move, and the guard's own on to the entry before it.
    const first = popped()
    window.history.back()
    await act(() => first)
    await act(popped)
    expect(onSentinel()).toBe(true)
    expect(screen.getByTestId('pending')).toHaveTextContent('none')
    const out = popped()
    window.history.back()
    await act(() => out)
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('Symbol(back)'))
    expect(window.location.pathname).toBe('/page')
  })

  it('without options, a link to another path is still held', async () => {
    function Plain() {
      const guard = useLeaveGuard(true)
      return (
        <>
          <Link to="/settings/library/projects">Library</Link>
          <p data-testid="pending">{guard.pending === null ? 'none' : String(guard.pending)}</p>
        </>
      )
    }
    window.history.replaceState(null, '', '/settings/bambuddy/connection')
    render(
      <BrowserRouter>
        <Plain />
      </BrowserRouter>,
    )
    await userEvent.setup().click(screen.getByRole('link', { name: 'Library' }))
    expect(screen.getByTestId('pending')).toHaveTextContent('/settings/library/projects')
  })
})
