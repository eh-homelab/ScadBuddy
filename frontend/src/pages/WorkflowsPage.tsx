import { useId, useState } from 'react'
import { Link, NavLink, useSearchParams } from 'react-router'
import { api } from '../api/client'
import type { FlowRun, FlowSummary, FlowTrigger } from '../api/types'
import { EventLibrary } from '../components/flows/EventLibrary'
import { FlowActions } from '../components/flows/FlowActions'
import { StartRun } from '../components/flows/StartRun'
import { TriggerList } from '../components/flows/Triggers'
import { timeAgo } from '../lib/format'
import {
  actorText,
  EVENTS_PATH,
  FLOW_POLL_MS,
  FLOW_RUNS_TOPIC,
  FLOW_STATUS_LABEL,
  flowPath,
  flowRunPath,
  FLOWS_PATH,
  flowStateText,
  flowTitle,
  markdownText,
  waitingText,
} from '../lib/flows'
import { useAsync } from '../lib/useAsync'
import { usePollWhileUnavailable } from '../lib/usePollWhileUnavailable'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { tabsListVariants } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

const TOPICS = [FLOW_RUNS_TOPIC]

/** shadcn's tabs, as links: each tab is a page of its own (`/workflows`, `/workflows/flows`). */
const tabClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'inline-flex h-full items-center justify-center rounded-md border border-transparent px-3 text-sm font-medium whitespace-nowrap transition-all focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
    isActive
      ? 'bg-background text-foreground shadow-sm dark:border-input dark:bg-input/30'
      : 'text-foreground/60 hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground',
  )

/** The lists' rows as one card, divided. */
const LIST = 'divide-y overflow-hidden rounded-xl bg-card text-card-foreground ring-1 ring-foreground/10'

const ABOUT = {
  runs: 'Runs of the flows an assistant registered: each step, and what it waits on you for.',
  flows: 'The flows registered here: each one’s versions and script, and a run started from one.',
  events: 'Everything ScadBuddy says when something happens, and which of it can start a flow.',
}

function Loading({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className={LIST}>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex flex-col gap-2 px-3 py-3">
          <Skeleton className="h-3.5 w-1/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      ))}
    </div>
  )
}

/**
 * #1057 — every flow run (`/workflows`, plan 2026-10-09 Task F1), newest first, with what
 * each waits on. `?session=` keeps the runs one assistant session started (F2). Answers
 * and approvals are given on a run's own page. #2350 — the Flows tab
 * (`/workflows/flows`) lists every registered flow. #2485 — each can be archived or
 * deleted there; Show archived lists those too, deleted ones with Restore. #2484 — each
 * flow's triggers under it: when one fires next, its last run, and pause or resume.
 * #3186 — each flow and run by its flow's display name (the slug beside it), and the
 * Flows list searched by name, display name and description. #8521 — the Stations tab opens
 * `/station`, the places that show flow tasks. #11614 — the Events tab (`/workflows/events`)
 * lists every event a flow could start on, and the rest.
 */
export function WorkflowsPage({ tab = 'runs' }: { tab?: 'runs' | 'flows' | 'events' }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-4">
          <h1 className="text-lg font-semibold tracking-tight">Workflows</h1>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {ABOUT[tab]}
          </p>
        </div>
        <nav aria-label="Workflows" className={cn(tabsListVariants(), 'mb-4 h-9')}>
          <NavLink to="/workflows" end className={tabClass}>
            Runs
          </NavLink>
          <NavLink to={FLOWS_PATH} className={tabClass}>
            Flows
          </NavLink>
          <NavLink to={EVENTS_PATH} className={tabClass}>
            Events
          </NavLink>
          <NavLink to="/station" className={tabClass}>
            Stations
          </NavLink>
        </nav>
        {tab === 'runs' ? <Runs /> : tab === 'flows' ? <Flows /> : <EventLibrary />}
      </div>
    </div>
  )
}

function Runs() {
  const [params] = useSearchParams()
  const session = params.get('session') ?? undefined
  const runs = useAsync(() => api.listFlowRuns({ session }), [session], TOPICS)
  usePollWhileUnavailable(() => runs.refresh(), FLOW_POLL_MS)
  const tree = runs.data ? runTree(runs.data) : null

  return (
    <>
      {session && (
        <p className="mb-4 text-[13px]">
          Started by assistant session <code className="font-mono text-[12px]">{session}</code>.{' '}
          <Link to="/workflows" className="text-primary hover:underline">
            Show all runs
          </Link>
        </p>
      )}
      {runs.error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {runs.error.message}
        </p>
      ) : runs.loading && !runs.data ? (
        <Loading label="Loading the runs" />
      ) : runs.data && runs.data.length > 0 ? (
        <ul aria-label="Flow runs" className={LIST}>
          {tree?.roots.map((run) => (
            <RunRow key={run.id} run={run} tree={tree} />
          ))}
        </ul>
      ) : (
        <Card className="items-center px-4 text-[13px] text-muted-foreground">No flow runs yet.</Card>
      )}
    </>
  )
}

/** #3186 — whether a flow matches a search: its name, display name or description. */
function matches(flow: FlowSummary, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [flow.name, flow.display_name, flow.description].some((text) => text?.toLowerCase().includes(needle))
}

function Flows() {
  const [archived, setArchived] = useState(false)
  const [query, setQuery] = useState('')
  const flows = useAsync(() => api.listFlows({ archived }), [archived])
  // One read of every trigger, shown under its flow.
  const triggers = useAsync(() => api.listFlowTriggers(), [])
  const switchId = useId()
  const toggle = (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
      <Input
        type="search"
        aria-label="Search flows"
        placeholder="Search flows"
        className="h-8 w-full sm:w-64"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="flex w-fit items-center gap-2">
        <Switch id={switchId} checked={archived} onCheckedChange={setArchived} />
        <Label htmlFor={switchId} className="font-normal text-muted-foreground">
          Show archived
        </Label>
      </div>
    </div>
  )
  if (flows.error) {
    return (
      <>
        {toggle}
        <p role="alert" className="text-[13px] text-destructive">
          {flows.error.message}
        </p>
      </>
    )
  }
  if (!flows.data) {
    return (
      <>
        {toggle}
        <Loading label="Loading the flows" />
      </>
    )
  }
  // `GET /workflows` is each name's newest version, by name.
  const shown = flows.data.filter((flow) => matches(flow, query))
  return (
    <>
      {toggle}
      {flows.data.length === 0 ? (
        <Card className="items-center px-4 text-center text-[13px] text-muted-foreground">
          {archived
            ? 'No flows registered yet. An assistant registers one with register_flow.'
            : 'No flows registered yet, or every one is archived. An assistant registers one with register_flow.'}
        </Card>
      ) : shown.length === 0 ? (
        <Card className="items-center px-4 text-center text-[13px] text-muted-foreground">
          {`No flow matches “${query.trim()}”.`}
        </Card>
      ) : (
        <ul aria-label="Flows" className={LIST}>
          {shown.map((latest) => (
            <FlowRow
              key={latest.name}
              latest={latest}
              triggers={(triggers.data ?? []).filter((t) => t.name === latest.name)}
              onChanged={() => {
                flows.refresh()
                triggers.refresh()
              }}
            />
          ))}
        </ul>
      )}
    </>
  )
}

function FlowRow({
  latest,
  triggers,
  onChanged,
}: {
  latest: FlowSummary
  triggers: FlowTrigger[]
  onChanged: () => void
}) {
  const state = flowStateText(latest)
  return (
    <li data-flow={latest.name} className="flex flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <Link to={flowPath(latest.id)} className="text-[13px] font-medium hover:underline">
            {flowTitle(latest)}
          </Link>
          {latest.display_name && <code className="font-mono text-[12px] text-muted-foreground">{latest.name}</code>}
          <Badge variant="secondary">latest v{latest.version}</Badge>
          {state && <Badge variant="outline">{latest.deleted_at ? 'Deleted' : 'Archived'}</Badge>}
          <span className="ml-auto text-[12px] text-muted-foreground">{timeAgo(latest.created_at)}</span>
        </div>
        <p className="mt-0.5 text-[12.5px] text-muted-foreground">
          Registered by {actorText(latest.created_by)}
          {state && `. ${state}, ${timeAgo((latest.deleted_at ?? latest.archived_at)!)}`}
        </p>
        {latest.description && (
          <p data-testid="flow-description" className="mt-0.5 line-clamp-2 text-[12.5px] text-muted-foreground">
            {markdownText(latest.description)}
          </p>
        )}
        {triggers.length > 0 && (
          <div className="mt-1.5">
            <TriggerList triggers={triggers} onChanged={onChanged} compact />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {/* #2483: a flow's inputs are asked for before it starts. */}
        {!state && <StartRun flowId={latest.id} size="sm" variant="outline" />}
        <FlowActions
          flow={latest}
          onChanged={onChanged}
          onRestored={onChanged}
          restore={latest.commit ? { commit: latest.commit, version: latest.version } : null}
        />
      </div>
    </li>
  )
}

interface RunTree {
  roots: FlowRun[]
  children: Map<string, FlowRun[]>
}

/**
 * #4252 (orders spec §7.2) — runs a run started (`parent_run_id`) under it, when the
 * parent is among the runs listed; a child whose parent is not listed stands on its own.
 */
function runTree(runs: FlowRun[]): RunTree {
  const parentOf = new Map(runs.map((run) => [run.id, run.parent_run_id ?? null]))
  // A listed parent whose own chain leads back to the run (a cycle) is no parent: the run
  // is shown as a root, so every listed run is rendered once. A run whose parent sits in a
  // cycle it is not part of is a root too. Neither is reachable through the API (a link
  // names a run that existed first); this only keeps a bad row from hiding runs.
  const inCycle = (id: string) => {
    const seen = new Set<string>()
    for (let at: string | null | undefined = id; at && parentOf.has(at); at = parentOf.get(at)) {
      if (seen.has(at)) return true
      seen.add(at)
    }
    return false
  }
  const children = new Map<string, FlowRun[]>()
  const roots: FlowRun[] = []
  for (const run of runs) {
    const parent = run.parent_run_id
    if (parent && parentOf.has(parent) && !inCycle(run.id)) children.set(parent, [...(children.get(parent) ?? []), run])
    else roots.push(run)
  }
  return { roots, children }
}

function RunRow({ run, tree, seen = new Set<string>() }: { run: FlowRun; tree: RunTree; seen?: Set<string> }) {
  const children = seen.has(run.id) ? [] : (tree.children.get(run.id) ?? [])
  const within = new Set([...seen, run.id])
  return (
    <li data-run={run.id} className="px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Link to={flowRunPath(run.id)} className="text-[13px] font-medium hover:underline">
          {flowTitle(run)} v{run.version}
        </Link>
        <Badge variant="outline">{FLOW_STATUS_LABEL[run.status]}</Badge>
        {run.order_id && (
          <Link to={`/orders/${encodeURIComponent(run.order_id)}`} className="text-[12px] text-primary hover:underline">
            For order
          </Link>
        )}
        <span className="ml-auto text-[12px] text-muted-foreground">{timeAgo(run.created_at)}</span>
      </div>
      {run.waiting_on.map((entry) => (
        <p key={entry.call_id} className="mt-1 text-[12.5px] text-destructive">
          {waitingText(entry)}
        </p>
      ))}
      {children.length > 0 && (
        <ul aria-label="Runs it started" className="mt-2 ml-4 divide-y border-l pl-2">
          {children.map((child) => (
            <RunRow key={child.id} run={child} tree={tree} seen={within} />
          ))}
        </ul>
      )}
    </li>
  )
}
