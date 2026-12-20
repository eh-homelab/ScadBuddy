import { ChevronRightIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { AmsUnitView, AmsView, Heater, NozzleView } from '../../api/types'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { SIDE, isDrying } from './units'

/** A report value whose meaning is not verified, shown as it came. */
function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-muted px-1 font-mono text-[11px]">{children}</code>
}

function codes(values: number[]): string {
  return values.length ? values.join(', ') : 'none'
}

/** `36 °C`, or `180 °C, heating to 220 °C` while the report gives a target. */
function heaterText(heater: Pick<Heater, 'temp' | 'target'> | null | undefined): string | null {
  if (heater?.temp == null) return null
  const now = `${heater.temp} °C`
  return heater.target != null ? `${now}, heating to ${heater.target} °C` : now
}

/** `TPU at 75 °C for 18 h`, from the parts of the drying job the report gives. */
function dryJob(unit: AmsUnitView): string | null {
  const parts = [
    unit.dry_filament,
    unit.dry_temperature != null ? `at ${unit.dry_temperature} °C` : null,
    unit.dry_duration_hours != null ? `for ${unit.dry_duration_hours} h` : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' ') : null
}

/**
 * #9252 — an AMS unit's humidity and temperature, beside its heading. The report's humidity level
 * code and drying codes are in the sensors fold (`PrinterSensors`), since their scale is not verified.
 */
export function UnitClimate({ unit }: { unit: AmsUnitView }) {
  const parts: ReactNode[] = []
  if (unit.humidity != null) parts.push(<span key="rh">{unit.humidity}% humidity</span>)
  if (unit.temp != null) parts.push(<span key="temp">{unit.temp} °C</span>)
  if (!parts.length) return null
  return <span className="flex flex-wrap items-center gap-x-2 text-[11.5px] text-muted-foreground">{parts}</span>
}

/** The badge on a drying unit's heading. */
export function DryingBadge({ unit }: { unit: AmsUnitView }) {
  if (!isDrying(unit)) return null
  return (
    <Badge variant="outline" className="border-primary/40 bg-primary/10 font-normal">
      Drying, {unit.dry_minutes_left} min left
    </Badge>
  )
}

/**
 * #9252 — what a drying unit's report says, under its heading: the job, and that a drying unit
 * refuses slot settings (#9245). Its `dry_sf_reason` codes are in the sensors fold.
 */
export function DryingNote({ unit }: { unit: AmsUnitView }) {
  if (!isDrying(unit)) return null
  const job = dryJob(unit)
  return (
    <p className="mb-1 px-1.5 text-[11.5px] text-muted-foreground">
      {job ? `Drying ${job}. ` : ''}A drying unit refuses slot settings: set a slot when drying ends, or stop the drying
      first.
    </p>
  )
}

function nozzleName(nozzle: NozzleView, twoNozzles: boolean): string {
  return twoNozzles ? (SIDE[nozzle.extruder] ?? `Nozzle ${nozzle.extruder + 1}`) : 'Nozzle'
}

function Row({ term, children }: { term: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  )
}

function NozzleRows({ nozzle, twoNozzles }: { nozzle: NozzleView; twoNozzles: boolean }) {
  const name = nozzleName(nozzle, twoNozzles)
  const temp = heaterText({ temp: nozzle.temp, target: nozzle.target_temp })
  const kind = [nozzle.diameter ? `${nozzle.diameter} mm` : null, nozzle.nozzle_type].filter(Boolean).join(' ')
  return (
    <Row term={name}>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        {nozzle.active && <span className="font-medium">Active</span>}
        {temp && <span>{temp}</span>}
        {kind && <span>{kind}</span>}
        {nozzle.slot_now && <span>Loaded from {nozzle.slot_now}</span>}
        {nozzle.slot_previous && <span>Last loaded from {nozzle.slot_previous}</span>}
        {nozzle.slot_target && <span>Loading {nozzle.slot_target}</span>}
        {nozzle.state_code != null && (
          <span>
            state code <Code>{nozzle.state_code}</Code>
          </span>
        )}
      </span>
    </Row>
  )
}

/** A unit's report codes: its humidity level and `dry_sf_reason`; nothing when it gives neither. */
function UnitCodes({ unit }: { unit: AmsUnitView }) {
  const reasons = unit.dry_sf_reason
  if (unit.humidity_level == null && !reasons.length) return null
  return (
    <Row term={unit.label ?? unit.unit}>
      <span className="flex flex-wrap gap-x-3 gap-y-0.5">
        {unit.humidity_level != null && (
          <span>
            humidity level code <Code>{unit.humidity_level}</Code>
          </span>
        )}
        {reasons.length > 0 && (
          <span>
            <Code>dry_sf_reason</Code> <Code>{codes(reasons)}</Code>
          </span>
        )}
      </span>
    </Row>
  )
}

/** `Right 38 °C, Left 34 °C, bed 36 °C`: the closed panel's summary. */
function summary(view: AmsView, twoNozzles: boolean): string {
  const parts = view.nozzles
    .filter((nozzle) => nozzle.temp != null)
    .map((nozzle) => `${nozzleName(nozzle, twoNozzles)} ${nozzle.temp} °C`)
  if (view.bed?.temp != null) parts.push(`bed ${view.bed.temp} °C`)
  if (view.chamber?.temp != null) parts.push(`chamber ${view.chamber.temp} °C`)
  return parts.length ? `Sensors: ${parts.join(', ')}` : 'Sensors'
}

/**
 * #9252 — the printer's report beyond its slots, folded under the units: each nozzle (its
 * temperature and target, the slot it is loaded from, the last and the next one, its state code),
 * the bed and chamber, each AMS unit's humidity level and drying codes, the Filament Track Switch, the
 * AMS-wide trays, fans and lights. A value whose meaning is not verified shows as a code under its
 * report name.
 */
export function PrinterSensors({ view }: { view: AmsView }) {
  const twoNozzles = view.nozzles.length > 1
  const bed = heaterText(view.bed)
  const chamber = heaterText(view.chamber)
  const switch_ = view.track_switch
  return (
    <Collapsible className="mt-3 border-t pt-2 text-[12px]">
      <CollapsibleTrigger className="group/disclosure flex cursor-pointer items-center gap-1 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
        <ChevronRightIcon aria-hidden="true" className="size-3.5 transition-transform group-data-[state=open]/disclosure:rotate-90" />
        {summary(view, twoNozzles)}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 px-1.5">
          {view.nozzles.map((nozzle) => (
            <NozzleRows key={nozzle.extruder} nozzle={nozzle} twoNozzles={twoNozzles} />
          ))}
          {bed && <Row term="Bed">{bed}</Row>}
          {chamber && <Row term="Chamber">{chamber}</Row>}
          {view.units.map((unit) => (
            <UnitCodes key={unit.ams_id} unit={unit} />
          ))}
          {switch_ && (
            <Row term="Track switch">
              <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                <span>
                  <Code>in</Code> <Code>{codes(switch_.inlets)}</Code>
                </span>
                <span>
                  <Code>out</Code> <Code>{codes(switch_.outlets)}</Code>
                </span>
                {switch_.state_code != null && (
                  <span>
                    <Code>stat</Code> <Code>{switch_.state_code}</Code>
                  </span>
                )}
              </span>
            </Row>
          )}
          {view.hw_switch_state != null && (
            <Row term={<Code>hw_switch_state</Code>}>
              <Code>{view.hw_switch_state}</Code>
            </Row>
          )}
          <Row term="AMS trays">
            <span className="flex flex-wrap gap-x-3 gap-y-0.5">
              <span>
                <Code>tray_now</Code> <Code>{view.tray_now ?? 'none'}</Code>
              </span>
              <span>
                <Code>tray_tar</Code> <Code>{view.tray_tar ?? 'none'}</Code>
              </span>
              {view.ams_exist_bits != null && (
                <span>
                  <Code>ams_exist_bits</Code> <Code>{view.ams_exist_bits}</Code>
                </span>
              )}
            </span>
          </Row>
          {view.fans.length > 0 && (
            <Row term="Fan codes">
              <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                {view.fans.map((fan) => (
                  <span key={fan.key}>
                    <Code>{fan.key}</Code> <Code>{fan.value}</Code>
                  </span>
                ))}
              </span>
            </Row>
          )}
          {view.airduct_mode != null && (
            <Row term="Air duct mode">
              <Code>{view.airduct_mode}</Code>
            </Row>
          )}
          {view.lights.length > 0 && (
            <Row term="Lights">
              <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                {view.lights.map((light) => (
                  <span key={light.key}>
                    <Code>{light.key}</Code> {light.value}
                  </span>
                ))}
              </span>
            </Row>
          )}
        </dl>
      </CollapsibleContent>
    </Collapsible>
  )
}
