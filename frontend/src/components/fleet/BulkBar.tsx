import { useId, useState, type ReactNode } from 'react'
import { ArchiveIcon, KeyboardIcon, PlayIcon, RefreshCwIcon, XIcon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import type { ArchiveMark } from '../../api/fleetArchive'
import type { FleetTmux, TmuxCommand } from '../../api/fleetTmux'
import { Spinner } from '../ui/spinner'
import { BulkTextDialog } from './BulkTextDialog'
import { byReason, planBulk, runBulk, senderOf, type BulkAction, type BulkMiss, type BulkPlan, type BulkRow } from './bulk'
import { ROW_ACTIONS } from './rowActions'
import type { AskedPush } from './useEndedSessions'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

const ACTIONS: { action: BulkAction; text: string; icon: ReactNode }[] = [
  { action: 'refresh', text: 'Refresh', icon: <RefreshCwIcon aria-hidden="true" /> },
  { action: 'continue', text: 'Continue', icon: <PlayIcon aria-hidden="true" /> },
  { action: 'type', text: 'Type', icon: <KeyboardIcon aria-hidden="true" /> },
  { action: 'archive', text: 'Archive', icon: <ArchiveIcon aria-hidden="true" /> },
]

const count = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`

const DOING: Record<BulkAction, string> = { refresh: 'Asking the machines', continue: 'Sending the message', type: 'Sending the text', archive: 'Archiving' }

/** What an action did with `n` sessions. */
const DONE: Record<BulkAction, (n: number) => string> = {
  refresh: (n) => `Asked for the files of ${count(n)}. Each row says when they are in.`,
  continue: (n) => `Sent the message to ${count(n)}.`,
  type: (n) => `Sent the text to ${count(n)}. Each row says when it is typed.`,
  archive: (n) => `Archived ${count(n)}.`,
}

type Run =
  | { at: 'going'; action: BulkAction; done: number; total: number }
  | { at: 'done'; action: BulkAction; sessions: number; failed: BulkMiss[]; skipped: BulkMiss[] }

/**
 * #11536 — the bar for the ticked rows of the running and the ended sessions, which stays in sight
 * while its lists are. Each action says how many of them it reaches and sends one request for each
 * session, as its button on a row does. Then the bar says how many it reached, and names the ones it
 * skipped or failed on, by reason. Those stay ticked, for a second try or another action; `onRan`
 * gets the rows it reached, to untick. "Continue" and "Type" ask for the text first.
 */
export function BulkBar({
  rows,
  hidden,
  tmux,
  onCommand,
  onRefreshing,
  onRefreshed,
  onArchived,
  onRan,
  onClear,
}: {
  rows: readonly BulkRow[]
  /** How many ticked sessions the filters hide. No action reaches them. */
  hidden: number
  tmux: FleetTmux | undefined
  onCommand: (command: TmuxCommand) => void
  /** Each push as it is asked for, and all of them once the action ended. */
  onRefreshing: (asked: AskedPush) => void
  onRefreshed: (asked: readonly AskedPush[]) => void
  onArchived: (marks: readonly ArchiveMark[]) => void
  onRan: (keys: readonly string[]) => void
  onClear: () => void
}) {
  const [run, setRun] = useState<Run>()
  // As it was when its button was pressed, so a read of the list does not change whom the text goes to.
  const [asking, setAsking] = useState<{ action: 'continue' | 'type'; plan: BulkPlan; keys: string[] }>()
  const hintId = useId()
  const going = run?.at === 'going'
  const plans = ACTIONS.map((each) => ({ ...each, plan: planBulk(each.action, rows, tmux) }))
  const keys = rows.map((row) => row.key)
  if (rows.length === 0 && hidden === 0 && !run && !asking) return null

  const start = (action: BulkAction, plan: BulkPlan, ticked: readonly string[], text?: string) => {
    const pushes: AskedPush[] = []
    const marks: ArchiveMark[] = []
    setRun({ at: 'going', action, done: 0, total: plan.targets.length })
    const send = senderOf(action, text, {
      onCommand,
      onPush: ({ sessionId, machineId }, push) => {
        const asked = { sessionId, machineId, push }
        pushes.push(asked)
        onRefreshing(asked)
      },
      onMark: (mark) => marks.push(mark),
    })
    void runBulk(plan.targets, send, (done) => setRun({ at: 'going', action, done, total: plan.targets.length })).then((failed) => {
      if (pushes.length > 0) onRefreshed(pushes)
      if (marks.length > 0) onArchived(marks)
      const missed = new Set(failed.map((miss) => miss.key))
      const kept = new Set([...missed, ...plan.skipped.map((miss) => miss.key)])
      setRun({ at: 'done', action, sessions: plan.sessions - missed.size, failed, skipped: plan.skipped })
      onRan(ticked.filter((key) => !kept.has(key)))
    })
  }

  const press = (action: BulkAction, plan: BulkPlan) => {
    if (action === 'continue' || action === 'type') setAsking({ action, plan, keys })
    else start(action, plan, keys)
  }

  const none = rows.length === 0 ? [] : plans.filter(({ plan }) => plan.sessions === 0)

  return (
    <section aria-label="Actions on the selected sessions" className="sticky bottom-3 z-20 flex flex-col gap-2 rounded-lg border border-line-strong bg-popover px-3 py-2 text-popover-foreground shadow-lg">
      {(rows.length > 0 || hidden > 0) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-sm font-medium tabular-nums">{rows.length} selected</span>
          {/* On a phone the four actions are one line of their own, under the count and "Clear selection". */}
          <div role="group" aria-label="Bulk actions" className={cn(ROW_ACTIONS, 'phone:order-last phone:w-full phone:[&_svg]:hidden')}>
            {plans.map(({ action, text, icon, plan }) => (
              <Button
                key={action}
                type="button"
                variant="outline"
                size="xs"
                disabled={going || plan.sessions === 0}
                aria-label={`${text} ${plan.sessions} of the ${rows.length} selected`}
                aria-describedby={plan.sessions === 0 && none.length > 0 ? hintId : undefined}
                onClick={() => press(action, plan)}
                {...(action === 'type' && USER_ONLY)}
              >
                {icon}
                {text} <span className="text-muted-foreground tabular-nums">{plan.sessions}</span>
              </Button>
            ))}
          </div>
          <Button type="button" variant="ghost" size="xs" onClick={onClear} className="text-muted-foreground hover:text-foreground phone:ml-auto phone:h-9">
            Clear selection
          </Button>
          {hidden > 0 && <span className="text-xs text-muted-foreground">{hidden} more hidden by the filters, and left alone.</span>}
        </div>
      )}
      {none.length > 0 && !going && (
        <p id={hintId} className="text-xs text-muted-foreground">
          {none.map(({ text, plan }) => `${text}: ${byReason(plan.skipped).map(({ why }) => why.toLowerCase()).join(', ')}.`).join(' ')}
        </p>
      )}
      <div role="status" className="text-sm empty:hidden">
        {run?.at === 'going' && (
          <p className="flex items-center gap-2 text-muted-foreground tabular-nums">
            <Spinner /> {DOING[run.action]}, {run.done} of {run.total}
          </p>
        )}
        {run?.at === 'done' && (
          <div className="flex items-start gap-2">
            <div className="flex max-h-40 min-w-0 flex-1 flex-col gap-1 overflow-y-auto">
              {run.sessions > 0 && <p>{DONE[run.action](run.sessions)}</p>}
              <Misses lead="Failed" misses={run.failed} className="text-warn" />
              <Misses lead="Skipped" misses={run.skipped} className="text-muted-foreground" />
            </div>
            <Button type="button" variant="ghost" size="icon-xs" aria-label="Dismiss the result" onClick={() => setRun(undefined)}>
              <XIcon aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
      {asking && (
        <BulkTextDialog
          action={asking.action}
          plan={asking.plan}
          onClose={() => setAsking(undefined)}
          onSend={(text) => {
            setAsking(undefined)
            start(asking.action, asking.plan, asking.keys, text)
          }}
        />
      )}
    </section>
  )
}

/** The sessions an action did not reach, a line for each reason. */
function Misses({ lead, misses, className }: { lead: string; misses: readonly BulkMiss[]; className?: string }) {
  return byReason(misses).map(({ why, names }) => (
    <p key={why} className={cn('text-xs break-words', className)}>
      {lead} {names.length}, {why.charAt(0).toLowerCase() + why.slice(1)}: {names.join(', ')}
    </p>
  ))
}
