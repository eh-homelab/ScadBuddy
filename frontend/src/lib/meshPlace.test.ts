import { describe, expect, it } from 'vitest'
import { findingBoxes, placeOnPreview, placePreviewUrl } from './meshPlace'

describe('placeOnPreview (#10230)', () => {
  it('moves a box by the plate offset and turns it Y up, as the plate preview mesh is', () => {
    // Measured on test-fixtures/plate-document/arrange-output.3mf plate 1: the analysis
    // box (0,0,0)-(50,20,5), the build items' move (103,118,0), and the plate GLB's
    // bounds [[103,0,-138],[153,5,-118]].
    const placed = placeOnPreview({ min: [0, 0, 0], max: [50, 20, 5] }, [103, 118, 0])
    expect(placed.centre).toEqual([128, 2.5, -128])
    expect(placed.size).toEqual([50, 5, 20])
  })
})

describe('placePreviewUrl', () => {
  it('names the plate mesh of an output or a library file, and none for a configuration', () => {
    const frame = { plate: 2, offset: [0, 0, 0] as [number, number, number] }
    expect(placePreviewUrl({ output_id: 'a'.repeat(32) }, frame)).toBe(`/api/v1/outputs/${'a'.repeat(32)}/preview.glb?plate=2`)
    expect(placePreviewUrl({ library_file_id: 7 }, frame)).toBe('/api/v1/print/library/7/preview.glb?plate=2')
    expect(placePreviewUrl({ slug: 'keychain', params: {} }, frame)).toBeNull()
  })
})

describe('findingBoxes', () => {
  const bbox = { min: [1, 2, 3] as [number, number, number], max: [4, 5, 6] as [number, number, number], size: [3, 3, 3] as [number, number, number] }
  it('gives a mesh finding its one box, and none for a finding with no region', () => {
    expect(findingBoxes({ kind: 'mesh', bbox, edges: [], edges_truncated: false })).toHaveLength(1)
    expect(findingBoxes({ kind: 'choices', bbox, edges: [], edges_truncated: false })).toEqual([])
    expect(findingBoxes({ kind: 'mesh', edges: [], edges_truncated: false })).toEqual([])
    expect(findingBoxes(null)).toEqual([])
  })
})
