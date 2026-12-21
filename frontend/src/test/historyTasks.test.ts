import { describe, expect, it } from 'vitest'
import { HISTORY_TASKS, historyTasks, waitOutHistoryTraversal } from './historyTasks'

/** Calls `history.back()` from `phase`, runs `wait`, and counts the popstates fired by then. */
async function popstatesAfterBack(phase: (go: () => void) => void, wait: () => Promise<void>): Promise<number> {
  window.history.pushState({ at: 'pushed' }, '')
  let fired = 0
  const count = () => { fired++ }
  window.addEventListener('popstate', count)
  try {
    await new Promise<void>((resolve) => phase(() => {
      window.history.back()
      void wait().then(resolve)
    }))
    return fired
  } finally {
    await waitOutHistoryTraversal()
    window.removeEventListener('popstate', count)
  }
}

const fromTimer = (go: () => void) => { setTimeout(go, 0) }

describe('the wait for jsdom history tasks (#11114)', () => {
  it('ends after the popstate of a history.back() started in a timer, and one task fewer does not', async () => {
    expect(await popstatesAfterBack(fromTimer, () => historyTasks(HISTORY_TASKS))).toBe(1)
    expect(await popstatesAfterBack(fromTimer, () => historyTasks(HISTORY_TASKS - 1))).toBe(0)
  })

  it.each([
    ['a microtask', (go: () => void) => { void Promise.resolve().then(go) }],
    ['a timer', fromTimer],
    ['an immediate', (go: () => void) => { setImmediate(go) }],
  ])('waitOutHistoryTraversal has fired the popstate of a history.back() called from %s', async (_, phase) => {
    expect(await popstatesAfterBack(phase, waitOutHistoryTraversal)).toBe(1)
  })
})
