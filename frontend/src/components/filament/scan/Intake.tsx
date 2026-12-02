import { ExternalLinkIcon, PackageOpenIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { USER_ONLY } from '../../../agent/dom'
import { api, ApiError } from '../../../api/client'
import type { TaskQuestion } from '../../../api/types'
import { flowRunPath, flowRunTopic } from '../../../lib/flows'
import { OPEN, openIntakeRun, startIntake } from '../../../lib/intake'
import { useAsync } from '../../../lib/useAsync'
import { TaskPanel } from '../../flows/TaskPanel'
import { Button } from '@/components/ui/button'

/** How often the panel reads the run while it works between two questions. */
const WORKING_POLL_MS = 2000

const refusal = (cause: unknown) => (cause instanceof ApiError ? cause.detail : cause instanceof Error ? cause.message : 'try again')

/**
 * #9484 — the scan page's intake button: "Start intake", or "Go on with intake" while this
 * person has an intake run open. Either opens the run in the page (`onOpen`).
 */
export function IntakeButton({ onOpen }: { onOpen: (runId: string) => void }) {
  const open = useAsync(() => openIntakeRun().catch(() => null), [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function press() {
    if (open.data) return onOpen(open.data)
    setBusy(true)
    setError(null)
    try {
      onOpen(await startIntake())
    } catch (cause) {
      setError(`The intake did not start: ${refusal(cause)}.`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={busy || open.loading}
        onClick={() => void press()}
        className="inline-flex h-9 items-center gap-2 rounded-full border border-border px-3.5 text-[13px] font-semibold transition-colors hover:bg-muted focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60"
        {...USER_ONLY}
      >
        <PackageOpenIcon className="size-4" aria-hidden="true" />
        {open.data ? 'Go on with intake' : 'Start intake'}
      </button>
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </>
  )
}

/** The question the run waits on, if any. */
const openTask = (pending: { task?: TaskQuestion | null }[] | undefined) => pending?.find((one) => one.task?.state === 'open')?.task ?? null

/**
 * #9484 — an intake run in the scan page: the question it waits on, drawn by `TaskPanel` as the
 * station draws it, then the next one. The run keeps its rows and what each action did, so
 * "Leave" only closes the panel: the run's page, the station and this button open it again.
 */
export function IntakePanel({ runId, onLeave }: { runId: string; onLeave: () => void }) {
  const run = useAsync(() => api.getFlowRun(runId), [runId], [flowRunTopic(runId)])
  const { refresh } = run
  const [sent, setSent] = useState<Set<string>>(() => new Set())
  const task = openTask(run.data?.pending)
  const ended = run.data && !OPEN.includes(run.data.status)
  const working = !!run.data && !ended && (!task || sent.has(task.id))

  // Between two questions the run works: read it again until the next question or the end.
  useEffect(() => {
    if (!working) return
    const timer = setTimeout(() => refresh(), WORKING_POLL_MS)
    return () => clearTimeout(timer)
  }, [working, refresh, run.data])

  return (
    <section aria-labelledby="intake-title" className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id="intake-title" className="text-base font-semibold">
          Intake
        </h2>
        <Link to={flowRunPath(runId)} className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground underline underline-offset-4 hover:text-foreground">
          Open the run <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
      {run.error && !run.data && (
        <p role="alert" className="text-warn">
          The intake could not be read: {refusal(run.error)}.
        </p>
      )}
      {!run.data && !run.error && <p className="text-muted-foreground">Reading the intake…</p>}
      {run.data && !run.data.grant && !ended && (
        <p role="note" className="text-warn">
          This intake runs an edited version of the flow, so it has no grant: each change it makes asks for your approval on the run's page.
        </p>
      )}
      {ended && <p role="status">{run.data!.status === 'succeeded' ? 'This intake ended.' : 'This intake stopped. Its page says why.'}</p>}
      {task && !ended && (
        <div key={task.id} className="flex flex-col gap-2">
          <h3 className="text-[15px] font-medium break-words">{task.title}</h3>
          <TaskPanel
            task={task}
            open={!sent.has(task.id)}
            respond={async (send) => {
              await send()
            }}
            onClosed={(by) => {
              if (by === 'sent') setSent((was) => new Set(was).add(task.id))
            }}
            onSettled={() => refresh()}
          />
        </div>
      )}
      {working && run.data && <p className="text-muted-foreground">Working…</p>}
      <Button type="button" variant="ghost" className="h-11 self-start" onClick={onLeave}>
        {ended ? 'Close' : 'Leave it for later'}
      </Button>
    </section>
  )
}
