import type { FlowOffer } from '../../lib/flowsForSubject'
import { StartRun } from './StartRun'

/**
 * #9833 — "Start a flow" under a scanned thing: each flow whose inputs take it
 * (`lib/flowsForSubject.ts`), with Start. Start opens the flow's start form with `code` in the
 * input that takes it, or starts the run at once when that is the flow's only input
 * (`StartRun` `fill`). With no flow to offer it draws nothing.
 */
export function FlowsForScan({ offers, code }: { offers: readonly FlowOffer[]; code: string }) {
  if (offers.length === 0) return null
  return (
    <section aria-label="Start a flow" className="flex flex-col gap-1 border-t border-border pt-3">
      <h3 className="text-[13px] font-medium text-muted-foreground">Start a flow</h3>
      <ul className="flex flex-col divide-y divide-border">
        {offers.map(({ flow, field }) => {
          const name = flow.display_name || flow.name
          return (
            <li key={flow.id} className="flex min-w-0 items-center justify-between gap-3 py-2">
              <div className="flex min-w-0 flex-col">
                <span className="font-medium break-words">{name}</span>
                <span className="text-[12px] text-muted-foreground">{`Fills ${field.label}`}</span>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <StartRun
                  flowId={flow.id}
                  name={name}
                  schema={flow.inputs_schema ?? null}
                  label="Start"
                  size="sm"
                  variant="outline"
                  fill={{ field: field.name, code }}
                />
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
