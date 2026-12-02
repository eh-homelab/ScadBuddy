import { afterEach, describe, expect, it } from 'vitest'

import { sectionInView } from './sectionNav'

// #9469 — sections side by side in a grid row share a top; the row in view is one row.

function at(element: HTMLElement, top: number): HTMLElement {
  element.getBoundingClientRect = () => ({ top }) as DOMRect
  return element
}

function layout(tops: Record<string, number>): HTMLElement {
  for (const [id, top] of Object.entries(tops)) {
    const section = at(document.createElement('section'), top)
    section.id = id
    document.body.append(section)
  }
  // The pane's top is 0 and there is no nav, so the line is at 16 px.
  return at(document.createElement('div'), 0)
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('sectionInView', () => {
  const ids = ['a', 'b', 'c', 'd', 'e']

  it('marks the first section of the row at the line, not its last column', () => {
    const pane = layout({ a: -400, b: 0, c: 0, d: 0, e: 300 })
    expect(sectionInView(pane, null, ids)).toBe('b')
  })

  it('keeps the section the reader went to while its row is in view', () => {
    const pane = layout({ a: -400, b: 0, c: 0, d: 0, e: 300 })
    expect(sectionInView(pane, null, ids, 'd')).toBe('d')
  })

  it('leaves the chosen section once another row is in view', () => {
    const pane = layout({ a: -400, b: -400, c: 10, d: 10, e: 300 })
    expect(sectionInView(pane, null, ids, 'a')).toBe('c')
  })

  it('reads a single column one section at a time', () => {
    const pane = layout({ a: -400, b: -100, c: 5, d: 200, e: 600 })
    expect(sectionInView(pane, null, ids)).toBe('c')
  })

  it('falls back to the first section before any has reached the line', () => {
    const pane = layout({ a: 100, b: 100, c: 400, d: 400, e: 700 })
    expect(sectionInView(pane, null, ids)).toBe('a')
  })
})
