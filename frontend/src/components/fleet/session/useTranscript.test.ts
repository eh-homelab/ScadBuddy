import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import type { SessionEvent } from '../../../api/fleetSession'
import { server } from '../../../mocks/server'
import { useTranscript } from './useTranscript'

const EVENTS = '/api/v1/fleet/sessions/:id/events'
const event = (n: number): SessionEvent => ({ cursor: `0:${n}`, kind: 'assistant', at: '2026-12-01T00:00:00Z', text: `Event ${n}.` })
const answer = (events: number[], rest: object) =>
  HttpResponse.json({ session_id: 's', path: 'transcript.jsonl', generation: 0, events: events.map(event), more: false, restarted: false, uploaded_bytes: 9, ...rest })
const broke = () => HttpResponse.json({ status: 500, detail: 'broke' }, { status: 500, headers: { 'Content-Type': 'application/problem+json' } })

const render = () => renderHook(({ signal }) => useTranscript('s', undefined, signal), { initialProps: { signal: 0 } })
/** Answers each read by `before` or `after`, and keeps what was asked. */
function serve(answers: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = []
  server.use(
    http.get(EVENTS, ({ request }) => {
      const query = new URL(request.url).searchParams
      const read = query.has('before') ? `before ${query.get('before')}` : `after ${query.get('after')}`
      asked.push(read)
      return (answers[read] ?? broke)()
    }),
  )
  return asked
}
const cursors = (events: SessionEvent[]) => events.map((each) => each.cursor)

it('opens at the newest events, reads back, and reads on at a signal whatever is left before (#11673)', async () => {
  const asked = serve({
    'before end': () => answer([5, 6], { prev: '0:4', earlier: true, next: '0:6' }),
    'before 0:4': () => answer([3, 4], { prev: '0:2', earlier: true, next: '0:4', more: true }),
    'after 0:6': () => answer([7], { next: '0:7', more: true }),
    'after 0:7': () => answer([8], { next: '0:8' }),
  })
  const { result, rerender } = render()
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:5', '0:6']))
  expect(result.current.earlier).toBe(true)

  act(() => rerender({ signal: 1 }))
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:5', '0:6', '0:7', '0:8']))
  act(() => result.current.readOlder())
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:3', '0:4', '0:5', '0:6', '0:7', '0:8']))
  expect(asked).toEqual(['before end', 'after 0:6', 'after 0:7', 'before 0:4'])
})

it('reads a rewritten transcript from its new end', async () => {
  let rewritten = false
  serve({
    'before end': () => (rewritten ? answer([1], { prev: '1:0', earlier: false, next: '1:1' }) : answer([5], { prev: '0:4', earlier: true, next: '0:5' })),
    'after 0:5': () => answer([9], { next: '1:9', restarted: true, more: true }),
  })
  const { result, rerender } = render()
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:5']))
  rewritten = true
  act(() => rerender({ signal: 1 }))
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:1']))
  expect(result.current.earlier).toBe(false)
})

it('reads again after a failed read when a signal came while it was out (#9451)', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let calls = 0
  serve({
    'before end': () => answer([1], { prev: '0:0', earlier: false, next: '0:1' }),
    'after 0:1': async () => {
      calls += 1
      if (calls > 1) return answer([2], { next: '0:2' })
      await held
      return broke()
    },
  })
  const { result, rerender } = render()
  await waitFor(() => expect(result.current.events).toHaveLength(1))

  act(() => rerender({ signal: 1 }))
  await waitFor(() => expect(calls).toBe(1))
  // This signal comes while the read that fails is out.
  act(() => rerender({ signal: 2 }))
  release()

  await waitFor(() => expect(result.current.events).toHaveLength(2))
  expect(calls).toBe(2)
  expect(result.current.error).toBeUndefined()
})

it('reads the shown events again, older ones too, when `unredacted` changes (#11815)', async () => {
  const asked: string[] = []
  server.use(
    http.get(EVENTS, ({ request }) => {
      const query = new URL(request.url).searchParams
      const from = query.get('before') ?? query.get('after')
      asked.push(`${from}${query.has('unredacted') ? ' unredacted' : ''}`)
      if (from === 'end') return answer([3], { prev: '0:2', earlier: true, next: '0:3' })
      if (query.has('before')) return answer([2], { prev: '0:1', earlier: true, next: '0:2', more: true })
      return from === '0:1' ? answer([2], { next: '0:2', more: true }) : answer([3], { next: '0:3' })
    }),
  )
  const { result, rerender } = renderHook(({ unredacted }) => useTranscript('s', undefined, 0, unredacted), { initialProps: { unredacted: false } })
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:3']))
  act(() => result.current.readOlder())
  await waitFor(() => expect(cursors(result.current.events)).toEqual(['0:2', '0:3']))
  act(() => rerender({ unredacted: true }))
  await waitFor(() => expect(asked).toEqual(['end', '0:2', '0:1 unredacted', '0:2 unredacted']))
  await waitFor(() => expect(result.current.busy).toBe(false))
  expect(cursors(result.current.events)).toEqual(['0:2', '0:3'])
  expect(result.current.earlier).toBe(true)
})
