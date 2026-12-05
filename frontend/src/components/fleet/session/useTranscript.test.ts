import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import type { SessionEvent } from '../../../api/fleetSession'
import { server } from '../../../mocks/server'
import { useTranscript } from './useTranscript'

const EVENTS = '/api/v1/fleet/sessions/:id/events'
const event = (n: number): SessionEvent => ({ cursor: `0:${n}`, kind: 'assistant', at: '2026-12-01T00:00:00Z', text: `Event ${n}.` })
const page = (n: number, more: boolean) =>
  HttpResponse.json({ session_id: 's', path: 'transcript.jsonl', generation: 0, events: [event(n)], next: `0:${n}`, more, restarted: false, uploaded_bytes: n })

const render = () => renderHook(({ signal }) => useTranscript('s', undefined, signal), { initialProps: { signal: 0 } })

it('reads nothing on a signal while older pages wait, and reads on once "Show more" reached the tail (#9451)', async () => {
  const afters: (string | null)[] = []
  server.use(
    http.get(EVENTS, ({ request }) => {
      const after = new URL(request.url).searchParams.get('after')
      afters.push(after)
      return after === null ? page(1, true) : page(Number(after.split(':')[1]) + 1, false)
    }),
  )
  const { result, rerender } = render()
  await waitFor(() => expect(result.current.events).toHaveLength(1))
  expect(result.current.more).toBe(true)

  // A signal with a page still to read starts no read.
  act(() => rerender({ signal: 1 }))
  expect(result.current.busy).toBe(false)
  expect(afters).toEqual([null])

  act(() => result.current.readMore())
  await waitFor(() => expect(result.current.events).toHaveLength(2))
  expect(result.current.more).toBe(false)

  // At the tail, a signal reads on.
  act(() => rerender({ signal: 2 }))
  await waitFor(() => expect(afters).toEqual([null, '0:1', '0:2']))
})

it('reads again after a failed read when a signal came while it was out (#9451)', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  server.use(
    http.get(EVENTS, async () => {
      calls += 1
      if (calls === 1) return page(1, false)
      if (calls === 2) {
        await held
        return HttpResponse.json({ status: 500, detail: 'broke' }, { status: 500, headers: { 'Content-Type': 'application/problem+json' } })
      }
      return page(2, false)
    }),
  )
  const { result, rerender } = render()
  await waitFor(() => expect(result.current.events).toHaveLength(1))

  act(() => rerender({ signal: 1 }))
  await waitFor(() => expect(calls).toBe(2))
  // This signal comes while the read that fails is out.
  act(() => rerender({ signal: 2 }))
  release()

  await waitFor(() => expect(result.current.events).toHaveLength(2))
  expect(calls).toBe(3)
  expect(result.current.error).toBeUndefined()
})
