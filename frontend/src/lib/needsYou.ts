import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { FlowGrantRequests, FlowRunGrantRequest, FlowTrigger, RenderCheck, TaskQuestion } from '../api/types'
import { type AttentionNotice, type WaitingEntry } from '../agent/attention'
import type { PairingEntry } from '../agent/linkProtocol'
import type { AwaitedTray, Spool } from '../api/filament'
import type { UnknownSpoolTray } from '../api/unknownTrays'
import { flowNoticeTitle, noticeTitle } from '../agent/attentionNotifications'
import { flowRunPath } from './flows'
import { awaitedSpoolTitle, awaitedTrayTitle } from './awaitedSpools'
import { homeReturnTitle } from './homeReturns'
import { meshCheckTitle } from './meshChecks'
import { needsYouTopic, useFollowedRead } from './followedRead'
import { dismissToast, toast } from './toast'
import { unknownSpoolTitle } from './unknownSpools'

/**
 * #6399 — every request that waits on the person, of every kind, in one list: what the bell's
 * "Needs you" and the Activity page's section show, and what the bell counts.
 *
 * - the agent's pending input (`attention.ts` `WaitingEntry`): approvals in a session, outward
 *   actions an MCP client prepared (`confirm_action`), questions, attention requests, and a flow
 *   run's calls at hop `person`;
 * - the flow grants a person has to decide (`GET /api/v1/flow-grant-requests`): a run's
 *   requested grant, and a trigger's requested standing grant;
 * - the browser pairing requests this tab's link heard (an MCP client asks to drive a tab);
 * - the loaded trays no spool is linked to (#7143, `GET /api/v1/filament/unknown-trays`);
 * - the spools that came out of a tray and whose home dry box waits for the person to say which
 *   spool goes in (#7167, `GET /api/v1/filament/spools?awaiting_home=true`);
 * - the spools a native print run waits for, to be loaded into its printer (#8683,
 *   `GET /api/v1/filament/spools?awaited=true`), and the tray colours one waits for, where the
 *   tray it chose lost its planned material and colour (#8841, `GET /api/v1/filament/awaited-trays`);
 * - the open tasks a flow opened with `notify` (#9889, `GET /api/v1/tasks?notify=true&state=open`),
 *   read again on each `tasks` signal: a task that is answered, cancelled or ended leaves the list;
 * - the saved outputs whose background mesh check found something (#10216,
 *   `GET /api/v1/render-checks`), until the notice is dismissed.
 *
 * Who sees what is the routes' own rule: the agent lists to the browser user what it lists, and
 * the grant requests are read as any flow read is. Only a person decides each one.
 */
export type NeedsYouItem =
  | { kind: 'agent'; key: string; since?: string; entry: WaitingEntry }
  | { kind: 'run-grant'; key: string; since?: string; request: FlowRunGrantRequest }
  | { kind: 'trigger-grant'; key: string; since?: string; trigger: FlowTrigger }
  | { kind: 'pairing'; key: string; since?: string; pairing: PairingEntry }
  | { kind: 'unknown_spool'; key: string; since: string; tray: UnknownSpoolTray }
  | { kind: 'home-return'; key: string; since?: string; spool: Spool }
  | { kind: 'spool-wait'; key: string; since?: string; spool: Spool; tray?: undefined }
  | { kind: 'spool-wait'; key: string; since?: string; tray: AwaitedTray; spool?: undefined }
  | { kind: 'task'; key: string; since: string; task: TaskQuestion }
  | { kind: 'mesh-check'; key: string; since: string; check: RenderCheck }

/** The Activity page's section, which the bell's "See all" and a notification open. */
export const NEEDS_YOU_ID = 'needs-you'
export const NEEDS_YOU_PATH = `/activity#${NEEDS_YOU_ID}`

/** The query parameter that opens one item's review on Activity (the bell's trigger "Review"). */
export const REVIEW_PARAM = 'review'

/** Activity's "Needs you" with `key`'s review open. */
export const reviewPath = (key: string) => `/activity?${REVIEW_PARAM}=${encodeURIComponent(key)}#${NEEDS_YOU_ID}`

/** Every item, the oldest first; an item with no time of its own (a pairing) last. */
export function needsYouItems(
  waiting: readonly WaitingEntry[],
  grants: FlowGrantRequests | null,
  pairings: readonly PairingEntry[],
  unknown: readonly UnknownSpoolTray[] = [],
  homes: readonly Spool[] = [],
  awaited: readonly Spool[] = [],
  trays: readonly AwaitedTray[] = [],
  tasks: readonly TaskQuestion[] = [],
  meshChecks: readonly RenderCheck[] = [],
): NeedsYouItem[] {
  const items: NeedsYouItem[] = [
    ...waiting.map((entry, i): NeedsYouItem => ({
      kind: 'agent',
      key: `agent:${entry.id || i}`,
      ...(entry.since ? { since: entry.since } : {}),
      entry,
    })),
    ...(grants?.runs ?? []).map(
      (request): NeedsYouItem => ({ kind: 'run-grant', key: `run-grant:${request.grant.id}`, since: request.grant.created_at, request }),
    ),
    ...(grants?.triggers ?? []).map(
      (trigger): NeedsYouItem => ({
        kind: 'trigger-grant',
        // An edit returns an approved grant to requested in place: its `requested_at` makes it
        // a new request, with the id the agent's push names it by (`crud_agent_notify.py`).
        key: trigger.grant ? `trigger-grant:${trigger.grant.id}:${Math.floor(Date.parse(trigger.grant.requested_at) / 1000)}` : `trigger-grant:${trigger.id}`,
        ...(trigger.grant ? { since: trigger.grant.requested_at } : {}),
        trigger,
      }),
    ),
    ...pairings.map((pairing): NeedsYouItem => ({ kind: 'pairing', key: `pairing:${pairing.id}`, pairing })),
    ...unknown.map((tray): NeedsYouItem => ({ kind: 'unknown_spool', key: `unknown_spool:${tray.id}`, since: tray.first_seen_at, tray })),
    ...homes.map(
      (spool): NeedsYouItem => ({ kind: 'home-return', key: `home-return:${spool.id}`, ...(spool.home_asked_at ? { since: spool.home_asked_at } : {}), spool }),
    ),
    ...awaited.map(
      (spool): NeedsYouItem => ({ kind: 'spool-wait', key: `spool-wait:${spool.id}`, ...(spool.awaited_since ? { since: spool.awaited_since } : {}), spool }),
    ),
    ...trays.map(
      (tray): NeedsYouItem => ({
        kind: 'spool-wait',
        key: `spool-wait:${tray.run_id}:${tray.slot_id}`,
        ...(tray.since ? { since: tray.since } : {}),
        tray,
      }),
    ),
    ...tasks
      .filter((task) => task.notify && task.state === 'open')
      .map((task): NeedsYouItem => ({ kind: 'task', key: `task:${task.id}`, since: task.created_at, task })),
    ...meshChecks.map(
      (check): NeedsYouItem => ({ kind: 'mesh-check', key: `mesh-check:${check.sha256}`, since: check.checked_at ?? check.created_at, check }),
    ),
  ]
  const at = (item: NeedsYouItem) => (item.since ? Date.parse(item.since) : Number.POSITIVE_INFINITY)
  return items.sort((a, b) => at(a) - at(b))
}

/** What the bell's and the tab title's count say: "2 need you"; empty for none. */
export function needsYouLabel(n: number): string {
  return n > 0 ? `${n} ${n === 1 ? 'needs' : 'need'} you` : ''
}

/** The OS notification each item that is not the agent's raises (`attentionNotifications.ts`); the agent's are its own read's `notices`. */
export function needsYouNotices(items: readonly NeedsYouItem[]): AttentionNotice[] {
  const out: AttentionNotice[] = []
  for (const item of items) {
    if (item.kind === 'run-grant') {
      out.push({ id: item.key, sessionId: null, reason: 'grant', message: `${runName(item.request)} asks for a grant`, href: NEEDS_YOU_PATH })
    } else if (item.kind === 'trigger-grant') {
      out.push({ id: item.key, sessionId: null, reason: 'grant', message: `Trigger of ${item.trigger.name} asks for a standing grant`, href: NEEDS_YOU_PATH })
    } else if (item.kind === 'pairing') {
      out.push({ id: item.key, sessionId: null, reason: 'pairing', message: `${item.pairing.label} asks to use a ScadBuddy tab`, href: NEEDS_YOU_PATH })
    } else if (item.kind === 'unknown_spool') {
      out.push({ id: item.key, sessionId: null, reason: 'unknown_spool', message: unknownSpoolTitle(item.tray), href: NEEDS_YOU_PATH })
    } else if (item.kind === 'home-return') {
      out.push({ id: item.key, sessionId: null, reason: 'home_return', message: homeReturnTitle(item.spool), href: NEEDS_YOU_PATH })
    } else if (item.kind === 'spool-wait') {
      out.push({ id: item.key, sessionId: null, reason: 'spool_wait', message: spoolWaitTitle(item), href: NEEDS_YOU_PATH })
    } else if (item.kind === 'task') {
      out.push({ id: item.key, sessionId: null, reason: 'task', message: item.task.title, href: taskPath(item.task) })
    } else if (item.kind === 'mesh-check') {
      out.push({ id: item.key, sessionId: null, reason: 'mesh_check', message: meshCheckTitle(item.check), href: NEEDS_YOU_PATH })
    }
  }
  return out
}

/** What a `spool-wait` item is called: the SB spool to load, or the tray colour (#8841). */
export const spoolWaitTitle = (item: Extract<NeedsYouItem, { kind: 'spool-wait' }>): string =>
  item.tray ? awaitedTrayTitle(item.tray) : awaitedSpoolTitle(item.spool)

/** Where a task is answered: its run's page, else Needs you. */
export const taskPath = (task: Pick<TaskQuestion, 'run_id'>): string => (task.run_id ? flowRunPath(task.run_id) : NEEDS_YOU_PATH)

export const runName = (request: FlowRunGrantRequest): string => request.display_name || request.name

/** How many grant requests wait past the newest the API lists of each kind (`GRANT_REQUESTS_MAX`). */
export const notListed = (grants: FlowGrantRequests | null): number =>
  grants ? Math.max(0, grants.runs_total - grants.runs.length) + Math.max(0, grants.triggers_total - grants.triggers.length) : 0

/** The shell's list, and a way to read it again once one is answered; null outside the shell. */
export interface NeedsYou {
  /** Null until the first read answered (unknown is not "nothing waits"). */
  items: readonly NeedsYouItem[] | null
  /** How many more grant requests wait than `items` lists (`notListed`). */
  more: number
  refresh: () => void
  /** Opens the assistant panel, on the session when one is named; null while the assistant is not there. */
  openSession: ((sessionId: string | null) => void) | null
  /** Opens the dialog that asks which spool is in an unknown tray (`useUnknownSpoolDialog`); absent where there is none. */
  answerSpool?: (tray: UnknownSpoolTray, onResolved?: () => void) => void
  /** Opens the dialog that asks which spool goes into a spool's home dry box (`useHomeReturnDialog`, #7167); absent where there is none. */
  answerHome?: (spool: Spool, onDone?: () => void) => void
  /** Opens the dialog of an output's mesh check findings (`useMeshCheckDialog`, #10216); absent where there is none. */
  showMeshCheck?: (check: RenderCheck) => void
}

export const NeedsYouContext = createContext<NeedsYou | null>(null)

/** The title of an item's toast, as its OS notification's (`attentionNotifications.ts` `noticeTitle`). */
function toastTitle(item: NeedsYouItem): string {
  if (item.kind === 'run-grant' || item.kind === 'trigger-grant') return noticeTitle('grant')
  if (item.kind === 'pairing') return noticeTitle('pairing')
  if (item.kind === 'unknown_spool') return noticeTitle('unknown_spool')
  if (item.kind === 'home-return') return noticeTitle('home_return')
  if (item.kind === 'spool-wait') return noticeTitle('spool_wait')
  if (item.kind === 'task') return noticeTitle('task')
  if (item.kind === 'mesh-check') return noticeTitle('mesh_check')
  const { entry } = item
  const reason = entry.kind === 'approval' ? 'approval' : (entry.reason ?? 'question')
  return entry.run ? flowNoticeTitle(entry.run.name, reason) : noticeTitle(reason)
}

function toastDetail(item: NeedsYouItem): string {
  switch (item.kind) {
    case 'run-grant':
      return `Flow run ${runName(item.request)}`
    case 'trigger-grant':
      return `A trigger of ${item.trigger.name}`
    case 'pairing':
      return item.pairing.label
    case 'unknown_spool':
      return `${item.tray.printer_name} ${item.tray.slot}`
    case 'home-return':
      return homeReturnTitle(item.spool)
    case 'spool-wait':
      return spoolWaitTitle(item)
    case 'task':
      return item.task.title
    case 'mesh-check':
      return meshCheckTitle(item.check)
    case 'agent':
      return item.entry.run ? `Flow run ${item.entry.run.name}` : item.entry.tool
  }
}

/** How long a "Needs you" toast stays; the bell keeps the request after it goes. */
export const NEEDS_YOU_TOAST_MS = 30_000

/** Where an item is read from; each answers on its own, so the list is built from those that have. */
export type NeedsYouSource = 'agent' | 'grants' | 'pairings' | 'filament' | 'homes' | 'awaited' | 'awaited-trays' | 'tasks' | 'mesh-checks'

export const sourceOf = (item: NeedsYouItem): NeedsYouSource =>
  item.kind === 'agent'
    ? 'agent'
    : item.kind === 'task'
      ? 'tasks'
      : item.kind === 'mesh-check'
        ? 'mesh-checks'
      : item.kind === 'pairing'
        ? 'pairings'
        : item.kind === 'unknown_spool'
          ? 'filament'
          : item.kind === 'home-return'
            ? 'homes'
            : item.kind === 'spool-wait'
              ? item.tray
                ? 'awaited-trays'
                : 'awaited'
              : 'grants'

/**
 * #6399 — a toast for each request that starts to wait while this page is open, of every kind
 * but an MCP client's prepared action (`pendingApprovals.ts` `useApprovalToasts` toasts those, with
 * Deny): what was waiting at a source's first answer is the bell's to show, not announced again,
 * so an item is toasted only when its source (`known`) had answered before. "Review" opens
 * Activity's "Needs you"; the toast goes once its request no longer waits.
 */
export function useNeedsYouToasts(items: readonly NeedsYouItem[] | null, known: ReadonlySet<NeedsYouSource>): void {
  const seen = useRef(new Set<string>())
  const knew = useRef<ReadonlySet<NeedsYouSource>>(new Set())
  const shown = useRef(new Map<string, number>())
  useEffect(() => {
    if (items === null) return
    const keys = new Set(items.map((item) => item.key))
    for (const [key, id] of shown.current) {
      if (keys.has(key)) continue
      dismissToast(id)
      shown.current.delete(key)
    }
    const before = seen.current
    const answered = knew.current
    seen.current = keys
    knew.current = known
    for (const item of items) {
      if (before.has(item.key) || !answered.has(sourceOf(item))) continue
      if (item.kind === 'agent' && item.entry.kind === 'approval' && !item.entry.sessionId && !item.entry.run) continue
      const detail = toastDetail(item)
      shown.current.set(
        item.key,
        toast({
          title: toastTitle(item),
          ...(detail ? { detail } : {}),
          actions: [{ label: 'Review', href: NEEDS_YOU_PATH }],
          ms: NEEDS_YOU_TOAST_MS,
        }),
      )
    }
  }, [items, known])
  useEffect(() => {
    const live = shown.current
    return () => {
      for (const id of live.values()) dismissToast(id)
      live.clear()
    }
  }, [])
}

/** The list's own `needs_you.changed`, and a flow's change (its name shows on each request). */
const GRANT_TOPICS = [needsYouTopic('flow_grants'), 'flows']

/**
 * The flow grants waiting for a decision: read at once and on each `needs_you.changed` of the
 * list, which database triggers publish for the writes that change it: a run's or a
 * trigger's grant, a run's status, a trigger's edit (`useFollowedRead`, #9258). A failed read
 * keeps the last answer.
 */
export function useGrantRequests(): { grants: FlowGrantRequests | null; refresh: () => void } {
  const [grants, setGrants] = useState<FlowGrantRequests | null>(null)
  const inflight = useRef(false)
  const again = useRef(false)
  const live = useRef(true)

  const refresh = useCallback(function read() {
    if (inflight.current) {
      again.current = true
      return
    }
    inflight.current = true
    again.current = false
    api.flowGrantRequests().then(
      (next) => {
        if (live.current) setGrants(next)
      },
      () => {},
    ).finally(() => {
      inflight.current = false
      if (again.current && live.current) read()
    })
  }, [])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useFollowedRead(refresh, GRANT_TOPICS)

  return { grants, refresh }
}

/** Every task's change is published on this topic (backend `core/events.py` `TaskChanged`). */
const TASK_TOPICS = ['tasks']

/**
 * The open tasks a flow opened with `notify` (#9889): read at once and on each `tasks` signal
 * (`useFollowedRead`). A failed read keeps the last answer; null until one answered.
 */
export function useNotifyTasks(): { tasks: TaskQuestion[] | null; refresh: () => void } {
  const [tasks, setTasks] = useState<TaskQuestion[] | null>(null)
  const inflight = useRef(false)
  const again = useRef(false)
  const live = useRef(true)

  const refresh = useCallback(function read() {
    if (inflight.current) {
      again.current = true
      return
    }
    inflight.current = true
    again.current = false
    api.listTasks({ notify: true, state: 'open' }).then(
      (next) => {
        if (live.current) setTasks(next)
      },
      () => {},
    ).finally(() => {
      inflight.current = false
      if (again.current && live.current) read()
    })
  }, [])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useFollowedRead(refresh, TASK_TOPICS)

  return { tasks, refresh }
}
