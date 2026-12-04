import { act, renderHook, waitFor } from '@testing-library/react'
import { http } from 'msw'
import { createElement, useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Resolved } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { server } from '../../../mocks/server'
import { useScanRouterState } from './scanRouter'

// #9836 — the Scan page's router alone (#9825): the newest read wins, whichever reader made it;
// the page navigates once; and a check that answers after the page left navigates nothing.

const place = (n: number): Resolved => ({ kind: 'location', id: `loc-${n}`, code: `L-${n}`, name: null, archived: false })
const hit = (n: number) => ({ kind: 'thing' as const, resolved: place(n) })

/** Each place code's task check waits until the test lets it answer (no task waits for it). */
let held: Map<string, () => void>
function holdTaskChecks(...codes: string[]) {
  const gates = new Map(codes.map((code) => {
    let open = () => {}
    const gate = new Promise<void>((resolve) => (open = resolve))
    return [code, { gate, open }] as const
  }))
  held = new Map([...gates].map(([code, { open }]) => [code, open]))
  server.use(
    http.get('/api/v1/tasks', async ({ request }) => {
      const code = new URL(request.url).searchParams.get('code') ?? ''
      await gates.get(code)?.gate
      return undefined
    }),
  )
}
const answer = (code: string) => act(async () => held.get(code)!())

/** Every path the router visits, the first included. */
let visited: string[]
/** Whether the hook's component is shown; `leave` unmounts it while the router stays. */
const shown = { on: true, listeners: new Set<() => void>() }
function leave() {
  shown.on = false
  for (const listener of shown.listeners) listener()
}
const subscribe = (listener: () => void) => {
  shown.listeners.add(listener)
  return () => {
    shown.listeners.delete(listener)
  }
}

function Visits() {
  const { pathname } = useLocation()
  useEffect(() => {
    visited.push(pathname)
  }, [pathname])
  return null
}

function Shown({ children }: { children: ReactNode }) {
  return useSyncExternalStore(subscribe, () => shown.on) ? children : null
}

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(MemoryRouter, { initialEntries: ['/scan'] }, createElement(Visits), createElement(Shown, null, children))

/** Lets every pending fetch and promise settle. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)))

beforeEach(() => {
  visited = []
  shown.on = true
})
afterEach(() => {
  held = new Map()
})

describe('the scan router', () => {
  it('opens only the newest read, whichever reader made it, even when an older read answers first', async () => {
    holdTaskChecks('L-4', 'L-5')
    const { result } = renderHook(() => useScanRouterState(true), { wrapper })
    // The camera's read of L-4, then the phone's read of L-5: two readers, one router.
    act(() => result.current.route(hit(4)))
    act(() => result.current.route(hit(5)))
    await answer('L-4')
    await settle()
    expect(visited).toEqual(['/scan'])
    await answer('L-5')
    await waitFor(() => expect(visited).toEqual(['/scan', filamentLinks.location('loc-5')]))
  })

  it('navigates once: a read after the page navigated opens nothing', async () => {
    holdTaskChecks('L-4', 'L-5')
    const { result } = renderHook(() => useScanRouterState(true), { wrapper })
    act(() => result.current.route(hit(4)))
    await answer('L-4')
    await waitFor(() => expect(visited).toEqual(['/scan', filamentLinks.location('loc-4')]))
    act(() => result.current.route(hit(5)))
    await answer('L-5')
    await settle()
    expect(visited).toEqual(['/scan', filamentLinks.location('loc-4')])
  })

  it('navigates nowhere when the check answers after the page left', async () => {
    holdTaskChecks('L-4')
    const { result } = renderHook(() => useScanRouterState(true), { wrapper })
    act(() => result.current.route(hit(4)))
    act(() => leave())
    await answer('L-4')
    await settle()
    expect(visited).toEqual(['/scan'])
  })
})
