import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { PLATE_DOCUMENT } from '../../mocks/features/plateDocuments'
import { previewOpacity } from '../../lib/rgba'
import { afterOps, matrixOf, objectsInBox, partLook, partMatrix, plateObjects, slotColour, withFilaments } from './plateModel'

describe('plateModel (#6277)', () => {
  it("reads a 3MF transform's columns, then its translation", () => {
    // A quarter turn about z, then a move: x goes to y.
    const m = matrixOf([0, 1, 0, -1, 0, 0, 0, 0, 1, 10, 20, 30])
    const p = new THREE.Vector3(1, 0, 0).applyMatrix4(m)
    expect(p.toArray().map((v) => Math.round(v))).toEqual([10, 21, 30])
  })

  it("places a part by its object's transform after its own", () => {
    const object = PLATE_DOCUMENT.objects.o1!
    const part = PLATE_DOCUMENT.parts['o1.p2']!
    const p = new THREE.Vector3().applyMatrix4(partMatrix(object, part))
    expect(p.toArray()).toEqual([100, 100, 20])
  })

  it('lists a plate’s objects in print order with their parts', () => {
    const shown = plateObjects(PLATE_DOCUMENT, 0)
    expect(shown.map((s) => [s.object.id, s.parts.map((p) => p.id)])).toEqual([
      ['o1', ['o1.p1', 'o1.p2']],
      ['o2', ['o2.p1']],
    ])
    expect(plateObjects(PLATE_DOCUMENT, 5)).toEqual([])
  })

  it("colours a slot from the document's filaments, grey past them", () => {
    expect(slotColour(PLATE_DOCUMENT, 2)).toBe('#1F6FEB')
    expect(slotColour(PLATE_DOCUMENT, 9)).toBe('#9aa3ad')
  })

  it('keeps the objects whose centre is in a box drawn either way', () => {
    const centres = new Map([
      ['o1', { x: 10, y: 10 }],
      ['o2', { x: 50, y: 50 }],
    ])
    expect(objectsInBox(centres, { from: { x: 60, y: 60 }, to: { x: 40, y: 0 } })).toEqual(['o2'])
    expect(objectsInBox(centres, { from: { x: 0, y: 0 }, to: { x: 100, y: 100 } })).toEqual(['o1', 'o2'])
  })

  it('draws a slot in the colour the host names, and keeps the rest', () => {
    const printed = withFilaments(PLATE_DOCUMENT, [null, '#ff0000', '#00ff00'])
    expect(slotColour(printed, 1)).toBe('#E8E4DC')
    expect(slotColour(printed, 2)).toBe('#ff0000')
    expect(slotColour(printed, 3)).toBe('#00ff00')
    expect(withFilaments(PLATE_DOCUMENT, [null])).toBe(PLATE_DOCUMENT)
  })

  it("draws a part in its slot's alpha, and a part that does not print faint (#9636)", () => {
    const part = Object.values(PLATE_DOCUMENT.parts).find((p) => p.volume_type === 'part')!
    const solid = partLook(PLATE_DOCUMENT, part)
    expect(solid.opacity).toBe(1)
    expect(solid.translucent).toBe(false)
    const filaments: (string | null)[] = PLATE_DOCUMENT.filaments.map(() => null)
    filaments[part.slot - 1] = '#ff942580'
    const clear = partLook(withFilaments(PLATE_DOCUMENT, filaments), part)
    expect(clear.colour).toBe('#ff9425')
    expect(clear.opacity).toBeCloseTo(previewOpacity('#ff942580'))
    expect(clear.translucent).toBe(true)
    const modifier = partLook(PLATE_DOCUMENT, { ...part, volume_type: 'modifier' })
    expect(modifier.opacity).toBeLessThan(1)
    expect(modifier.translucent).toBe(true)
  })
})

// #10996 — the objects pending ops make on save, which keep Delete on for the last shown object.
describe('afterOps made (#10996)', () => {
  const made = (...ops: { op: string; [key: string]: unknown }[]) => afterOps(PLATE_DOCUMENT, ops).made

  it('counts one object for a merge of objects still there', () => {
    expect(made({ op: 'merge', ids: ['o1', 'o2'] })).toBe(1)
    expect(made({ op: 'delete', ids: ['o1', 'o2'] }, { op: 'merge', ids: ['o1', 'o2'] })).toBe(0)
  })

  it('counts one object per part for a split to objects', () => {
    expect(made({ op: 'split_to_objects', id: 'o1' })).toBe(2)
    expect(made({ op: 'delete', ids: ['o1'] }, { op: 'split_to_objects', id: 'o1' })).toBe(0)
  })

  it("counts a duplicate's copies only for an object still there and a count that is a number", () => {
    expect(made({ op: 'duplicate', id: 'o2', count: 3 })).toBe(3)
    expect(made({ op: 'delete', ids: ['o2'] }, { op: 'duplicate', id: 'o2', count: 3 })).toBe(0)
    expect(made({ op: 'duplicate', id: 'o2', count: '3' })).toBe(0)
    expect(made({ op: 'duplicate', id: 'o2', count: 2 }, { op: 'delete', ids: ['o2'] })).toBe(2)
  })
})
