import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { CustomizerSchema, Filament, MediaView, OutputPlate, SlotNeed, StorefrontListing } from '../../api/types'
import { keychainSchema } from '../../mocks/fixtures'
import { soldDesign } from './designInputs'
import {
  colourProblems,
  declaredSlots,
  defaultFits,
  defaultsFor,
  draftOf,
  emptyDraft,
  fileColours,
  fileTitle,
  fittedDefault,
  fixColour,
  isSupport,
  isSupportMaterial,
  listingInput,
  listingRefusal,
  nearestFilaments,
  platePictures,
  previewListing,
  savedKey,
  sellMedia,
  shownParams,
  storedKey,
  supportFilament,
  switchSource,
  titleColours,
  withoutUnknown,
  withoutWords,
  type DesignSchema,
  type ListingDraft,
} from './listingDraft'

/** A template case of `test-fixtures/storefront/sell-draft-vectors.json`. */
interface TemplateVector {
  name: string
  schema: CustomizerSchema
  filaments: Filament[]
  values: Record<string, string | number | boolean>
  expected: { params: unknown; fixed: unknown; colours: string[] }
  /** The params the save sends for those defaults (`listingInput`), where the vector pins them. */
  input?: unknown
}

/**
 * #6710 — a library-file case: the file as the library's routes answer it (`GET
 * /print/library/{id}`, `…/filaments` `slots`, `…/plates`), and the body a new listing of
 * it saves, but `materials`, which each side sets its own way.
 */
interface FileVector {
  name: string
  file: { id: number; library: 'bambuddy' | 'native'; filename: string; slots: SlotNeed[]; plates: OutputPlate[] }
  filaments: Filament[]
  expected: Record<string, unknown>
  /** Titles and the colour names in each that a customer can pick (`titleColours` of the new draft). */
  titles: { title: string; colours: string[] }[]
}

/**
 * #5701 — a "Sell on storefront" case: the schema as the revision answers it (`pipeline`,
 * `pipeline_params`) and the render's whole inputs (`source`), and what the draft takes of
 * them: the smart defaults and, for a pipeline template, its own inputs and their version.
 */
interface SourceVector {
  name: string
  schema: DesignSchema
  filaments: Filament[]
  source: Record<string, unknown>
  expected: Record<string, unknown>
}

const sharedVectors = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../test-fixtures/storefront/sell-draft-vectors.json`, 'utf8')) as (TemplateVector | FileVector | SourceVector)[]

function filament(id: string, colour: string, colour_name: string): Filament {
  return {
    id,
    material: 'PLA',
    subtype: null,
    brand: null,
    colour_name,
    colour,
    alpha: 255,
    extra_colours: [],
    effect: null,
    colour_source: 'manual',
    cost_source: 'import',
    spool_linked: false,
    cost_per_kg: '20',
    density_g_cm3: '1.24',
    density_profile: null,
    archived_at: null,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  }
}

const BLUE = filament('blue', '#1b6ca8', 'Ocean')
const NAVY = filament('navy', '#1F2A44', 'Navy')
const CORAL = filament('coral', '#E8532F', 'Coral')
const YELLOW = filament('yellow', '#FFC20E', 'Sunflower Yellow')

function media(id: string, kind: 'image' | 'video', content_type: string, missing = false): MediaView {
  return { id, file: `${id}.bin`, kind, caption: '', poster: null, missing, readonly: false, content_type, size: 1, source_commit: null, source_revision_id: null }
}

describe('defaultsFor (#6131): the smart defaults', () => {
  it('offers free text and every colour, and locks the geometry at the values given', () => {
    const { params, fixed, colours } = defaultsFor(keychainSchema, [YELLOW, BLUE, CORAL], { text_size: 20, keyring_hole: false })
    expect(params).toEqual({
      name: { kind: 'text', max_length: 20 },
      body_color: { kind: 'choice', choices: [] },
      text_color: { kind: 'choice', choices: [] },
    })
    expect(fixed).toEqual({
      font: 'Liberation Sans:style=Bold',
      text_size: 20,
      text_depth: 1.6,
      thickness: 5.2,
      padding: 6,
      corner_radius: 4,
      keyring_hole: false,
      hole_side: 'left',
    })
    // Every priced filament of the design's material, those the colours name first.
    expect(colours).toEqual(['blue', 'coral', 'yellow'])
  })

  it('offers a colour the person changed too: locking one is the person’s choice', () => {
    const { params, fixed, colours } = defaultsFor(keychainSchema, [BLUE, NAVY, CORAL], { body_color: '#1f2a44' })
    expect(params['body_color']).toEqual({ kind: 'choice', choices: [] })
    expect(fixed['body_color']).toBeUndefined()
    expect(colours).toEqual(['navy', 'coral', 'blue'])
  })

  it('offers only the design’s material, and only filaments with a density', () => {
    const petg = { ...filament('petg', '#FFFFFF', 'White'), material: 'PETG' }
    const unpriced = { ...filament('unpriced', '#00FF00', 'Green'), density_g_cm3: null }
    expect(defaultsFor(keychainSchema, [petg, BLUE, unpriced]).colours).toEqual(['blue'])
  })

  it('locks a colour at its value only when no filament can be offered', () => {
    const { params, fixed, colours } = defaultsFor(keychainSchema, [])
    expect(params['body_color']).toBeUndefined()
    expect(fixed['body_color']).toBe('#1B6CA8')
    expect(colours).toEqual([])
  })

  it('agrees with the shared vectors', () => {
    const vectors = sharedVectors.filter((vector): vector is TemplateVector => !('file' in vector) && !('source' in vector))
    expect(vectors.length).toBeGreaterThan(0)
    for (const vector of vectors) {
      const defaults = defaultsFor(vector.schema, vector.filaments, vector.values)
      expect(defaults, vector.name).toEqual(vector.expected)
      if (vector.input !== undefined) {
        const draft = { ...emptyDraft('m', 'c'.repeat(40)), ...defaults }
        expect(listingInput(draft, vector.schema, vector.filaments).params, vector.name).toEqual(vector.input)
      }
    }
  })
})

describe('the value an offered parameter starts at (#6144)', () => {
  const param = (name: string) => keychainSchema.parameters!.find((p) => p.name === name)!

  it('starts a colour whose template default no colour on offer has at the closest colour on offer (#8126)', () => {
    const { params } = defaultsFor(keychainSchema, [YELLOW, BLUE])
    expect(params['body_color']).toEqual({ kind: 'choice', choices: [] })
    // The text's coral is nearer the yellow than the blue, which is first on offer.
    expect(params['text_color']).toEqual({ kind: 'choice', choices: [], default: '#FFC20E' })
  })

  it('starts a template colour default that no filament has at the closest filament, not the first (#8126)', () => {
    const white = filament('white', '#FFFFFF', 'Jade White')
    const purple = filament('purple', '#694ED4', 'Purple')
    const pink = filament('pink', '#FC97B0', 'Pink')
    const schema: CustomizerSchema = {
      ...keychainSchema,
      parameters: [
        { name: 'roof', type: 'color', initial: '#7E57C2', caption: 'Roof', group: 'Colours' },
        { name: 'walls', type: 'color', initial: '#F8BBD0', caption: 'Walls', group: 'Colours' },
      ] as CustomizerSchema['parameters'],
    }
    const { params } = defaultsFor(schema, [white, purple, pink])
    expect(params['roof']).toEqual({ kind: 'choice', choices: [], default: '#694ED4' })
    expect(params['walls']).toEqual({ kind: 'choice', choices: [], default: '#FC97B0' })
    const roof = schema.parameters![0]!
    expect(fittedDefault(roof, { kind: 'choice', choices: [] }, ['#FFFFFF', '#694ED4', '#FC97B0'], undefined, [white, purple, pink]).default).toBe('#694ED4')
  })

  it('starts it at the colour the person was looking at, when one on offer has it', () => {
    const { params } = defaultsFor(keychainSchema, [YELLOW, BLUE], { text_color: '#ffc20e' })
    expect(params['text_color']).toEqual({ kind: 'choice', choices: [], default: '#ffc20e' })
    // The template's default on offer stays the start: no listing default.
    expect(defaultsFor(keychainSchema, [YELLOW, BLUE, CORAL], { text_color: '#ffc20e' }).params['text_color']).toEqual({ kind: 'choice', choices: [] })
  })

  it('moves a number to the nearest value on the step when the range leaves the template’s out', () => {
    const size = param('text_size') // 6 to 28, step 0.5, starts at 14
    expect(fittedDefault(size, { kind: 'number', min: 16.5, max: 28, step: 1 }, [])).toEqual({ kind: 'number', min: 16.5, max: 28, step: 1, default: 16.5 })
    expect(fittedDefault(size, { kind: 'number', min: 6, max: 12, step: 0.5 }, [])).toEqual({ kind: 'number', min: 6, max: 12, step: 0.5, default: 12 })
    // 14 is on a step of 4 from 6, not on one of 5: the nearest step below it, or the value given when on one.
    expect(fittedDefault(size, { kind: 'number', min: 6, max: 28, step: 4 }, [])).toEqual({ kind: 'number', min: 6, max: 28, step: 4 })
    expect(fittedDefault(size, { kind: 'number', min: 6, max: 28, step: 5 }, [])).toEqual({ kind: 'number', min: 6, max: 28, step: 5, default: 11 })
    expect(fittedDefault(size, { kind: 'number', min: 6, max: 28, step: 5 }, [], 16)).toEqual({ kind: 'number', min: 6, max: 28, step: 5, default: 16 })
  })

  it('keeps the listing’s own default while it fits, and drops one that no longer does for the template’s', () => {
    const size = param('text_size')
    expect(fittedDefault(size, { kind: 'number', min: 10, max: 20, step: 0.5, default: 18 }, [])).toEqual({ kind: 'number', min: 10, max: 20, step: 0.5, default: 18 })
    expect(fittedDefault(size, { kind: 'number', min: 10, max: 16, step: 0.5, default: 18 }, [])).toEqual({ kind: 'number', min: 10, max: 16, step: 0.5 })
  })

  it('takes the locked value when it fits and the template’s does not', () => {
    const side = param('hole_side')
    const choices = (side.options ?? []).map((option) => option.value).filter((value) => value !== side.initial)
    expect(fittedDefault(side, { kind: 'choice', choices }, [], choices[1])).toEqual({ kind: 'choice', choices, default: choices[1] })
    expect(fittedDefault(side, { kind: 'choice', choices }, [], side.initial)).toEqual({ kind: 'choice', choices, default: choices[0] })
  })

  it('checks a default as publish does', () => {
    const size = param('text_size')
    expect(defaultFits(size, { kind: 'number', min: 6, max: 28, step: 0.5 }, 14.5, [])).toBe(true)
    expect(defaultFits(size, { kind: 'number', min: 6, max: 28, step: 0.5 }, 14.25, [])).toBe(false)
    expect(defaultFits(param('name'), { kind: 'text', max_length: 3 }, 'Reagan', [])).toBe(false)
    expect(defaultFits(param('body_color'), { kind: 'choice', choices: [] }, '#1B6CA8', ['#1b6ca8'])).toBe(true)
  })
})

describe('listingRefusal (#6144, #6152): a refusal about one parameter', () => {
  const type = (slug: string) => `https://scadbuddy.dev/problems/storefront/${slug}`

  it('names the parameter of a default, colour or support refusal', () => {
    expect(listingRefusal({ type: type('listing_default_invalid'), title: 't', detail: 'd', name: 'text_size' })).toEqual({ kind: 'param', code: 'default_invalid', name: 'text_size', detail: 'd' })
    expect(listingRefusal({ type: type('listing_colour_unknown'), title: 't', name: 'body_color' })).toEqual({ kind: 'param', code: 'colour_unknown', name: 'body_color', detail: 't' })
    expect(listingRefusal({ type: type('listing_support_offered'), title: 't', detail: 'd', name: 'support_colour' })).toMatchObject({ kind: 'param', code: 'support_offered' })
  })

  it('reads a colour refusal that names no parameter as a filament gone from the price book', () => {
    expect(listingRefusal({ type: type('listing_colour_unknown'), title: 't', detail: 'd' })).toEqual({ kind: 'filament_unknown', detail: 'd' })
  })
})

describe('colourProblems (#6131)', () => {
  function draft(over: Partial<ListingDraft>): ListingDraft {
    return { ...emptyDraft('name-keychain', 'c'.repeat(40)), title: 'Tag', ...over }
  }

  it('names each colour that is not a listing filament’s, offered or locked', () => {
    // The smart defaults start an offered colour at one on offer (#6144); a person who unticks it makes it a problem again.
    expect(colourProblems(draft({ ...defaultsFor(keychainSchema, [CORAL]) }), keychainSchema, [CORAL])).toEqual([])
    const problems = colourProblems(draft({ params: { body_color: { kind: 'choice', choices: [] } }, fixed: { text_color: '#E8532F' }, colours: ['coral'] }), keychainSchema, [CORAL])
    expect(problems).toEqual([{ name: 'body_color', label: 'Plate', colour: '#1B6CA8' }])
    expect(colourProblems(draft({ fixed: { body_color: '#1B6CA8', text_color: '#E8532F' }, colours: ['coral'] }), keychainSchema, [CORAL])).toEqual([{ name: 'body_color', label: 'Plate', colour: '#1B6CA8' }])
  })

  it('names an offered colour whose default is not a listing filament’s', () => {
    const problems = colourProblems(draft({ params: { text_color: { kind: 'choice', choices: [] } }, colours: ['blue'] }), keychainSchema, [BLUE, CORAL])
    expect(problems.map((p) => p.name)).toEqual(['text_color'])
  })

  it('checks an offered colour’s listing default, not the template’s (#6144)', () => {
    // The template's #E8532F has no listing filament, but the listing starts the colour at blue.
    const offered = draft({ params: { text_color: { kind: 'choice', choices: [], default: '#1B6CA8' } }, fixed: { body_color: '#1b6ca8' }, colours: ['blue'] })
    expect(colourProblems(offered, keychainSchema, [BLUE, CORAL])).toEqual([])
    const unlisted = draft({ params: { text_color: { kind: 'choice', choices: [], default: '#E8532F' } }, fixed: { body_color: '#1b6ca8' }, colours: ['blue'] })
    expect(colourProblems(unlisted, keychainSchema, [BLUE, CORAL])).toEqual([{ name: 'text_color', label: 'Text', colour: '#E8532F' }])
  })

  it('finds nothing once every colour has its filament', () => {
    expect(colourProblems(draft({ ...defaultsFor(keychainSchema, [BLUE, CORAL]) }), keychainSchema, [BLUE, CORAL])).toEqual([])
  })

  it('fixes a colour with the filament chosen: the filament is added and the colour locked at it', () => {
    const start = draft({ ...defaultsFor(keychainSchema, [CORAL]) })
    const fixed = fixColour(start, 'body_color', NAVY)
    expect(fixed.colours).toEqual(['coral', 'navy'])
    expect(fixed.fixed['body_color']).toBe('#1F2A44')
    expect(fixed.params['body_color']).toBeUndefined()
    expect(colourProblems(fixed, keychainSchema, [CORAL, NAVY])).toEqual([])
  })

  it('lists the filaments nearest the colour first', () => {
    expect(nearestFilaments('#1B6CA8', [YELLOW, CORAL, NAVY, BLUE]).map((f) => f.id)).toEqual(['blue', 'navy', 'coral', 'yellow'])
  })
})

describe('a colour the customer chooses stays out of the title (#6131)', () => {
  const offered: ListingDraft = { ...emptyDraft('name-keychain', 'c'.repeat(40)), title: 'Owl Pencil Cup – Navy', params: { body_color: { kind: 'choice', choices: [] } }, colours: ['navy', 'coral'] }

  it('names the colours on offer that the title holds, whole words and case aside', () => {
    expect(titleColours(offered, keychainSchema, [NAVY, CORAL])).toEqual(['Navy'])
    expect(titleColours({ ...offered, title: 'Navyish owl in coral' }, keychainSchema, [NAVY, CORAL])).toEqual(['Coral'])
  })

  it('leaves a locked colour in the title: that product is sold in it', () => {
    const locked: ListingDraft = { ...offered, params: {}, fixed: { body_color: '#1F2A44' } }
    expect(titleColours(locked, keychainSchema, [NAVY, CORAL])).toEqual([])
  })

  it('takes the colours out with the separators they leave', () => {
    expect(withoutWords('Owl Pencil Cup – Navy', ['Navy'])).toBe('Owl Pencil Cup')
    expect(withoutWords('Navy Owl (Coral)', ['Navy', 'Coral'])).toBe('Owl')
    expect(withoutWords('Owl, navy, large', ['Navy'])).toBe('Owl, large')
    // #6140 review: a slash, a colon, a bar or a middle dot is a separator too.
    expect(withoutWords('Owl Cup / Navy', ['Navy'])).toBe('Owl Cup')
    expect(withoutWords('Owl Cup: Navy', ['Navy'])).toBe('Owl Cup')
    expect(withoutWords('Navy | Owl Cup', ['Navy'])).toBe('Owl Cup')
    expect(withoutWords('Owl Cup · Navy · Large', ['Navy'])).toBe('Owl Cup · Large')
    // One that joins two words stays.
    expect(withoutWords('Owl Cup 1/2 Navy', ['Navy'])).toBe('Owl Cup 1/2')
  })
})

describe('support settings stay internal (#6131, the owner 2026-11-13)', () => {
  const schema: CustomizerSchema = {
    ...keychainSchema,
    groups: ['Colours', 'Supports'],
    parameters: [
      { name: 'body', type: 'color', group: 'Colours', caption: 'Body', initial: '#1b6ca8' },
      { name: 'supports', type: 'boolean', group: 'Supports', caption: 'Use supports', initial: true },
      { name: 'support_colour', type: 'color', group: 'Supports', caption: 'Support material', initial: '#E8532F' },
    ],
  }
  /** A support material: not the design's PLA, so its colour is the support setting's alone. */
  const SUPPORT = { ...CORAL, id: 'coral-pva', material: 'PVA' }

  it('saves no support setting offered, and no support material’s colour on offer', () => {
    const draft: ListingDraft = {
      ...emptyDraft('tag', 'c'.repeat(40)),
      title: 'Tag',
      params: { body: { kind: 'choice', choices: [] }, supports: { kind: 'choice', choices: [true, false] } },
      fixed: { support_colour: '#E8532F' },
      colours: [BLUE.id, SUPPORT.id],
    }
    const body = listingInput(draft, schema, [BLUE, SUPPORT])
    expect(body.params).toEqual({ body: { kind: 'choice', choices: ['#1b6ca8'] } })
    expect(body.fixed).toEqual({ support_colour: '#E8532F', supports: true })
    // The support colour's filament stays on the listing: publish checks a locked colour
    // against the listing's filaments (`checked_fixed`, `listing_colour_unknown`).
    expect(body.colours).toEqual([BLUE.id, SUPPORT.id])
  })

  it('leaves a support material’s colour in the title: no customer can choose it (#6140 review)', () => {
    const draft: ListingDraft = {
      ...emptyDraft('tag', 'c'.repeat(40)),
      title: `Tag ${SUPPORT.colour_name} ${BLUE.colour_name}`,
      params: { body: { kind: 'choice', choices: [] } },
      fixed: { support_colour: '#E8532F' },
      colours: [BLUE.id, SUPPORT.id],
    }
    expect(titleColours(draft, schema, [BLUE, SUPPORT])).toEqual([BLUE.colour_name])
  })

  it('keeps a filament of the design’s material a choice when a support setting uses its colour too (#6140 review)', () => {
    const draft: ListingDraft = {
      ...emptyDraft('tag', 'c'.repeat(40)),
      title: 'Tag',
      params: { body: { kind: 'choice', choices: [] } },
      fixed: { support_colour: '#E8532F' },
      colours: [BLUE.id, CORAL.id],
    }
    expect(listingInput(draft, schema, [BLUE, CORAL]).params).toEqual({ body: { kind: 'choice', choices: ['#1b6ca8', '#E8532F'] } })
  })

  it('reads the listing’s own label too, as publish does (#6152, backend `_sets_support`)', () => {
    const draft: ListingDraft = {
      ...emptyDraft('tag', 'c'.repeat(40)),
      title: 'Tag',
      params: { body: { kind: 'choice', choices: [], label: 'Interface plate colour' } },
      fixed: { support_colour: '#E8532F' },
      colours: [BLUE.id],
    }
    expect(isSupport(schema.parameters![0]!, 'Interface plate colour')).toBe(true)
    const body = listingInput(draft, schema, [BLUE])
    expect(body.params).toEqual({})
    expect(body.fixed).toEqual({ support_colour: '#E8532F', body: '#1b6ca8' })
  })

  it('shows no support material in the preview, as the public listing does (#6152)', () => {
    const draft: ListingDraft = {
      ...emptyDraft('tag', 'c'.repeat(40)),
      title: 'Tag',
      params: { body: { kind: 'choice', choices: [] } },
      fixed: { support_colour: '#E8532F' },
      colours: [BLUE.id, SUPPORT.id],
    }
    expect(previewListing(draft, schema, [BLUE, SUPPORT], [], () => '').colours.map((f) => f.id)).toEqual([BLUE.id])
  })

  it('offers no colour of a support material ticked by hand (#6152)', () => {
    const natural = { ...filament('pva-natural', '#F4F1E8', 'Natural'), material: 'PVA' }
    const draft: ListingDraft = {
      ...emptyDraft('tag', 'c'.repeat(40)),
      title: 'Tag',
      params: { body: { kind: 'choice', choices: [] } },
      fixed: { support_colour: '#E8532F' },
      colours: [BLUE.id, natural.id],
    }
    expect(listingInput(draft, schema, [BLUE, natural]).params).toEqual({ body: { kind: 'choice', choices: ['#1b6ca8'] } })
  })
})

describe('sellMedia (#6131)', () => {
  it('takes the images a customer can see, never a video, a missing file or another type', () => {
    const items = [media('a', 'image', 'image/png'), media('b', 'video', 'video/mp4'), media('c', 'image', 'image/png', true), media('d', 'image', 'application/octet-stream')]
    expect(sellMedia(items)).toEqual(['a'])
  })
})

describe('savedKey (#6290): a null field is an absent one, and nothing else is', () => {
  const body = (params: Record<string, unknown>, fixed: Record<string, unknown> = {}) =>
    savedKey({ slug: 'name-keychain', commit: 'c'.repeat(40), title: 'Tag', params, fixed } as Parameters<typeof savedKey>[0])

  it('reads a bound’s unset label, default and step as null or absent alike', () => {
    expect(body({ size: { kind: 'number', min: 6, max: 28, label: null, default: null, step: null } })).toBe(body({ size: { kind: 'number', min: 6, max: 28 } }))
  })

  it('still sees a default that went from a value to unset, and a fixed value taken away', () => {
    expect(body({ size: { kind: 'number', min: 6, max: 28, default: 14 } })).not.toBe(body({ size: { kind: 'number', min: 6, max: 28, default: null } }))
    expect(body({}, { thickness: 5.2 })).not.toBe(body({}, {}))
    expect(body({}, { thickness: 0 })).not.toBe(body({}, {}))
  })
})

describe('a pipeline listing’s inputs (#5701)', () => {
  const listing = (over: Partial<StorefrontListing> = {}): StorefrontListing =>
    ({
      ...emptyDraft('dollhouse-kit', 'c'.repeat(40)),
      id: 'l1',
      title: 'Dollhouse',
      inputs: { house: { cols: 2, storeys: 1 } },
      inputs_v: 0,
      ...over,
    }) as StorefrontListing

  it('keeps the inputs and their version when the editor saves another field', () => {
    const stored = listing()
    const draft = draftOf(stored)
    expect(savedKey(listingInput(draft, undefined, []))).toBe(storedKey(stored))
    const body = listingInput({ ...draft, title: 'A house' }, undefined, [])
    expect(body).toMatchObject({ title: 'A house', inputs: { house: { cols: 2, storeys: 1 } }, inputs_v: 0 })
  })

  it('keeps both at another version of the template, so publish migrates them', () => {
    const body = listingInput({ ...draftOf(listing()), commit: 'd'.repeat(40) }, undefined, [])
    expect(body).toMatchObject({ commit: 'd'.repeat(40), inputs: { house: { cols: 2, storeys: 1 } }, inputs_v: 0 })
  })

  it('reads other inputs as a change', () => {
    const stored = listing()
    const draft = draftOf(stored)
    expect(savedKey(listingInput({ ...draft, inputs: { house: { cols: 3, storeys: 1 } } }, undefined, []))).not.toBe(storedKey(stored))
  })

  it('agrees with the shared vectors of a render sold (#5701)', () => {
    const vectors = sharedVectors.filter((vector): vector is SourceVector => 'source' in vector)
    expect(vectors.length).toBeGreaterThan(0)
    for (const vector of vectors) {
      const { values, design } = soldDesign(vector.schema, vector.source)
      expect({ ...defaultsFor(vector.schema, vector.filaments, values), ...design }, vector.name).toEqual(vector.expected)
    }
  })

  it('keeps empty inputs with their version, which publish migrates from', () => {
    const stored = listing({ inputs: {}, inputs_v: 0 })
    const draft = draftOf(stored)
    expect(draft).toMatchObject({ inputs: {}, inputs_v: 0 })
    expect(savedKey(listingInput(draft, undefined, []))).toBe(storedKey(stored))
  })

  it('sends none for a template with no pipeline, another template or a file', () => {
    expect(draftOf(listing({ inputs: {}, inputs_v: null }))).not.toHaveProperty('inputs')
    expect(emptyDraft('name-keychain')).not.toHaveProperty('inputs')
    const file = switchSource(draftOf(listing()), 'library_file')
    expect(file).not.toHaveProperty('inputs')
    expect(file).not.toHaveProperty('inputs_v')
    expect(listingInput(file, undefined, [])).not.toHaveProperty('inputs_v')
  })
})

describe('the parameters a design’s pipeline sets (#5701)', () => {
  const schema: DesignSchema = { ...keychainSchema, pipeline_params: ['text_size', 'hole_side'] }

  it('have no row in the editor and no place in the smart defaults', () => {
    expect(shownParams(schema).map((param) => param.name)).not.toContain('text_size')
    expect(shownParams(keychainSchema).map((param) => param.name)).toContain('text_size')
    const { params, fixed } = defaultsFor(schema, [BLUE])
    expect({ ...params, ...fixed }).not.toHaveProperty('text_size')
    expect({ ...params, ...fixed }).not.toHaveProperty('hole_side')
  })

  it('leave a listing that offered or locked one, but not its default, which publish takes', () => {
    const draft: ListingDraft = {
      ...emptyDraft('m', 'c'.repeat(40)),
      params: { name: { kind: 'text', max_length: 20 }, text_size: { kind: 'number', min: 6, max: 28 } },
      fixed: { hole_side: 'left', thickness: 5, gone: 1 },
    }
    expect(withoutUnknown(draft, schema)).toMatchObject({ params: { name: { kind: 'text', max_length: 20 } }, fixed: { hole_side: 'left', thickness: 5 } })
    expect(withoutUnknown(draft, schema).fixed).not.toHaveProperty('gone')
    expect(withoutUnknown({ ...draft, params: {}, fixed: { hole_side: 'right' } }, schema).fixed).toEqual({})
    // Publish compares a lock with the default exactly, so a colour in another case goes.
    const colours: DesignSchema = { ...keychainSchema, pipeline_params: ['body_color'] }
    const lower: ListingDraft = { ...draft, params: {}, fixed: { body_color: '#1b6ca8' } }
    expect(withoutUnknown(lower, colours).fixed).toEqual({})
    const fits: ListingDraft = { ...draft, params: {}, fixed: { hole_side: 'left' } }
    expect(withoutUnknown(fits, schema)).toBe(fits)
  })
})

describe('what publish refuses of a design’s inputs (#5701)', () => {
  const type = (slug: string) => `https://scadbuddy.dev/problems/storefront/${slug}`

  it.each([
    ['listing_inputs_unexpected', 'unexpected'],
    ['listing_inputs_undeclared', 'undeclared'],
    ['listing_inputs_reserved', 'reserved'],
    ['listing_inputs_invalid', 'invalid'],
    ['listing_inputs_migration_failed', 'migration_failed'],
  ])('reads %s', (slug, code) => {
    expect(listingRefusal({ type: type(slug), title: 'Unprocessable Content', status: 422, detail: 'no', name: 'inputs.house.storeys', reason: 'maximum' })).toEqual({
      kind: 'inputs',
      code,
      name: 'inputs.house.storeys',
      reason: 'maximum',
      detail: 'no',
    })
  })

  it('reads a parameter the pipeline sets by its own name', () => {
    expect(listingRefusal({ type: type('listing_param_pipeline_set'), title: 'Unprocessable Content', status: 422, detail: 'no', name: 'params.piece' })).toEqual({
      kind: 'param',
      code: 'pipeline_set',
      name: 'piece',
      detail: 'no',
    })
  })
})

describe('isSupportMaterial (#7195 review): the shared vectors', () => {
  it('reads a support material as the backend and the assistant do', () => {
    // `test-fixtures/storefront/support-materials.json`, which the backend's
    // `tests/orders/storefront/test_support_material.py` and the agent's tool test read too.
    const cases = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../test-fixtures/storefront/support-materials.json`, 'utf8')) as { support: string[]; customer: string[] }
    for (const material of cases.support) expect(isSupportMaterial(material), material).toBe(true)
    for (const material of cases.customer) expect(isSupportMaterial(material), material).toBe(false)
  })
})

describe('a file listing’s draft (#6710 §9)', () => {
  const PIN = 'a'.repeat(64)
  const NATURAL = { ...filament('natural', '#F0EAD6', 'Natural'), material: 'PVA' }
  const fileListing = (over: Partial<StorefrontListing> = {}): StorefrontListing =>
    ({
      id: 'l1',
      source: 'library_file',
      slug: null,
      commit: null,
      library_file: { id: 46, library: 'native', repin: false, pinned: PIN, filename: 'Keychain base.3mf' },
      title: 'Keychain base',
      description: '',
      params: {},
      fixed: {},
      colours: ['blue'],
      media_ids: ['plate:1'],
      materials: [],
      position: 0,
      published: false,
      snapshot: null,
      media: [],
      published_at: null,
      created_at: '2026-11-21T00:00:00Z',
      updated_at: '2026-11-21T00:00:00Z',
      ...over,
    }) as StorefrontListing

  it('reads the file, its pin and its request from the stored listing', () => {
    const draft = draftOf(fileListing())
    expect(draft.source).toBe('library_file')
    expect(draft.library_file).toEqual({ id: 46, library: 'native', repin: false, pinned: PIN, filename: 'Keychain base.3mf' })
  })

  it('saves the file and its request, never a template’s fields or the pin', () => {
    const draft = draftOf(fileListing())
    const body = listingInput({ ...draft, library_file: { ...draft.library_file!, repin: true } }, undefined, [BLUE])
    expect(body).toEqual({
      source: 'library_file',
      library_file: { id: 46, library: 'native', repin: true },
      title: 'Keychain base',
      description: '',
      params: {},
      fixed: {},
      colours: ['blue'],
      media_ids: ['plate:1'],
      materials: [],
    })
  })

  it('reads a stored file listing as unchanged, and a request or another file as a change', () => {
    const listing = fileListing()
    const draft = draftOf(listing)
    expect(savedKey(listingInput(draft, undefined, []))).toBe(storedKey(listing))
    expect(savedKey(listingInput({ ...draft, library_file: { ...draft.library_file!, repin: true } }, undefined, []))).not.toBe(storedKey(listing))
    expect(savedKey(listingInput({ ...draft, library_file: { ...draft.library_file!, id: 47, pinned: null } }, undefined, []))).not.toBe(storedKey(listing))
  })

  it('switches the source and keeps only the title, the description, the colours and the materials', () => {
    const template: ListingDraft = {
      ...emptyDraft('name-keychain', 'c'.repeat(40)),
      title: 'Tag',
      description: 'Nice',
      params: { size: { kind: 'number', min: 1, max: 2 } },
      fixed: { a: 1 },
      colours: ['blue'],
      media_ids: ['m1'],
      materials: ['PLA'],
    }
    const file = switchSource(template, 'library_file')
    expect(file).toEqual({ ...emptyDraft(), source: 'library_file', library_file: null, title: 'Tag', description: 'Nice', colours: ['blue'], materials: ['PLA'] })
    expect(switchSource(file, 'template')).toEqual({ ...emptyDraft(), title: 'Tag', description: 'Nice', colours: ['blue'], materials: ['PLA'] })
  })

  it('titles a file by its name, less its ending and the colours a customer picks', () => {
    expect(fileTitle('Keychain base.3mf', [BLUE])).toBe('Keychain base')
    expect(fileTitle('owl_pencil_cup-Ocean.gcode.3mf', [BLUE])).toBe('owl pencil cup')
    expect(fileTitle('Desiccant_Box.STL', [])).toBe('Desiccant Box')
  })

  it('warns of a colour on offer in a file listing’s title', () => {
    const draft: ListingDraft = { ...switchSource(emptyDraft(), 'library_file'), title: 'Ocean cup', colours: ['blue'] }
    expect(titleColours(draft, undefined, [BLUE])).toEqual(['Ocean'])
  })

  it('starts a file’s colours in the material nearest its own, with a support filament for a support part', () => {
    const petg = { ...filament('petg', '#1b6ca8', 'Ocean'), material: 'PETG' }
    const slots = [
      { slot: 0, colour: '#1B6CA8', material: 'PLA', used: true, support: false },
      { slot: 1, colour: '#FFFFFF', material: 'PVA', used: true, support: true },
    ]
    expect(fileColours(slots, [BLUE, CORAL, petg, NATURAL])).toEqual(['blue', 'coral', 'natural'])
    expect(fileColours(slots.slice(0, 1), [BLUE, CORAL, petg, NATURAL])).toEqual(['blue', 'coral'])
  })

  it('drafts a new file listing as the shared vectors say (the assistant drafts the same, #6710 §11.3)', () => {
    const vectors = sharedVectors.filter((vector): vector is FileVector => 'file' in vector)
    expect(vectors.length).toBeGreaterThan(0)
    for (const { name, file, filaments, expected, titles } of vectors) {
      // As the editor fills a new file listing in: "Sell on storefront…" (or a pick), then the
      // file's parts and plates once read (`StorefrontListingPage`, `useListedFile`).
      const draft: ListingDraft = {
        ...switchSource(emptyDraft(), 'library_file'),
        library_file: { id: file.id, library: file.library, filename: file.filename, repin: false, pinned: null },
        title: fileTitle(file.filename, filaments),
        colours: fileColours(declaredSlots(file.slots), filaments),
        media_ids: platePictures(file.plates),
      }
      const { materials, ...body } = listingInput(draft, undefined, filaments)
      expect(body, name).toEqual(expected)
      // The page leaves a new listing on the shop's default materials.
      expect(materials, name).toEqual([])
      // The "Leave … out of the title" warning, which the assistant's copy acts on.
      for (const { title, colours } of titles) expect(titleColours({ ...draft, title }, undefined, filaments), `${name}: ${title}`).toEqual(colours)
    }
  })

  it('names the support filament publish locks a support part to', () => {
    const hips = { ...filament('hips', '#EEEEEE', 'White'), material: 'HIPS' }
    const slot = { slot: 1, colour: '#FFFFFF', material: 'PVA', used: true, support: true }
    expect(supportFilament(slot, ['blue', 'hips', 'natural'], [BLUE, hips, NATURAL])?.id).toBe('natural')
    expect(supportFilament({ ...slot, material: 'BVOH' }, ['blue', 'hips', 'natural'], [BLUE, hips, NATURAL])?.id).toBe('hips')
    expect(supportFilament(slot, ['blue'], [BLUE, NATURAL])).toBeUndefined()
  })

  it('reads each file refusal with the field it names (#6710 §9.6)', () => {
    const at = (slug: string, extra: Record<string, unknown> = {}) =>
      listingRefusal({ type: `https://scadbuddy.dev/problems/storefront/${slug}`, title: 'Unprocessable Content', detail: 'why', ...extra })
    expect(at('listing_file_unknown', { name: 'library_file' })).toEqual({ kind: 'file', code: 'listing_file_unknown', name: 'library_file', detail: 'why' })
    expect(at('listing_file_support_unset', { name: 'colours', slots: [1] })).toEqual({ kind: 'file', code: 'listing_file_support_unset', name: 'colours', detail: 'why' })
    expect(at('listing_source_invalid', { name: 'media_ids' })).toEqual({ kind: 'file', code: 'listing_source_invalid', name: 'media_ids', detail: 'why' })
    expect(at('listing_file_new_thing', { name: 'library_file' })).toEqual({ kind: 'file', code: 'listing_file_new_thing', name: 'library_file', detail: 'why' })
  })
})
