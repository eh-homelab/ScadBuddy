import { useId, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { USER_ONLY } from '../../agent/dom'
import { api, ApiError } from '../../api/client'
import { listTypes } from '../../api/filament'
import eventKindsJson from '../../api/eventKinds.json' with { type: 'json' }
import type { FlowGrantSpec, FlowTrigger, FlowTriggerCreate, FlowTriggerFire, Order, OrderItem } from '../../api/types'

import { inputFields, type InputField } from '../../lib/flowInputs'
import { timeAgo } from '../../lib/format'
import { actorText, flowRunPath } from '../../lib/flows'
import { grantStatus } from '../../lib/grants'
import { useAsync } from '../../lib/useAsync'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '../ui/spinner'
import { Confirm } from './Confirm'
import { GrantEditor } from './GrantEditor'
import { useInputs } from './inputsForm'
import { ScanField } from './widgets/ScanField'

const CHANGED = 'https://scadbuddy.dev/problems/flow-trigger-changed'
const when = (iso: string) => new Date(iso).toLocaleString()

function errorText(caught: unknown): string {
  if (!(caught instanceof ApiError)) return String(caught)
  if (caught.problem.type === CHANGED) return 'This trigger changed since it was shown. Look at it again, then decide.'
  return caught.detail
}

function every(seconds: number): string {
  if (seconds % 86_400 === 0) return seconds === 86_400 ? 'every day' : `every ${seconds / 86_400} days`
  if (seconds % 3_600 === 0) return seconds === 3_600 ? 'every hour' : `every ${seconds / 3_600} hours`
  if (seconds % 60 === 0) return `every ${seconds / 60} minutes`
  return `every ${seconds} seconds`
}

type EventTiming = NonNullable<FlowTriggerCreate['event']>

/** One registered event kind, as `eventKinds.json` (from the API spec's `x-sb-event-kinds`) lists it. */
interface EventKindEntry {
  kind: string
  label: string
  subjects: string[]
  matchable: Record<string, string[]>
  requires_match: string[]
}

/** The kinds the form offered before the catalog, in that order; the catalog's other kinds follow by label. */
const OLDER_KINDS: readonly string[] = [
  'render.finished',
  'model.changed',
  'print.finished',
  'print.failed',
  'order.changed',
  'order_item.changed',
  'print.blocked',
  'print.unblocked',
]
const olderRank = (kind: string) => (OLDER_KINDS.includes(kind) ? OLDER_KINDS.indexOf(kind) : OLDER_KINDS.length)
// Unchecked: `Triggers.test.tsx` checks the catalog's shape.
const EVENT_KINDS = (eventKindsJson as unknown as readonly EventKindEntry[])
  .slice()
  .sort((x, y) => olderRank(x.kind) - olderRank(y.kind) || x.label.localeCompare(y.label))
const entryOf = (kind: string) => EVENT_KINDS.find((e) => e.kind === kind)
/** The kind select's wording: the catalog's "When a print fails" as "A print fails". */
const choiceText = (label: string) => {
  const rest = label.replace(/^When /, '')
  return rest.charAt(0).toUpperCase() + rest.slice(1)
}

/** The statuses an order event's `match` may list (#4252, orders spec §7.1). */
const ORDER_STATUSES = [
  'draft',
  'quoted',
  'accepted',
  'in_production',
  'ready',
  'shipped',
  'closed',
  'cancelled',
] as const satisfies readonly Order['status'][]
const ITEM_STATUSES = [
  'draft',
  'quoted',
  'approved',
  'queued',
  'printing',
  'printed',
  'fulfilled',
  'failed',
  'cancelled',
] as const satisfies readonly OrderItem['status'][]
const statusText = (status: string) => status.replaceAll('_', ' ')

/** Why a print waits (#9889, backend `BlockReason`): the editor's choice, and a row's short form. */
const BLOCK_REASONS = [
  { reason: 'plate_clear', choice: 'The plate to be cleared', short: 'plate to clear' },
  { reason: 'spools', choice: 'Spools to be loaded', short: 'spools to load' },
  { reason: 'trays', choice: 'The trays to be read', short: 'trays to read' },
  { reason: 'printer_busy', choice: 'The printer to be free', short: 'printer busy' },
  { reason: 'supports', choice: 'A print without supports to be allowed', short: 'supports to confirm' },
  { reason: 'other', choice: 'Something else', short: 'something else' },
] as const
const reasonText = (reason: string) => BLOCK_REASONS.find((r) => r.reason === reason)?.short ?? reason
/** The order a fact's values are shown in; a value not listed follows, as the catalog has it. */
const VALUE_ORDER: Record<string, readonly string[]> = {
  status: [...ORDER_STATUSES, ...ITEM_STATUSES],
  reason: BLOCK_REASONS.map((r) => r.reason),
}
function ranked(fact: string, kind: string, values: readonly string[]): string[] {
  const order: readonly string[] = fact === 'status' && kind === 'order_item.changed' ? ITEM_STATUSES : (VALUE_ORDER[fact] ?? [])
  const rank = (v: string) => (order.includes(v) ? order.indexOf(v) : order.length)
  return [...values].sort((x, y) => rank(x) - rank(y))
}
/** A fact's value as the editor and a row say it. */
const valueText = (fact: string, value: string) => (fact === 'reason' ? reasonText(value) : statusText(value))
const valueChoice = (fact: string, value: string) =>
  fact === 'reason' ? (BLOCK_REASONS.find((r) => r.reason === value)?.choice ?? statusText(value)) : statusText(value)
const factLegend = (fact: string) =>
  fact === 'status'
    ? 'Only when the status becomes'
    : fact === 'reason'
      ? 'Only when the print waits for'
      : `Only when ${statusText(fact)} is`
/** What each subject kind names, in the "Narrow by" choice. */
const SUBJECT_CHOICE: Record<string, string> = {
  printer: 'A printer',
  template: 'A model',
  order: 'Its order',
  order_item: 'The item itself',
  spool: 'A spool',
  spool_type: 'A spool type',
  location: 'A place',
}
/** The editor's "any printer": a Select item needs a value that is not empty. */
const ANY_PRINTER = 'any'
const ANY_SPOOL_TYPE = 'any'
/** Subject kinds the entity picker names (by code); the trigger keeps the row's id. */
const PICKED = ['spool', 'location']

/** Registry printers' and spool types' names by id, for the rows of triggers narrowed to one. */
type SubjectNames = { printers?: ReadonlyMap<string, string>; spoolTypes?: ReadonlyMap<string, string> }

/** A spool type as the trigger dialog lists it: its code, and its colour's name when it has one. */
function spoolTypeLabel(t: { code: string; colour_name?: string | null }): string {
  return t.colour_name?.trim() ? `${t.code} (${t.colour_name.trim()})` : t.code
}

function subjectText(subject: EventTiming['subject'], names: SubjectNames): string {
  if (!subject?.id) return ''
  if (subject.kind === 'template') return ` (${subject.id})`
  if (subject.kind === 'printer') return ` (${names.printers?.get(subject.id) ?? 'one printer'})`
  if (subject.kind === 'spool_type') return ` (${names.spoolTypes?.get(subject.id) ?? 'one spool type'})`
  return ` (${subject.kind.replace('_', ' ')} ${subject.id})`
}

/** A trigger's timing, as one phrase. */
function triggerText(
  trigger: Pick<FlowTrigger, 'kind' | 'schedule' | 'event'>,
  names: SubjectNames = {},
): string {
  if (trigger.kind === 'event' && trigger.event) {
    const facts = Object.entries(trigger.event.match ?? {}).filter(([, values]) => values.length > 0)
    const match = facts.length
      ? ': ' +
        facts
          .map(([fact, values]) => {
            const text = values.map((v) => valueText(fact, v)).join(', ')
            return fact === 'status' || fact === 'reason' ? text : `${statusText(fact)}: ${text}`
          })
          .join('; ')
      : ''
    const label = entryOf(trigger.event.kind)?.label ?? trigger.event.kind
    return `${label}${subjectText(trigger.event.subject, names)}${match}`
  }
  const schedule = trigger.schedule
  if (!schedule) return 'Schedule'
  const zone = schedule.time_zone && schedule.time_zone !== 'UTC' ? `, ${schedule.time_zone}` : ''
  if (schedule.cron?.length) return `Cron ${schedule.cron.join('; ')}${zone || ' (UTC)'}`
  return `${every(schedule.interval_s ?? 0).replace(/^e/, 'E')}${zone}`
}

const OUTCOME: Record<FlowTriggerFire['outcome'], string> = {
  pending: 'Firing',
  admitted: 'Starting',
  started: 'Started',
  skipped: 'Skipped',
  failed: 'Failed',
}

/**
 * #2484 (spec 2026-10-11 §12) — a flow's triggers, each a schedule or an event that
 * starts runs of one pinned version as whoever made it: when it fires next, its last
 * fires and their runs, and its standing grant. Pausing, deleting and revoking a grant
 * only take authority away. Resuming, attaching a grant (approved as sent from here)
 * and approving or declining an assistant's are a person's own (`USER_ONLY`); each
 * decision names the trigger as it was shown (`seen`), and one that changed since is
 * refused and read again.
 */
export function TriggerList({
  triggers,
  onChanged,
  compact = false,
}: {
  triggers: FlowTrigger[]
  onChanged: () => void
  compact?: boolean
}) {
  // Names only when a row names a printer (#9889) or a spool type (#10533); unread, the row says
  // "one printer" or "one spool type".
  const narrowsTo = (kind: string) => triggers.some((t) => t.event?.subject?.kind === kind && t.event.subject.id)
  const namesPrinter = narrowsTo('printer')
  const namesType = narrowsTo('spool_type')
  const printers = useAsync(async () => (namesPrinter ? await api.listPrinters() : []), [namesPrinter])
  // Archived types too: a trigger may name a type archived after it was made (#10545).
  const types = useAsync(async () => (namesType ? await listTypes({ includeArchived: true }) : []), [namesType])
  const names: SubjectNames = {
    printers: new Map((printers.data ?? []).map((p) => [p.id, p.name])),
    spoolTypes: new Map((types.data ?? []).map((t) => [t.id, spoolTypeLabel(t)])),
  }
  if (triggers.length === 0) return compact ? null : <p className="text-[12.5px] text-muted-foreground">No triggers.</p>
  return (
    <ul aria-label="Triggers" className="flex flex-col gap-2">
      {triggers.map((trigger) => (
        <TriggerRow key={trigger.id} trigger={trigger} onChanged={onChanged} compact={compact} names={names} />
      ))}
    </ul>
  )
}

type Dialogs = 'attach' | 'approve' | 'delete' | 'revoke' | null

function TriggerRow({
  trigger,
  onChanged,
  compact,
  names,
}: {
  trigger: FlowTrigger
  onChanged: () => void
  compact: boolean
  names: SubjectNames
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [open, setOpen] = useState<Dialogs>(null)
  const grant = trigger.grant
  const live = grant != null && !grant.revoked_at && grant.status !== 'declined' && (grant.in_force || grant.status === 'requested')
  const next = trigger.next_fires?.[0]
  const fires = (trigger.fires ?? []).slice(0, compact ? 1 : 5)

  async function act(send: () => Promise<unknown>): Promise<boolean> {
    setBusy(true)
    setError(undefined)
    try {
      await send()
      setOpen(null)
      onChanged()
      return true
    } catch (caught) {
      setError(errorText(caught))
      // A refusal because it changed: read it again, so the next decision is on what it is now.
      if (caught instanceof ApiError && caught.problem.type === CHANGED) {
        setOpen(null)
        onChanged()
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  const confirm = (kind: 'delete' | 'revoke') => (next: boolean) => {
    setOpen(next ? kind : null)
    // A refusal shown in the confirmation goes with it.
    if (!next) setError(undefined)
  }

  return (
    <li data-trigger={trigger.id} aria-label={`Trigger ${triggerText(trigger, names)}`}>
      <Card size="sm" className="gap-1 px-3 text-[12.5px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium">{triggerText(trigger, names)}</span>
          {trigger.version != null && <span className="text-muted-foreground">runs v{trigger.version}</span>}
          {trigger.paused && (
            <Badge variant="secondary">Paused{trigger.paused_reason ? `: ${trigger.paused_reason}` : ''}</Badge>
          )}
          <span className="ml-auto flex flex-wrap gap-1.5">
            {trigger.paused ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void act(() => api.resumeFlowTrigger(trigger.id))}
                {...USER_ONLY}
              >
                Resume
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(() => api.pauseFlowTrigger(trigger.id))}>
                Pause
              </Button>
            )}
            {!compact && (
              <Confirm
                trigger={
                  <Button variant="destructive" size="sm" disabled={busy} {...USER_ONLY}>
                    Delete
                  </Button>
                }
                open={open === 'delete'}
                onOpenChange={confirm('delete')}
                title="Delete this trigger?"
                action="Delete"
                busy={busy}
                error={error}
                onAction={() => void act(() => api.deleteFlowTrigger(trigger.id))}
              >
                <p>It fires no more, and its grant is revoked, with the grants of the runs it started.</p>
              </Confirm>
            )}
          </span>
        </div>
        <p className="text-muted-foreground">
          {trigger.kind === 'schedule' && !trigger.paused && next ? `Next ${when(next)}. ` : ''}
          {!compact && `Made by ${actorText(trigger.created_by)}, ${timeAgo(trigger.created_at)}.`}
        </p>
        {/* #4673: e.g. a newer built-in version it was not moved to. */}
        {trigger.notice && (
          <p role="note" className="text-foreground">
            {trigger.notice}
          </p>
        )}
        {fires.length > 0 && (
          <ul aria-label="Last fires" className="flex flex-col gap-0.5">
            {fires.map((fire) => (
              <li key={fire.fire_key} className="flex flex-wrap gap-x-2">
                <span className="text-faint">{timeAgo(fire.fired_at)}</span>
                <span>{OUTCOME[fire.outcome]}</span>
                {fire.reason && <span className="text-muted-foreground">({fire.reason})</span>}
                {fire.outcome === 'started' && (
                  <Link to={flowRunPath(fire.run_id)} className="text-primary hover:underline">
                    {fire.run_status ? `run, ${fire.run_status}` : 'run'}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
        {!compact && (
          <div className="mt-0.5 flex flex-wrap items-center gap-2">
            <span>
              <span className="text-muted-foreground">Grant: </span>
              <span data-testid="standing-grant-status">
                {grant ? `${grantStatus(grant)}${grant.status === 'requested' ? ` by ${actorText(grant.requested_by)}` : ''}` : 'None'}
              </span>
              {grant?.in_force && grant.expires_at && (
                <span className="text-muted-foreground">, until {when(grant.expires_at)}</span>
              )}
            </span>
            {grant?.status === 'requested' && !grant.revoked_at ? (
              <>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => setOpen('approve')} {...USER_ONLY}>
                  Review…
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void act(() => api.declineFlowTriggerGrant(trigger.id))}
                  {...USER_ONLY}
                >
                  Decline
                </Button>
              </>
            ) : live ? (
              <Confirm
                trigger={
                  <Button size="sm" variant="ghost" disabled={busy} {...USER_ONLY}>
                    Revoke
                  </Button>
                }
                open={open === 'revoke'}
                onOpenChange={confirm('revoke')}
                title="Revoke its grant?"
                action="Revoke"
                busy={busy}
                error={error}
                onAction={() => void act(() => api.revokeFlowTriggerGrant(trigger.id))}
              >
                <p>Its runs, running and to come, ask you before every outward call.</p>
              </Confirm>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setOpen('attach')} {...USER_ONLY}>
                Attach a grant…
              </Button>
            )}
            {!grant?.in_force && (
              <span className="text-muted-foreground">Without one, its runs’ outward calls wait for you.</span>
            )}
          </div>
        )}
        {error && open === null && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <Dialog open={open === 'attach' || open === 'approve'} onOpenChange={(next) => !next && !busy && setOpen(null)}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{open === 'attach' ? 'Attach a standing grant' : 'Review the standing grant'}</DialogTitle>
              <DialogDescription>
                What each run of “{triggerText(trigger, names)}” may do without asking you, spent across all its runs. At most 30
                days.
              </DialogDescription>
            </DialogHeader>
            <GrantEditor
              standing
              initial={open === 'approve' ? grant?.spec : undefined}
              submitLabel={open === 'attach' ? 'Attach' : 'Approve'}
              busy={busy}
              onSubmit={(spec: FlowGrantSpec) =>
                void act(() =>
                  open === 'attach'
                    ? api.attachFlowTriggerGrant(trigger.id, spec, trigger.seen)
                    : api.approveFlowTriggerGrant(trigger.id, trigger.seen, spec),
                )
              }
              onCancel={() => !busy && setOpen(null)}
            />
            {error && (
              <p role="alert" className="text-[13px] text-destructive">
                {error}
              </p>
            )}
          </DialogContent>
        </Dialog>
      </Card>
    </li>
  )
}

/** The flow page's section: a version's triggers, and a new one pinned to it. `?on=<event kind>`
 * opens the new one on that event (`newTriggerPath`, the event library's link), or says why it
 * does not. */
export function FlowTriggers({
  name,
  definitionId,
  schema,
  disabled,
}: {
  name: string
  definitionId: string
  schema: Record<string, unknown> | null
  disabled: boolean
}) {
  const triggers = useAsync(() => api.listFlowTriggers(name), [name])
  const [params, setParams] = useSearchParams()
  // An empty `?on=` names no event: it is as no link.
  const asked = params.get('on') || null
  const on = entryOf(asked ?? '')?.kind
  const [pressed, setPressed] = useState(false)
  // The link's trigger stays open until `close` takes `?on=` away, and opens when the flow is unarchived on the page.
  const creating = pressed || (on !== undefined && !disabled)
  function close() {
    setPressed(false)
    if (params.has('on')) {
      setParams(
        (now) => {
          now.delete('on')
          return now
        },
        { replace: true },
      )
    }
  }
  return (
    <section aria-label="Triggers">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-[13px] font-medium">Triggers</h2>
        {!disabled && (
          <Button variant="outline" size="sm" className="ml-auto" onClick={() => setPressed(true)} {...USER_ONLY}>
            New trigger…
          </Button>
        )}
      </div>
      {asked !== null && (disabled || on === undefined) && (
        <p role="status" className="mb-2 text-[12.5px] text-muted-foreground">
          {disabled
            ? 'An archived or deleted flow takes no new trigger.'
            : `No flow can start on "${asked}".`}
        </p>
      )}
      {triggers.error ? (
        <p role="alert" className="text-[12.5px] text-destructive">
          {triggers.error.message}
        </p>
      ) : !triggers.data ? (
        <Skeleton role="status" aria-label="Loading the triggers" className="h-16 w-full rounded-xl" />
      ) : (
        <TriggerList triggers={triggers.data} onChanged={() => triggers.refresh()} />
      )}
      {creating && (
        <NewTrigger
          definitionId={definitionId}
          fields={inputFields(schema)}
          on={on}
          onClose={close}
          onCreated={() => {
            close()
            triggers.refresh()
          }}
        />
      )}
    </section>
  )
}

function NewTrigger({
  definitionId,
  fields,
  on,
  onClose,
  onCreated,
}: {
  definitionId: string
  fields: InputField[]
  /** The event kind it opens on; without one it opens on a schedule. */
  on?: string
  onClose: () => void
  onCreated: () => void
}) {
  const formId = useId()
  const id = (name: string) => `${formId}-${name}`
  const { parse, rendered } = useInputs(fields)
  const [kind, setKind] = useState<'schedule' | 'event'>(on ? 'event' : 'schedule')
  const [repeat, setRepeat] = useState<'interval' | 'cron'>('interval')
  const [minutes, setMinutes] = useState('60')
  const [cron, setCron] = useState('0 9 * * *')
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [event, setEvent] = useState(on ?? 'render.finished')
  // The id a subject is narrowed to (a model's slug, an order's or item's id, a spool's or place's id).
  const [slug, setSlug] = useState('')
  // A spool's or place's code, as the entity picker took it; its row's id goes in `slug` once read.
  const [code, setCode] = useState('')
  // The entity picker holds typed text it has not looked up yet, or text it refused.
  const [scanPending, setScanPending] = useState(false)
  const [scanRefused, setScanRefused] = useState(false)
  const entry = entryOf(event)
  // The subject kind last chosen; a kind with no such subject narrows by its first.
  const [subjectPref, setSubjectPref] = useState('')
  const subjectOf = (kindEntry: EventKindEntry | undefined, pref: string) =>
    kindEntry?.subjects.includes(pref) ? pref : (kindEntry?.subjects[0] ?? '')
  const subjectKind = subjectOf(entry, subjectPref)
  const [match, setMatch] = useState<Record<string, string[]>>({})
  const [printer, setPrinter] = useState(ANY_PRINTER)
  const printers = useAsync(async () => (subjectKind === 'printer' ? await api.listPrinters() : []), [subjectKind])
  const [spoolType, setSpoolType] = useState(ANY_SPOOL_TYPE)
  const spoolTypes = useAsync(
    async () =>
      subjectKind === 'spool_type' ? [...(await listTypes())].sort((a, b) => a.code.localeCompare(b.code)) : [],
    [subjectKind],
  )
  const [skip, setSkip] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  function eventTiming(): EventTiming {
    const id =
      subjectKind === 'printer'
        ? printer === ANY_PRINTER ? '' : printer
        : subjectKind === 'spool_type'
          ? spoolType === ANY_SPOOL_TYPE ? '' : spoolType
          : slug.trim()
    const facts = Object.entries(match).filter(([, values]) => values.length > 0)
    return {
      kind: event,
      ...(id && subjectKind ? { subject: { kind: subjectKind, id } } : {}),
      ...(facts.length ? { match: Object.fromEntries(facts) } : {}),
    }
  }

  function forgetSubject() {
    setSlug('')
    setCode('')
    setScanPending(false)
    setScanRefused(false)
  }

  function chooseEvent(next: string) {
    // A subject typed for one kind of thing (a model, an order, an item) is not another's.
    if (subjectOf(entryOf(next), subjectPref) !== subjectKind) forgetSubject()
    setEvent(next)
    setMatch({})
  }

  function chooseSubject(next: string) {
    if (next !== subjectKind) forgetSubject()
    setSubjectPref(next)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const inputs = fields.length > 0 ? parse() : undefined
    if (inputs === null) return
    if (kind === 'event') {
      const missing = (entry?.requires_match ?? []).filter((fact) => !match[fact]?.length)
      if (missing.length > 0) {
        setError(`Choose at least one value for ${missing.map(statusText).join(', ')}.`)
        return
      }
      if (PICKED.includes(subjectKind)) {
        // An empty answer with text still in the field would save a trigger for every spool or place.
        const thing = subjectKind === 'spool' ? 'spool' : 'place'
        if (scanRefused) {
          setError(`The ${thing} code was not taken; the reason is under the field. Fix it, or clear it.`)
          return
        }
        if (scanPending || (code && !slug)) {
          setError(`The ${thing} code is still being looked up. Wait for it, then create the trigger.`)
          return
        }
      }
    }
    // A Schedule's catch-up window: the backend's default, five minutes.
    const timing = { time_zone: zone, offset_s: 0, catchup_window_s: 300 }
    const body: FlowTriggerCreate = {
      definition_id: definitionId,
      overlap: skip ? 'skip' : 'allow_all',
      ...(inputs ? { inputs } : {}),
      ...(kind === 'schedule'
        ? {
            schedule:
              repeat === 'interval'
                ? { interval_s: Math.round(Number(minutes) * 60), ...timing }
                : { cron: [cron.trim()], ...timing },
          }
        : { event: eventTiming() }),
    }
    setBusy(true)
    setError(undefined)
    try {
      await api.createFlowTrigger(body)
      onCreated()
    } catch (caught) {
      setError(errorText(caught))
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New trigger</DialogTitle>
          <DialogDescription>
            Starts runs of this version, as you, on a schedule or when something happens. Its runs ask you before
            outward calls until you attach a grant.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <RadioGroup
            aria-label="Kind"
            value={kind}
            onValueChange={(next) => setKind(next as 'schedule' | 'event')}
            className="flex flex-wrap gap-4"
          >
            <div className="flex items-center gap-2">
              <RadioGroupItem id={id('schedule')} value="schedule" />
              <Label htmlFor={id('schedule')}>On a schedule</Label>
            </div>
            <div className="flex items-center gap-2">
              <RadioGroupItem id={id('event')} value="event" />
              <Label htmlFor={id('event')}>On an event</Label>
            </div>
          </RadioGroup>
          {kind === 'schedule' ? (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={id('repeat')}>Repeat</Label>
                <Select value={repeat} onValueChange={(next) => setRepeat(next as 'interval' | 'cron')}>
                  <SelectTrigger id={id('repeat')} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="interval">Every so many minutes</SelectItem>
                    <SelectItem value="cron">Cron expression</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {repeat === 'interval' ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('minutes')}>Minutes</Label>
                  <Input
                    id={id('minutes')}
                    type="number"
                    min={1}
                    step={1}
                    value={minutes}
                    onChange={(e) => setMinutes(e.target.value)}
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('cron')}>Cron</Label>
                  <Input id={id('cron')} className="font-mono" value={cron} onChange={(e) => setCron(e.target.value)} />
                </div>
              )}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={id('zone')}>Time zone</Label>
                <Input id={id('zone')} value={zone} onChange={(e) => setZone(e.target.value)} />
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={id('event-kind')}>Event</Label>
                <Select value={event} onValueChange={chooseEvent}>
                  <SelectTrigger id={id('event-kind')} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {EVENT_KINDS.map((e) => (
                      <SelectItem key={e.kind} value={e.kind}>
                        {choiceText(e.label)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {(entry?.subjects.length ?? 0) > 1 && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('subject-kind')}>Narrow by</Label>
                  <Select value={subjectKind} onValueChange={chooseSubject}>
                    <SelectTrigger id={id('subject-kind')} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {entry?.subjects.map((one) => (
                        <SelectItem key={one} value={one}>
                          {SUBJECT_CHOICE[one] ?? statusText(one)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {subjectKind === 'printer' ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('printer')}>Printer</Label>
                  <Select value={printer} onValueChange={setPrinter}>
                    <SelectTrigger id={id('printer')} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY_PRINTER}>Any printer</SelectItem>
                      {(printers.data ?? []).map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {printers.error && (
                    <p role="alert" className="text-[12.5px] text-destructive">
                      The printers could not be read: {printers.error.message}
                    </p>
                  )}
                </div>
              ) : subjectKind === 'spool_type' ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('spool-type')}>Spool type</Label>
                  <Select value={spoolType} onValueChange={setSpoolType}>
                    <SelectTrigger id={id('spool-type')} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY_SPOOL_TYPE}>Any spool type</SelectItem>
                      {(spoolTypes.data ?? []).map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {spoolTypeLabel(t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {spoolTypes.error && (
                    <p role="alert" className="text-[12.5px] text-destructive">
                      The spool types could not be read: {spoolTypes.error.message}
                    </p>
                  )}
                </div>
              ) : PICKED.includes(subjectKind) ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('slug')}>{`Only for ${subjectKind === 'spool' ? 'spool' : 'place'} (optional)`}</Label>
                  <ScanField
                    key={subjectKind}
                    id={id('slug')}
                    expects={{ kinds: [subjectKind as 'spool' | 'location'] }}
                    value={code}
                    onChange={setCode}
                    onId={(rowId) => setSlug(rowId ?? '')}
                    onPending={setScanPending}
                    onRefused={setScanRefused}
                  />
                </div>
              ) : subjectKind ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={id('slug')}>
                    {subjectKind === 'template'
                      ? 'Only for model (optional)'
                      : `Only for ${statusText(subjectKind).replace('order item', 'item')} id (optional)`}
                  </Label>
                  <Input id={id('slug')} value={slug} onChange={(e) => setSlug(e.target.value)} />
                </div>
              ) : null}
              {Object.entries(entry?.matchable ?? {}).map(([fact, values]) => {
                const required = entry?.requires_match.includes(fact) ?? false
                return (
                  <fieldset key={fact} className="flex flex-col gap-1.5">
                    <legend className="mb-1.5 text-[13px] font-medium">
                      {factLegend(fact)} ({required ? 'required' : 'optional'})
                    </legend>
                    <div className="flex flex-wrap gap-x-4 gap-y-2">
                      {ranked(fact, event, values).map((value) => (
                        <div key={value} className="flex items-center gap-2">
                          <Checkbox
                            id={id(`${fact}-${value}`)}
                            checked={match[fact]?.includes(value) ?? false}
                            onCheckedChange={(next) =>
                              setMatch((now) => ({
                                ...now,
                                [fact]: next === true ? [...(now[fact] ?? []), value] : (now[fact] ?? []).filter((v) => v !== value),
                              }))
                            }
                          />
                          <Label htmlFor={id(`${fact}-${value}`)}>{valueChoice(fact, value)}</Label>
                        </div>
                      ))}
                    </div>
                  </fieldset>
                )
              })}
            </>
          )}
          <div className="flex items-center gap-2">
            <Checkbox id={id('skip')} checked={skip} onCheckedChange={(next) => setSkip(next === true)} />
            <Label htmlFor={id('skip')}>Skip a fire while its last run is still going</Label>
          </div>
          {fields.length > 0 && (
            <section aria-label="Inputs" className="flex flex-col gap-3">
              <h3 className="text-[13px] font-medium">Inputs</h3>
              {rendered}
            </section>
          )}
          {error && (
            <p role="alert" className="text-[13px] whitespace-pre-wrap text-destructive">
              {error}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={busy} aria-busy={busy} {...USER_ONLY}>
            {busy && <Spinner />}
            Create
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
