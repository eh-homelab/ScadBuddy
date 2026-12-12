/**
 * The width limits a field takes from its own classes and its ancestors' up to `within`
 * (left out): each `max-w-*` and fixed `w-[…]` class, with any breakpoint prefix, sorted.
 * Two fields with the same answer end at the same place in a form that jsdom does not lay out.
 */
export function widthLimits(field: HTMLElement, within: HTMLElement): string[] {
  const limits: string[] = []
  for (let at: HTMLElement | null = field; at && at !== within; at = at.parentElement) {
    for (const name of Array.from(at.classList)) {
      if (/^(?:[a-z0-9]+:)*(?:max-w-|w-\[)/.test(name)) limits.push(name)
    }
  }
  return limits.sort()
}
