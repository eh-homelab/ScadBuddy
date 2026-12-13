import { PrinterIcon } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { ApiError, api } from '../../api/client'
import { resolveCode } from '../../api/filament'
import { DEFAULT_JOB_OPTIONS, labelProblem, labelQueues, queueName, sendLabels } from '../../api/labelPrinting'
import { entityParts } from '../entities/api'
import { Button } from '@/components/ui/button'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The kinds a `print_labels` entry may name (`tasks/widgets.py` `LABEL_KINDS`). */
const KINDS = { spool: 'spool_ids', location: 'location_ids' } as const

type Outcome = { sent: string; warning: string | null } | { problem: string; labelsPage: boolean }

/** A refusal that says what to do on the Labels page. */
class Refused extends Error {}

/** The ids the entries name, by kind; a code is resolved first (`GET /codes/{code}`). */
async function targets(entries: string[]) {
  const ids = { spool_ids: [] as string[], location_ids: [] as string[] }
  for (const entry of entries) {
    const { kind, ref } = entityParts(entry)
    if (!Object.hasOwn(KINDS, kind)) throw new Error(`A label of ${kind} cannot print here.`)
    const list = ids[KINDS[kind as keyof typeof KINDS]]
    if (UUID.test(ref)) {
      list.push(ref)
      continue
    }
    const found = await resolveCode(ref).catch((cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 404) return null
      throw cause
    })
    if (!found || found.kind !== kind) throw new Error(`No ${kind} has the code ${ref}.`)
    list.push(found.id)
  }
  return ids
}

/**
 * #10360 — a task's Print label button: the labels of the block's spools and places, sent to the
 * label queue the Labels page saved, with its saved job options (`sendLabels`, as that page's
 * "Print to label printer" sends them). No page opens; the line under the button says what happened.
 */
export function PrintLabelsBlock({ entries }: { entries: string[] }) {
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const count = entries.length
  const labels = count === 1 ? 'label' : 'labels'

  const print = async () => {
    setBusy(true)
    setOutcome(null)
    try {
      const settings = await api.getSettings()
      const saved = settings.filament_label_queue
      if (!saved) throw new Refused('No label queue is saved. Choose one on the Labels page.')
      const queue = (await labelQueues()).find((one) => one.name === saved)
      if (!queue) throw new Refused(`The print server no longer has the queue ${saved}. Choose another on the Labels page.`)
      const job = await sendLabels(queue, await targets(entries), settings.filament_label_job_options ?? DEFAULT_JOB_OPTIONS)
      setOutcome({
        sent: `Sent ${count} ${labels} to ${queueName(queue)} (job ${job.job_id}).`,
        warning: queue.state !== 'idle' && queue.state_message ? queue.state_message : null,
      })
    } catch (cause) {
      const reason = labelProblem(cause)
      if (cause instanceof Refused) setOutcome({ problem: cause.message, labelsPage: true })
      else if (reason === 'label_queue_unknown')
        setOutcome({ problem: 'The print server no longer has the saved queue. Choose another on the Labels page.', labelsPage: true })
      else if (reason === 'label_server_unreachable') setOutcome({ problem: 'The label print server does not answer. Try again.', labelsPage: false })
      else setOutcome({ problem: cause instanceof Error ? cause.message : 'The labels could not be sent. Try again.', labelsPage: false })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="min-w-0 flex-1 break-words text-muted-foreground">
          {entries.map((entry) => entityParts(entry).ref).join(', ')}
        </span>
        <Button type="button" size="sm" disabled={busy} onClick={() => void print()}>
          <PrinterIcon aria-hidden="true" />
          {busy ? 'Sending…' : count === 1 ? 'Print label' : `Print ${count} labels`}
        </Button>
      </div>
      <div role="status" className="empty:hidden">
        {outcome && 'sent' in outcome && (
          <>
            <span>{outcome.sent}</span>
            {outcome.warning && <span className="block text-warn">{outcome.warning}</span>}
          </>
        )}
      </div>
      {outcome && 'problem' in outcome && (
        <p role="alert" className="text-warn">
          {outcome.problem}{' '}
          {outcome.labelsPage && (
            <Link to="/filament/labels" className="underline">
              Open Labels
            </Link>
          )}
        </p>
      )}
    </div>
  )
}
