import { describe, expect, it } from 'vitest'
import { routeDescription } from './printRoute'

describe('routeDescription (#10288)', () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('names no route and no Bambuddy while the route is not known (sliced %s, advanced %s)', (sliced, advanced) => {
    const text = routeDescription(null, sliced, advanced)
    expect(text).not.toMatch(/Bambuddy|LAN|Bambu presets/)
    expect(text).toMatch(/^(Choose the spools|This file is sliced already)/)
  })

  it('names Bambuddy only on its route', () => {
    expect(routeDescription('bambuddy', false, false)).toBe(
      'Choose the spools, and the nozzle, bed plate and quality in the summary row. ScadBuddy picks the Bambu presets, then Bambuddy slices and queues it.',
    )
    expect(routeDescription('bambuddy', true, false)).toMatch(/Bambuddy queues it as it is/)
    expect(routeDescription('native', false, false)).toMatch(/ScadBuddy slices it and sends it to the printer over the LAN\.$/)
    expect(routeDescription('native', false, true)).not.toMatch(/Bambuddy/)
    expect(routeDescription('native', true, false)).not.toMatch(/Bambuddy/)
  })
})
