/** The tasks jsdom chains for one `history.back()`, the last of which fires its popstate. */
export const HISTORY_TASKS = 2

/**
 * Runs `tasks` turns of the event loop's immediate queue. jsdom's `traverseByDelta` queues
 * a task with `setImmediate`, and that task queues the one that fires the popstate, so
 * `HISTORY_TASKS` turns started after a `history.back()` end after its popstate.
 * `historyTasks.test.ts` holds the count to jsdom's.
 */
export async function historyTasks(tasks = HISTORY_TASKS): Promise<void> {
  for (let task = 0; task < tasks; task++) await new Promise((resolve) => setImmediate(resolve))
}

/** Waits until a `history.back()` called before it has fired its popstate (#3671, #11106). */
export async function waitOutHistoryTraversal(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await historyTasks()
}
