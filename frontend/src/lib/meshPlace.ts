import { api } from '../api/client'
import type { AnalysisTarget, BoundingBox, DiagnosticLocation, MeshFrame } from '../api/types'
import { describeLocation, describePlace } from './analyzers'

/** A box on a plate's preview mesh: its centre and its size along the scene's X, Y and Z, in mm. */
export interface SceneBox {
  centre: [number, number, number]
  size: [number, number, number]
}

/**
 * #10230 — a finding's box on the plate's preview mesh. The box is in the analysis's frame
 * (mm, Z up); `offset` moves it to where the file places the plate, and the preview mesh is
 * that frame turned Y up (`render/glb.py` `Z_UP_TO_Y_UP`: x, y, z go to x, z, −y). The
 * frames are measured in `docs/features/print-dialog-and-slicing.md` ("Where a finding is
 * on the model").
 */
export function placeOnPreview(box: Pick<BoundingBox, 'min' | 'max'>, offset: MeshFrame['offset']): SceneBox {
  const [x0, y0, z0] = box.min
  const [x1, y1, z1] = box.max
  const [ox, oy, oz] = offset
  return {
    centre: [(x0 + x1) / 2 + ox, (z0 + z1) / 2 + oz, -((y0 + y1) / 2 + oy)],
    size: [x1 - x0, z1 - z0, y1 - y0],
  }
}

/**
 * The preview mesh of the plate the findings were measured on, or null when the target
 * names no file of its own (a configuration, judged on an output the page does not know).
 */
export function placePreviewUrl(target: AnalysisTarget | undefined, frame: MeshFrame): string | null {
  if (target?.output_id) return api.outputPreviewGlbUrl(target.output_id, frame.plate)
  if (target?.library_file_id) return api.libraryPreviewGlbUrl(target.library_file_id, frame.plate)
  return null
}

/**
 * The boxes of a finding to mark, each with the words the findings list uses for it: its
 * places when it has several, else the box of a finding on the mesh. Empty when it has none.
 */
export function findingBoxes(
  location: DiagnosticLocation | null | undefined,
): { bbox: Pick<BoundingBox, 'min' | 'max'>; text: string }[] {
  if (!location) return []
  const places = location.places ?? []
  if (places.length > 0) return places.map((place) => ({ bbox: place.bbox, text: describePlace(place) }))
  if (location.kind === 'mesh' && location.bbox) return [{ bbox: location.bbox, text: describeLocation(location) }]
  return []
}
