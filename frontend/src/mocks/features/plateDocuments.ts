import { HttpResponse, http } from 'msw'
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js'
import type { PlateDocument } from '../../api/plateDocument'

/**
 * #6277 — Go core's area `plate-documents` (`tools/go/core/internal/platedocs`): an output's or a
 * library file's plate document, and each part's mesh blob. Off by default, as the area is
 * where core does not serve it: every route then answers 404 with no body, and `PlateEditor`
 * shows its host's fallback. `setPlateDocumentsServed(true)` serves `PLATE_DOCUMENT` for every
 * source (as does `"1"` under `PLATE_DOCUMENTS_SEED_KEY`), and each mesh as a box in a
 * one-object 3MF.
 */

const base = '/api/v1'

const cube = 'plate_mesh-' + 'c'.repeat(64)
const peg = 'plate_mesh-' + 'd'.repeat(64)

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]
const at = (x: number, y: number, z = 0) => [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z]

/** Two plates: a two-part body with its own settings and a lid in an assembly; a lone peg. */
export const PLATE_DOCUMENT: PlateDocument = {
  version: 1,
  plates: [
    { id: 'pl1', name: 'Body and lid', index: 1, objects: ['o1', 'o2'], settings: {} },
    { id: 'pl2', name: null, index: 2, objects: ['o3'], settings: {} },
  ],
  objects: {
    o1: { id: 'o1', name: 'Body', transform: at(100, 100), parts: ['o1.p1', 'o1.p2'], settings: { wall_loops: '4' }, group: null },
    o2: { id: 'o2', name: 'Lid', transform: at(140, 100), parts: ['o2.p1'], settings: {}, group: 'g1' },
    o3: { id: 'o3', name: 'Peg', transform: at(120, 120), parts: ['o3.p1'], settings: {}, group: null },
  },
  parts: {
    'o1.p1': { id: 'o1.p1', name: 'Shell', mesh: { name: cube, mediaType: 'model/3mf' }, volume_type: 'part', slot: 1, transform: IDENTITY, settings: {}, provenance: null },
    'o1.p2': { id: 'o1.p2', name: 'Inlay', mesh: { name: peg, mediaType: 'model/3mf' }, volume_type: 'part', slot: 2, transform: at(0, 0, 20), settings: { sparse_infill_density: '40%' }, provenance: null },
    'o2.p1': { id: 'o2.p1', name: 'Lid', mesh: { name: cube, mediaType: 'model/3mf' }, volume_type: 'part', slot: 1, transform: IDENTITY, settings: {}, provenance: null },
    'o3.p1': { id: 'o3.p1', name: 'Peg', mesh: { name: peg, mediaType: 'model/3mf' }, volume_type: 'part', slot: 2, transform: IDENTITY, settings: {}, provenance: null },
  },
  groups: { g1: { id: 'g1', name: 'Box', objects: ['o2'] } },
  filaments: ['#E8E4DCFF', '#1F6FEBFF'],
  process_overrides: {},
}

/** `"1"` here in `sessionStorage` serves the area in the dev preview and the mocked e2e. */
export const PLATE_DOCUMENTS_SEED_KEY = 'scadbuddy.mock.plate-documents'

let served = false

export function setPlateDocumentsServed(value: boolean): void {
  served = value
}

export function reset(): void {
  served = false
}

function isServed(): boolean {
  return served || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(PLATE_DOCUMENTS_SEED_KEY) === '1')
}

/** A one-object 3MF of a box `size` mm on each side, standing on z = 0. */
function boxModel(size: number): Uint8Array {
  const s = size
  const vertices = [
    [0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0],
    [0, 0, s], [s, 0, s], [s, s, s], [0, s, s],
  ]
  const triangles = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7],
  ]
  const model =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n' +
    ' <resources>\n  <object id="1" type="model">\n   <mesh>\n    <vertices>\n' +
    vertices.map(([x, y, z]) => `     <vertex x="${x}" y="${y}" z="${z}"/>`).join('\n') +
    '\n    </vertices>\n    <triangles>\n' +
    triangles.map(([a, b, c]) => `     <triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('\n') +
    '\n    </triangles>\n   </mesh>\n  </object>\n </resources>\n <build>\n  <item objectid="1"/>\n </build>\n</model>\n'
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>',
    ),
    '3D/3dmodel.model': strToU8(model),
  })
}

export const handlers = [
  http.get(`${base}/outputs/:id/plate-document`, () =>
    isServed() ? HttpResponse.json(PLATE_DOCUMENT) : new HttpResponse(null, { status: 404 }),
  ),
  http.get(`${base}/library/files/:id/plate-document`, () =>
    isServed() ? HttpResponse.json(PLATE_DOCUMENT) : new HttpResponse(null, { status: 404 }),
  ),
  http.get(`${base}/plate-meshes/:name`, ({ params }) => {
    if (!isServed()) return new HttpResponse(null, { status: 404 })
    const name = String(params.name)
    if (name !== cube && name !== peg) {
      return HttpResponse.json({ status: 404, detail: 'No plate mesh has that name.', code: 'mesh_not_found' }, { status: 404 })
    }
    const body = boxModel(name === cube ? 20 : 8)
    return new HttpResponse(body.buffer as ArrayBuffer, { headers: { 'Content-Type': 'model/3mf' } })
  }),
]
