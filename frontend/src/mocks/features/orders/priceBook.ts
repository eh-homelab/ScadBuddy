import { http, HttpResponse } from 'msw'
import type { ArchiveQuoteRequest, DensityFillRow, Filament, FilamentInput, FilamentSpool, FilamentPatch, OrderEstimate, PolicyUpdate, PriceBook, PricingPolicy, Quote, QuoteLine, SliceQuoteRequest, SpoolImportRow } from '../../../api/types'
import { mockSettings, setMockSettings } from '../../handlers'
// A module cycle (`filament/index.ts` imports `typeFilament` from here): use them only inside functions.
import { bookTypes, inventoryRows, linkBookType, type BookType } from '../filament'
import { acceptOperation } from '../operations'
import { DERIVED, FilamentsRefused, FULFILLABLE, event, itemOf, lock, notEnded, quotesOf, rederive, requoteOpen, refused, settingsRequoteOpen, SETTLED, TAKES_ITEMS, withFilaments } from './orders'
import { machineRateFor } from './machineRates'
import { pushRevision } from './revisions'
import { pastPrint } from './pastPrints'
import { retax } from './money'
import { BROWSER, fieldProblem, minorExponent, newId, now, OUTPUT_REAGAN, problem, PROBLEMS, Refused, state } from './state'

/**
 * Orders phase 2 (#4250, spec 2026-10-18 §5; backend `api/orders.py`): the price book (the
 * policy as the stored `pricing_*` settings, so the Settings page and the book agree, and the
 * filament records in the shared `state.ts`), the slice quote, which answers 202 with an
 * operation the mock settles into a `slice` quote with one filament line per colour slot
 * (`operations.ts` answers its follow), and the rough estimate.
 */

const base = '/api/v1/orders'
const DECIMAL = /^\d+(\.\d+)?$/
/** What the mock's slice reads off its one plate: an hour, and these grams per slot. */
export const MOCK_SLICE = { seconds: 3600, grams: [12.5, 3.0, 2.0, 1.0] }

function policy(): PricingPolicy {
  const settings = mockSettings()
  return {
    machine_rate_per_hour: settings.pricing_machine_rate_per_hour,
    setup_fee: settings.pricing_setup_fee,
    labour_per_item: settings.pricing_labour_per_item,
    markup_percent: settings.pricing_markup_percent,
    rounding: settings.pricing_rounding,
  }
}

/**
 * #6136 — the density chain's mock (backend `orders/density.py`, #6262 Task 9 review
 * ruling): the newest spool of a record's identity (names and `#RRGGBBAA`, #6316) gives
 * its own effective density, else its slicer preset's (by SB number here), else that of
 * the preset id (`tray_info_idx`) the tray holding it reports; each preset's density as
 * Bambu Studio v02.08.02.61's tree has it. A record with no such spool has no source.
 */
const MOCK_SPOOL_PRESETS: Record<number, string> = { 3: 'GFA00', 11: 'GFA00' }
/** The loaded clear PETG (#8) sits in a tray that reports Bambu PETG Basic. */
const MOCK_TRAY_PRESETS: Record<number, string> = { 8: 'GFG00' }
const MOCK_PRESETS: Record<string, { density_g_cm3: string; name: string }> = {
  GFA00: { density_g_cm3: '1.26', name: 'Bambu PLA Basic @base' },
  GFG00: { density_g_cm3: '1.25', name: 'Bambu PETG Basic @base' },
}

function presetDensity(presetId: string | undefined, where: string): { density_g_cm3: string; profile: string } | null {
  const preset = presetId ? MOCK_PRESETS[presetId] : undefined
  return presetId && preset ? { density_g_cm3: preset.density_g_cm3, profile: `${preset.name} (${where} ${presetId})` } : null
}

/** An SB spool's effective `#RRGGBBAA`, upper case, or null. */
function spoolRgba(spool: FilamentSpool): string | null {
  const rgba = spool.effective?.rgba ?? spool.rgba
  return rgba && /^#[0-9a-fA-F]{8}$/.test(rgba) ? rgba.toUpperCase() : null
}

/** A record's `#RRGGBBAA`: its colour and its alpha. */
function recordRgba(f: { colour: string | null; alpha?: number | null }): string {
  return `${(f.colour ?? '').toUpperCase()}${(f.alpha ?? 255).toString(16).padStart(2, '0').toUpperCase()}`
}

function names(spool: FilamentSpool) {
  return { material: spool.names?.material ?? '', subtype: spool.names?.subtype ?? null, brand: spool.names?.brand ?? null }
}

export function mockDensity(f: { material: string; subtype?: string | null; brand?: string | null; colour: string | null; alpha?: number | null }): { density_g_cm3: string; profile: string } | null {
  const key = (x: { material: string; subtype?: string | null; brand?: string | null }, rgba: string | null) => [x.material, x.subtype ?? '', x.brand ?? '', rgba ?? ''].map((part) => part.trim().toUpperCase()).join('|')
  const spool = inventoryRows().map((row) => row.spool)
    .filter((s) => !s.archived_at && key(names(s), spoolRgba(s)) === key(f, recordRgba(f)))
    .sort((a, b) => b.number - a.number)[0]
  if (!spool) return null
  const own = spool.effective?.density_g_cm3
  if (own) return { density_g_cm3: own, profile: `ScadBuddy spool #${spool.number}` }
  return presetDensity(MOCK_SPOOL_PRESETS[spool.number], 'spool preset') ?? presetDensity(MOCK_TRAY_PRESETS[spool.number], 'tray preset')
}

function added(body: FilamentInput): Pick<Filament, 'density_g_cm3' | 'density_profile'> {
  const found = mockDensity({ ...body, colour: body.colour.toUpperCase() })
  return { density_g_cm3: found?.density_g_cm3 ?? null, density_profile: found?.profile ?? null }
}

function book(includeArchived = false): PriceBook {
  const currency = mockSettings().orders_currency
  return {
    currency,
    minor_exponent: minorExponent(currency),
    policy: policy(),
    rough_estimate_factor: mockSettings().rough_estimate_factor,
    filaments: state.filaments.filter((f) => includeArchived || !f.archived_at),
    // #6262 Task 9: the import reads ScadBuddy's spools, so it always runs.
    spool_import: true,
  }
}

/** `orders/spool_import.py` over ScadBuddy's spools' mock (#4253 §8.3, #6262 Task 9). */
function importSpools(): SpoolImportRow[] {
  const rows = importGroups()
  const held = new Set(rows.flatMap((row) => (row.filament_id ? [row.filament_id] : [])))
  return [...rows, ...typePass(held)]
}

/** The rows of the spools' groups. */
function importGroups(): SpoolImportRow[] {
  const groups = new Map<string, FilamentSpool[]>()
  for (const { spool } of inventoryRows()) {
    if (spool.archived_at || !spool.names?.material) continue
    const n = names(spool)
    // #6316: an opaque and a translucent spool of one hue are two filaments.
    const key = [n.material, n.subtype ?? '', n.brand ?? '', spoolRgba(spool) ?? `name:${spool.effective?.colour_name ?? ''}`].map((p) => p.trim().toUpperCase()).join('|')
    groups.set(key, [...(groups.get(key) ?? []), spool])
  }
  return [...groups.keys()].sort().flatMap((key): SpoolImportRow[] => {
    const spools = [...(groups.get(key) ?? [])].sort((a, b) => a.number - b.number)
    const latest = spools.at(-1)
    if (!latest) return []
    const rgba = spoolRgba(latest)
    const colour = rgba ? rgba.slice(0, 7) : null
    const alpha = rgba ? parseInt(rgba.slice(7), 16) : 255
    const priced = spools.filter((s) => s.effective?.cost_per_kg != null)
    const prices = [...new Set(priced.map((s) => Number(s.effective?.cost_per_kg)))]
    const n = names(latest)
    const row: SpoolImportRow = {
      action: 'skipped',
      material: n.material,
      subtype: n.subtype,
      brand: n.brand,
      colour_name: latest.effective?.colour_name ?? null,
      colour,
      alpha,
      extra_colours: [],
      effect: null,
      spool_ids: spools.map((s) => s.number),
      min_cost_per_kg: prices.length > 1 ? String(Math.min(...prices)) : null,
      max_cost_per_kg: prices.length > 1 ? String(Math.max(...prices)) : null,
    }
    if (!colour) return [{ ...row, reason: 'no_colour' }]
    // The mock has no Go: a group with no spool cost has no answer.
    const cost = String(priced.at(-1)?.effective?.cost_per_kg)
    const found = state.filaments.find((f) => !f.archived_at && identity(f) === identity({ material: row.material, subtype: row.subtype ?? null, brand: row.brand ?? null, colour, alpha }))
    const profile = mockDensity({ ...row, colour, alpha })
    if (!found && priced.length === 0) return [{ ...row, reason: 'no_price' }]
    if (!found) {
      const made: Filament = {
        id: newId('f'),
        material: row.material,
        subtype: row.subtype ?? null,
        brand: row.brand ?? null,
        colour_name: row.colour_name ?? null,
        colour,
        alpha,
        extra_colours: [],
        effect: null,
        colour_source: 'import',
        cost_source: 'import',
        spool_linked: true,
        cost_per_kg: cost,
        density_g_cm3: profile?.density_g_cm3 ?? null,
        density_profile: profile?.profile ?? null,
        archived_at: null,
        created_at: now(),
        updated_at: now(),
      }
      state.filaments.push(made)
      return [{ ...row, action: 'created', filament_id: made.id, colour_source: 'import', cost_source: 'import', cost_per_kg: cost, density_g_cm3: made.density_g_cm3, density_profile: made.density_profile }]
    }
    const previous = found.cost_per_kg
    const fill = found.density_g_cm3 ? null : profile
    // #9301: a record whose cost a person set keeps it.
    const kept = found.cost_source === 'manual' || priced.length === 0
    const priceChanged = !kept && Number(previous) !== Number(cost)
    const action = !priceChanged && !fill ? 'unchanged' : 'updated'
    if (priceChanged) Object.assign(found, { cost_per_kg: cost, updated_at: now() })
    if (fill) Object.assign(found, { density_g_cm3: fill.density_g_cm3, density_profile: fill.profile })
    // A matched record is linked to its spools, so "Use spool colour" can recolour it.
    found.spool_linked = true
    return [{ ...row, action, filament_id: found.id, colour: found.colour, alpha: found.alpha, colour_source: found.colour_source, cost_source: found.cost_source, cost_kept: found.cost_source === 'manual' ? 'kept_manual' : priced.length === 0 ? 'no_answer' : null, cost_per_kg: kept ? found.cost_per_kg : cost, previous_cost_per_kg: previous, density_g_cm3: found.density_g_cm3, density_profile: found.density_profile ?? null }]
  })
}

/** Half up, once, at the line (§3.6). */
const toMinor = (major: number, exponent: number) => Math.round(major * 10 ** exponent)

/**
 * Postgres's `upper()`, which the book's identity uses (`filaments_identity`,
 * `OrderStore.existing_filament`): each character on its own, so a character whose upper
 * case is longer than one character stays as it is (`ß`, where `toUpperCase()` gives `SS`).
 */
function pgUpper(text: string): string {
  return Array.from(text, (c) => {
    const upper = c.toUpperCase()
    return Array.from(upper).length === 1 ? upper : c
  }).join('')
}

/** The book's identity: names and `#RRGGBBAA` (#6316: the alpha too). */
function identity(f: Pick<Filament, 'material' | 'subtype' | 'brand' | 'colour'> & { alpha?: number | null }) {
  return [f.material, f.subtype ?? '', f.brand ?? '', recordRgba(f)].map(pgUpper).join('|')
}

/** A type's identity, as the book's. */
function typeIdentity(type: Pick<BookType, 'material' | 'subtype' | 'brand' | 'rgba'>): string {
  return identity({ material: type.material, subtype: type.subtype, brand: type.brand, colour: type.rgba.slice(0, 7), alpha: Number.parseInt(type.rgba.slice(7, 9), 16) })
}

/**
 * #9301 — the price book row of a spool type's identity (`filament/types.py` `_link_book`,
 * `orders/store.py` `existing_filament`): the unarchived row of its names and `#RRGGBBAA`,
 * `null` for none. It writes nothing.
 */
export function typeFilament(type: Pick<BookType, 'material' | 'subtype' | 'brand' | 'rgba'>): string | null {
  const key = typeIdentity(type)
  return state.filaments.find((f) => !f.archived_at && identity(f) === key)?.id ?? null
}

/**
 * #9301 — the import's type pass (`orders/spool_import.py` `_type_pass`): every unarchived
 * type names its identity's row; a priced type the book has no row for gets one with the
 * newest type's look, and a row no group of this run holds takes the types' cost, unless a
 * person set it. The mock's Go answers by `newest`: the highest-numbered priced type's cost.
 */
function typePass(held: ReadonlySet<string>): SpoolImportRow[] {
  const byKey = new Map<string, BookType[]>()
  for (const type of bookTypes()) byKey.set(typeIdentity(type), [...(byKey.get(typeIdentity(type)) ?? []), type])
  return [...byKey.keys()].sort().flatMap((key): SpoolImportRow[] => {
    const kinds = byKey.get(key) ?? []
    const newest = kinds.at(-1)
    if (!newest) return []
    let found = typeFilament(newest)
    const priced = kinds.filter((kind) => kind.cost_per_kg != null && Number(kind.cost_per_kg) > 0)
    const out: SpoolImportRow[] = []
    if (priced.length > 0 && (found === null || !held.has(found))) {
      const cost = String(Number(priced.at(-1)?.cost_per_kg))
      const effect = newest.effect?.trim().toLowerCase().replace(/ /g, '-') ?? null
      const row: SpoolImportRow = {
        action: 'created',
        material: newest.material,
        subtype: newest.subtype,
        brand: newest.brand,
        colour_name: newest.colour_name,
        colour: newest.rgba.slice(0, 7).toUpperCase(),
        alpha: Number.parseInt(newest.rgba.slice(7, 9), 16),
        extra_colours: (newest.extra_colours ?? []).slice(0, 8),
        effect: BOOK_EFFECTS.has(effect ?? '') ? (effect as Filament['effect']) : null,
        spool_ids: [],
        type_ids: priced.map((kind) => kind.id),
      }
      const record = state.filaments.find((f) => f.id === found)
      if (!record) {
        const made: Filament = {
          id: newId('f'),
          material: row.material,
          subtype: row.subtype ?? null,
          brand: row.brand ?? null,
          colour_name: row.colour_name ?? null,
          colour: row.colour ?? '#000000',
          alpha: row.alpha ?? 255,
          extra_colours: row.extra_colours ?? [],
          effect: row.effect ?? null,
          colour_source: 'manual',
          cost_source: 'import',
          spool_linked: false,
          cost_per_kg: cost,
          density_g_cm3: null,
          density_profile: null,
          archived_at: null,
          created_at: now(),
          updated_at: now(),
        }
        state.filaments.push(made)
        found = made.id
        out.push({ ...row, filament_id: made.id, colour_source: 'manual', cost_source: 'import', cost_per_kg: cost })
      } else {
        const previous = record.cost_per_kg
        const kept = record.cost_source === 'manual'
        const changed = !kept && Number(previous) !== Number(cost)
        if (changed) Object.assign(record, { cost_per_kg: cost, updated_at: now() })
        out.push({
          ...row,
          action: changed ? 'updated' : 'unchanged',
          colour: record.colour,
          alpha: record.alpha,
          filament_id: record.id,
          colour_source: record.colour_source,
          cost_source: record.cost_source,
          cost_kept: kept ? 'kept_manual' : null,
          cost_per_kg: record.cost_per_kg,
          previous_cost_per_kg: previous,
          density_g_cm3: record.density_g_cm3,
          density_profile: record.density_profile ?? null,
        })
      }
    }
    for (const kind of kinds) if (kind.filament_id !== found) linkBookType(kind.id, found)
    return out
  })
}

/** The price book's `effect` values (`orders/models.py` `FilamentEffect`). */
const BOOK_EFFECTS = new Set(['sparkle', 'wood', 'marble', 'glow', 'matte', 'silk', 'galaxy', 'rainbow', 'metal', 'translucent', 'gradient', 'dual-color', 'tri-color', 'multicolor'])

/**
 * `orders/pricing.py` over `plates`: each slot's grams at the filament of the item's colour
 * slot, the plates' seconds at the machine rate, a setup fee per plate. `support` prices a
 * slot that is no colour slot as its own `Support, …` filament line (#4625 §6.3), and
 * `machineRate` is the rate of the printer it sliced for, in place of the book's.
 */
export function pricePlates(
  plates: { index: number; print_seconds: number; filaments: { slot: number; used_g: number }[] }[],
  colours: { slot: number; filament_id?: string | null }[],
  currency: string,
  { support = {}, machineRate }: { support?: Record<string, string>; machineRate?: string } = {},
): Pick<Quote, 'lines' | 'unit_cost_minor' | 'unit_price_minor'> {
  const exponent = minorExponent(currency)
  const rules = machineRate === undefined ? policy() : { ...policy(), machine_rate_per_hour: machineRate }
  const lines: QuoteLine[] = []
  const grams = new Map<number, number>()
  for (const plate of plates) for (const f of plate.filaments) grams.set(f.slot, (grams.get(f.slot) ?? 0) + f.used_g)
  for (const [slot, used] of [...grams].sort((a, b) => a[0] - b[0])) {
    const colour = colours.find((c) => c.slot === slot)
    const record = state.filaments.find((f) => f.id === (colour ? colour.filament_id : support[String(slot)]))
    if (!record) continue
    const amount = toMinor((used * Number(record.cost_per_kg)) / 1000, exponent)
    const name = [record.material, record.subtype, record.colour_name].filter(Boolean).join(' ')
    const label = `${name}, ${used} g at ${record.cost_per_kg} per kg`
    lines.push({
      kind: 'filament',
      label: colour ? label : `Support, ${label}`,
      quantity: 1,
      unit_minor: amount,
      amount_minor: amount,
      filament_id: record.id,
      grams: String(used),
      cost_per_kg: record.cost_per_kg,
    })
  }
  if (Number(rules.machine_rate_per_hour)) {
    const seconds = plates.reduce((sum, plate) => sum + plate.print_seconds, 0)
    const rounded = Math.round((seconds / 3600) * 100) / 100
    // As the backend's `orders/pricing.py` `price`: a run that rounds to zero is under 0.01 h.
    const hours = rounded || !seconds ? String(rounded) : '< 0.01'
    const amount = toMinor((seconds / 3600) * Number(rules.machine_rate_per_hour), exponent)
    lines.push({ kind: 'machine_time', label: `Machine time, ${hours} h at ${rules.machine_rate_per_hour} per hour`, quantity: 1, unit_minor: amount, amount_minor: amount })
  }
  const cost = lines.reduce((sum, line) => sum + line.amount_minor, 0)
  if (Number(rules.setup_fee)) {
    const amount = toMinor(Number(rules.setup_fee), exponent)
    for (const plate of plates) lines.push({ kind: 'setup', label: `Setup, plate ${plate.index}`, quantity: 1, unit_minor: amount, amount_minor: amount })
  }
  if (Number(rules.labour_per_item)) {
    const amount = toMinor(Number(rules.labour_per_item), exponent)
    lines.push({ kind: 'labour', label: 'Labour', quantity: 1, unit_minor: amount, amount_minor: amount })
  }
  if (Number(rules.markup_percent)) {
    const amount = Math.round((lines.reduce((sum, line) => sum + line.amount_minor, 0) * Number(rules.markup_percent)) / 100)
    lines.push({ kind: 'markup', label: `Markup, ${rules.markup_percent} %`, quantity: 1, unit_minor: amount, amount_minor: amount })
  }
  let price = lines.reduce((sum, line) => sum + line.amount_minor, 0)
  if (rules.rounding === 'to_major') {
    const whole = Math.ceil(price / 10 ** exponent) * 10 ** exponent
    lines.push({ kind: 'rounding', label: 'Rounded up to a whole unit', quantity: 1, unit_minor: whole - price, amount_minor: whole - price })
    price = whole
  }
  return { lines, unit_cost_minor: cost, unit_price_minor: price }
}

/** `orders/pricing.py` over the mock's one plate: each support slot uses the grams of
 * `MOCK_SLICE` at its own index, and the quote is priced at, and records, the machine rate of
 * the printer it names (#4625). */
function priced(
  colours: { slot: number; filament_id?: string | null }[],
  currency: string,
  request: Pick<SliceQuoteRequest, 'printer' | 'printer_id' | 'support_filaments'> = {},
): Omit<Quote, 'id' | 'order_item_id' | 'created_at' | 'accepted' | 'quantity' | 'total_minor' | 'created_by'> {
  const support = request.support_filaments ?? {}
  const filaments = [
    ...colours.map((colour, index) => ({ slot: colour.slot, used_g: MOCK_SLICE.grams[index] ?? 1 })),
    ...Object.keys(support).map((slot) => ({ slot: Number(slot), used_g: MOCK_SLICE.grams[Number(slot)] ?? 1 })),
  ]
  const rate = machineRateFor(request.printer, request.printer_id)
  const sha = 'b'.repeat(64)
  return {
    source: 'slice',
    sliced_sha256: sha,
    sliced_blob_key: `quote-${sha}`,
    plates: [
      {
        index: 1,
        print_seconds: MOCK_SLICE.seconds,
        filaments: filaments.map(({ slot, used_g }) => ({ slot, used_g: String(used_g) })),
        blob_key: `quote-${sha}`,
        sha256: sha,
      },
    ],
    ...pricePlates([{ index: 1, print_seconds: MOCK_SLICE.seconds, filaments }], colours, currency, {
      support,
      machineRate: rate?.source === 'profile' ? rate.rate_per_hour : undefined,
    }),
    printer: rate?.printer ?? null,
    machine_rate_breakdown: rate,
  }
}

/** A 1×1 grey PNG: every mocked plate image. */
const PLATE_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGO4BwAA6gDpRGJRjQAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
)

export const handlers = [
  http.get(`${base}/price-book`, ({ request }) => HttpResponse.json(book(new URL(request.url).searchParams.get('include_archived') === 'true'))),
  http.put(`${base}/price-book`, async ({ request }) => {
    const body = (await request.json()) as Partial<PolicyUpdate> & Record<string, unknown>
    const allowed = ['machine_rate_per_hour', 'setup_fee', 'labour_per_item', 'markup_percent', 'rounding', 'rough_estimate_factor']
    for (const key of Object.keys(body)) if (!allowed.includes(key)) return fieldProblem(request, key, 'Extra inputs are not permitted')
    for (const key of allowed.slice(0, 4)) {
      const value = body[key]
      if (value !== undefined && !(typeof value === 'string' && DECIMAL.test(value.trim()))) return fieldProblem(request, key, `${key} must be at least 0`)
    }
    const factor = body.rough_estimate_factor
    if (factor !== undefined && factor !== null && !(DECIMAL.test(factor) && Number(factor) > 0)) {
      return fieldProblem(request, 'rough_estimate_factor', 'rough_estimate_factor must be more than 0')
    }
    setMockSettings({
      ...mockSettings(),
      pricing_machine_rate_per_hour: body.machine_rate_per_hour ?? '0',
      pricing_setup_fee: body.setup_fee ?? '0',
      pricing_labour_per_item: body.labour_per_item ?? '0',
      pricing_markup_percent: body.markup_percent ?? '0',
      pricing_rounding: body.rounding ?? 'to_minor_unit',
      ...(factor ? { rough_estimate_factor: factor } : {}),
    })
    return HttpResponse.json(book())
  }),
  // The mock prices a group by its newest priced spool.
  http.post(`${base}/price-book/import-spools`, () => HttpResponse.json({ rows: importSpools(), method: 'newest' })),
  http.post(`${base}/price-book/fill-densities`, () => {
    const rows = state.filaments
      .filter((f) => !f.archived_at && !f.density_g_cm3)
      .map((f): DensityFillRow => {
        const found = mockDensity(f)
        if (found) Object.assign(f, { density_g_cm3: found.density_g_cm3, density_profile: found.profile, updated_at: now() })
        return { filament_id: f.id, material: f.material, subtype: f.subtype, brand: f.brand, colour_name: f.colour_name, colour: f.colour, density_g_cm3: found?.density_g_cm3 ?? null, density_profile: found?.profile ?? null }
      })
    return HttpResponse.json({ rows })
  }),
  http.post(`${base}/price-book/filaments`, async ({ request }) => {
    const body = (await request.json()) as FilamentInput
    if (!body.material) return fieldProblem(request, 'material', 'Field required')
    if (!/^#[0-9a-fA-F]{6}$/.test(body.colour ?? '')) return fieldProblem(request, 'colour', "String should match pattern '^#[0-9a-fA-F]{6}$'")
    if (!DECIMAL.test(body.cost_per_kg ?? '')) return fieldProblem(request, 'cost_per_kg', 'Value error, the value must be at least 0')
    const made: Filament = {
      id: newId('f'),
      material: body.material,
      subtype: body.subtype ?? null,
      brand: body.brand ?? null,
      colour_name: body.colour_name ?? null,
      colour: body.colour,
      alpha: body.alpha ?? 255,
      extra_colours: body.extra_colours ?? [],
      effect: body.effect ?? null,
      colour_source: 'manual',
      cost_source: 'manual',
      spool_linked: false,
      cost_per_kg: body.cost_per_kg,
      // #6136, #6262 Task 9: added with no density, it takes its spools'.
      ...(body.density_g_cm3 ? { density_g_cm3: body.density_g_cm3, density_profile: null } : added(body)),
      archived_at: null,
      created_at: now(),
      updated_at: now(),
    }
    const taken = state.filaments.find((f) => !f.archived_at && identity(f) === identity(made))
    if (taken) {
      return problem(request, 409, `a filament with that material, subtype, brand and colour exists: ${taken.id}`, PROBLEMS + 'filament_exists', { filament_id: taken.id })
    }
    state.filaments.push(made)
    return HttpResponse.json(made, { status: 201 })
  }),
  http.patch(`${base}/price-book/filaments/:id`, async ({ request, params }) => {
    const body = (await request.json()) as FilamentPatch
    const found = state.filaments.find((f) => f.id === params.id)
    if (!found) return problem(request, 404, `no filament '${String(params.id)}'`)
    if (body.cost_per_kg != null && !DECIMAL.test(body.cost_per_kg)) return fieldProblem(request, 'cost_per_kg', 'Value error, the value must be at least 0')
    const next = { ...found, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)), updated_at: now() } as Filament
    // #6209: a look sent that differs from the record's is a person's.
    const differs = (['colour', 'alpha', 'effect'] as const).some((k) => body[k] !== undefined && String(body[k]).toUpperCase() !== String(found[k]).toUpperCase())
    if (!body.colour_source && (differs || (body.extra_colours != null && body.extra_colours.join() !== found.extra_colours.join()))) next.colour_source = 'manual'
    // #9301: a cost sent that differs from the record's is a person's.
    if (!body.cost_source && body.cost_per_kg != null && Number(body.cost_per_kg) !== Number(found.cost_per_kg)) next.cost_source = 'manual'
    const taken = state.filaments.find((f) => f.id !== found.id && !f.archived_at && !next.archived_at && identity(f) === identity(next))
    if (taken) {
      return problem(request, 409, `a filament with that material, subtype, brand and colour exists: ${taken.id}`, PROBLEMS + 'filament_exists', { filament_id: taken.id })
    }
    Object.assign(found, next)
    return HttpResponse.json(found)
  }),
  http.post(`${base}/price-book/filaments/:id/archive`, ({ request, params }) => {
    const found = state.filaments.find((f) => f.id === params.id)
    if (!found) return problem(request, 404, `no filament '${String(params.id)}'`)
    found.archived_at ??= now()
    found.updated_at = now()
    return HttpResponse.json(found)
  }),
  http.post(`${base}/price-book/filaments/:id/unarchive`, ({ request, params }) => {
    const found = state.filaments.find((f) => f.id === params.id)
    if (!found) return problem(request, 404, `no filament '${String(params.id)}'`)
    const taken = state.filaments.find((f) => f.id !== found.id && !f.archived_at && identity(f) === identity(found))
    if (taken) {
      return problem(request, 409, `a filament with that material, subtype, brand and colour exists: ${taken.id}`, PROBLEMS + 'filament_exists', { filament_id: taken.id })
    }
    found.archived_at = null
    found.updated_at = now()
    return HttpResponse.json(found)
  }),

  http.post(`${base}/:id/items/:item/quote`, async ({ request, params }) => {
    if (!request.headers.get('Idempotency-Key')) {
      return problem(request, 428, 'This request needs an Idempotency-Key header', 'https://scadbuddy.dev/problems/idempotency-key-required')
    }
    const body = (await request.json()) as SliceQuoteRequest
    try {
      const order = lock(String(params.id))
      const found = itemOf(order, String(params.item))
      // #4673 PR 3 (`api/orders.py` `_slice_revision`): new inputs or a commit are a revision
      // of the item first, through the revise path (after acceptance for an accepted item).
      if ((body.inputs ?? null) !== null || (body.commit ?? null) !== null) {
        if (found.reference === null) throw new Refused('item_custom', `item ${found.id} has no design to slice with new inputs`, [found.id])
        const next = { ...found.reference, ...(body.commit ? { commit: body.commit } : {}), ...(body.inputs ? { inputs: body.inputs } : {}) }
        if (JSON.stringify(next) !== JSON.stringify(found.reference)) {
          notEnded(order)
          const after = TAKES_ITEMS.has(order.status) && quotesOf(found.id).some((q) => q.accepted) && !found.revised_after_acceptance
          pushRevision(order, found, next, found.colours, '', after)
        }
      }
      // The check (Ruling 8): the rows alone, nothing written.
      // `lifecycle.py` `requote_open` (#5349, #5350): past `quoted`, an item with no accepted
      // quote, or one revised after acceptance, is quoted too; and an accepted item's
      // settings (#9091, `settings_requote_open`).
      if (!requoteOpen(order, found) && !settingsRequoteOpen(order, found)) {
        throw new Refused('order_not_open', `order ${order.number} is ${order.status}: an item is quoted while it is draft or quoted`)
      }
      if (SETTLED.has(found.status)) throw new Refused('item_not_open', `item ${found.id} is ${found.status}`)
      // `quote.py` `reference_of` (#4954): a custom item has nothing to slice.
      if (found.reference === null) {
        throw new Refused('item_custom', `item ${found.id} is a custom item: it has no model to render or slice, so its price is typed (PATCH the item's unit_price_minor)`, [found.id])
      }
      const { colours, changed } = withFilaments(found, body.filaments ?? {})
      const empty = colours.find((c) => !c.filament_id)
      if (empty) throw new FilamentsRefused(`colour slot ${empty.slot} has no filament to price it with`)
      const rules = policy()
      const named = colours.map((c) => state.filaments.find((f) => f.id === c.filament_id))
      const nothing =
        [rules.machine_rate_per_hour, rules.setup_fee, rules.labour_per_item].every((rate) => Number(rate) === 0) &&
        named.every((f) => Number(f?.cost_per_kg ?? 0) === 0)
      if (nothing) {
        return problem(request, 422, 'the price book prices nothing: every rate is 0 and every filament this item names costs 0', PROBLEMS + 'price_book', {
          errors: [{ loc: ['body', 'price_book'], msg: 'the price book prices nothing' }],
        })
      }
      // The run: the filaments first (a change drops the accepted quote), then the quote.
      notEnded(order)
      if (changed) {
        // A slot's filament is the item's next revision (#5280), which drops the accepted quote.
        pushRevision(order, found, found.reference, colours, '')
        event(order, 'item.updated', { item_id: found.id, repinned: true })
      }
      const made: Quote = {
        id: newId('q'),
        order_item_id: found.id,
        revision_id: found.current_revision_id,
        created_at: now(),
        accepted: false,
        quantity: found.quantity,
        created_by: BROWSER,
        ...priced(found.colours, order.currency, body),
        // #4673 PR 1 (`quote.py` `print_setup`): the whole print setup, as recorded.
        choices: {
          printer_id: body.printer_id ?? null,
          printer: body.printer ?? null,
          path: body.path ?? null,
          choices: body.choices,
          prime_tower: body.prime_tower ?? null,
          supports: body.supports ?? null,
          print_sequence: body.print_sequence ?? null,
          process_overrides: body.process_overrides ?? null,
        },
        filament_plan: body.filament_plan as Quote['filament_plan'],
        requotes_quote_id: null,
        total_minor: 0,
      }
      made.total_minor = made.unit_price_minor * made.quantity
      // `record_slice_quote` (#9091): a settings re-quote names the quote it re-prices.
      const agreed = quotesOf(found.id).find((q) => q.accepted)
      if (agreed && !requoteOpen(order, found) && settingsRequoteOpen(order, found)) made.requotes_quote_id = agreed.id
      state.quotes.push(made)
      if (found.status === 'draft') found.status = 'quoted'
      found.updated_at = now()
      event(order, 'quote.recorded', { item_id: found.id, quote_id: made.id })
      retax(order.id)
      rederive(order)
      return acceptOperation('order_item_quote', `order_item:${found.id}`, made as unknown as Record<string, unknown>)
    } catch (error) {
      return refused(request, error)
    }
  }),

  // #6324 — an item's render (`orders/operations.py` `render_check`, then the run): the
  // mock's render of any design is its seeded keychain output, set on the item with no
  // revision and no quote dropped. A design whose `name` is `fail` fails as a render does.
  http.post(`${base}/:id/items/:item/render`, ({ request, params }) => {
    if (!request.headers.get('Idempotency-Key')) {
      return problem(request, 428, 'This request needs an Idempotency-Key header', 'https://scadbuddy.dev/problems/idempotency-key-required')
    }
    try {
      const order = lock(String(params.id))
      const found = itemOf(order, String(params.item))
      if (found.library_file) throw new Refused('item_library_file', `item ${found.id} is a library file item: it slices its file, and has no design to render`, [found.id])
      // `quote.py` `reference_of`: a request has no design until its first revision.
      if (found.reference === null && found.kind === 'request') throw new Refused('item_has_no_design', `item ${found.id} is a request with no design yet: add a revision first`, [found.id])
      if (found.reference === null) throw new Refused('item_custom', `item ${found.id} is a custom item: it has no model to render or slice`, [found.id])
      // #8481: an accepted item to print renders too.
      const toPrint = DERIVED.has(order.status) && FULFILLABLE.has(found.status) && quotesOf(found.id).some((q) => q.accepted)
      if (!toPrint && !requoteOpen(order, found)) throw new Refused('order_not_open', `order ${order.number} is ${order.status}: an item is rendered for a quote while it is draft or quoted, or for a print once accepted`)
      if (SETTLED.has(found.status)) throw new Refused('item_not_open', `item ${found.id} is ${found.status}`)
      const design = (found.reference.inputs as { params?: Record<string, unknown> }).params ?? {}
      if (design.name === 'fail') {
        return acceptOperation('order_item_render', `order_item:${found.id}`, {}, 'the render of name-keychain, job j-fail, is failed: openscad exited 1')
      }
      found.output_id = OUTPUT_REAGAN
      found.updated_at = now()
      event(order, 'item.updated', { item_id: found.id })
      return acceptOperation('order_item_render', `order_item:${found.id}`, found as unknown as Record<string, unknown>)
    } catch (error) {
      return refused(request, error)
    }
  }),

  // #4673 PR 4 — a slice quote's plate image, from its sliced file: one grey square here.
  http.get(`${base}/:id/items/:item/quotes/:quote/plates/:plate/thumbnail`, ({ request, params }) => {
    const quote = state.quotes.find((q) => q.id === params.quote && q.order_item_id === params.item)
    const plate = Number(params.plate)
    if (!quote?.sliced_blob_key || !(quote.plates as { index?: number }[]).some((p) => p.index === plate)) {
      return problem(request, 404, `quote ${String(params.quote)} has no image of plate ${plate}`)
    }
    return new HttpResponse(PLATE_PNG, { headers: { 'Content-Type': 'image/png' } })
  }),

  // #4777 — an `archive` quote (`orders/past_prints.py` `quote_from_archive`): every plate
  // archive of the past print's run, its grams per slot and actual seconds, no slice.
  http.post(`${base}/:id/items/:item/quotes/archive`, async ({ request, params }) => {
    const body = (await request.json()) as ArchiveQuoteRequest
    try {
      const order = lock(String(params.id))
      const found = itemOf(order, String(params.item))
      if (!requoteOpen(order, found)) {
        throw new Refused('order_not_open', `order ${order.number} is ${order.status}: an item is quoted while it is draft or quoted`)
      }
      if (SETTLED.has(found.status)) throw new Refused('item_not_open', `item ${found.id} is ${found.status}`)
      if (found.kind === 'custom') throw new Refused('item_custom', `item ${found.id} is a custom item: its price is its own field`, [found.id])
      const archiveId = body.archive_id ?? found.origin_archive_ids?.[0]
      if (archiveId == null) return fieldProblem(request, 'archive_id', `item ${found.id} was not taken from a past print: name its archive_id`)
      const picked = pastPrint(archiveId)
      // `past_prints.py` `_prints_item`: one the item was taken from, or one its output or file printed.
      const its =
        (found.origin_archive_ids ?? []).includes(archiveId) ||
        (picked?.output_id !== undefined && picked.output_id === found.output_id) ||
        (picked?.library_file_id !== undefined && picked.library_file_id === found.library_file?.id)
      if (!its) return fieldProblem(request, 'archive_id', `archive ${archiveId} is not a print of item ${found.id}`)
      if (!picked) return problem(request, 409, `Bambuddy has no archive ${archiveId} any more`, PROBLEMS + 'archive_gone', { archive_id: archiveId })
      const run = picked.run.map((id) => pastPrint(id))
      if (run.some((p) => !p)) return problem(request, 409, `archive ${archiveId}'s print run has plates with no archive`, PROBLEMS + 'archive_plates_missing', { archive_id: archiveId })
      const failed = run.find((p) => p?.status !== 'completed')
      if (failed) {
        return problem(request, 409, `archive ${failed.id} is ${failed.status ?? 'of unknown status'}: only a completed print is a quote source`, PROBLEMS + 'archive_not_succeeded', { archive_id: failed.id })
      }
      const used = run.flatMap((p) => p!.slots.filter((s) => s.used_g > 0).map((s) => String(s.slot_id - 1)))
      const filaments: Record<string, string> = { ...(body.filament_id ? Object.fromEntries(used.map((slot) => [slot, body.filament_id!])) : {}), ...(body.filaments ?? {}) }
      // `past_prints.py` `_per_unit` (#6336): the run made `units` units, so each plate's
      // grams (to the hundredth) and seconds (to the whole second) are one unit's share.
      // 1000 is `quote.py` `ARCHIVE_UNITS_MAX`.
      const units = body.units ?? 1
      if (!Number.isInteger(units) || units < 1 || units > 1000) return fieldProblem(request, 'units', 'Input should be from 1 to 1000')
      // Half up on exact integers, as the backend's `Decimal` `ROUND_HALF_UP` is: a float
      // `Math.round(0.29 / 2 * 100)` gives 14, not 15 (#6508). Values have six places or fewer.
      const share = (value: number, places: number) => {
        const scaled = BigInt(Math.round(value * 1e6)) * 10n ** BigInt(places)
        const whole = BigInt(1e6 * units)
        return Number((2n * scaled + whole) / (2n * whole)) / 10 ** places
      }
      const plates = run.map((p) => ({
        index: p!.plate_id ?? 1,
        print_seconds: Math.max(share(p!.actual_time_seconds ?? p!.print_time_seconds ?? 0, 0), 1),
        filaments: p!.slots.filter((s) => s.used_g > 0).map((s) => ({ slot: s.slot_id - 1, used_g: share(s.used_g, 2) })),
        archive_id: p!.id,
      }))
      const light = units > 1 && plates.find((plate) => plate.filaments.every((f) => f.used_g === 0))
      if (light) {
        const msg = `archive ${light.archive_id} records too little filament for ${units} units: each unit's share rounds to 0.00 g, so it cannot price the item`
        return problem(request, 422, msg, PROBLEMS + 'archive_plate', { archive_id: light.archive_id, errors: [{ loc: ['body', 'units'], msg }] })
      }
      notEnded(order)
      if (found.colours.length === 0) {
        // A library file item takes the slots the print used.
        const used = [...new Map(run.flatMap((p) => p!.slots).map((s) => [s.slot_id - 1, s.color])).entries()].sort((a, b) => a[0] - b[0])
        found.colours = used.map(([slot, colour]) => ({ slot, colour, filament_id: filaments[String(slot)] ?? null }))
      } else {
        found.colours = withFilaments(found, filaments).colours
      }
      const empty = found.colours.find((c) => !c.filament_id)
      if (empty) throw new FilamentsRefused(`colour slot ${empty.slot} has no filament to price it with`)
      const made: Quote = {
        id: newId('q'),
        order_item_id: found.id,
        revision_id: found.current_revision_id,
        created_at: now(),
        source: 'archive',
        accepted: false,
        sliced_sha256: null,
        sliced_blob_key: null,
        plates: plates.map((plate) => ({ ...plate, filaments: plate.filaments.map((f) => ({ slot: f.slot, used_g: String(f.used_g) })) })),
        quantity: found.quantity,
        created_by: BROWSER,
        ...pricePlates(plates, found.colours, order.currency),
        total_minor: 0,
      }
      made.total_minor = made.unit_price_minor * made.quantity
      state.quotes.push(made)
      if (found.status === 'draft') found.status = 'quoted'
      found.updated_at = now()
      event(order, 'quote.recorded', { item_id: found.id, quote_id: made.id })
      retax(order.id)
      rederive(order)
      return HttpResponse.json(made, { status: 201 })
    } catch (error) {
      return refused(request, error)
    }
  }),

  http.get(`${base}/estimate`, ({ request }) => {
    const url = new URL(request.url)
    const outputId = url.searchParams.get('output_id')
    const filamentId = url.searchParams.get('filament_id')
    if (!outputId || !filamentId) return fieldProblem(request, outputId ? 'filament_id' : 'output_id', 'Field required')
    const record = state.filaments.find((f) => f.id === filamentId)
    if (!record) return problem(request, 404, `no filament '${filamentId}'`)
    const density = record.density_g_cm3
    if (!density) {
      return problem(request, 422, `filament ${filamentId} has no density, so there is no estimate: fill it from its spools (POST /orders/price-book/fill-densities) or set it`, PROBLEMS + 'filament_density')
    }
    const currency = mockSettings().orders_currency
    const exponent = minorExponent(currency)
    const factor = mockSettings().rough_estimate_factor
    // One closed part of 8 cm3: the mock measures no 3MF.
    const grams = Math.round(8 * Number(density) * Number(factor) * 100) / 100
    const answer: OrderEstimate = {
      estimate: true,
      grams: grams.toFixed(2),
      filament_minor: toMinor((grams * Number(record.cost_per_kg)) / 1000, exponent),
      currency,
      minor_exponent: exponent,
      factor,
      parts: [{ plate: 1, part: 1, name: 'Color 1', colour: '#F9D72C', volume_mm3: 8000 }],
      unknown_parts: 0,
      densities: [{ filament_id: record.id, density_g_cm3: density, profile: record.density_profile ?? null }],
    }
    return HttpResponse.json(answer)
  }),
]
