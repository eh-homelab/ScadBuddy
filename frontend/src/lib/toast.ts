export const TOAST_MS = 6_000

/**
 * A button on a toast (#4813: an approval's Review and Deny), or a link when it has `href`;
 * clicking it dismisses the toast.
 */
export type ToastAction = { label: string; onClick?: () => void; href?: string; destructive?: boolean; userOnly?: boolean }

export type Toast = {
  id: number
  title: string
  href?: string
  detail?: string
  actions?: readonly ToastAction[]
  ms: number
  /** A toast shown again under the same key while this one is on screen adds to it (#3189). */
  key?: string
  /** How many toasts this one stands for; shown as "×N" past one. */
  count: number
}

let toasts: readonly Toast[] = []

export const getToasts = (): readonly Toast[] => toasts
let nextId = 1
const listeners = new Set<() => void>()
const timers = new Map<number, ReturnType<typeof setTimeout>>()

function publish(next: readonly Toast[]): void {
  toasts = next
  for (const listener of listeners) listener()
}

const holds = new Map<number, Set<'hover' | 'focus'>>()

/** Whether a toast is hovered or focused, so its timer waits ({@link holdToast}). */
export const isToastHeld = (id: number): boolean => (holds.get(id)?.size ?? 0) > 0

/** Holds a toast's timer while it is hovered or focused (WCAG 2.2.1); {@link releaseToast} restarts it once neither is. */
export function holdToast(id: number, by: 'hover' | 'focus'): void {
  holds.set(id, (holds.get(id) ?? new Set()).add(by))
  clearTimeout(timers.get(id))
  timers.delete(id)
}

export function releaseToast(id: number, by: 'hover' | 'focus'): void {
  const held = holds.get(id)
  held?.delete(by)
  if (held && held.size > 0) return
  const shown = toasts.find((one) => one.id === id)
  if (!shown) return
  clearTimeout(timers.get(id))
  timers.set(id, setTimeout(() => dismissToast(id), shown.ms))
}

export function dismissToast(id: number): void {
  clearTimeout(timers.get(id))
  timers.delete(id)
  holds.delete(id)
  publish(toasts.filter((one) => one.id !== id))
}

/**
 * Shows a toast bottom-right for `ms` ({@link TOAST_MS} by default); a `<Toasts />` host must be
 * mounted. Returns its id, for {@link dismissToast}. With a `key` that a shown toast has, that
 * toast takes the new one's text, adds its `count` (1 by default) and starts its time again,
 * unless it is held (#3189).
 */
export function toast({
  title,
  href,
  detail,
  actions,
  ms = TOAST_MS,
  key,
  count = 1,
}: {
  title: string
  href?: string
  detail?: string
  actions?: readonly ToastAction[]
  ms?: number
  key?: string
  count?: number
}): number {
  const shown = key === undefined ? undefined : toasts.find((one) => one.key === key)
  const total = (shown?.count ?? 0) + count
  if (shown) {
    publish(toasts.map((one) => (one === shown ? { ...one, title, href, detail, actions, ms, count: total } : one)))
    if (!isToastHeld(shown.id)) {
      clearTimeout(timers.get(shown.id))
      timers.set(shown.id, setTimeout(() => dismissToast(shown.id), ms))
    }
    return shown.id
  }
  const id = nextId++
  publish([...toasts, { id, title, href, detail, actions, ms, key, count: total }])
  timers.set(id, setTimeout(() => dismissToast(id), ms))
  return id
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Empties the stack; for tests, which share the module. */
export function clearToasts(): void {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  holds.clear()
  publish([])
}
