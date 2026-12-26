import type {
  BambuddyStatus,
  BambuddyTargets,
  FilamentOptions,
  PrintOptions,
  PrintOptionsState,
  ProjectView,
  FolderView,
  BoundingBox,
  CatalogueFont,
  CustomizerSchema,
  FontFamily,
  CatalogueLibrary,
  Job,
  ManifestObject,
  MediaView,
  ModelSummary,
  ModelVersion,
  Output,
  Param,
  ParamPreset,
  Plate,
  PrintDetail,
  PrintRun,
  TimelapseFrames,
  PrintProgress,
  PrintSummary,
  RevisionSchema,
  Settings,
  BootstrapValue,
} from '../api/types'
// Node's loader (Playwright's) needs the attribute; Vite takes it too.
import settingDocsJson from '../api/settingDocs.json' with { type: 'json' }

/**
 * `group` carries a default on the wire, so the generated type makes it required —
 * every fixture parameter really does arrive with one.
 */
function param(group: string, rest: Omit<Param, 'group'>): Param {
  return { group, ...rest }
}

/**
 * #81 — a few rows of the backend's plate table (`render/plate_profiles.py`, generated
 * from Bambu Studio's machine profiles), as `GET /plate` serves them.
 */
export const defaultPlate: Plate = {
  model: null,
  name: 'Default plate',
  size: [256, 256],
  height: 250,
  usable: { min_x: 0, min_y: 0, max_x: 256, max_y: 256 },
}

export const plates: Record<string, Plate> = {
  H2C: {
    model: 'Bambu Lab H2C',
    name: 'H2C',
    size: [330, 320],
    height: 325,
    usable: { min_x: 25, min_y: 0, max_x: 325, max_y: 320 },
  },
  A1M: {
    model: 'Bambu Lab A1 mini',
    name: 'A1 mini',
    size: [180, 180],
    height: 180,
    usable: { min_x: 0, min_y: 0, max_x: 180, max_y: 180 },
  },
}

/** A bounding box as the API reports it: corners plus the size, not a bare `{x,y,z}`. */
export function bbox(x: number, y: number, z: number): BoundingBox {
  return { min: [-x / 2, -y / 2, 0], max: [x / 2, y / 2, z], size: [x, y, z] }
}

export const keychainSchema: CustomizerSchema = {
  title: 'Name Keychain',
  source_sha256: 'f'.repeat(64),
  groups: ['Text', 'Plate', 'Colours'],
  parameters: [
    param('Text', {
      name: 'name',
      type: 'string',
      initial: 'Reagan',
      caption: 'Name on the tag',
      max_length: 20,
    }),
    param('Text', { name: 'font', type: 'font', initial: 'Liberation Sans:style=Bold', caption: 'Typeface' }),
    param('Text', {
      name: 'text_size',
      type: 'slider',
      initial: 14,
      caption: 'Text size',
      min: 6,
      max: 28,
      step: 0.5,
    }),
    param('Text', {
      name: 'text_depth',
      type: 'slider',
      initial: 1.6,
      // As long as real captions run (#1036): HistoryPage's diff must wrap it.
      caption: 'How far the letters stand proud of the plate, mm',
      min: 0.4,
      max: 4,
      step: 0.2,
    }),
    param('Plate', {
      name: 'thickness',
      type: 'slider',
      initial: 5.2,
      caption: 'Plate thickness',
      min: 2,
      max: 10,
      step: 0.2,
    }),
    param('Plate', { name: 'padding', type: 'number', initial: 6, caption: 'Margin around the text' }),
    param('Plate', { name: 'corner_radius', type: 'integer', initial: 4, caption: 'Corner radius' }),
    param('Plate', { name: 'keyring_hole', type: 'boolean', initial: true, caption: 'Keyring hole' }),
    param('Plate', {
      name: 'hole_side',
      type: 'select',
      initial: 'left',
      caption: 'Hole position',
      options: [
        { name: 'Left', value: 'left' },
        { name: 'Right', value: 'right' },
        { name: 'Top centre', value: 'top' },
      ],
    }),
    param('Colours', { name: 'body_color', type: 'color', initial: '#1B6CA8', caption: 'Plate' }),
    param('Colours', { name: 'text_color', type: 'color', initial: '#E8532F', caption: 'Text' }),
  ],
}

/** #425 — maze-puzzle's parameters that its own panel shows (models/maze-puzzle/model.scad). */
export const mazeSchema: CustomizerSchema = {
  title: 'Ball Maze',
  source_sha256: 'e'.repeat(64),
  groups: ['Play', 'Colours'],
  parameters: [
    param('Play', {
      name: 'mode',
      type: 'select',
      initial: 'open_tray',
      caption: 'Play mode',
      options: [
        { name: 'Open tray', value: 'open_tray' },
        { name: 'Ball with snap-on lid', value: 'ball_lid' },
      ],
    }),
    param('Play', { name: 'ball_d', type: 'slider', initial: 6, caption: 'Ball diameter', min: 4, max: 12, step: 0.5 }),
    param('Colours', { name: 'wall_color', type: 'color', initial: '#006064', caption: 'Maze walls and border' }),
    param('Colours', { name: 'lid_color', type: 'color', initial: '#FFFFFF', caption: 'Lid, ball_lid mode only' }),
  ],
}

/** #1737 — dollhouse-kit's parameters (models/dollhouse-kit/model.scad), enough of them
 *  that its designer's side column is as long as the real one. */
export const dollhouseSchema: CustomizerSchema = {
  title: 'Dollhouse Kit',
  source_sha256: 'd'.repeat(64),
  groups: ['Piece', 'Grid', 'Exterior', 'Interior', 'Windows', 'Colours'],
  parameters: [
    param('Piece', {
      name: 'piece',
      type: 'select',
      initial: 'wall_window',
      caption: 'Piece',
      options: [
        { name: 'Wall', value: 'wall' },
        { name: 'Wall with window', value: 'wall_window' },
        { name: 'Door wall - lower course', value: 'wall_door_lower' },
        { name: 'Door wall - upper course', value: 'wall_door_upper' },
        { name: 'Door leaf - lower half', value: 'door_leaf_lower' },
        { name: 'Door leaf - upper half', value: 'door_leaf_upper' },
        { name: 'Corner post', value: 'corner_post' },
        { name: 'Floor tile', value: 'floor_tile' },
        { name: 'Roof panel', value: 'roof_panel' },
        { name: 'Stairs - lower half', value: 'stairs_lower' },
        { name: 'Stairs - upper half', value: 'stairs_upper' },
        { name: 'Railing', value: 'railing' },
        { name: 'Connectors (keys / pegs / hinge pins)', value: 'connectors' },
      ],
    }),
    param('Piece', {
      name: 'course',
      type: 'select',
      initial: 'upper',
      caption: 'Course',
      options: [
        { name: 'Lower course', value: 'lower' },
        { name: 'Upper course', value: 'upper' },
      ],
    }),
    param('Grid', { name: 'module_size', type: 'slider', initial: 150, caption: 'Module size', min: 75, max: 150, step: 5 }),
    param('Grid', { name: 'width_units', type: 'slider', initial: 1, caption: 'Width in modules', min: 0.5, max: 2, step: 0.5 }),
    param('Grid', { name: 'depth_units', type: 'slider', initial: 2, caption: 'Depth in modules', min: 0.5, max: 2, step: 0.5 }),
    param('Grid', { name: 'course_height', type: 'slider', initial: 210, caption: 'Course height', min: 105, max: 240, step: 5 }),
    param('Exterior', {
      name: 'exterior',
      type: 'select',
      initial: 'plain',
      caption: 'Exterior',
      options: ['plain', 'siding', 'brick', 'stone', 'stucco'].map((value) => ({ name: value, value })),
    }),
    param('Interior', {
      name: 'wallpaper',
      type: 'select',
      initial: 'stripes',
      caption: 'Wallpaper',
      options: ['none', 'stripes', 'polka_dots', 'diamonds', 'hearts', 'stars'].map((value) => ({ name: value, value })),
    }),
    param('Interior', { name: 'wainscoting', type: 'boolean', initial: true, caption: 'Wainscoting' }),
    param('Windows', { name: 'window_width', type: 'slider', initial: 70, caption: 'Window width', min: 20, max: 180, step: 5 }),
    param('Windows', { name: 'shutters', type: 'boolean', initial: true, caption: 'Shutters' }),
    param('Colours', { name: 'wall_color', type: 'color', initial: '#F3E9D2', caption: 'Walls' }),
    param('Colours', { name: 'trim_color', type: 'color', initial: '#FFFFFF', caption: 'Trim' }),
  ],
}

/** #5376 — the bookmark's eight parameter groups (models/bookmark/model.scad), with a
 *  few of its parameters each: enough groups that the tab list wraps in the real panel.
 *  The groups are a copy of that file's sections, kept by hand: nothing checks them, so
 *  they may drift when the template changes. The e2e tab wrap test needs only enough
 *  of them to wrap, not an exact copy. */
export const bookmarkSchema: CustomizerSchema = {
  title: 'Bookmark',
  source_sha256: 'b'.repeat(64),
  groups: ['Shape', 'Corner clip', 'Mask', 'Overlay', 'Text', 'Layers', 'Beads', 'Colours'],
  parameters: [
    param('Shape', {
      name: 'shape',
      type: 'select',
      initial: 'tassel',
      caption: 'Outline',
      options: [
        { name: 'Classic - rounded rectangle', value: 'classic' },
        { name: 'Tassel - with a cord hole', value: 'tassel' },
        { name: 'Pointed end', value: 'pointed' },
      ],
    }),
    param('Shape', { name: 'length', type: 'slider', initial: 150, caption: 'Length', min: 60, max: 250, step: 5 }),
    param('Shape', { name: 'width', type: 'slider', initial: 40, caption: 'Width', min: 20, max: 80, step: 1 }),
    param('Corner clip', { name: 'corner_size', type: 'slider', initial: 55, caption: 'Clip size', min: 30, max: 100, step: 1 }),
    param('Mask', { name: 'mask_scale', type: 'slider', initial: 100, caption: 'Mask scale, %', min: 10, max: 300, step: 5 }),
    param('Mask', { name: 'mask_invert', type: 'boolean', initial: false, caption: 'Invert the mask' }),
    param('Overlay', { name: 'overlay_scale', type: 'slider', initial: 55, caption: 'Overlay scale, %', min: 10, max: 300, step: 5 }),
    param('Text', { name: 'label', type: 'string', initial: 'Keep reading', caption: 'Text', max_length: 40 }),
    param('Text', { name: 'text_size', type: 'slider', initial: 11, caption: 'Text size', min: 4, max: 30, step: 0.5 }),
    param('Layers', { name: 'two_tone', type: 'boolean', initial: false, caption: 'Two-tone top layers' }),
    param('Layers', { name: 'border', type: 'boolean', initial: true, caption: 'Coloured rim' }),
    param('Beads', { name: 'bead_count', type: 'slider', initial: 2, caption: 'Beads', min: 0, max: 6, step: 1 }),
    param('Colours', { name: 'base_color', type: 'color', initial: '#2E86DE', caption: 'Base' }),
    param('Colours', { name: 'text_color', type: 'color', initial: '#FFFFFF', caption: 'Text' }),
  ],
}

export const gridfinitySchema: CustomizerSchema = {
  title: 'Gridfinity Bin',
  source_sha256: 'a'.repeat(64),
  groups: ['Size', 'Features'],
  parameters: [
    param('Size', { name: 'units_x', type: 'integer', initial: 2, caption: 'Width in grid units' }),
    param('Size', { name: 'units_y', type: 'integer', initial: 1, caption: 'Depth in grid units' }),
    param('Size', {
      name: 'height_units',
      type: 'slider',
      initial: 3,
      caption: 'Height in 7 mm units',
      min: 1,
      max: 12,
      step: 1,
    }),
    param('Features', { name: 'magnets', type: 'boolean', initial: false, caption: 'Magnet holes' }),
    param('Features', { name: 'label_tab', type: 'boolean', initial: true, caption: 'Label tab' }),
    param('Features', { name: 'bin_color', type: 'color', initial: '#2E7D5B', caption: 'Bin' }),
    // #204 — `label_art = ""; // file:svg,png`
    param('Features', {
      name: 'label_art',
      type: 'file',
      initial: '',
      caption: 'Label artwork',
      accept: ['svg', 'png'],
      // What `with_samples` lists from the model's directory.
      samples: ['sample-heart.svg', 'sample-star.png'],
    }),
  ],
}

/**
 * The sample files `GET /models/{slug}/samples/{name}` serves, keyed by slug then
 * bare name — the files behind a `file` parameter's `samples` above.
 */
export const sampleFiles: Record<string, Record<string, { type: string; body: string }>> = {
  'gridfinity-bin': {
    'sample-heart.svg': {
      type: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M5 9 1 4a2 2 0 0 1 4-2 2 2 0 0 1 4 2Z"/></svg>',
    },
    // A 1x1 PNG, base64.
    'sample-star.png': {
      type: 'image/png',
      body: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4DwABAQEABRjYTgAAAABJRU5ErkJggg==',
    },
  },
}

/**
 * #192 — a built-in template (#155): shipped in the image, id `builtin:<slug>`, and
 * read-only — the write routes answer 403. The colon makes it the fixture that
 * catches an id put into a URL unencoded.
 */
export const BUILTIN_SLUG = 'builtin:keychain-template'

/** Which default render the built-in's preview is: the source key's first 16 characters. */
export const BUILTIN_PREVIEW_ID = '5eed0f00d5eed0f0'

export const builtinSchema: CustomizerSchema = { ...keychainSchema, title: 'Keychain Template' }

/**
 * #274 — the bytes the media routes serve: a 1×1 PNG, and the head of an MP4 (its
 * `ftyp` box), which is all the backend reads to type one.
 */
export const MEDIA_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4DwABAQEABRjYTgAAAABJRU5ErkJggg=='
export const MEDIA_MP4_BASE64 = 'AAAAGGZ0eXBpc29tAAACAGlzb21pc28y'

function image(id: string, caption = ''): MediaView {
  return { id, file: `${id}.png`, kind: 'image', caption, poster: null, missing: false, readonly: false, content_type: 'image/png', size: 67 }
}

/** #274 — the template of mine with a gallery: three images and a video. */
export const GALLERY_SLUG = 'creme-coaster'
/** #425 — templates with their own interface: one that mounts, one that throws. */
export const UI_DEMO_SLUG = 'ui-demo'
export const UI_BROKEN_SLUG = 'ui-broken'
/**
 * #3777 — a template with a pipeline but no `migrate`, and a page-slot interface: its
 * saved preset is a version behind, so applying it fails to migrate and the page slot
 * shows the inputs read-only (RawInputs, capped).
 */
export const UNMIGRATED_SLUG = 'ui-unmigrated'
/** The mock templates with a pipeline that defines no `migrate` (the agent's migrate 422s). */
export const PIPELINE_WITHOUT_MIGRATE: ReadonlySet<string> = new Set([UNMIGRATED_SLUG])
/** The commit `ui-demo`'s record is at. */
export const UI_DEMO_VERSION = commit('f0e1d2c3b4a5')
/**
 * The last commit to `ui-demo`'s `ui/` (#846), older than its record's: its UI loads
 * pinned, from `/versions/{commit}/ui/`. Different from the version, so the mocked runs
 * exercise `ui_version` and not the fallback to `version` (#1469).
 */
export const UI_DEMO_UI_VERSION = commit('e1d2c3b4a5f0')
/** #425 — the bundled maze-puzzle, whose own panel hides the lid colour without a lid. */
export const MAZE_SLUG = 'builtin:maze-puzzle'
/** #1737 — the bundled dollhouse-kit, whose designer takes the whole page (slot `page`). */
export const DOLLHOUSE_SLUG = 'builtin:dollhouse-kit'
/** The commit the dollhouse's record is at, and the one before it. */
export const DOLLHOUSE_VERSION = commit('7d6c5b4a3f2e')
const DOLLHOUSE_FIRST = commit('1e2d3c4b5a6f')

/** #5376 — a template with the bookmark's eight parameter groups. */
export const BOOKMARK_SLUG = 'bookmark'

/**
 * #274 — each template's media, in order (the first is the cover). The keychain has
 * only a legacy `thumbnail.png`, which the API lists as one image with the id
 * `thumbnail`; the coaster has three images and a video; the bin and the built-in
 * (whose default-render preview stands in) have none.
 */
export const media: Record<string, MediaView[]> = {
  'name-keychain': [
    {
      id: 'thumbnail',
      file: 'thumbnail.png',
      kind: 'image',
      caption: '',
      poster: null,
      missing: false,
      readonly: false,
      content_type: 'image/png',
      size: 67,
    },
  ],
  'gridfinity-bin': [],
  [BUILTIN_SLUG]: [],
  [GALLERY_SLUG]: [
    image('a1b2c3d4e5f6', 'Printed in blue and orange'),
    image('b2c3d4e5f6a1', 'The raised rim'),
    image('c3d4e5f6a1b2'),
    {
      id: 'd4e5f6a1b2c3',
      file: 'd4e5f6a1b2c3.mp4',
      kind: 'video',
      caption: 'Printing on an H2C',
      poster: 'd4e5f6a1b2c3-poster.png',
      missing: false,
      readonly: false,
      content_type: 'video/mp4',
      size: 24,
    },
  ],
}

const modelsSeed: ModelSummary[] = [
  {
    slug: 'name-keychain',
    name: 'Name Keychain',
    description: 'Two-colour keychain with raised text. The reference model for ScadBuddy.',
    tags: ['keychain', 'two-colour', 'text'],
    updated_at: '2026-09-21T18:04:00Z',
    has_thumbnail: true,
    thumbnail_source: 'model',
    thumbnail_output_id: null,
    upstream: null,
    has_readme: true,
    origin: 'mine',
    media: media['name-keychain'],
  },
  {
    slug: 'gridfinity-bin',
    name: 'Gridfinity Bin',
    description: 'Parametric storage bin on the 42 mm Gridfinity grid.',
    tags: ['storage', 'gridfinity'],
    updated_at: '2026-09-14T09:12:00Z',
    has_thumbnail: false,
    has_readme: false,
    origin: 'mine',
    media: [],
  },
  {
    slug: BUILTIN_SLUG,
    name: 'Keychain Template',
    description: 'The built-in keychain, to customize as it is or duplicate.',
    tags: ['keychain', 'template'],
    updated_at: '2026-09-01T00:00:00Z',
    // No bundled thumbnail and no output: its default-render preview stands in, as
    // the backend renders one for any model, built-in or mine, with neither.
    has_thumbnail: true,
    thumbnail_source: 'preview',
    thumbnail_output_id: null,
    thumbnail_preview_id: BUILTIN_PREVIEW_ID,
    upstream: null,
    has_readme: false,
    origin: 'builtin',
    media: media[BUILTIN_SLUG],
  },
  // #276 — an accented name and a tag with a space and `&`, for the catalogue filters.
  {
    slug: 'creme-coaster',
    name: 'Crème Coaster',
    description: 'A drinks coaster with a raised rim.',
    tags: ['kitchen', 'Tea & Coffee'],
    updated_at: '2026-09-18T12:00:00Z',
    has_thumbnail: true,
    thumbnail_source: 'model',
    thumbnail_output_id: null,
    has_readme: false,
    origin: 'mine',
    media: media[GALLERY_SLUG],
  },
  {
    slug: UI_DEMO_SLUG,
    name: 'UI Demo',
    description: 'A template with its own interface.',
    tags: ['custom-ui'],
    updated_at: '2026-09-01T09:00:00Z',
    has_thumbnail: false,
    thumbnail_source: null,
    thumbnail_output_id: null,
    upstream: null,
    has_readme: false,
    origin: 'mine',
    version: UI_DEMO_VERSION,
    ui_version: UI_DEMO_UI_VERSION,
    ui: { module: 'ui/index.js', slot: 'panel', api: 1 },
  },
  {
    slug: UI_BROKEN_SLUG,
    name: 'UI Broken',
    description: 'A template with its own interface.',
    tags: ['custom-ui'],
    updated_at: '2026-09-01T09:00:00Z',
    has_thumbnail: false,
    thumbnail_source: null,
    thumbnail_output_id: null,
    upstream: null,
    has_readme: false,
    origin: 'mine',
    ui: { module: 'ui/index.js', slot: 'panel', api: 1 },
  },
  {
    slug: MAZE_SLUG,
    name: 'Ball Maze',
    description: 'A tilt-and-roll ball maze with an optional snap-on lid.',
    tags: ['custom-ui'],
    updated_at: '2026-09-01T09:00:00Z',
    has_thumbnail: false,
    thumbnail_source: null,
    thumbnail_output_id: null,
    upstream: null,
    has_readme: false,
    origin: 'builtin',
    version: commit('9a8b7c6d5e4f'),
    ui_version: commit('8b7c6d5e4f9a'),
    ui: { module: 'ui/index.js', slot: 'panel', api: 1 },
  },
  {
    slug: DOLLHOUSE_SLUG,
    name: 'Dollhouse Kit',
    description: 'A modular 1:6 or 1:12 dollhouse printed as panels on one grid.',
    tags: ['custom-ui'],
    updated_at: '2026-08-15T09:00:00Z',
    has_thumbnail: false,
    thumbnail_source: null,
    thumbnail_output_id: null,
    upstream: null,
    has_readme: false,
    origin: 'builtin',
    version: DOLLHOUSE_VERSION,
    ui_version: commit('6c5b4a3f2e7d'),
    ui: { module: 'ui/index.js', slot: 'page', api: 1 },
    inputs_version: 1,
  },
  {
    slug: BOOKMARK_SLUG,
    name: 'Bookmark',
    description: 'A flat, multi-colour bookmark.',
    tags: ['bookmark'],
    updated_at: '2026-08-10T09:00:00Z',
    has_thumbnail: false,
    thumbnail_source: null,
    thumbnail_output_id: null,
    upstream: null,
    has_readme: false,
    origin: 'mine',
    media: [],
  },
  {
    slug: UNMIGRATED_SLUG,
    name: 'Unmigrated Inputs',
    description: 'A template whose saved inputs cannot be brought up to its version.',
    // No tags, the oldest date and a name that sorts last, so the catalogue's lists only
    // gain it at the end.
    tags: [],
    updated_at: '2026-08-01T09:00:00Z',
    has_thumbnail: false,
    thumbnail_source: null,
    thumbnail_output_id: null,
    upstream: null,
    has_readme: false,
    origin: 'mine',
    version: commit('5b4a3f2e7d6c'),
    ui_version: commit('4a3f2e7d6c5b'),
    ui: { module: 'ui/index.js', slot: 'page', api: 1 },
    inputs_version: 1,
  },
]

/**
 * #5701 — what each pipeline template declares (`RevisionSchema.pipeline` and
 * `pipeline_params`): the dollhouse's, as `models/dollhouse-kit` has it.
 */
export const pipelines: Record<string, { declared: NonNullable<RevisionSchema['pipeline']>; sets: string[]; fresh: Record<string, unknown> }> = {
  [DOLLHOUSE_SLUG]: {
    declared: {
      inputs_version: 1,
      inputs: {
        type: 'object',
        properties: {
          house: {
            type: 'object',
            title: 'House',
            properties: {
              cols: { type: 'integer', title: 'Modules wide', minimum: 1, maximum: 4 },
              rows: { type: 'integer', title: 'Modules deep', minimum: 1, maximum: 3 },
              storeys: { type: 'integer', title: 'Storeys', minimum: 1, maximum: 3 },
              windows: { type: 'integer', title: 'Windows per storey', minimum: 0, maximum: 14 },
            },
            required: ['cols', 'rows', 'storeys', 'windows'],
            additionalProperties: false,
          },
        },
        required: ['house'],
        additionalProperties: false,
      },
      fault: '',
    },
    sets: ['piece', 'course', 'width_units', 'depth_units', 'preview'],
    // What its `migrate` adds to inputs of version 0.
    fresh: { house: { cols: 2, rows: 1, storeys: 1, windows: 2 } },
  },
}

/** Phase 4 fields (spec 2026-09-27): inputs_version: 0. */
export const models: ModelSummary[] = modelsSeed.map((entry) => ({ inputs_version: 0, ...entry }))

/**
 * #90 — the git history of `name-keychain`. Commit ids are the real shape (40 hex
 * characters) because the routes match on it and the UI abbreviates to seven.
 */
function commit(seed: string): string {
  return seed.repeat(40).slice(0, 40)
}

export const versionIds = {
  added: commit('a1b2c3d4e5f6'),
  edited: commit('b7c8d9e0f1a2'),
  raised: commit('c3d4e5f6a7b8'),
  synced: commit('d9e0f1a2b3c4'),
  builtinFirst: commit('e5f6a7b8c9d0'),
  // The mocked assistant session's change to gridfinity-bin, and the version before it.
  binTall: commit('3f9c2a1b7d4e'),
  binFirst: commit('f0e1d2c3b4a5'),
}

export const versions: Record<string, ModelVersion[]> = {
  [DOLLHOUSE_SLUG]: [
    {
      commit: DOLLHOUSE_VERSION,
      short: DOLLHOUSE_VERSION.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-08-15T09:00:00Z',
      message: 'Sync built-in templates',
      files: [{ status: 'M', path: 'pipeline/pipeline.py' }],
      current: true,
    },
    {
      commit: DOLLHOUSE_FIRST,
      short: DOLLHOUSE_FIRST.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-08-02T09:00:00Z',
      message: 'Sync built-in templates',
      files: [{ status: 'A', path: 'model.scad' }],
      current: false,
    },
  ],
  'gridfinity-bin': [
    {
      commit: versionIds.binTall,
      short: versionIds.binTall.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-10-03T09:00:00Z',
      message: 'Edit gridfinity-bin source',
      files: [{ status: 'M', path: 'model.scad' }],
      current: true,
    },
    {
      commit: versionIds.binFirst,
      short: versionIds.binFirst.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-09-14T09:12:00Z',
      message: 'Add gridfinity-bin',
      files: [
        { status: 'A', path: 'model.json' },
        { status: 'A', path: 'model.scad' },
      ],
      current: false,
    },
  ],
  [BUILTIN_SLUG]: [
    {
      commit: versionIds.synced,
      short: versionIds.synced.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-09-01T00:00:00Z',
      message: 'Sync built-in templates',
      files: [{ status: 'M', path: 'model.scad' }],
      current: true,
    },
    {
      commit: versionIds.builtinFirst,
      short: versionIds.builtinFirst.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-08-01T00:00:00Z',
      message: 'Sync built-in templates',
      files: [{ status: 'A', path: 'model.scad' }],
      current: false,
    },
  ],
  'name-keychain': [
    {
      commit: versionIds.raised,
      short: versionIds.raised.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-09-21T18:04:00Z',
      message: 'Edit name-keychain source',
      files: [{ status: 'M', path: 'model.scad' }],
      current: true,
    },
    {
      commit: versionIds.edited,
      short: versionIds.edited.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-09-20T11:30:00Z',
      message: 'Update name-keychain metadata',
      files: [{ status: 'M', path: 'model.json' }],
      current: false,
    },
    {
      commit: versionIds.added,
      short: versionIds.added.slice(0, 7),
      author: 'ScadBuddy',
      date: '2026-09-19T08:00:00Z',
      message: 'Add name-keychain',
      files: [
        { status: 'A', path: 'model.json' },
        { status: 'A', path: 'model.scad' },
      ],
      current: false,
    },
  ],
}

export const versionPatches: Record<string, string> = {
  [versionIds.raised]: `diff --git a/name-keychain/model.scad b/name-keychain/model.scad
index 1111111..2222222 100644
--- a/name-keychain/model.scad
+++ b/name-keychain/model.scad
@@ -3,5 +3,5 @@
 text_size = 14;
-text_depth = 1.2;
+text_depth = 1.6;
 plate_thickness = 3;
`,
  [versionIds.edited]: `diff --git a/name-keychain/model.json b/name-keychain/model.json
index 3333333..4444444 100644
--- a/name-keychain/model.json
+++ b/name-keychain/model.json
@@ -1,3 +1,3 @@
-  "description": "Keychain."
+  "description": "Two-colour keychain with raised text."
`,
  [versionIds.added]: `diff --git a/name-keychain/model.scad b/name-keychain/model.scad
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/name-keychain/model.scad
@@ -0,0 +1,3 @@
+name = "Reagan";
+text_size = 14;
+text_depth = 1.2;
`,
}

/**
 * Per-template presets. The built-in ships one; the keychain of mine has one saved,
 * plus one whose parameter the template no longer has, which the picker must skip.
 */
export const presets: Record<string, ParamPreset[]> = {
  'name-keychain': [
    {
      id: 'template-tiny',
      name: 'Tiny',
      origin: 'template',
      params: { text_size: 10, keyring_hole: false },
      description: 'A small tag for a **zip pull**, without the keyring hole.',
      tags: ['small', 'zip pull'],
    },
    {
      id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
      name: 'Mum',
      origin: 'mine',
      params: { name: 'Mum', body_color: '#222222', text_color: '#FFFFFF' },
      description: '',
      tags: ['gift'],
      updated_at: '2026-09-20T10:00:00Z',
    },
    {
      id: 'b1b2c3d4e5f60718293a4b5c6d7e8f90',
      name: 'Old engraving',
      origin: 'mine',
      params: { name: 'Ada', engrave_depth: 2 },
      description: '',
      tags: [],
      updated_at: '2026-09-19T10:00:00Z',
    },
  ],
  [BUILTIN_SLUG]: [
    {
      id: 'template-tiny',
      name: 'Tiny',
      origin: 'template',
      params: { text_size: 10 },
      description: '',
      tags: [],
    },
  ],
  // #3777 — saved at version 0 of a template now at 1, with an error long enough to wrap.
  [UNMIGRATED_SLUG]: [
    {
      id: 'c1b2c3d4e5f60718293a4b5c6d7e8f90',
      name: 'Old',
      origin: 'mine',
      params: { name: 'Old' },
      inputs: { params: { name: 'Old' }, v: 0 },
      description: '',
      tags: [],
      updated_at: '2026-08-11T10:00:00Z',
    },
  ],
}

export const schemas: Record<string, CustomizerSchema> = {
  'name-keychain': keychainSchema,
  'gridfinity-bin': gridfinitySchema,
  [BUILTIN_SLUG]: builtinSchema,
  // #280 — the template page's gallery needs a template with media that opens.
  [GALLERY_SLUG]: { ...keychainSchema, title: 'Crème Coaster' },
  [UI_DEMO_SLUG]: keychainSchema,
  [UI_BROKEN_SLUG]: keychainSchema,
  [UNMIGRATED_SLUG]: keychainSchema,
  [MAZE_SLUG]: mazeSchema,
  [DOLLHOUSE_SLUG]: dollhouseSchema,
  [BOOKMARK_SLUG]: bookmarkSchema,
}

export const fonts: FontFamily[] = [
  { family: 'Liberation Sans', styles: ['Regular', 'Bold', 'Italic', 'Bold Italic'] },
  { family: 'Liberation Serif', styles: ['Regular', 'Bold'] },
  { family: 'DejaVu Sans', styles: ['Book', 'Bold', 'Oblique'] },
  { family: 'DejaVu Sans Mono', styles: ['Book', 'Bold'] },
  { family: 'Noto Sans', styles: ['Regular', 'Bold'] },
]

/**
 * A slice of the Google Fonts catalogue. `Pacifico` is the acceptance case from issue
 * #82: not in the image, so picking it has to install it first.
 */
export const fontCatalogue: CatalogueFont[] = [
  {
    family: 'Roboto',
    category: 'sans-serif',
    popularity: 1,
    installed: false,
    variants: [
      { weight: 400, italic: false },
      { weight: 700, italic: false },
    ],
  },
  {
    family: 'Noto Sans',
    category: 'sans-serif',
    popularity: 2,
    installed: true,
    variants: [{ weight: 400, italic: false }],
  },
  {
    family: 'Pacifico',
    category: 'handwriting',
    popularity: 3,
    installed: false,
    variants: [{ weight: 400, italic: false }],
  },
  {
    family: 'Lobster Two',
    category: 'display',
    popularity: 4,
    installed: false,
    variants: [
      { weight: 400, italic: false },
      { weight: 700, italic: false },
    ],
  },
  {
    family: 'Playfair Display',
    category: 'serif',
    popularity: 5,
    installed: false,
    variants: [{ weight: 400, italic: false }],
  },
]

/** The family the install route refuses, so the widget's error path is reachable. */
export const UNINSTALLABLE_FONT = 'Playfair Display'

/** #93 — the curated catalogue. No model starts with a pin: each pins its own. */
export const libraries: CatalogueLibrary[] = [
  {
    name: 'BOSL2',
    url: 'https://github.com/BelfrySCAD/BOSL2.git',
    ref: 'v2.0.761',
    licence: 'BSD-2-Clause',
    homepage: 'https://github.com/BelfrySCAD/BOSL2',
    description: 'The Belfry OpenSCAD Library: shapes, attachments, rounding, threading, gears, hinges, paths and transforms.',
    tags: ['general', 'shapes', 'attachments', 'rounding', 'threads', 'gears', 'screws'],
  },
  {
    name: 'dotSCAD',
    url: 'https://github.com/JustinSDK/dotSCAD.git',
    ref: 'v3.3',
    licence: 'LGPL-3.0',
    homepage: 'https://github.com/JustinSDK/dotSCAD',
    description: 'Paths, curves, sweeps, polyhedra, turtle graphics, mazes and other generative shapes.',
    tags: ['paths', 'curves', 'sweep', 'generative', 'turtle', 'maze'],
  },
]

/** A ref no mock upstream has, so adding at it fails the way a bad tag does. */
export const MISSING_REF = 'v9.9.9'

const outputsSeed: Omit<Output, 'failed_before_queueing'>[] = [
  {
    id: 'a'.repeat(32),
    slug: 'name-keychain',
    name: 'Reagan',
    job_id: 'b'.repeat(32),
    created_at: '2026-09-21T19:31:00Z',
    has_thumbnail: true,
    sent_to_bambuddy: true,
    source: 'back_office',
    params: {
      name: 'Reagan',
      font: 'Liberation Sans:style=Bold',
      text_size: 14,
      text_depth: 1.6,
      thickness: 5.2,
      padding: 6,
      corner_radius: 4,
      keyring_hole: true,
      hole_side: 'left',
      body_color: '#1B6CA8',
      text_color: '#E8532F',
    },
    bbox_mm: bbox(95.7, 34.6, 6.8),
    colors: ['#1B6CA8', '#E8532F'],
    manifest: [
      {
        part: 'piece-wall',
        file: 'model.scad',
        slug: 'name-keychain',
        revision: null,
        bbox: { min: [0, 0, 0], max: [60, 20, 5], size: [60, 20, 5] },
        footprint: [60, 20],
        colours: ['#1B6CA8', '#E8532F'],
        count: 2,
        plates: 1,
        bom_piece: 'wall',
        source_output: null,
        notes: [],
      },
    ],
    arranged_from: [],
    parts: [],
    warnings: [],
    library_files: [{ id: 8812, folder_id: 2, target_key: 'Bambu Lab H2C', sliced: [] }],
    queue_item_id: 4471,
  },
  {
    id: 'c'.repeat(32),
    slug: 'name-keychain',
    name: 'Nova',
    job_id: 'd'.repeat(32),
    created_at: '2026-09-20T11:22:00Z',
    has_thumbnail: false,
    sent_to_bambuddy: false,
    source: 'back_office',
    params: {
      name: 'Nova',
      font: 'Liberation Sans:style=Bold',
      text_size: 18,
      text_depth: 2,
      thickness: 5.2,
      padding: 6,
      corner_radius: 4,
      keyring_hole: true,
      hole_side: 'top',
      body_color: '#F2A93B',
      text_color: '#14181F',
    },
    bbox_mm: bbox(78.4, 40.2, 7.2),
    colors: ['#F2A93B', '#14181F'],
    parts: [],
    warnings: [],
    // #316 — one copy in the inbox, one kept in a project's folder.
    library_files: [
      {
        id: 8789,
        folder_id: 14,
        target_key: 'Bambu Lab H2C',
        sliced: [{ id: 8792, preset_key: '1' }],
      },
      { id: 8790, folder_id: 2, target_key: 'Bambu Lab H2C', sliced: [] },
    ],
  },
  {
    id: 'e'.repeat(32),
    slug: 'name-keychain',
    name: 'Workshop',
    job_id: 'f'.repeat(32),
    created_at: '2026-09-18T09:03:00Z',
    has_thumbnail: false,
    sent_to_bambuddy: false,
    source: 'back_office',
    params: {
      name: 'Workshop',
      font: 'DejaVu Sans:style=Bold',
      text_size: 12,
      text_depth: 1.6,
      thickness: 4,
      padding: 5,
      corner_radius: 2,
      keyring_hole: false,
      hole_side: 'left',
      body_color: '#1B6CA8',
      text_color: '#E8532F',
    },
    bbox_mm: bbox(104.1, 30.8, 5.6),
    colors: ['#1B6CA8', '#E8532F'],
    parts: [],
    warnings: [],
  },
]

/** #902 — what a re-render records for an output saved before Arrange: one object. */
export function backfilledManifest(slug: string, colours: string[]): ManifestObject[] {
  return [
    {
      part: 'piece-body',
      file: 'model.scad',
      slug,
      revision: null,
      bbox: { min: [0, 0, 0], max: [70, 30, 5], size: [70, 30, 5] },
      footprint: [70, 30],
      colours,
      count: 1,
      plates: 1,
      bom_piece: 'body',
      source_output: null,
      notes: [],
    } satisfies ManifestObject,
  ]
}

/**
 * Phase 4 fields (spec 2026-09-27): bom: [], files: [], record: null; and phase 5's
 * manifest: [], arranged_from: [], as the API sends them for an output saved before Arrange.
 */
export const outputs: Output[] = outputsSeed.map((entry) => ({
  bom: [],
  files: [],
  record: null,
  manifest: [],
  arranged_from: [],
  failed_before_queueing: false,
  ...entry,
}))

/**
 * The finished render that output `a…a` (Reagan) was saved from: `GET /jobs/:id` answers
 * it from the start, and the Activity mocks list its row (`features/activity.ts`).
 */
export const renderedJob: Job = {
  id: 'b'.repeat(32),
  slug: 'name-keychain',
  status: 'done',
  model_version: versionIds.raised,
  created_at: '2026-10-09T09:58:00Z',
  started_at: '2026-10-09T09:58:01Z',
  finished_at: '2026-10-09T09:58:12Z',
  params: outputsSeed[0]!.params ?? {},
  inputs: { params: outputsSeed[0]!.params ?? {} },
  log_tail: [],
  bbox_mm: bbox(95.7, 34.6, 6.8),
  colors: ['#1B6CA8', '#E8532F'],
  outputs: [{ index: 0, name: 'Reagan', bom: [], files: [] }],
  preview_url: `/api/v1/jobs/${'b'.repeat(32)}/preview.glb`,
  workflow_id: `render-${'b'.repeat(32)}`,
}

/**
 * A finished print of output `a…a` (Reagan) by the slice-and-queue route: its 3MF copied
 * to library file 140 and sliced to 142 (`features/library.ts`), with the slice settings
 * the dialog sent. The activity mocks list it as a `print_run` row.
 */
export const printedRun: PrintRun = {
  id: 'run-activity-1',
  subject: `output:${'a'.repeat(32)}`,
  output_id: 'a'.repeat(32),
  status: 'succeeded',
  printer: '00000000-0000-4000-8000-0000000000b1',
  created_at: '2026-10-02T09:00:00Z',
  finished_at: '2026-10-02T09:01:10Z',
  error: null,
  may_have_queued: false,
  repeated: false,
  result: {
    route: 'slice_queue',
    path: 'bambuddy',
    library_file_id: 140,
    printer_id: 1,
    slice_job_id: 31,
    sliced_library_file_id: 142,
    queue_item_ids: [4471],
    copies: 1,
    warnings: [],
    project_id: null,
    folder_id: 14,
    bambuddy_url: 'https://bambuddy.internal.nullreference.io/queue',
    rack_picks: [],
    lan_awaiting_clear: false,
    lan_clear_said: false,
    lan_awaiting_supports: false,
    process_overrides: { layer_height: '0.16', sparse_infill_density: '20%', enable_support: '0' },
    filament_settings: { '1': { nozzle_temperature: ['220'] } },
    part_settings: { '1': { wall_loops: 3 } },
  },
}

/**
 * #322 — the runtime settings' built-in defaults, as `core/config.py` has them, and what
 * this mock deployment sets through `SCADBUDDY_*`. A reset goes back to the deployment's
 * value, else the default.
 */
export const settingsDefaults = {
  bambuddy_url: null,
  bambuddy_web_urls: null,
  public_url: null,
  default_plate: null,
  media_upload_max_bytes: 1024 * 1024 * 1024,
  media_uploads_at_once: 4,
  read_max_objects: 200,
  read_max_visits: 20_000,
  read_max_triangles: 0,
  read_max_paint_digits: 20_000_000,
  read_max_paint_code_digits: 65_536,
  render_timeout: 120,
  template_activity_max_timeout: 1800,
  render_concurrency: 2,
  solid_concurrency: 0,
  render_queue_max: 0,
  render_queue_depth_slo: 16,
  render_latency_slo: 60,
  check_concurrency: 1,
  job_ttl: 86400,
  preview_renders: true,
  lsp_sessions: 4,
  realtime_sockets: 256,
  library_max_bytes: 200_000_000,
  asset_max_total_bytes: 1_000_000_000,
  asset_max_count: 10_000,
  asset_sweep_grace: 7 * 86400,
  asset_sweep_interval: 86400,
  duplicate_staging_max_age: 3600,
  store_max_total_bytes: 53_687_091_200,
  store_max_count: 200_000,
  worker_cache_max_bytes: 10_737_418_240,
  store_s3_endpoint: null,
  store_s3_region: 'us-east-1',
  store_s3_bucket: null,
  store_s3_prefix: 'scadbuddy',
  store_s3_access_key_id: null,
  store_s3_path_style: true,
  library_backend: 'bambuddy',
  slicer_backend: 'bambuddy',
  orders_currency: 'USD',
  // #5281 — auto tax, the deposit policy and the shipping options, at the backend's defaults.
  orders_tax_percent: '0',
  orders_tax_shipping: false,
  // #6133 — the handling fee for bought items, at the backend's defaults (none).
  orders_purchase_fee_flat_minor: 0,
  orders_purchase_fee_percent: '0',
  orders_deposit_policy: [],
  storefront_shipping_options: [],
  storefront_payment_instructions: null,
  // #8675 — how long a kept payment webhook delivery stays: empty is 30 days.
  payment_webhook_retention_days: null,
  payment_webhook_readers: 'people',
  orders_customer_messaging: null,
  // #6153 — the shop slice profile: none, so no visitor sees a price.
  storefront_slice_profile: null,
  // #4250 — the price book's policy and the rough estimate's factor, read by each quote.
  pricing_machine_rate_per_hour: '0',
  pricing_setup_fee: '0',
  pricing_labour_per_item: '0',
  pricing_markup_percent: '0',
  pricing_rounding: 'to_minor_unit',
  rough_estimate_factor: '1.15',
  // #5282 — the public storefront's limits and switch.
  storefront_renders_per_minute: 3,
  storefront_renders_per_day: 30,
  storefront_render_concurrency: 2,
  // #6153 — the storefront's slices at once.
  storefront_slices_concurrent: 1,
  storefront_draft_ttl_days: 30,
  storefront_requests_enabled: false,
  storefront_materials: ['PETG', 'PLA'],
  storefront_prepare_cap: 256,
  profile_fetch_nozzles: ['0.2', '0.4', '0.6', '0.8'],
  // #5283 — the storefront's mail; the password is sealed apart (`/storefront/mail/password`).
  storefront_mail_host: null,
  storefront_mail_port: 587,
  storefront_mail_user: null,
  storefront_mail_sender: null,
  storefront_mail_tls: 'starttls',
  // #5283 — the bot check: off with no site key; the secret is reported only as a flag.
  storefront_turnstile_site_key: null,
  // #4953 — whether a fulfilled line item may be unfulfilled.
  orders_allow_unfulfil: true,
  // #5326 — job cost: the labour rate a time entry copies, one USD in the shop's currency,
  // and the thin-margin threshold percent.
  pricing_labour_rate_per_hour: '0',
  pricing_usd_rate: '1',
  orders_thin_margin_percent: '15',
  // #9090 — a settings re-quote's price policy.
  order_requote_price: 'absorb',
  // #4939 — whether a native run waits for a cleared plate between its prints.
  lan_require_plate_clear: false,
  // #6871 — whether a native run waits for a busy printer rather than send.
  lan_queue_when_busy: true,
  // #7329 — a print video's lead and tail.
  camera_print_lead_seconds: 30,
  camera_print_tail_seconds: 60,
  camera_timelapse_fps: 30,
  camera_timelapses_at_once: 3,
  print_conditions_lead_seconds: 86400,
  // #7333 — how long unused footage and print videos are kept; null keeps them all.
  camera_footage_retention_seconds: 604800,
  camera_print_video_retention_seconds: null,
  fonts_catalogue_ttl: 86400,
  // #4974 — the off-box git remote; the token is reported only as `has_git_remote_token`.
  git_remote_url: null,
  git_remote_username: null,
  event_log_retention_seconds: 0,
  event_log_retention_kinds: {},
  flow_approval_timeout_seconds: 0,
  spool_overlay_refresh_seconds: 300,
  // #6262 Task 13 — the Filament section's settings; #6265 — `filament_sync` is the six-key default.
  filament_sync: { spools: 'bb_to_sb', weights: 'bb_to_sb', tags: 'bb_to_sb', presets: 'bb_to_sb', suppliers: 'off', locations: 'off' },
  filament_low_stock_pct: 20,
  filament_default_cost_per_kg: null,
  price_book_spool_cost: 'average',
  price_book_auto_update: true,
  // #7682 — the drift notice threshold.
  filament_weighing_drift_notice_g: 10,
  // #7684 — what counts as empty for the archive dialog's notices.
  filament_weighing_finished_left_g: 5,
  // #7156 — the drying defaults; null offers none.
  filament_drying_temp_c: null,
  filament_drying_hours: null,
  filament_label_base_url: null,
  filament_burn_window_days: 30,
  filament_lead_time_days: 7,
  filament_safety_margin_days: 3,
  filament_tag_format: 'openspool',
  event_log_retention_rows: 0,
  log_level: 'INFO',
  temporal_ui_url: null,
  grafana_url: null,
  trace_url_template: null,
  hms_search_url_template: 'https://www.bing.com/search?q={code}+bambu+lab+hms',
} as const satisfies Partial<Settings>

export const settingsDeployment: Record<string, unknown> = {
  public_url: 'https://scadbuddy.internal.nullreference.io',
  render_timeout: 300,
  google_fonts_api_key: 'from-the-deployment',
}

/** #5281 — stored only, never env-seeded: no source badge and no reset. */
const STORED_ONLY = new Set([
  'orders_deposit_policy',
  'storefront_shipping_options',
  'storefront_payment_instructions',
  'payment_webhook_retention_days',
  'payment_webhook_readers',
  'orders_customer_messaging',
  'storefront_slice_profile',
])

/** `core/settings.py` `APPLIES`: when a change to each env-seeded field takes effect. */
export const settingsApplies: NonNullable<Settings['applies']> = {
  ...Object.fromEntries(Object.keys(settingsDefaults).filter((name) => !STORED_ONLY.has(name)).map((name) => [name, 'live' as const])),
  bambuddy_api_key: 'live',
  google_fonts_api_key: 'live',
  git_remote_token: 'live',
  storefront_turnstile_site_key: 'live',
  storefront_turnstile_secret: 'live',
  // #4249 — copied by each order at create; neither live nor a restart.
  orders_currency: 'next order',
  render_concurrency: 'restart',
  check_concurrency: 'live',
  lsp_sessions: 'live',
  realtime_sockets: 'live',
  preview_renders: 'live',
  asset_sweep_interval: 'live',
  spool_overlay_refresh_seconds: 'live',
  store_backend: 'restart',
  bambuddy_render_api_key: 'live',
  store_max_total_bytes: 'live',
  store_max_count: 'live',
  worker_cache_max_bytes: 'live',
  store_s3_endpoint: 'live',
  store_s3_region: 'live',
  store_s3_bucket: 'restart',
  store_s3_prefix: 'restart',
  store_s3_access_key_id: 'live',
  store_s3_secret_access_key: 'live',
  store_s3_path_style: 'live',
  library_backend: 'restart',
}

/** `asset_fetch.py` `DEFAULT_ASSET_FETCH_DOMAINS`: what a stored `null` resolves to. */
export const DEFAULT_ASSET_FETCH_DOMAINS = ['game-icons.net', 'github.com', 'raw.githubusercontent.com', 'openmoji.org', 'api.iconify.design']

/** #887 — every setting's label and help, as the backend's spec has them (`pnpm gen:api`). */
export const settingDocs: Settings['docs'] = settingDocsJson

/** A bootstrap row with its title and description from the docs, as `_bootstrap` gives them. */
export function bootstrapRow(row: Omit<BootstrapValue, 'title' | 'description'>): BootstrapValue {
  const doc = settingDocs[row.name]
  return { ...row, title: doc?.title ?? row.name, description: doc?.description ?? '' }
}

function bootstrapRows(rows: Omit<BootstrapValue, 'title' | 'description'>[]): BootstrapValue[] {
  return rows.map(bootstrapRow)
}

export const settings: Settings = {
  ...settingsDefaults,
  bambuddy_url: 'https://bambuddy.internal.nullreference.io',
  has_api_key: true,
  has_render_api_key: false,
  store_backend: 'local',
  public_url: 'https://scadbuddy.internal.nullreference.io',
  library_folder_id: 2,
  printer_id: 1,
  // #5167 — the default printer by registry id: the mocked registry's row for printer 1.
  default_printer: '00000000-0000-4000-8000-000000000001',
  default_plate: null,
  // #8704 — the spool picker's remembered choice; none yet. The settings route keeps a
  // saved one, and `resetMockState` puts this back.
  spool_picker: null,
  display_unit: 'mm',
  print_run_retention_seconds: null,
  operation_retention_seconds: null,
  last_project_id: null,
  destination_sort: 'touched',
  render_timeout: 300,
  job_ttl: 3600,
  activity_follow: null,
  asset_fetch_domains: [...DEFAULT_ASSET_FETCH_DOMAINS],
  // #4699: the print watcher, off by default; the printer's storage is not a default source.
  print_auto_import: false,
  print_auto_import_sources: ['archive', 'archive_source', 'library'],
  print_auto_import_skip_printers: [],
  print_auto_import_skip_lan_printers: [],
  flow_answerers: [],
  // #6868: an empty spool adds its type to the shopping list; stored only, on by default.
  filament_shopping_auto_add_empty: true,
  // #9437: a scale reading that leaves a spool finished archives it; stored only, on by default.
  filament_auto_archive_empty: true,
  filament_preset_mirror: true,
  // #10216: each saved output's mesh is checked in the background; stored only.
  render_mesh_check: true,
  render_mesh_check_severity: 'warning',
  // #7156: off holds Bambuddy's auto-add of unknown RFID spools off; stored only, on by default.
  filament_auto_add_unknown_rfid: true,
  // #8574: a paired phone answers its owner's flow questions; stored only, on by default.
  device_task_answers: true,
  device_away_url: null,
  // #6905 — how long the sync's pass history is kept; stored only, null is 30 days.
  filament_sync_pass_ttl_days: null,
  // #7157 — the label template; stored only, the 50 x 25 mm roll label by default.
  filament_label_template: { template: 'roll_50x25', width_mm: null, height_mm: null, sheet_id: null },
  // #7216 — the labels output; stored only, a PDF at 300 dpi with the default fields by default.
  filament_label_output: { format: 'pdf', dpi: 300, fields: ['number', 'material', 'colour', 'brand', 'qr'] },
  // #7170 — the label print settings; stored only: the cluster's CUPS server, no queue, saved job options.
  filament_label_server_url: 'http://cups.cups.svc:8631',
  filament_label_queue: null,
  filament_label_job_options: { media_type: 'Saved', darkness: -1, print_rate: 'Default' },
  // #9037 — how long a label job waits before Needs you shows it; stored only, null is 10 minutes.
  filament_label_job_wait_minutes: null,
  activity_ttl_seconds: null,
  activity_repair_window_seconds: null,
  service_credential_retention_days: null,
  // #8612 — fleetd's session-file uploads; stored only, off by default.
  fleet_session_files_upload: false,
  // #9617 — the fleet uploads' retention; stored only, empty for no limit.
  fleet_uploads_max_age_days: null,
  fleet_uploads_max_total_bytes: null,
  // #9063 — fleetd's login capture; stored only, off by default.
  fleet_capture_logins: false,
  // #8450 — who may forget a fleet machine; stored only, off by default.
  fleet_forget_any_machine: false,
  // #9297 — who may ask a fleet machine for a rescan; stored only, off by default.
  fleet_rescan_any_machine: false,
  // #11537 — who may choose a fleet machine's login; stored only, off by default.
  fleet_login_any_machine: false,
  // #9444 — Pomerium's signed identity; stored only, off and unset by default.
  front_door_identity: false,
  front_door_issuer: null,
  front_door_audience: null,
  front_door_jwks_url: null,
  front_door_people: [],
  // #9412 — who else passes core's fleet person routes; stored only, nobody by default.
  person_routes_also_allow: [],
  // #9453 — the principal an anonymous caller acts as on those routes; stored only, none by default.
  person_routes_anonymous_as: null,
  // #9413 — fleetd's tmux switches; stored only, off by default.
  fleet_remote_control_after_rotation: false,
  fleet_tmux_spawn: false,
  fleet_tmux_send: false,
  fleet_tmux_terminal: false,
  fleet_tmux_shell: false,
  fleet_desktops: false,
  fleet_tmux_any_person: false,
  has_google_fonts_api_key: false,
  has_store_s3_secret_access_key: false,
  has_git_remote_token: false,
  has_storefront_turnstile_secret: false,
  sources: {
    ...Object.fromEntries(Object.keys(settingsApplies).map((name) => [name, 'default' as const])),
    bambuddy_url: 'stored',
    bambuddy_api_key: 'stored',
    public_url: 'env',
    render_timeout: 'env',
    job_ttl: 'stored',
    google_fonts_api_key: 'cleared',
  },
  applies: settingsApplies,
  restart_required: [],
  docs: settingDocs,
  bootstrap: bootstrapRows([
    {
      name: 'data_dir',
      env_var: 'SCADBUDDY_DATA_DIR',
      value: '/data',
      source: 'default',
      reason: 'The data volume. It is needed before any stored setting can be read.',
    },
    {
      name: 'database_url',
      env_var: 'SCADBUDDY_DATABASE_URL',
      value: 'postgres.scadbuddy.svc:5432/scadbuddy',
      source: 'env',
      reason: 'Where the settings themselves are kept, so the UI cannot choose it; it is also a credential.',
    },
    {
      name: 'openscad',
      env_var: 'SCADBUDDY_OPENSCAD',
      value: 'openscad',
      source: 'default',
      reason: 'The binary the server runs. Choosing it from a web form would let anyone who can reach the page run any program.',
    },
    {
      name: 'version',
      env_var: 'SCADBUDDY_VERSION',
      value: 'v0.42.0',
      source: 'env',
      reason: 'A build stamp that /healthz reports, not a setting.',
    },
    // #1035 — the two that ran the About table off the page: an unbroken comma-joined
    // value and the longest variable name.
    {
      name: 'allowed_origins',
      env_var: 'SCADBUDDY_ALLOWED_ORIGINS',
      value: 'https://scadbuddy.internal.nullreference.io,https://scadbuddy.sso.nullreference.io',
      source: 'env',
      reason:
        "Which pages may open the realtime socket and make writes. Like the agent's trusted proxies, it decides who can reach the server, so it belongs to the deployment.",
    },
    {
      name: 'temporal_task_queue_render',
      env_var: 'SCADBUDDY_TEMPORAL_TASK_QUEUE_RENDER',
      value: 'scadbuddy-render',
      source: 'default',
      reason:
        'Paired with the Temporal address: the API and the render workers must name the same queue, and only the deployment sets both.',
    },
    {
      name: 'temporal_namespace',
      env_var: 'SCADBUDDY_TEMPORAL_NAMESPACE',
      value: 'default',
      source: 'default',
      reason: 'Paired with the Temporal address; set with it by the deployment.',
    },
  ]),
  about: { version: 'v0.42.0', revision: 'abc1234', openscad_version: 'OpenSCAD version 2026.09.28' },
}

export const bambuddyStatus: BambuddyStatus = {
  version: '1.2.5.6',
  capture_finish_photo: false,
  settings_url: 'https://bambuddy.internal.nullreference.io/settings',
  detail: null,
}

/**
 * #79 — projects, taken from the recorded Bambuddy (`backend/tests/bambuddy/recordings/`):
 * project 1 `Reagan Keychain` owns library folder 2 `Raegan` — Bambuddy's own spelling,
 * and the pairing that makes its project page list files.
 *
 * `Gridfinity Bins` has no folder at all, which is the ordinary state of a project made
 * in Bambuddy rather than here: linking one creates its folder rather than refusing, and
 * the picker says so before the send.
 */
export const projectViews: ProjectView[] = [
  {
    id: 1,
    name: 'Reagan Keychain',
    description: null,
    colour: '#ef4444',
    status: 'active',
    archive_count: 1,
    queue_count: 0,
    folder_id: 2,
    folder_name: 'Raegan',
    modified_at: '2026-09-22T12:45:36Z',
    touched_at: '2026-09-22T12:45:36Z',
  },
  {
    id: 2,
    name: 'Gridfinity Bins',
    description: 'Drawer inserts, printed a few at a time.',
    colour: null,
    status: 'active',
    archive_count: 0,
    queue_count: 3,
    folder_id: null,
    folder_name: null,
    modified_at: '2026-09-10T09:00:00Z',
    touched_at: '2026-09-30T18:00:00Z',
  },
]

/**
 * #3651 — the library folders of no project the destination picker offers, as the mocked
 * library (`features/library.ts`) has them: its project folder (Lamp) and the inbox are left
 * out, as the backend leaves them out.
 */
export const destinationFolders: FolderView[] = [
  { id: 1, name: 'MakerWorld', path: 'MakerWorld', parent_id: null, file_count: 2, modified_at: '2026-09-23T08:04:19Z', touched_at: '2026-10-02T08:00:00Z' },
  { id: 3, name: 'Supplies', path: 'Supplies', parent_id: null, file_count: 0, modified_at: '2026-09-24T04:43:16Z', touched_at: '2026-09-24T04:43:16Z' },
  { id: 4, name: 'Storage', path: 'Supplies › Storage', parent_id: 3, file_count: 1, modified_at: '2026-09-24T04:43:16Z', touched_at: '2026-09-24T04:43:16Z' },
  { id: 9, name: 'Bulk', path: 'Bulk', parent_id: null, file_count: 300, modified_at: '2026-09-01T10:00:00Z', touched_at: '2026-09-01T10:00:00Z' },
  { id: 10, name: 'Spec', path: 'Spec', parent_id: null, file_count: 0, modified_at: null, touched_at: null },
  { id: 11, name: 'MakerWorld', path: 'Spec › MakerWorld', parent_id: 10, file_count: 0, modified_at: null, touched_at: null },
  { id: 12, name: 'Work', path: 'Spec › MakerWorld › Work', parent_id: 11, file_count: 3, modified_at: '2026-09-20T12:00:00Z', touched_at: '2026-09-20T12:00:00Z' },
]

/** Bambuddy 1.2.5.5's own ``PrintQueueItemCreate`` defaults, as the backend serves them. */
export const printOptionDefaults: PrintOptions = {
  bed_levelling: 'auto',
  flow_cali: 'auto',
  vibration_cali: true,
  nozzle_offset_cali: 'auto',
  layer_inspect: false,
  timelapse: false,
  use_ams: true,
  quantity: 1,
  manual_start: false,
  insert_at_top: false,
  auto_off_after: false,
  project_id: null,
  preheat_override: 'inherit',
  preheat_chamber_target_override: null,
}

export const printOptions: PrintOptionsState = {
  defaults: printOptionDefaults,
  global_options: {},
  printers: {},
  models: {},
  printer_id: 1,
  // #5167 — the Settings printer by registry id: the mocked registry's row for printer 1.
  default_printer: '00000000-0000-4000-8000-000000000001',
}

export const targets: BambuddyTargets = {
  // `is_external`, `target_kind` and `fanout_strategy` carry defaults on the wire, so the
  // generated types make them required — they really do arrive on every row.
  folders: [
    { id: 1, name: 'MakerWorld', is_external: false },
    { id: 2, name: 'ScadBuddy', is_external: false },
    { id: 3, name: 'Keychains', is_external: false },
  ],
  printers: [
    { id: 1, name: '3DP-31B-598', model: 'H2C', is_active: true, nozzle_count: 2 },
    { id: 2, name: '3DP-77A-114', model: 'H2C', is_active: true, nozzle_count: 2 },
  ],
}

/**
 * #89 — run tracking. `bambuddy_url` is Bambuddy's queue page for both routes, because
 * that is what the backend hands back (`web_url("/queue")`); a per-entry link is built
 * from it rather than sent.
 */
const QUEUE_URL = `${settings.bambuddy_url}/queue`

/**
 * A slice that failed, so no queue item was ever created. `fix` is chosen by the
 * backend from *where* it failed (the slice), not from the wording of the message.
 */
export const failedSliceProgress: PrintProgress = {
  route: 'slice_queue',
  stage: 'failed',
  settled: true,
  slice_job_id: 7,
  queue_item_id: null,
  copies: 1,
  copies_completed: 0,
  copies_failed: 1,
  copies_cancelled: 0,
  copies_in_progress: 0,
  error_message:
    'Slice failed: The selected printer is not compatible with the process preset in the 3mf.',
  fix:
    'Bambuddy could not slice this plate. Change the plate or print settings, or fix the ' +
    'model, and print again.',
  copies_detail: [],
  bambuddy_url: QUEUE_URL,
}

/**
 * The slice-and-queue route, waiting its turn. `waiting_reason` is Bambuddy's own
 * sentence for why a queued entry is not printing yet — information, not a failure, so
 * `error_message` stays null beside it.
 */
export const queuedSliceProgress: PrintProgress = {
  route: 'slice_queue',
  stage: 'queued',
  settled: false,
  slice_job_id: 31,
  queue_item_id: 4471,
  copies: 1,
  copies_completed: 0,
  copies_failed: 0,
  copies_cancelled: 0,
  copies_in_progress: 1,
  error_message: null,
  fix: null,
  copies_detail: [
    // The queue route repeats through `quantity`, so there is one row whatever the
    // count — and no `copy_index` to number it by.
    {
      copy_index: null,
      printer_name: '3DP-31B-598',
      queue_entry_id: 4471,
      stage: 'queued',
      message: null,
      waiting_reason: 'No active H2C printers are idle',
    },
  ],
  bambuddy_url: QUEUE_URL,
}

export const FAILING_NAME = 'boom'

/** A name the mock ends `cancelled` instead of `failed`, the way a job superseded by a newer request while running does. */
export const CANCELLED_NAME = 'superseded'

/** The backend's own wording (`render/projection.py` `CANCELLED_ERROR`), so the mock's `error`/`log_tail` match what a real cancelled job carries. */
export const CANCELLED_ERROR = 'cancelled: every request for it was withdrawn'

export const CANCELLED_LOG_TAIL = [CANCELLED_ERROR]

/** #285 — a name the mock renders fine but, like `name-puzzle`, has to shrink to fit. */
export const NOTED_NAME = 'alexandra'

export const TEMPLATE_NOTES = [
  'text_size reduced from 14 to 9.5 mm so the tag fits the 300 mm plate',
  'modules are 0.59 mm; below about 0.8 mm a 0.4 mm nozzle cannot print them cleanly',
]

/** #383 — a name the mock renders fine but with one of ScadBuddy's own job warnings. */
export const WARNED_NAME = 'nopic'

export const JOB_WARNINGS = ['OpenSCAD could not open pic.svg; the model rendered without it']

/**
 * #1743, #1744 — a name the mock renders fine with all three kinds of message at once:
 * the template's notes, ScadBuddy's warnings and OpenSCAD's own, as a busy template's
 * render can carry.
 */
export const CROWDED_NAME = 'crowded'

export const CROWDED_DIAGNOSTICS = [
  {
    severity: 'warning' as const,
    message: 'module cube() does not support child modules',
    file: 'model.scad',
    line: 6,
  },
]

/** #408 — a name the mock fails the way a template drawing only a missing picture does. */
export const PICTURELESS_NAME = 'nosvg'

/** #361 — a name the mock renders, then fails to serve the preview of. */
export const BROKEN_PREVIEW_NAME = 'noglb'

export const FAILED_JOB_WARNINGS = ['OpenSCAD could not open pic.svg']

export const OPENSCAD_LOG_TAIL = [
  'Compiling design (CSG Tree generation)...',
  'ERROR: Parser error: syntax error in file model.scad, line 42',
  'ERROR: Compilation failed!',
  'WARNING: Object may not be a valid 2-manifold and may need repair!',
  'Execution aborted',
]

/** #179 — the README `name-keychain` has, since its fixture says `has_readme`. */
export const keychainReadme = `# Name Keychain

A name in raised letters on a base plate, with a keyring hole.
`

/** What `GET /models/{slug}/source` serves, and what the editor opens prefilled. */
export const keychainSource = `/* [Text] */
// Name on the tag
name = "Reagan";
// Text size
text_size = 14; // [6:0.5:28]

/* [Plate] */
thickness = 5.2; // [2:0.2:10]

module tag() {
  cube([text_size * len(name), text_size * 2, thickness]);
}

tag();
`

/** Source the mock refuses, so the paste flow's failure path is reachable. */
export const BROKEN_SOURCE = `size = 10;
cube([size, size, size)
`

/**
 * The mock's stand-in for OpenSCAD's parser: a line that opens a bracket it never
 * closes. Enough to drive the inline-error UI without shipping a real parser.
 */
export function mockParseError(source: string): { line: number } | null {
  const index = source
    .split('\n')
    .findIndex((line) => line.includes('[') && !line.includes(']'))
  return index === -1 ? null : { line: index + 1 }
}

/**
 * #87 — what `GET /print/outputs/{id}/filaments` answers for the two-colour keychain,
 * built from the recorded H2C in `backend/tests/bambuddy/recordings/`.
 *
 * The shape of the estate is the point, because every trap in the picker is one of
 * these rows:
 *
 * - **The AMS ids are the printer's, not indices.** The recorded machine reports
 *   `[0, 1, 128, 2]`, with the AMS-HT at `128` holding one spool; `ams_switch_inlet`
 *   keys them as strings and has AMS 1 on inlet B and the AMS-HT on inlet A, which is
 *   what makes the two extruders' reachability a real question here.
 * - **Two spools are the same colour, one loaded and one nearly spent on a shelf.**
 *   That is what the "loaded only" and "enough for this print" filters are for, and the
 *   spent one (2 g) is the row the sufficiency rule has to hide only when the grams are
 *   actually known.
 * - **One spool has no remaining weight at all.** An untagged spool reports `remain: -1`
 *   and the backend normalises it to `null`; it renders as an em dash and must survive
 *   every filter, because unknown is not empty.
 * - **`suggested` picks a spool that is NOT loaded** for slot 2: the exact colour match
 *   is the Elegoo pink on the shelf, and the auto-matcher prefers an exact colour to a
 *   loaded near-miss. The `not-loaded` warning that follows is an instruction, not a
 *   fault, which is why it reads as an advisory.
 *
 * The server returns `spools` already sorted — loaded in this printer, then loaded
 * elsewhere, then the shelf; most remaining first within each band — so the order here
 * is load-bearing and not alphabetical.
 */
export const filamentOptions: FilamentOptions = {
  library_file_id: 8812,
  source: 'inventory',
  printer_id: 1,
  printer_name: '3DP-31B-598',
  slots: [
    // A sliced plate, so the grams are real. `PrintPicker.test.tsx` overrides these to
    // null for the unsliced case, which is what an unmodified upload actually answers.
    // `colour_matches`: the spools whose colour still fits the slot, so a remembered
    // choice of one is kept (#933). Hot Pink (22) is too far from #FF1493 to be.
    { slot_id: 1, material: 'PLA', colour: '#0047BB', used_grams: 4.8, colour_matches: [21, 26] },
    { slot_id: 2, material: 'PLA', colour: '#FF1493', used_grams: 1.9, colour_matches: [27] },
  ],
  spools: [
    {
      spool_id: 9,
      // #469 — the right extruder is 0, the left 1. Printer 1 has the Filament Track
      // Switch, so this is where the spool rests (AMS 0 on inlet B), not a constraint;
      // tests give an unswitched printer its own options.
      extruder: 0,
      side: 'R',
      material: 'PETG',
      subtype: 'Basic',
      brand: 'Bambu Lab',
      color_name: 'Misty Blue',
      colour: '#688197',
      rgba: '#688197FF',
      slicer_filament: 'GFG00',
      slicer_filament_name: 'Bambu PETG Basic',
      remaining_g: 1000,
      storage_location: null,
      loaded: {
        printer_id: 1,
        printer_name: '3DP-31B-598',
        ams_id: 0,
        tray_id: 1,
      },
    },
    {
      spool_id: 21,
      extruder: 0, // AMS 1 rests on inlet B too
      side: 'R',
      material: 'PLA',
      subtype: 'Silk',
      brand: 'Bambu Lab',
      color_name: 'Blue',
      colour: '#0047BB',
      rgba: '#0047BBFF',
      slicer_filament: 'GFA05',
      slicer_filament_name: 'Bambu PLA Silk @BBL H2C 0.4 nozzle',
      remaining_g: 812,
      storage_location: null,
      loaded: {
        printer_id: 1,
        printer_name: '3DP-31B-598',
        ams_id: 1,
        tray_id: 0,
      },
    },
    {
      // The AMS-HT: one spool, no slot number to name, and on the other inlet.
      spool_id: 22,
      extruder: 1, // the HT rests on inlet A
      side: 'L',
      material: 'PLA',
      subtype: 'Basic',
      brand: 'Bambu Lab',
      color_name: 'Hot Pink',
      colour: '#F5547C',
      rgba: '#F5547CFF',
      slicer_filament: 'GFA00',
      slicer_filament_name: 'Bambu PLA Basic @BBL H2C 0.4 nozzle',
      remaining_g: 640,
      storage_location: null,
      loaded: {
        printer_id: 1,
        printer_name: '3DP-31B-598',
        ams_id: 128,
        tray_id: 0,
      },
    },
    {
      // Loaded, but in the other printer — a legitimate choice that means fetching it.
      spool_id: 30,
      material: 'PLA',
      subtype: 'Basic',
      brand: 'Inland',
      color_name: 'White',
      colour: '#E3E5E5',
      rgba: '#E3E5E5FF',
      slicer_filament: 'GFL99',
      slicer_filament_name: 'Inland PLA @BBL H2C',
      remaining_g: 877.5,
      storage_location: null,
      loaded: {
        printer_id: 2,
        printer_name: '3DP-77A-114',
        ams_id: 0,
        tray_id: 0,
      },
    },
    {
      spool_id: 24,
      material: 'PETG',
      subtype: 'Magic',
      brand: 'Cookiecad',
      color_name: 'Witchcraft',
      colour: '#7389BC',
      rgba: '#7389BCFF',
      slicer_filament: '2',
      slicer_filament_name: 'Cookiecad PETG Magic Dark Magic (3DFP 7JdoWkaDB) @H2C',
      remaining_g: 823,
      storage_location: 'Shelf B',
      loaded: null,
    },
    {
      spool_id: 27,
      material: 'PLA',
      subtype: 'Basic',
      brand: 'Elegoo',
      color_name: 'Deep Pink',
      colour: '#FF1493',
      rgba: '#FF1493FF',
      slicer_filament: null,
      slicer_filament_name: null,
      // Untagged: Bambuddy reports `remain: -1` for it, which is unknown, not empty.
      remaining_g: null,
      storage_location: 'Shelf B',
      loaded: null,
    },
    {
      // Nearly spent: 2 g against slot 1's 4.8 g, so "enough for this print" hides it.
      spool_id: 26,
      material: 'PLA',
      subtype: 'Silk',
      brand: 'Bambu Lab',
      color_name: 'Blue',
      colour: '#0047BB',
      rgba: '#0047BBFF',
      slicer_filament: 'GFA05',
      slicer_filament_name: 'Bambu PLA Silk @BBL H2C 0.4 nozzle',
      remaining_g: 2,
      storage_location: 'Shelf A',
      loaded: null,
    },
  ],
  suggested: [
    { slot_id: 1, spool_id: 21 },
    { slot_id: 2, spool_id: 27 },
  ],
  warnings: [
    {
      kind: 'not-loaded',
      slot_id: 2,
      message:
        'Load Elegoo PLA Basic Deep Pink into the printer before this prints — it is stored in Shelf B.',
    },
  ],
  track_switch: true,
  // #78 — the H2C's two extruders, as `printers/{id}/status` reports them.
  nozzles: [
    { nozzle_type: 'HS00', nozzle_diameter: '0.2' },
    { nozzle_type: 'HS01', nozzle_diameter: '0.4' },
  ],
}

/**
 * #308 — the prints API (`GET /prints`, `GET /prints/{archive_id}`), newest archive
 * first: a completed print with a finish photo and a timelapse, a failed one without a
 * timelapse, one still printing, and one whose archive was deleted in Bambuddy. Shaped
 * from the live archive 35 (`backend/tests/bambuddy/recordings/archive-detail.json`).
 */
function printOf(
  archive_id: number,
  output: Output,
  fields: Partial<Omit<PrintSummary, 'id' | 'archive_id'>> & Pick<PrintSummary, 'status'>,
  { failureReason = null, ...detail }: Partial<Omit<PrintDetail, keyof PrintSummary>> & {
    failureReason?: string | null
  } = {},
): PrintDetail {
  const prints = `/api/v1/prints/${archive_id}`
  const download = `name-keychain-${(output.name ?? output.id).toLowerCase()}`
  const summary: PrintSummary & { archive_id: number } = {
    id: `archive:${archive_id}`,
    archive_id,
    run_id: null,
    output_id: output.id,
    slug: output.slug,
    library_file_id: null,
    library_file_name: null,
    queue_item_id: null,
    output_name: output.name ?? null,
    printer_id: 1,
    printer_name: '3DP-31B-598',
    started_at: '2026-09-27T04:09:36.529201',
    completed_at: '2026-09-27T05:56:53.660315',
    actual_time_seconds: 6437,
    filament_used_grams: 16.36,
    cover: { kind: 'thumbnail', url: `${prints}/thumbnail`, full_url: `${prints}/thumbnail` },
    has_timelapse: false,
    attachment_count: 0,
    params_diff: { name: output.params?.['name'] ?? '' },
    run_count: 1,
    preview_glb_url: `/api/v1/outputs/${output.id}/preview.glb`,
    ...fields,
  }
  return {
    ...summary,
    provenance: {
      slug: output.slug,
      model_version: output.model_version ?? null,
      params: output.params ?? {},
      output_id: output.id,
      edit_url: `/edit/${output.id}`,
    },
    files: [
      { kind: 'output_3mf', name: `${download}.3mf`, size: 48213, url: `/api/v1/outputs/${output.id}/model.3mf` },
      { kind: 'preview_glb', name: `${download}.glb`, size: 30512, url: `/api/v1/outputs/${output.id}/preview.glb` },
      { kind: 'sliced', name: `${download}.gcode.3mf`, size: 2091667, url: `${prints}/files/sliced` },
    ],
    media: { finish_photo: null, photos: [], timelapse: null, plate_thumbnails: [], attachments: [] },
    outcome: {
      status: summary.status,
      failure_reason: failureReason,
      estimated_time_seconds: 5647,
      actual_time_seconds: summary.actual_time_seconds,
      filament_used_grams: summary.filament_used_grams,
      filament_type: 'PLA',
      filament_color: '#00629B,#FF9425',
      cost: 0.43,
      printer_id: summary.printer_id,
      printer_name: summary.printer_name,
      runs: [],
    },
    printer_media: null,
    slicing: {
      sliced_for_model: 'H2C',
      bed_type: 'Textured PEI Plate',
      layer_height_mm: 0.08,
      total_layers: 86,
      nozzle_diameter_mm: 0.4,
      nozzle_temperature_c: 230,
      bed_temperature_c: 70,
      objects: ['name-keychain'],
      filament_used_mm: 3572.29,
      filament_slots: [
        { slot_id: 1, used_grams: 11.34, filament_type: 'PLA', color: '#00629B' },
        { slot_id: 2, used_grams: 5.02, filament_type: 'PLA', color: '#FF9425' },
      ],
    },
    record: {
      project_id: 1,
      project_name: '3 keychains',
      designer: 'ScadBuddy',
      makerworld_url: null,
      external_url: null,
      notes: null,
      tags: null,
      is_favorite: false,
      quantity: 1,
      created_at: '2026-09-27T03:45:32.515537',
      last_run_at: '2026-09-27T04:09:36.529201',
      successful_run_count: 1,
      failed_run_count: 0,
      time_accuracy_percent: 87.7,
      filament_actual_grams: 16.3,
      energy_kwh: null,
      energy_cost: null,
      other: { original_archive_id: null, time_accuracy_source: null },
    },
    links: { bambuddy_url: 'https://bambuddy.example/archives', customize_url: `/m/${output.slug}` },
    part_settings: null,
    // #4698: a print a person imported onto a model; none here.
    imported: null,
    // #9480: Print again opens the dialog on the output, on this print's printer and plate.
    print_again: {
      output_id: output.id,
      slug: output.slug,
      library_file_id: null,
      library_file_name: null,
      sliced: false,
      seed: {
        printer_id: summary.printer_id,
        printer: null,
        plate_id: 1,
        copies: 1,
        project_id: null,
        folder_id: null,
        filament_plan: null,
        choices: null,
        options: null,
        print_sequence: null,
        filament_profiles: null,
        supports: null,
        prime_tower: null,
        part_settings: null,
        process_overrides: null,
        filament_settings: null,
        filament_process_values: null,
        repair_mesh: null,
        file_settings: null,
      },
    },
    // The summary's own fields went in above; these are the detail's, a disjoint set.
    ...detail,
    // #2998: the run's process settings; none here.
    process_overrides: detail.process_overrides ?? null,
    // #9179: the run's filament settings per slot; none here.
    filament_settings: detail.filament_settings ?? null,
  }
}

const [reagan, nova, workshop] = outputs as [Output, Output, Output]
const FINISH_PHOTO = 'finish_20260927_015703_93372185.jpg'

export const prints: PrintDetail[] = [
  printOf(38, workshop, {
    status: 'deleted_in_bambuddy',
    printer_name: null,
    started_at: null,
    completed_at: null,
    actual_time_seconds: null,
    filament_used_grams: null,
    cover: null,
    run_count: 0,
  }, {
    files: [
      { kind: 'output_3mf', name: 'name-keychain-workshop.3mf', size: 45120, url: `/api/v1/outputs/${workshop.id}/model.3mf` },
    ],
    links: { bambuddy_url: null, customize_url: `/m/${workshop.slug}` },
  }),
  printOf(37, nova, {
    status: 'printing',
    printer_id: 2,
    printer_name: '3DP-H2C-042',
    started_at: '2026-09-28T09:12:00',
    completed_at: null,
    actual_time_seconds: null,
  }),
  printOf(
    36,
    reagan,
    {
      status: 'failed',
      started_at: '2026-09-26T20:01:00',
      completed_at: '2026-09-26T20:44:10',
      actual_time_seconds: 2590,
      filament_used_grams: 4.1,
    },
    { failureReason: 'Spaghetti detected' },
  ),
  printOf(35, reagan, {
    status: 'completed',
    cover: {
      kind: 'photo',
      url: `/api/v1/prints/35/photos/${FINISH_PHOTO}?size=card&v=1`,
      full_url: `/api/v1/prints/35/photos/${FINISH_PHOTO}`,
    },
    has_timelapse: true,
  }, {
    media: {
      finish_photo: { name: FINISH_PHOTO, url: `/api/v1/prints/35/photos/${FINISH_PHOTO}` },
      photos: [],
      timelapse: {
        url: '/api/v1/prints/35/timelapse',
        poster_url: '/api/v1/prints/35/timelapse/frames/0',
        frames_url: '/api/v1/prints/35/timelapse/frames',
        filename: 'print-35-timelapse.mp4',
      },
      plate_thumbnails: [{ index: 1, url: '/api/v1/prints/35/plates/1/thumbnail', name: 'Keychain' }],
      attachments: [],
    },
  }),
]

/**
 * #311 — what each print's printer still holds (`printer_media`, plan A5): the failed
 * print 36 left a timelapse and a camera recording on the printer; the others nothing.
 */
/** #2360 — each print's timelapse stills and probe, read after its detail. */
export const timelapseFrames: Record<number, TimelapseFrames> = {
  35: {
    info: { duration: 5.208256, width: 1680, height: 1080, fps: 24, codec: 'h264', file_size: 2143595, has_audio: false },
    frames: [{ timestamp: 0, url: '/api/v1/prints/35/timelapse/frames/0' }],
  },
}

export const printerFiles: Record<number, NonNullable<PrintDetail['printer_media']>['remote_files']> = {
  36: [
    {
      name: 'video_2026-09-26_20-01-00.MP4',
      path: '/timelapse/video_2026-09-26_20-01-00.MP4',
      size: 1843200,
      mtime: '2026-09-26T20:44:00',
      kind: 'timelapse',
    },
    {
      name: 'ipcam-record.2026-09-26_20-01-10.101.mp4',
      path: '/ipcam/ipcam-record.2026-09-26_20-01-10.101.mp4',
      size: 251931635,
      mtime: '2026-09-26T20:30:00',
      kind: 'ipcam',
    },
  ],
}

// #311 — print 35 printed twice: the first run was cancelled, the second completed.
const reprinted = prints.find((print) => print.archive_id === 35)
if (reprinted?.provenance) {
  reprinted.provenance.model_version = versionIds.edited
  reprinted.outcome.runs = [
    {
      id: 71,
      archive_id: 35,
      status: 'cancelled',
      started_at: '2026-09-27T03:40:00',
      completed_at: '2026-09-27T03:52:00',
      duration_seconds: 720,
      filament_used_grams: 1.9,
      cost: 0.05,
      failure_reason: null,
      printer_id: 1,
      printer_name: '3DP-31B-598',
      filament_reading_suspect: false,
    },
    {
      id: 72,
      archive_id: 35,
      status: 'completed',
      started_at: '2026-09-27T04:09:36.529201',
      completed_at: '2026-09-27T05:56:53.660315',
      duration_seconds: 6437,
      filament_used_grams: 16.36,
      cost: 0.43,
      failure_reason: null,
      printer_id: 1,
      printer_name: '3DP-31B-598',
      filament_reading_suspect: false,
    },
  ]
}

/**
 * What the backend's list filters read that a print does not carry (#609 review):
 * Bambuddy's `print_name`, which `q` also matches, and when ScadBuddy first saw the
 * link (`first_seen`), which dates a print with no start, such as a deleted archive.
 */
export const printArchives: Record<number, { print_name: string | null; first_seen: string }> = {
  38: { print_name: null, first_seen: '2026-09-25T08:00:00Z' },
  37: { print_name: 'name-keychain', first_seen: '2026-09-28T09:10:00Z' },
  36: { print_name: 'gift tag', first_seen: '2026-09-26T19:59:00Z' },
  35: { print_name: 'name-keychain', first_seen: '2026-09-27T03:45:40Z' },
}
