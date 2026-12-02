import { useCallback, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../../api/client'
import type { Activity } from '../../api/types'
import { formatDuration, timeAgo } from '../../lib/format'
import { useAdvanced } from '../../lib/advanced'
import { temporalWorkflowUrl } from '../../lib/temporal'
import { traceIdOf, traceUrl } from '../../lib/traceLink'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { RecordDrawer } from '../records/RecordDrawer'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { principalLabel } from './labels'
import { rendererFor } from './renderers'
import { Generic } from './renderers/Generic'
import { JsonClosed } from './renderers/jsonClosed'
import { StatusBadge } from './StatusBadge'

const ADVANCED_KEY = 'scadbuddy.activity.advanced'
const LINK = 'font-medium text-primary underline-offset-4 hover:underline'

interface Props {
  id: string
  onClose: () => void
}

function timing(row: Activity): string {
  if (!row.created_at) return ''
  const started = `Started ${timeAgo(row.created_at)}`
  if (!row.finished_at) return started
  return `${started}, took ${formatDuration((Date.parse(row.finished_at) - Date.parse(row.created_at)) / 1000)}`
}

/** A JSON block's key in the drawer's closed set: the row shown, then its label. */
function jsonKey(row: string, label: string): string {
  return `${row}\n${label}`
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 text-[13px]">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all">{children}</dd>
    </div>
  )
}

/** One activity row's detail, in a `RecordDrawer` (#4249): Simple in words, Advanced with ids and raw JSON. */
export function ActivityDrawer({ id, onClose }: Props) {
  // A child opened from the list replaces the row shown; the page keys the drawer by row.
  const [ids, setIds] = useState<string[]>([])
  const current = ids.at(-1) ?? id
  const [advanced, toggleAdvanced] = useAdvanced(ADVANCED_KEY)
  const view = useAsync(() => api.getActivity(current, advanced), [current, advanced], [`activity:${current}`])
  const settings = useAsync(() => api.getSettings(), []).data

  const row = view.data?.row
  const Hero = row ? rendererFor(row.kind)?.Hero : undefined
  const temporal = row ? temporalWorkflowUrl(settings, row.workflow_id) : null
  const traceId = traceIdOf(row?.traceparent)
  const trace = row ? traceUrl(settings, row.traceparent) : null

  const [closed, setClosed] = useState<Set<string>>(() => new Set())
  const toggleJson = useCallback(
    (label: string, open: boolean) => {
      setClosed((was) => {
        const next = new Set(was)
        if (open) next.delete(jsonKey(current, label))
        else next.add(jsonKey(current, label))
        return next
      })
    },
    [current],
  )
  const jsonClosed = useMemo(
    () => ({ isOpen: (label: string) => !closed.has(jsonKey(current, label)), toggle: toggleJson }),
    [closed, current, toggleJson],
  )

  return (
    <JsonClosed.Provider value={jsonClosed}>
      <RecordDrawer
        onClose={onClose}
        title={row?.title ?? 'Activity'}
        actions={
          <>
            {ids.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setIds(ids.slice(0, -1))}>
                Back
              </Button>
            )}
            {row && (
              // The row's status, who started it and when, above the hero: in view however tall it is.
              <p data-testid="activity-meta" className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-muted-foreground">
                <StatusBadge status={row.status} />
                <span aria-hidden="true">·</span>
                <span>{principalLabel(row.principal)}</span>
                {row.created_at && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{timing(row)}</span>
                  </>
                )}
              </p>
            )}
            <Label htmlFor="activity-advanced" className="ml-auto shrink-0 font-normal">
              Advanced
            </Label>
            <Switch id="activity-advanced" checked={advanced} onCheckedChange={toggleAdvanced} />
          </>
        }
      >
      {view.error ? (
        <p role="alert" className="text-[13px] text-warn">
          Could not load this: {view.error.message}
        </p>
      ) : !row ? (
        <div role="status" aria-label="Loading" className="flex flex-col gap-2">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      ) : (
        <>
          {Hero && view.data && <Hero key={row.id} row={row} detail={view.data} advanced={advanced} />}
          {advanced && (
            <dl className="flex flex-col gap-2">
              {row.workflow_id && (
                <Row label="Workflow">
                  {temporal ? (
                    <a href={temporal} target="_blank" rel="noreferrer" className={LINK}>
                      {row.workflow_id}
                    </a>
                  ) : (
                    row.workflow_id
                  )}
                </Row>
              )}
              {row.run_id && <Row label="Run">{row.run_id}</Row>}
              {row.traceparent && (
                <Row label="Trace">
                  {trace && traceId ? (
                    <a href={trace} target="_blank" rel="noreferrer" className={LINK}>
                      {traceId}
                    </a>
                  ) : (
                    (traceId ?? row.traceparent)
                  )}
                </Row>
              )}
              {row.facets && Object.keys(row.facets).length > 0 && (
                <Row label="Facets">{JSON.stringify(row.facets)}</Row>
              )}
              {row.via_tool && (
                <Row label="Via tool">
                  {/* Every tool's tier and disable settings, a remote plugin's (`<server>__<tool>`)
                      and ScadBuddy's own, are in Remote MCP plugins for now: ScadBuddy's own
                      tools' tables are in that section (`RemotePlugins.tsx`) until they move. */}
                  <Link to="/settings/tools#remote" className={LINK}>
                    {row.via_tool}
                  </Link>
                </Row>
              )}
            </dl>
          )}
          {view.data && <Generic row={row} view={view.data} advanced={advanced} onOpenChild={(child) => setIds([...ids, child])} />}
        </>
      )}
      </RecordDrawer>
    </JsonClosed.Provider>
  )
}
