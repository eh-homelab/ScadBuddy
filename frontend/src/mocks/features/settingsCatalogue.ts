import { HttpResponse, http } from 'msw'
import type { CatalogueSetting } from '../../api/settingsCatalogue'

/**
 * #6281 — Go core's `GET /print/settings-catalogue` (`internal/settingscatalogue`, #6273): some
 * settings of its `settings-catalogue.json`, copied as it holds them (Bambu Studio
 * 02.09.02.65): the keys of `processValues.ts`, a few part keys and a filament key. The mock
 * answers every one of them whatever the query, and 404 with no body while
 * `setSettingsCatalogueServed(false)`.
 */

export const CATALOGUE_VERSION = '02.09.02.65'

export const CATALOGUE_SETTINGS: CatalogueSetting[] = [
  {
    "key": "bottom_shell_layers",
    "label": "Bottom shell layers",
    "tooltip": "This is the number of solid layers of bottom shell, including the bottom surface layer. When the thickness calculated by this value is thinner than bottom shell thickness, the bottom shell layers will be increased",
    "type": "int",
    "unit": null,
    "min": 0,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Strength",
    "group": "Top/bottom shells",
    "order": 82,
    "wiki": null,
    "scope": "region"
  },
  {
    "key": "brim_type",
    "label": "Brim type",
    "tooltip": "This controls the generation of the brim at outer and/or inner side of models. Auto means the brim width is analysed and calculated automatically.",
    "type": "enum",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Others",
    "group": "Bed adhension",
    "order": 220,
    "wiki": "auto-brim",
    "scope": "object"
  },
  {
    "key": "cooling_slowdown_logic",
    "label": "Cooling slowdown logic",
    "tooltip": "Determines how the printer slows down when minimum layer time isn't reached.\n\n'Uniform cooling' slows down all print features equally (current default behavior).\n\n'Consistent surface' prioritizes slowing infill and internal perimeters first, preserving external perimeter speed for better surface finish on glossy filaments. This helps reduce VFA (Vertical Fine Artifacts) and maintains consistent surface shine.",
    "type": "enums",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [
      "uniform_cooling",
      "consistent_surface"
    ],
    "enum_labels": [
      "Uniform cooling",
      "Consistent surface"
    ],
    "mode": "develop",
    "page": null,
    "group": null,
    "order": null,
    "wiki": null,
    "scope": "filament"
  },
  {
    "key": "enable_prime_tower",
    "label": "Enable",
    "tooltip": "The wiping tower can be used to clean up the residue on the nozzle and stabilize the chamber pressure inside the nozzle, in order to avoid appearance defects when printing objects.",
    "type": "bool",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Others",
    "group": "Prime tower",
    "order": 223,
    "wiki": "parameter/prime-tower",
    "scope": "print"
  },
  {
    "key": "ironing_speed",
    "label": "Ironing speed",
    "tooltip": "Print speed of ironing lines",
    "type": "float",
    "unit": "mm/s",
    "min": 0,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "advanced",
    "page": "Quality",
    "group": "Ironing",
    "order": 40,
    "wiki": null,
    "scope": "region"
  },
  {
    "key": "ironing_type",
    "label": "Ironing Type",
    "tooltip": "Ironing is using small flow to print on same height of surface again to make flat surface more smooth. This setting controls which layer being ironed",
    "type": "enum",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [
      "no ironing",
      "top",
      "topmost",
      "solid"
    ],
    "enum_labels": [
      "No ironing",
      "Top surfaces",
      "Topmost surface",
      "All solid layer"
    ],
    "mode": "advanced",
    "page": "Quality",
    "group": "Ironing",
    "order": 38,
    "wiki": "parameter/ironing",
    "scope": "region"
  },
  {
    "key": "layer_height",
    "label": "Layer height",
    "tooltip": "Slicing height for each layer. Smaller layer height means more accurate and more printing time",
    "type": "float",
    "unit": "mm",
    "min": 0,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Quality",
    "group": "Layer height",
    "order": 0,
    "wiki": "layer-height",
    "scope": "object"
  },
  {
    "key": "outer_wall_speed",
    "label": "Outer wall",
    "tooltip": "Speed of outer wall which is outermost and visible. It's used to be slower than inner wall speed to get better quality.",
    "type": "floats",
    "unit": "mm/s",
    "min": 0,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "advanced",
    "page": "Speed",
    "group": "Other layers speed",
    "order": 129,
    "wiki": null,
    "scope": "region"
  },
  {
    "key": "print_sequence",
    "label": "Print sequence",
    "tooltip": "Print sequence, layer by layer or object by object",
    "type": "enum",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [
      "by layer",
      "by object"
    ],
    "enum_labels": [
      "By layer",
      "By object"
    ],
    "mode": "simple",
    "page": "Others",
    "group": "Special mode",
    "order": 259,
    "wiki": "sequent-print",
    "scope": "print"
  },
  {
    "key": "skirt_loops",
    "label": "Skirt loops",
    "tooltip": "Number of loops for the skirt. Zero means disabling skirt",
    "type": "int",
    "unit": null,
    "min": 0,
    "max": 10,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Others",
    "group": "Bed adhension",
    "order": 217,
    "wiki": null,
    "scope": "print"
  },
  {
    "key": "sparse_infill_density",
    "label": "Sparse infill density",
    "tooltip": "Density of internal sparse infill, 100% means solid throughout",
    "type": "percent",
    "unit": "%",
    "min": 0,
    "max": 100,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Strength",
    "group": "Sparse infill",
    "order": 88,
    "wiki": null,
    "scope": "region"
  },
  {
    "key": "sparse_infill_pattern",
    "label": "Sparse infill pattern",
    "tooltip": "Line pattern for internal sparse infill",
    "type": "enum",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [
      "concentric",
      "zig-zag",
      "grid",
      "line",
      "cubic",
      "triangles",
      "tri-hexagon",
      "gyroid",
      "honeycomb",
      "adaptivecubic",
      "alignedrectilinear",
      "3dhoneycomb",
      "hilbertcurve",
      "archimedeanchords",
      "octagramspiral",
      "supportcubic",
      "lightning",
      "crosshatch",
      "zigzag",
      "crosszag",
      "lockedzag",
      "2dlattice"
    ],
    "enum_labels": [
      "Concentric",
      "Rectilinear",
      "Grid",
      "Line",
      "Cubic",
      "Triangles",
      "Tri-hexagon",
      "Gyroid",
      "Honeycomb",
      "Adaptive Cubic",
      "Aligned Rectilinear",
      "3D Honeycomb",
      "Hilbert Curve",
      "Archimedean Chords",
      "Octagram Spiral",
      "Support Cubic",
      "Lightning",
      "Cross Hatch",
      "Zig Zag",
      "Cross Zag",
      "Locked Zag",
      "2D Lattice"
    ],
    "mode": "simple",
    "page": "Strength",
    "group": "Sparse infill",
    "order": 90,
    "wiki": "fill-patterns#infill types and their properties of sparse",
    "scope": "region"
  },
  {
    "key": "top_shell_layers",
    "label": "Top shell layers",
    "tooltip": "This is the number of solid layers of top shell, including the top surface layer. When the thickness calculated by this value is thinner than top shell thickness, the top shell layers will be increased",
    "type": "int",
    "unit": null,
    "min": 0,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Strength",
    "group": "Top/bottom shells",
    "order": 77,
    "wiki": null,
    "scope": "region"
  },
  {
    "key": "wall_loops",
    "label": "Wall loops",
    "tooltip": "Number of walls of every layer",
    "type": "int",
    "unit": null,
    "min": 0,
    "max": 1000,
    "enum_values": [],
    "enum_labels": [],
    "mode": "simple",
    "page": "Strength",
    "group": "Walls",
    "order": 70,
    "wiki": "wall-generator",
    "scope": "region"
  },
  {
    "key": "wipe_tower_no_sparse_layers",
    "label": "No sparse layers (experimental)",
    "tooltip": "If enabled, the wipe tower will not be printed on layers with no toolchanges. On layers with a toolchange, extruder will travel downward to print the wipe tower. User is responsible for ensuring there is no collision with the print.",
    "type": "bool",
    "unit": null,
    "min": null,
    "max": null,
    "enum_values": [],
    "enum_labels": [],
    "mode": "develop",
    "page": "Others",
    "group": "Prime tower",
    "order": 254,
    "wiki": "parameter/prime-tower",
    "scope": "print"
  }
]

let served = true

export function setSettingsCatalogueServed(value: boolean): void {
  served = value
}

export function reset(): void {
  served = true
}

export const handlers = [
  http.get('/api/v1/print/settings-catalogue', () => {
    if (!served) return new HttpResponse(null, { status: 404 })
    return HttpResponse.json({
      version: CATALOGUE_VERSION,
      source: `https://github.com/bambulab/BambuStudio/tree/v${CATALOGUE_VERSION}`,
      total: CATALOGUE_SETTINGS.length,
      items: CATALOGUE_SETTINGS,
    })
  }),
]
