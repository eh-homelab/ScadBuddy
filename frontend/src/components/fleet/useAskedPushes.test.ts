import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { ArchivePush } from '../../api/fleetArchive'
import { useAskedPushes } from './useAskedPushes'

const push = (unsent: number | null): ArchivePush => ({ asked_at: new Date().toISOString(), answered_at: null, files: unsent === null ? null : 5, unsent })

it('takes from a bulk refresh only what is new, so a later answer of the other machine stays', () => {
  const first = { a: push(null) }
  const { result, rerender } = renderHook(({ bulk }: { bulk?: Record<string, ArchivePush> }) => useAskedPushes('s', bulk), { initialProps: {} })
  rerender({ bulk: first })
  expect(result.current.pushes).toEqual(first)
  // The machine answers before the other one's push is asked for.
  const answered = push(0)
  act(() => result.current.asked('a', answered))
  const second = push(null)
  rerender({ bulk: { ...first, b: second } })
  expect(result.current.pushes).toEqual({ a: answered, b: second })
})
