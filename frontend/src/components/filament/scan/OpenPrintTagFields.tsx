import type { ReactNode } from 'react'
import { cssRgba, parseRgba, withAlpha } from '../../../lib/rgba'
import { RgbaSwatch } from '../RgbaSwatch'

type Value = string | number | boolean | null | undefined | Value[]

/**
 * An OpenPrintTag read as core decoded it (#8067, `openprinttag` in the read's answer,
 * `tools/go/core/internal/openprinttag` `Tag`). `main` and `aux` use the specification's field
 * names; a field the tag leaves out, or one that does not decode, is absent.
 */
export interface OpenPrintTag {
  format: 'openprinttag'
  decoder_version: number
  regions?: Record<string, { offset: number; size: number } | undefined>
  main: Record<string, Value>
  aux?: Record<string, Value> | null
  aux_corrupt?: boolean
  uuids?: Record<string, string>
  unknown_keys?: Record<string, number[]>
  invalid_fields?: string[]
}

const num = (value: Value): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const text = (value: Value): string | undefined => (typeof value === 'string' && value ? value : undefined)
const grams = (value: number) => `${Math.round(value * 10) / 10} g`
const range = (lo: number | undefined, hi: number | undefined, unit: string) =>
  lo != null && hi != null ? `${lo}–${hi} ${unit}` : `${lo ?? hi} ${unit}`

/** What the tag says is left: its full net weight less the weight it says was used. */
function leftOf(tag: OpenPrintTag): { left: number; full: number } | null {
  const full = num(tag.main.actual_netto_full_weight) ?? num(tag.main.nominal_netto_full_weight)
  const used = num(tag.aux?.consumed_weight)
  if (full == null || full <= 0 || used == null) return null
  return { left: Math.round(Math.min(full, Math.max(0, full - used))), full: Math.round(full) }
}

export function OpenPrintTagFields({ tag }: { tag: OpenPrintTag }) {
  const main = tag.main
  const rows: [string, ReactNode][] = []
  const name = [text(main.brand_name), text(main.material_name)].filter(Boolean).join(' ')
  if (name) rows.push(['Material', name])
  const type = text(main.material_type) ?? text(main.material_abbreviation)
  if (type) rows.push(['Type', type])
  const colour = text(main.primary_color)
  const left = leftOf(tag)
  if (colour && parseRgba(colour)) {
    rows.push([
      'Colour',
      <span key="colour" className="inline-flex items-center gap-2">
        <RgbaSwatch rgba={colour} size="sm" gramsLeft={left?.left} labelWeight={left?.full} />
        {colour}
      </span>,
    ])
  }
  const ral = text(main.primary_color_ral)
  if (ral) rows.push(['RAL', `RAL ${ral}`])
  const actual = num(main.actual_netto_full_weight)
  const nominal = num(main.nominal_netto_full_weight)
  if (actual != null || nominal != null) {
    rows.push(['Weight', actual != null && nominal != null && actual !== nominal ? `${grams(actual)} (${grams(nominal)} on the label)` : grams((actual ?? nominal)!)])
  }
  const used = num(tag.aux?.consumed_weight)
  if (used != null) rows.push(['Used', grams(used)])
  const empty = num(main.empty_container_weight)
  if (empty != null) rows.push(['Empty spool', grams(empty)])
  const diameter = num(main.filament_diameter)
  if (diameter != null) rows.push(['Diameter', `${Math.round(diameter * 100) / 100} mm`])
  const density = num(main.density)
  if (density != null) rows.push(['Density', `${Math.round(density * 100) / 100} g/cm³`])
  const nozzleLo = num(main.min_print_temperature)
  const nozzleHi = num(main.max_print_temperature)
  if (nozzleLo != null || nozzleHi != null) rows.push(['Nozzle', range(nozzleLo, nozzleHi, '°C')])
  const bedLo = num(main.min_bed_temperature)
  const bedHi = num(main.max_bed_temperature)
  if (bedLo != null || bedHi != null) rows.push(['Bed', range(bedLo, bedHi, '°C')])
  const dryC = num(main.drying_temperature)
  const dryMin = num(main.drying_time)
  if (dryC != null || dryMin != null) {
    rows.push(['Drying', [dryC != null && `${dryC} °C`, dryMin != null && `${Math.round((dryMin / 60) * 10) / 10} h`].filter(Boolean).join(' for ')])
  }
  const made = text(main.manufactured_date)
  if (made) rows.push(['Made', made.slice(0, 10)])
  const expires = text(main.expiration_date)
  if (expires) rows.push(['Use by', expires.slice(0, 10)])
  const gtin = num(main.gtin)
  if (gtin != null) rows.push(['GTIN', <span key="gtin" className="tabular-nums">{gtin}</span>])
  const fill = colour && parseRgba(colour) ? cssRgba(withAlpha(colour, 0xff)) : undefined
  return (
    <section aria-label="On the OpenPrintTag tag" className="rounded-xl border border-border bg-card p-4">
      <h2 className="mb-2 font-medium">On the OpenPrintTag tag</h2>
      {left && (
        <div className="mb-3">
          <div
            role="meter"
            aria-label="Filament left, by the tag"
            aria-valuemin={0}
            aria-valuemax={left.full}
            aria-valuenow={left.left}
            aria-valuetext={`${left.left} of ${left.full} g`}
            className="h-3 overflow-hidden rounded-full border border-border bg-muted"
          >
            <div className={`h-full ${fill ? '' : 'bg-primary'}`} style={{ width: `${(left.left / left.full) * 100}%`, background: fill }} />
          </div>
          <p className="sb-num mt-1 text-muted-foreground">
            {left.left} of {left.full} g left, by the tag
          </p>
        </div>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {tag.aux_corrupt && <p className="mt-2 text-warn">The tag's usage data does not read. The fields above come from the rest of the tag.</p>}
      {(tag.invalid_fields?.length ?? 0) > 0 && <p className="mt-2 text-muted-foreground">Some fields on the tag do not read and are not shown.</p>}
    </section>
  )
}
