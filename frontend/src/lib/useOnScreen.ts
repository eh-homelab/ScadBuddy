import { type RefObject, useEffect, useState } from 'react'

/**
 * #9561 — whether the element is in view now: true while it intersects, false once it
 * leaves, for holding something costly (a camera stream) only while it is seen. Without
 * an IntersectionObserver it is always true. Unlike `useSeen`, it follows the element
 * out of view again. Tested through `src/test/intersection.ts`'s fake.
 */
export function useOnScreen(element: RefObject<Element | null>): boolean {
  const supported = typeof IntersectionObserver !== 'undefined'
  const [onScreen, setOnScreen] = useState(false)
  useEffect(() => {
    const target = element.current
    if (!supported || !target) return
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1]
      if (last) setOnScreen(last.isIntersecting)
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [element, supported])
  return supported ? onScreen : true
}
