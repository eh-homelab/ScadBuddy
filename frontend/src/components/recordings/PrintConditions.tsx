import { Fragment, useEffect, useState } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import {
  printConditions,
  type PrintConditions as Conditions,
  type PrintConditionSeries,
  type PrintConditionUnit,
  type PrintDrying,
  type PrintHeater,
} from '../../api/printRecordings'
import { LineChart } from '../filament/charts/LineChart'
import { api } from '../../api/client'
import { grafanaAmsUrl } from '../../lib/grafanaLink'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'

/** The heaters a report shows, in the order the section lists them. */
const HEATERS: [string, string][] = [
  ['bed', 'Bed'],
  ['chamber', 'Chamber'],
]

/**
 * #9261 — a print's conditions: the bed and chamber at its start and end, and each AMS unit's
 * drying at the start and its humidity and temperature during the print. The readings over time are folded under each
 * unit, with a link to the unit's Grafana panels over the same time when Settings names a
 * Grafana. The AMS readings are kept once the print has ended, so an open print says so.
 */
export function PrintConditions({ recordingId, printerName }: { recordingId: string; printerName: string }) {
  const settings = useAsync(() => api.getSettings(), []).data
  // null: core does not serve the conditions, or the recording is gone; 'failed': the read failed.
  const [conditions, setConditions] = useState<Conditions | null | 'failed' | undefined>(undefined)
  useEffect(() => {
    let live = true
    setConditions(undefined)
    printConditions(recordingId)
      .then((answer) => {
        if (live) setConditions(answer)
      })
      .catch(() => {
        if (live) setConditions('failed')
      })
    return () => {
      live = false
    }
  }, [recordingId])
  if (conditions === undefined) return null
  if (conditions === 'failed') return <p className="text-[13px] text-muted-foreground">Could not read this print's conditions.</p>
  if (conditions === null) return <p className="text-[13px] text-muted-foreground">This server keeps no conditions for this print.</p>
  const heaters = HEATERS.filter(([key]) => conditions.start_heaters?.[key] || conditions.end_heaters?.[key])
  return (
    <div className="space-y-4" data-testid="print-conditions">
      {heaters.length > 0 && (
        <table className="w-full text-[13px]" aria-label="Heaters">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="text-left font-normal" />
              <th scope="col" className="text-right font-normal">
                At the start
              </th>
              <th scope="col" className="text-right font-normal">
                At the end
              </th>
            </tr>
          </thead>
          <tbody>
            {heaters.map(([key, label]) => (
              <tr key={key}>
                <th scope="row" className="text-left font-normal">
                  {label}
                </th>
                <td className="sb-num text-right">{heaterText(conditions.start_heaters?.[key])}</td>
                <td className="sb-num text-right">
                  {conditions.ended_at === null ? '—' : heaterText(conditions.end_heaters?.[key])}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {conditions.ams ? (
        conditions.ams.units.length > 0 ? (
          <div className="space-y-3">
            {conditions.ams.units.map((unit) => (
              <UnitConditions
                key={unit.ams_id}
                unit={unit}
                drying={conditions.start_drying?.[String(unit.ams_id)]}
                startedAt={conditions.started_at}
                endedAt={conditions.ams!.to}
                grafana={grafanaAmsUrl(settings, {
                  printer: printerName,
                  ams: unit.name,
                  from: conditions.ams!.from,
                  to: conditions.ams!.to,
                })}
              />
            ))}
          </div>
        ) : (
          <p className="text-[13px] text-muted-foreground">The printer's AMS units sent no readings around this print.</p>
        )
      ) : (
        <p className="text-[13px] text-muted-foreground">
          {conditions.ended_at === null || conditions.ams_pending
            ? "The AMS units' humidity and temperature are kept once the print ends."
            : "ScadBuddy kept no AMS readings for this print."}
        </p>
      )}
    </div>
  )
}

function UnitConditions({
  unit,
  drying,
  startedAt,
  endedAt,
  grafana,
}: {
  unit: PrintConditionUnit
  drying: PrintDrying | undefined
  startedAt: string
  endedAt: string
  grafana: string | null
}) {
  const pairs: [string, PrintConditionSeries | null][] = [
    ['Humidity', unit.humidity],
    ['Temperature', unit.temperature],
  ]
  const series = pairs.filter((pair): pair is [string, PrintConditionSeries] => pair[1] !== null && pair[1].points.length > 0)
  const dried = drying && dryingText(drying, startedAt)
  return (
    <section aria-label={unit.name}>
      <h3 className="text-[13px] font-medium">{unit.name}</h3>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-[13px]">
        {series.map(([label, one]) => (
          <Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="sb-num">{seriesText(one)}</dd>
          </Fragment>
        ))}
        {dried && (
          <>
            <dt className="text-muted-foreground">Drying</dt>
            <dd className="sb-num">{dried}</dd>
          </>
        )}
      </dl>
      {series.length > 0 && (
        <Collapsible className="mt-1">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm" className="group -ml-2 text-xs font-normal text-muted-foreground">
              <ChevronRightIcon aria-hidden="true" className="transition-transform group-data-[state=open]:rotate-90" />
              Readings over time
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3">
            {series.map(([label, one]) => (
              <LineChart
                key={label}
                label={`${unit.name} ${label.toLowerCase()}, ${seriesText(one)}`}
                points={one.points.map((p) => ({ at: Date.parse(p.at), value: p.value }))}
                formatValue={(value) => `${trim(value)} ${one.unit}`}
                formatTime={timeText}
                ticks={{ name: 'print-bounds', at: [Date.parse(startedAt), Date.parse(endedAt)] }}
                until={Date.parse(endedAt)}
                step
              />
            ))}
            {grafana && (
              <a href={grafana} target="_blank" rel="noreferrer" className="text-[12px] text-primary hover:underline">
                {unit.name} in Grafana ↗
              </a>
            )}
          </CollapsibleContent>
        </Collapsible>
      )}
    </section>
  )
}

const trim = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1))

const timeText = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** "55 °C (set 55 °C)", "31 °C" for a heater that was off, "—" for none. */
function heaterText(heater: PrintHeater | undefined): string {
  if (!heater || heater.temp === null) return '—'
  return heater.target === null ? `${heater.temp} °C` : `${heater.temp} °C (set ${heater.target} °C)`
}

/**
 * "Drying at the start, 40 min left", or "Dried 3 h before the start"; null when the unit had
 * not dried. A last drying time after the start (a recording opened late) reads as during it.
 */
function dryingText(drying: PrintDrying, startedAt: string): string | null {
  if (drying.drying_minutes_left !== null) return `Drying at the start, ${spanText(drying.drying_minutes_left)} left`
  if (drying.last_drying_at === null) return null
  const minutes = Math.round((Date.parse(startedAt) - Date.parse(drying.last_drying_at)) / 60_000)
  return minutes < 1 ? 'Drying at the start' : `Dried ${spanText(minutes)} before the start`
}

/** "40 min", "3 h", "2 days": the largest whole unit, as a person says it. */
function spanText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h`
  return `${Math.round(hours / 24)} days`
}

/** "18–21 %, mean 19.5 %, 18 % at the start": the print's range first, as a person reads it. */
function seriesText(series: PrintConditionSeries): string {
  const u = series.unit
  const parts: string[] = []
  if (series.min !== null && series.max !== null)
    parts.push(series.min === series.max ? `${trim(series.min)} ${u}` : `${trim(series.min)}–${trim(series.max)} ${u}`)
  if (series.mean !== null && series.min !== series.max) parts.push(`mean ${trim(series.mean)} ${u}`)
  if (series.at_start !== null) parts.push(`${trim(series.at_start)} ${u} at the start`)
  return parts.length ? parts.join(', ') : 'No readings during the print'
}
