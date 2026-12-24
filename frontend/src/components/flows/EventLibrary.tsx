import { useId, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { api } from '../../api/client'
import eventLibraryJson from '../../api/eventLibrary.json' with { type: 'json' }
import { EVENTS_PATH, flowTitle, newTriggerPath } from '../../lib/flows'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'

/** One event kind, as `eventLibrary.json` (from the API spec's `x-sb-event-library`) lists it. */
interface LibraryEntry {
  kind: string
  area: string
  label: string
  about: string
  facts: string[]
  /** Whether a flow can start on it. */
  flow: boolean
  /** The kinds a flow can start on that this one becomes instead. */
  starts: string[]
}

// Unchecked: `EventLibrary.test.tsx` checks the list's shape. The backend sorts it by area,
// then label.
const LIBRARY = eventLibraryJson as unknown as readonly LibraryEntry[]
const labelOf = (kind: string) => LIBRARY.find((e) => e.kind === kind)?.label ?? kind

function matches(entry: LibraryEntry, query: string): boolean {
  const text = [entry.kind, entry.area, entry.label, entry.about, ...entry.facts].join(' ').toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word))
}

/**
 * #11614 — every event ScadBuddy raises, by area: what it means, the facts it carries, and a
 * new trigger on it for a flow. The list is generated from the backend's, so an event a
 * feature adds needs no edit here. `?q=` is the search, `?startable=1` the switch.
 */
export function EventLibrary() {
  const [params, setParams] = useSearchParams()
  const query = params.get('q') ?? ''
  const startable = params.has('startable')
  const [using, setUsing] = useState<LibraryEntry>()
  const switchId = useId()
  const put = (name: string, value: string) =>
    setParams(
      (now) => {
        if (value) now.set(name, value)
        else now.delete(name)
        return now
      },
      { replace: true },
    )
  const shown = LIBRARY.filter((entry) => (entry.flow || !startable) && matches(entry, query.trim()))
  const areas = [...new Set(shown.map((entry) => entry.area))]

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Input
          type="search"
          aria-label="Search events"
          placeholder="Search events"
          className="h-8 w-full sm:w-64"
          value={query}
          onChange={(event) => put('q', event.target.value)}
        />
        <div className="flex w-fit items-center gap-2">
          <Switch id={switchId} checked={startable} onCheckedChange={(on) => put('startable', on ? '1' : '')} />
          <Label htmlFor={switchId} className="font-normal text-muted-foreground">
            Only ones that can start a flow
          </Label>
        </div>
        <p role="status" className="text-[12.5px] text-muted-foreground sm:ml-auto">
          {shown.length === 1 ? '1 event' : `${shown.length} events`}
        </p>
      </div>
      {shown.length === 0 ? (
        <Card className="items-center px-4 text-center text-[13px] text-muted-foreground">No event matches.</Card>
      ) : (
        <div className="flex flex-col gap-6">
          {areas.map((area) => (
            <Area key={area} name={area} entries={shown.filter((entry) => entry.area === area)} onUse={setUsing} />
          ))}
        </div>
      )}
      {using && <ChooseFlow entry={using} onClose={() => setUsing(undefined)} />}
    </>
  )
}

function Area({
  name,
  entries,
  onUse,
}: {
  name: string
  entries: LibraryEntry[]
  onUse: (entry: LibraryEntry) => void
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-2 text-[13px] font-medium">
        {name}
      </h2>
      <ul
        aria-labelledby={headingId}
        className="divide-y overflow-hidden rounded-xl bg-card text-card-foreground ring-1 ring-foreground/10"
      >
        {entries.map((entry) => (
          <li
            key={entry.kind}
            data-event={entry.kind}
            className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start sm:gap-4"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h3 className="text-[13px] font-medium">{entry.label}</h3>
                <code className="font-mono text-[12px] break-all text-muted-foreground">{entry.kind}</code>
              </div>
              <p className="mt-0.5 text-[12.5px] text-muted-foreground">{entry.about}</p>
              {entry.facts.length > 0 && (
                <p className="mt-1 text-[12px] text-muted-foreground">
                  Carries{' '}
                  {entry.facts.map((fact, index) => (
                    <span key={fact}>
                      {index > 0 && ', '}
                      <code className="font-mono text-foreground">{fact}</code>
                    </span>
                  ))}
                </p>
              )}
              {!entry.flow && (
                <p className="mt-1 text-[12px] text-muted-foreground">
                  {entry.starts.length === 0 ? (
                    'It can’t start a flow.'
                  ) : (
                    <>
                      To start a flow, use{' '}
                      {entry.starts.map((kind, index) => (
                        <span key={kind}>
                          {index > 0 && ' or '}
                          <Link
                            to={`${EVENTS_PATH}?q=${encodeURIComponent(kind)}`}
                            className="text-primary hover:underline"
                          >
                            {labelOf(kind)}
                          </Link>
                        </span>
                      ))}
                      .
                    </>
                  )}
                </p>
              )}
            </div>
            {entry.flow && (
              <Button
                variant="outline"
                size="sm"
                className="self-start"
                aria-label={`Start a flow: ${entry.label}`}
                onClick={() => onUse(entry)}
              >
                Start a flow…
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Which flow the event starts: each opens its page with a new trigger set to the event. */
function ChooseFlow({ entry, onClose }: { entry: LibraryEntry; onClose: () => void }) {
  const flows = useAsync(() => api.listFlows({ archived: false }), [])
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Start a flow on this event</DialogTitle>
          <DialogDescription>
            {entry.label}. Choose the flow; you set up the trigger next, and nothing starts until you create it.
          </DialogDescription>
        </DialogHeader>
        {flows.error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {flows.error.message}
          </p>
        ) : !flows.data ? (
          <Skeleton role="status" aria-label="Loading the flows" className="h-24 w-full rounded-xl" />
        ) : flows.data.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No flows yet. Ask the assistant to make one.</p>
        ) : (
          <ul aria-label="Flows" className="divide-y overflow-hidden rounded-xl ring-1 ring-foreground/10">
            {flows.data.map((flow) => (
              <li key={flow.name}>
                <Link
                  to={newTriggerPath(flow.id, entry.kind)}
                  className="flex flex-wrap items-baseline gap-x-2 px-3 py-2.5 text-[13px] font-medium hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                >
                  {flowTitle(flow)}
                  {flow.display_name && (
                    <code className="font-mono text-[12px] font-normal text-muted-foreground">{flow.name}</code>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}
