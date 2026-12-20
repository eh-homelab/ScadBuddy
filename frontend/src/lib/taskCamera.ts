import type { TaskQuestion } from '../api/types'

/**
 * The printer a task's first camera block names (core's `waiting.go`), or null when it has none.
 * It has a module of its own, with no hooks, so the msw mocks import it without loading
 * `needsYou.ts` and its realtime subscriptions.
 */
export function taskCameraPrinter(task: Pick<TaskQuestion, 'context'>): string | null {
  for (const block of task.context) {
    const camera = block['camera']
    if (Object.keys(block).length !== 1 || typeof camera !== 'object' || camera === null) continue
    const printer = (camera as Record<string, unknown>)['printer']
    if (typeof printer === 'string' && printer !== '') return printer
  }
  return null
}
