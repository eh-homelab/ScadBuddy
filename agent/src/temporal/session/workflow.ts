import {
  ActivityCancellationType,
  ActivityFailure,
  allHandlersFinished,
  ApplicationFailure,
  CancellationScope,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  defineUpdate,
  isCancellation,
  patched,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  sleep,
  TimeoutFailure,
  workflowInfo,
} from '@temporalio/workflow'
import { ASK_USER, WAIT_FOR_USER } from '../../gate/entry.js'
import { END_SIGNAL, INTERRUPT_SIGNAL } from '../../gate/names.js'
import type { Owner, ServerEvent } from '../../sessions/protocol.js'
import type { RuntimeSettings } from '../../sessions/runtimeSettings.js'
import { TASK_QUEUE } from '../names.js'
import { type GateHost, type GateTurn, type Resolution, SessionGate } from './gate.js'
import {
  type AcquireInput,
  type BeginOutcome,
  type BeginTurnInput,
  BUDGET_EXHAUSTED,
  type Continuation,
  type EditQueuedArgs,
  type FinishTurnInput,
  type FinishTurnResult,
  INTERRUPTED,
  MESSAGE_MAX,
  type Message,
  NOT_QUEUED,
  QUEUE_BYTES_MAX,
  QUEUE_FULL,
  QUEUE_MAX,
  type QueueAnswer,
  type MadeBlobs,
  type QueueChangedInput,
  type QueuedMessage,
  type QueuedView,
  type QueueState,
  type OpenInputAnswer,
  type OpenInputArgs,
  type SendAnswer,
  type TabReconnectedArgs,
  type WithdrawInputArgs,
  type SessionStart,
  type SessionTurnInput,
  type SessionTurnResult,
  type TurnOutcome,
  TURN_MAX_SECONDS,
  type TurnStart,
} from './models.js'
import {
  ACQUIRE_WORKER_ACTIVITY,
  EDIT_QUEUED_UPDATE,
  BACKEND_UNREACHABLE,
  NO_CAPACITY,
  OPEN_INPUT_UPDATE,
  OWNER_CHANGED_SIGNAL,
  PLACEMENT_MOVED,
  QUEUE_MESSAGE_UPDATE,
  QUEUE_QUERY,
  RELEASE_WORKER_ACTIVITY,
  REMOVE_QUEUED_UPDATE,
  SEND_MESSAGE_UPDATE,
  SESSION_BEGIN_TURN_ACTIVITY,
  SESSION_FINISH_ACTIVITY,
  SESSION_QUEUE_CHANGED_ACTIVITY,
  SESSION_SETTINGS_ACTIVITY,
  SESSION_TURN_ACTIVITY,
  SHUTTING_DOWN_FAILURE,
  TAB_RECONNECTED_UPDATE,
  TURN_QUERY,
  WITHDRAW_INPUT_UPDATE,
} from './names.js'

// AgentSession (spec 2026-10-13 §5.1): the workflow that runs a session's turns as the
// `session_turn` activity, the unified runtime's counterpart of agent-durable's
// DurableSession (session/workflow.py), whose handlers it keeps by name and shape, so
// DurableTurns and DurableGate drive either:
//
//   send_message (Update, `busy` / `ended` refused)  <- _validate_send, send_message
//   respond, cancel_input (Updates), pending_input   <- SessionGate.install
//   interrupt, end (Signals)                         <- interrupt, end
//   turn (Query)                                     <- turn
//
//   open_input (Update, a call of the running turn)  <- new (§5.4): SessionGate.open
//   withdraw_input (Update, a call it gave up on)    <- new: SessionGate.cancelCall
//   owner_changed (Signal, a handoff)                <- new (§5.6): SessionGate.setOwner
//   tab_reconnected (Update, the session's tab is back) <- new (#5003): SessionGate.reconnected
//
// Not here: `fork_point` (forking an AgentSession session is refused until phase 6) and
// `segment_context` (no segment runner).
//
// The loop: wait for a message or `end`; read the runtime settings and the gate's
// (`gate.settings`, so a Settings change reaches the next turn); run `session_turn`;
// write the turn's end (`session.finish_turn`); continue as new, so every turn runs the
// build current then (D4: the workflow is AUTO_UPGRADE, and a change to this function
// goes behind `patched()` with test/fixtures/agent_session_histories/ replaying).
//
// A message sent once the turn's end is written (the row is idle, so DurableTurns could
// claim it) is taken while the workflow is still closing the turn, and runs as the next
// turn in this run; an `end` that lands while the last handlers finish ends the session
// there, after any message taken before it.
//
// Affinity (§5.2), Go's Worker Sessions on worker-specific queues: `home` is the session host
// queue (`agent-sessions.<identity>`) of the replica `acquire_worker` reserved a place on; each
// turn runs there, and a turn whose home has gone (a timeout, ShuttingDown, NoCapacity), or whose
// placement another placement took the row from (PlacementMoved, PLACEMENT_MOVED_PATCH), is placed
// again: acquire on the shared `agent-tools` (not one of the homes it was lost on while another
// replica can take it, and the last placement unrestricted; a PlacementMoved or BackendUnreachable
// home answered and is alive, so it is never one of them), then the turn on the new home,
// resumed from its transcript (`restarted`), at most PLACEMENTS times, waiting PLACEMENT_BACKOFF
// after each one that timed out (#6353) or lost the API (BackendUnreachable, #6994). A home kept from an
// earlier turn re-reserves as the turn arrives, and refuses NoCapacity when every slot there
// runs a turn: that move is free, once per turn (FULL_HOME_PATCH). Each placement carries
// its attempt id (run id and cycle), so a cut-off one still running stops. An interrupt never
// moves it. A move first cancels the entries the lost placement opened (MOVE_CANCELS_PATCH), and
// `open_input` names its placement, so one moved off is refused. A call the activity gave up on
// (`withdraw_input`) is kept for the turn (STICKY_WITHDRAW_PATCH), so it never parks, even if it
// is still being described. On `end` the workflow releases its place on `home`.
//
// The queue (#6386): a send while a turn runs is `queue_message`, appended here (FIFO, at most
// QUEUE_MAX entries and QUEUE_BYTES_MAX of JSON as UTF-8) and answered with its place; `remove_queued` and
// `edit_queued` change an entry until it starts, and `queue` reads it. The turn's end starts the
// head in its own transaction (`session.finish_turn`'s `next`), so the row never goes idle for a
// later send to take first, and the run continues as new with that turn's message; a head queued
// while no turn runs is started by `session.begin_turn`. A Stop ends the running turn only: the
// next entry starts after it. Each change is written as a `session.queue` event by
// `session.queue_changed`, one at a time and in order. The queue is carried over a continue-as-new
// and dropped by `end`; a handoff drops the entries the new owner did not send. Every command it
// adds runs only for a non-empty queue, which no earlier history has (QUEUE_PATCH). The images an
// entry's send made go with it when it leaves unrun (removed, dropped by a handoff or `end`, or
// dropped at its claim): the next `session.queue_changed` deletes them (#6413), an input field
// only, so no history replays otherwise.
//
// Parks (§5.4): the turn's activity sends `open_input` for each call it parks, and holds
// while the entry is answered here (`respond`), times out or is cancelled; the answer
// reaches it as the entry's row in ai_input_responses. A hold past `park_hold_seconds` (or
// a shutdown) releases the process: the activity returns `released` with the entries it held,
// nothing runs while they wait here, and once each is decided the turn is placed again with a
// `parked` continuation (each call as `open_input` named it, and how it ended), which runs the
// approved ones once and tells the model how each went. A Stop while they wait ends the turn.

const SHORT = '30s'
/** How many times one turn is placed on a worker (§5.2 "Recovery"). */
const PLACEMENTS = 3

const sendUpdate = defineUpdate<SendAnswer, [Message]>(SEND_MESSAGE_UPDATE)
const queueUpdate = defineUpdate<QueueAnswer, [QueuedMessage]>(QUEUE_MESSAGE_UPDATE)
const removeQueuedUpdate = defineUpdate<QueueState, [{ id: string }]>(REMOVE_QUEUED_UPDATE)
const editQueuedUpdate = defineUpdate<QueueState, [EditQueuedArgs]>(EDIT_QUEUED_UPDATE)
const queueQuery = defineQuery<QueueState>(QUEUE_QUERY)
const interruptSignal = defineSignal<[{ reason?: string }?]>(INTERRUPT_SIGNAL)
const endSignal = defineSignal<[unknown?]>(END_SIGNAL)
const ownerChangedSignal = defineSignal<[{ owner: Owner }]>(OWNER_CHANGED_SIGNAL)
const turnQuery = defineQuery<string | null>(TURN_QUERY)
const openInputUpdate = defineUpdate<OpenInputAnswer, [OpenInputArgs]>(OPEN_INPUT_UPDATE)
const withdrawInputUpdate = defineUpdate<boolean, [WithdrawInputArgs]>(WITHDRAW_INPUT_UPDATE)
const tabReconnectedUpdate = defineUpdate<number, [TabReconnectedArgs?]>(TAB_RECONNECTED_UPDATE)

/** `gate.settings` read as each turn starts (Task 5.3). */
const GATE_SETTINGS_PATCH = 'agent-session-gate-settings'
/** An `end` that lands while the last handlers finish ends the session there (Task 5.3). */
const END_WHILE_FINISHING_PATCH = 'agent-session-end-while-finishing'
/** A kept home that is full when the turn arrives moves the turn at no cost to its placements, once (#3443). */
const FULL_HOME_PATCH = 'agent-session-full-home'
/**
 * A placement that timed out (schedule-to-start, heartbeat) waits before the turn is placed
 * again (#6353): PLACEMENT_BACKOFF[0] after the first such timeout, [1] after the next. On 2026-11-15 a stalled Temporal matching
 * service (task delivery lost, eh-homelab/clusters#3618) spent all three placements in about a
 * minute, on replicas that were alive (03:21:55 to 03:22:59), and the turn failed. A refusal
 * (NoCapacity, ShuttingDown) does not wait: a live replica answered it.
 */
const PLACEMENT_BACKOFF_PATCH = 'agent-session-placement-backoff'
const PLACEMENT_BACKOFF = ['10s', '30s'] as const
/**
 * A placement cut off because another placement took the turn's row (PlacementMoved) is placed
 * again, as a lost worker's is (#6387). On 2026-11-15, in a rollout, such a cut (then SessionGone)
 * failed a turn whose workflow had placed nothing else, and the user read "Activity task failed".
 * Asked only when such a failure arrives, which no older worker sent.
 */
const PLACEMENT_MOVED_PATCH = 'agent-session-placement-moved'
/**
 * A placement that failed because its connection to the API dropped (BackendUnreachable) is placed
 * again after PLACEMENT_BACKOFF's wait, as a timed-out one is, so a rollout of the API can end
 * (#6994). On 2026-11-22, in a rollout, a fork's transcript load failed `UND_ERR_SOCKET` and the
 * person read it. Asked only when such a failure arrives, which no older worker sent.
 */
const BACKEND_UNREACHABLE_PATCH = 'agent-session-backend-unreachable'
/**
 * An attention request may name `on_timeout` `wait` or `stop` (#5003): the turn acts on its
 * timeout, so the entry records what it will do. Asked only of such a request, which no earlier
 * history opened (its turns answered every attention request NO_PARKS).
 */
const ATTENTION_TIMEOUTS_PATCH = 'agent-session-attention-timeouts'
/**
 * An entry's row is the record of its request (R5, plan Step 9.7): the respond route decides it
 * there and wakes the workflow, which reads it (gate.ts). Asked as each entry parks; an entry of
 * an older history is held by the workflow, as it was.
 */
const GATE_RECORD_PATCH = 'gate-record-r5'
/**
 * A wake that joined a read in flight, which read the row before the decision committed, reads
 * it again (#5118). Asked only when that read found nothing: an older history's wake waited for
 * the entry's next recheck there.
 */
const WAKE_REREAD_PATCH = 'gate-record-wake-reread'
/** The queue's commands (#6386): asked only for a non-empty queue, which no earlier history held. */
const QUEUE_PATCH = 'agent-session-queue'
/**
 * A queue change made after the write loop's last check but before it cleared `publishing`
 * (in the same activation) starts a write of its own; without it, that version was never
 * written until the next change (#6386, PR #6411's CI).
 */
const QUEUE_PUBLISH_PATCH = 'agent-session-queue-publish'
/**
 * How long a head the row is not free for waits before `session.begin_turn` is asked again (a lost
 * turn the sweep ends): BEGIN_RETRY_MS, doubling to BEGIN_RETRY_MAX_MS, so a row that stays taken
 * adds a few events an hour to the history, not one every few seconds.
 */
const BEGIN_RETRY_MS = 5_000
const BEGIN_RETRY_MAX_MS = 300_000
/** A withdraw is kept for the turn, so a call withdrawn while it is described never parks. */
const STICKY_WITHDRAW_PATCH = 'agent-session-sticky-withdraw'
/** A placement lost to another worker leaves no entry: its entries are cancelled before the turn is placed again. */
const MOVE_CANCELS_PATCH = 'agent-session-move-cancels'
const THE_TURN_MOVED = 'the turn moved to another worker'
const THE_TURN_ENDED = 'the turn ended'

type Activities = Record<string, (input?: unknown) => Promise<unknown>>

const local = proxyLocalActivities<{ [SESSION_SETTINGS_ACTIVITY]: () => Promise<RuntimeSettings> }>({ startToCloseTimeout: '10s' })
const finish = proxyActivities<Activities>({ taskQueue: TASK_QUEUE, startToCloseTimeout: SHORT, retry: { maximumInterval: '1m' } })

const acquire = proxyActivities<Activities>({
  taskQueue: TASK_QUEUE,
  scheduleToCloseTimeout: '60s',
  retry: { initialInterval: '1s', maximumInterval: '10s', maximumAttempts: 10 },
})

/** Whether the turn ran past `turn_max_seconds` on its home. */
function overTime(err: unknown): boolean {
  const cause = err instanceof ActivityFailure ? err.cause : err
  return cause instanceof TimeoutFailure && cause.timeoutType === 'START_TO_CLOSE'
}

/** The application failure's type behind an activity's failure, if it is one. */
function failureType(err: unknown): string | null | undefined {
  const cause = err instanceof ActivityFailure ? err.cause : err
  return cause instanceof ApplicationFailure ? cause.type : undefined
}

/** A failure that says the turn's worker is gone or cannot take it: place the turn elsewhere (§5.2). */
export function movesWorker(err: unknown): boolean {
  const cause = err instanceof ActivityFailure ? err.cause : err
  // A home that never started the turn, or stopped answering in it. A turn past its
  // `turn_max_seconds` (StartToClose) is over, not lost: placing it again could triple its spend.
  if (cause instanceof TimeoutFailure) return cause.timeoutType === 'SCHEDULE_TO_START' || cause.timeoutType === 'HEARTBEAT'
  const type = failureType(err)
  // Another placement took the turn's row: the workflow, which owns placement, places it again (#6387).
  // The API's connection dropped under the turn: placed again once the API answers (#6994).
  return type === SHUTTING_DOWN_FAILURE || type === NO_CAPACITY || type === PLACEMENT_MOVED || type === BACKEND_UNREACHABLE
}

/** Why a placement was lost, in the user's words: what the turn's failure says once the placements run out. */
function lostWhy(err: unknown): string {
  const cause = err instanceof ActivityFailure ? err.cause : err
  if (cause instanceof TimeoutFailure) return cause.timeoutType === 'SCHEDULE_TO_START' ? 'no worker took the turn up in time' : 'its worker stopped answering'
  const type = failureType(err)
  if (type === PLACEMENT_MOVED) return 'another placement took the turn over'
  if (type === BACKEND_UNREACHABLE) return 'the backend could not be reached'
  if (type === SHUTTING_DOWN_FAILURE) return 'its worker was shutting down'
  if (type === NO_CAPACITY) return 'every worker was busy with other turns'
  return failureText(err)
}

/**
 * The continuation of a turn placed again: `restarted`, so the next worker resumes the
 * transcript, with the restart message only once the message is in it (sessions/turnHost.ts,
 * which reads the transcript: the cut worker's word cannot be trusted to have reached it). A
 * parked continuation keeps its calls (Task 5.5 runs them first).
 */
export function mergeRestarted(continuation: Continuation | undefined): Continuation {
  return continuation?.kind === 'parked' ? continuation : { kind: 'restarted' }
}

/** How a turn ended, as `session.finish_turn` writes it: the turn's own closing events when its activity built them. */
type TurnEnd = { outcome: TurnOutcome; message?: string; code?: string; tail?: ServerEvent[] }

const busy = (): ApplicationFailure => ApplicationFailure.nonRetryable('the session is running a turn', 'busy')
const endedFailure = (): ApplicationFailure => ApplicationFailure.nonRetryable('the session was marked done', 'ended')
const notQueued = (id: string): ApplicationFailure =>
  ApplicationFailure.nonRetryable(`message ${String(id).slice(0, 64)} is not waiting in the queue: it started, or was removed`, NOT_QUEUED)

/** The turn's message of a queued entry: the claim columns and the view's fields left out. */
export function queuedTurnMessage(q: QueuedMessage): Message {
  return {
    turn_id: q.turn_id,
    text: q.text,
    author: q.author,
    images: q.images,
    system_append: q.system_append,
    ...(q.flow ? { flow: q.flow } : {}),
    words: q.words,
    ...(q.traceparent ? { traceparent: q.traceparent } : {}),
  }
}

/** The text the turn gets: the words, then the context the sender gave: the tag scans' note and the page context (manager.ts `send`). */
export const queuedText = (words: string, context: string | undefined): string => (context ? `${words}\n\n${context}` : words)

/** What the queue's readers see of an entry. */
export function queuedView(q: QueuedMessage): QueuedView {
  return {
    id: q.turn_id,
    text: q.words,
    author: q.author,
    ...(q.sent?.length ? { images: q.sent } : {}),
    ...(q.tag_scans?.length ? { tagScans: q.tag_scans } : {}),
    queuedAt: q.queued_at,
  }
}

/** Whether `author` may still send to a session `owner` owns: DurableTurns.send's claim condition. */
const mayStillSend = (author: Owner, owner: Owner): boolean => author.kind === owner.kind && (author.id === owner.id || owner.kind === 'browser')

/**
 * A failure in the user's words: its cause, without the activity's own "Activity task failed",
 * which says only where it happened (#6387). Only the activity's input, so an older history replays.
 */
function failureText(err: unknown): string {
  const cause = err instanceof ActivityFailure && err.cause ? err.cause : err
  const text = cause instanceof Error ? cause.message : String(err)
  return text.slice(0, MESSAGE_MAX)
}

export async function AgentSession(started: SessionStart): Promise<void> {
  let start = started
  // A queued message the last run's turn end started (its row is claimed): this run's first turn.
  let message: Message | undefined = start.message ?? undefined
  let turn: TurnStart | undefined = start.turn ?? undefined
  // From a message's acceptance until its turn's end is written.
  let inTurn = turn !== undefined || message !== undefined
  /** The messages waiting for their turns (#6386), oldest first. */
  const queue: QueuedMessage[] = [...(start.queue ?? [])]
  let queueVersion = start.queue_version ?? 0
  /**
   * The ids that left the queue lately, carried over a continue-as-new: an Update sent again
   * (its id is deduped only within a run) must not queue a message that already ran.
   */
  const left: string[] = [...(start.queue_left ?? [])]
  const leave = (...ids: string[]): void => {
    left.push(...ids)
    left.splice(0, Math.max(0, left.length - 2 * QUEUE_MAX))
  }
  /** The images of the entries that left unrun since the last write (#6413). */
  const unrun: MadeBlobs[] = [...(start.queue_unrun ?? [])]
  const leftUnrun = (entries: readonly QueuedMessage[]): void => {
    for (const q of entries) if (q.made) unrun.push(...q.made)
  }
  /** The last version `session.queue_changed` wrote, and the write in flight. */
  let published = queueVersion
  let publishing: Promise<void> | undefined
  /** Whether the write loop still checks for a newer version: false once it ended, before `publishing` is cleared. */
  let looping = false
  /** The head being started (its claim in flight): no longer removable or editable. */
  let starting: string | undefined
  /** How many times in a row `session.begin_turn` found the row taken. */
  let beginWaits = 0
  // From the turn's `session.finish_turn` until it is closed: its end is written, so a message
  // may be taken (it runs next) and an interrupt is the next message's. No call parks then
  // (`runs`: the turn's activity has ended).
  let closing = false
  let interruptNext = false
  let interrupted: string | undefined = start.interrupted ?? undefined
  let ended = false
  let home: string | undefined = start.host_queue ?? undefined
  let running: CancellationScope | undefined
  /** The placement whose `session_turn` runs now (its attempt id): only its calls may park. */
  let placement: string | undefined
  /** The running turn's calls TurnHost gave up on: none of them parks from here, even one still being described. */
  const withdrawn = new Set<string>()
  /**
   * The running turn's parked calls, by request id, as `open_input` named them: what a released
   * turn's continuation runs once each is decided (§5.4 step 5). Already in this history (the
   * Update's argument), so keeping it adds nothing to it.
   */
  const parkedCalls = new Map<string, { toolUseId: string; tool: string; input: unknown }>()

  const host: GateHost = {
    // The turn's calls are decided in its activity (spec §5.4); the gate only holds their entries.
    decide: () => undefined,
    validateDecision: () => undefined,
    refuse: (callId, text) => {
      if (turn) turn.refusals = { ...turn.refusals, [callId]: text }
    },
    turn: (): GateTurn | undefined => (turn ? { author: turn.author, flow: turn.flow ? { runId: turn.flow.run_id, callId: turn.flow.call_id } : undefined } : undefined),
  }
  const gate = new SessionGate({
    sessionId: start.session_id,
    owner: start.owner,
    creator: start.creator,
    host,
    kindOf: (tool: string) => (tool === ASK_USER || tool === WAIT_FOR_USER ? 'answer' : 'approval'),
    taskQueue: TASK_QUEUE,
    onTimeout: () => patched(ATTENTION_TIMEOUTS_PATCH),
    record: () => patched(GATE_RECORD_PATCH),
    rereadOnWake: () => patched(WAKE_REREAD_PATCH),
  })
  gate.install()

  setHandler(
    sendUpdate,
    async (m: Message): Promise<SendAnswer> => {
      message = m
      inTurn = true
      return { accepted: true, turn_id: m.turn_id }
    },
    {
      validator: (_m: Message) => {
        if (message !== undefined || (inTurn && !closing)) throw busy()
        if (ended) throw ApplicationFailure.nonRetryable('the session was marked done', 'ended')
      },
    },
  )
  /** A queue change: written as a `session.queue` event, one write at a time, the last version always written. */
  function changed(): void {
    patched(QUEUE_PATCH)
    queueVersion++
    if (publishing && (looping || !patched(QUEUE_PUBLISH_PATCH))) return
    looping = true
    const run: Promise<void> = (async () => {
      try {
        while (published < queueVersion) {
          const version = queueVersion
          // Taken now: if the activity fails for good (or the history is reset), these images stay
          // until the session is deleted. Best effort, as the delete is: an image left costs a row.
          // Those not taken yet are carried over a continue-as-new (`queue_unrun`).
          const drop = unrun.splice(0)
          await finish[SESSION_QUEUE_CHANGED_ACTIVITY]!({
            sessionId: start.session_id,
            version,
            queue: queue.map(queuedView),
            ...(drop.length ? { drop } : {}),
          } satisfies QueueChangedInput)
          published = version
        }
      } finally {
        looping = false
      }
    })()
      // A write that never lands leaves the version unwritten; the next change writes it.
      .catch(() => undefined)
      .finally(() => {
        if (publishing === run) publishing = undefined
      })
    publishing = run
  }
  // Drops carried from the last run (#6413) are written, and their images deleted, at once.
  if (unrun.length > 0) changed()
  const queueState = (): QueueState => ({ version: queueVersion, queue: queue.map(queuedView) })
  /** The index of a queued entry that may still change (not the head being started). */
  const waiting = (id: string): number => (id === starting ? -1 : queue.findIndex((q) => q.turn_id === id))
  const tooLarge = (entries: readonly QueuedMessage[]): boolean => new TextEncoder().encode(JSON.stringify(entries)).length > QUEUE_BYTES_MAX
  const full = () =>
    ApplicationFailure.nonRetryable(
      `the session's queue is full (${QUEUE_MAX} messages, or ${QUEUE_BYTES_MAX / 1024} KiB); wait for one to start, or remove one`,
      QUEUE_FULL,
    )

  setHandler(
    queueUpdate,
    (m: QueuedMessage): QueueAnswer => {
      if (left.includes(m.turn_id)) return { id: m.turn_id, position: 0, version: queueVersion }
      let at = queue.findIndex((q) => q.turn_id === m.turn_id)
      // A re-sent Update after a continue-as-new (its id deduped only within a run) finds its entry.
      if (at < 0) {
        queue.push(m)
        at = queue.length - 1
        changed()
      }
      return { id: m.turn_id, position: at + 1, version: queueVersion }
    },
    {
      validator: (m: QueuedMessage) => {
        if (ended) throw endedFailure()
        if (left.includes(m.turn_id) || queue.some((q) => q.turn_id === m.turn_id)) return
        if (queue.length >= QUEUE_MAX || tooLarge([...queue, m])) throw full()
      },
    },
  )
  setHandler(
    removeQueuedUpdate,
    ({ id }: { id: string }): QueueState => {
      leftUnrun(queue.splice(waiting(id), 1))
      leave(id)
      changed()
      return queueState()
    },
    {
      validator: ({ id }: { id: string }) => {
        if (waiting(id) < 0) throw notQueued(id)
      },
    },
  )
  setHandler(
    editQueuedUpdate,
    ({ id, words }: EditQueuedArgs): QueueState => {
      const at = waiting(id)
      const entry = queue[at]!
      queue[at] = { ...entry, words, text: queuedText(words, entry.context) }
      changed()
      return queueState()
    },
    {
      validator: ({ id, words }: EditQueuedArgs) => {
        const at = waiting(id)
        if (at < 0) throw notQueued(id)
        if (typeof words !== 'string' || !words.trim()) throw ApplicationFailure.nonRetryable('the message is empty', 'invalid')
        const entry = queue[at]!
        if (tooLarge(queue.map((q, i) => (i === at ? { ...entry, words, text: queuedText(words, entry.context) } : q)))) throw full()
      },
    },
  )
  setHandler(queueQuery, queueState)

  setHandler(endSignal, () => {
    ended = true
  })
  // A handoff (§5.6): the gate checks each later response against the new owner, and the next
  // run starts with it. The handoff cancelled the parked entries itself (cancel_input). The
  // queued messages the new owner did not send go: only the owner sends (#6386).
  setHandler(ownerChangedSignal, ({ owner }) => {
    start = { ...start, owner }
    gate.setOwner(owner)
    const kept = queue.filter((q) => q.turn_id === starting || mayStillSend(q.author, owner))
    if (kept.length !== queue.length) {
      const gone = queue.filter((q) => !kept.includes(q))
      leave(...gone.map((q) => q.turn_id))
      leftUnrun(gone)
      queue.splice(0, queue.length, ...kept)
      changed()
    }
  })
  setHandler(interruptSignal, (arg) => {
    if (!inTurn) return
    // The turn's end is written: the Stop is for the message taken meanwhile, if any.
    if (closing) {
      if (message !== undefined) interruptNext = true
      return
    }
    // Who stopped it (`interrupted by <label>`, manager.ts `interrupt`) is what each waiting entry
    // ends with.
    interrupted = arg?.reason || INTERRUPTED
    // Before the activity starts the flag alone stops the turn; once it runs, the cancel does.
    running?.cancel()
  })
  setHandler(turnQuery, () => turn?.turn_id ?? message?.turn_id ?? null)
  /**
   * Whether turn `turnId`'s activity still runs, in placement `attempt` when one is named: only
   * then may a call of it park (closeTurn, and a move, see every entry parked before it).
   */
  const runs = (turnId: string, attempt?: string): boolean =>
    running !== undefined && turn?.turn_id === turnId && (attempt === undefined || attempt === placement)
  const stale = (turnId: string) => ApplicationFailure.nonRetryable(`turn ${String(turnId)} is not running`, 'stale')
  setHandler(
    openInputUpdate,
    async ({ turn_id, attempt, call }: OpenInputArgs): Promise<OpenInputAnswer> => {
      // A turn that ended, or moved, or gave the call up while it was described writes nothing: the call is settled `cancelled`.
      const live = () => runs(turn_id, attempt) && !withdrawn.has(call.id)
      const requestId = await gate.open({ id: call.id, name: call.name, input: call.input }, live)
      // Settled at once: no entry waits, and the activity is told how.
      if (!gate.isParked(requestId)) return { request_id: requestId, resolution: await gate.resolution(requestId) }
      parkedCalls.set(requestId, { toolUseId: call.id, tool: call.name, input: call.input })
      return { request_id: requestId }
    },
    {
      validator: ({ turn_id, attempt, call }: OpenInputArgs) => {
        if (!runs(turn_id, attempt)) throw stale(turn_id)
        if (withdrawn.has(call.id)) throw ApplicationFailure.nonRetryable(`call ${String(call.id)} was withdrawn`, 'withdrawn')
      },
    },
  )
  // Between turns there is no tab wait to end, and the gate finds none: no validator, so the hub's
  // process never needs to know whether a turn runs.
  setHandler(tabReconnectedUpdate, (args?: TabReconnectedArgs) => gate.reconnected(args?.request_id))
  setHandler(
    withdrawInputUpdate,
    ({ tool_use_id, reason }: WithdrawInputArgs) => {
      // Kept even when nothing is parked yet: an open still in describe_call then settles `cancelled`.
      if (patched(STICKY_WITHDRAW_PATCH)) withdrawn.add(tool_use_id)
      return gate.cancelCall(tool_use_id, reason)
    },
    {
    validator: ({ turn_id }: WithdrawInputArgs) => {
      if (!runs(turn_id)) throw stale(turn_id)
    },
    },
  )

  /**
   * The turn on the session's home, acquired first when there is none; placed again when its
   * worker is lost (`movesWorker`), on another worker's queue where there is one (the affinity
   * guide): the homes it was lost on are a preference against, not a ban (affinity.ts), and the
   * last placement names none, so a lone replica, restarted in place, still takes its turn back.
   */
  async function placeTurn(input: SessionTurnInput, settings: RuntimeSettings): Promise<SessionTurnResult> {
    let continuation = input.continuation
    let last: unknown
    /** The homes this turn was lost on: acquire_worker places it elsewhere while it can. */
    const lost: string[] = []
    let placements = PLACEMENTS
    /** How many placements timed out so far: each waits before the next (#6353). */
    let lostPlacements = 0
    let waitFirst = false
    for (let cycle = 0; cycle < placements; cycle++) {
      // Inside the turn's scope: an interrupt cancels the wait as it cancels the turn.
      if (waitFirst && patched(PLACEMENT_BACKOFF_PATCH)) {
        await sleep(PLACEMENT_BACKOFF[Math.min(lostPlacements, PLACEMENT_BACKOFF.length) - 1]!)
      }
      waitFirst = false
      const { continuation: _previous, ...rest } = input
      // A home kept from an earlier turn: its reservation may have lapsed (`warm_idle_seconds`).
      const kept = home !== undefined
      try {
        // Inside the try: a replica that refuses (NoCapacity past its retries) costs a placement, as a lost one does.
        if (!home) {
          // The last placement names no exclusion; `placements` grows by one after a kept home's free move.
          const exclude = cycle < placements - 1 && lost.length ? { exclude: [...lost] } : {}
          const acquired = (await acquire[ACQUIRE_WORKER_ACTIVITY]!({ sessionId: input.sessionId, ...exclude } satisfies AcquireInput)) as {
            hostQueue: string
            elsewhere?: string[]
          }
          if (!acquired.elsewhere) home = acquired.hostQueue
          else {
            // A home the turn was lost on answered, naming the replicas that could take it instead:
            // the first to reserve a place there (acquire_worker on its own queue) is home.
            for (const queue of acquired.elsewhere) {
              try {
                home = await reserveOn(queue, input.sessionId)
                break
              } catch (err) {
                if (isCancellation(err)) throw err
              }
            }
            // None did: the lost home is asked on its own queue, with no exclusion, so it reserves
            // a place as any home does, or refuses NoCapacity (full), which costs this placement.
            home ??= await reserveOn(acquired.hostQueue, input.sessionId)
          }
        }
        const onHome = proxyActivities<Activities>({
          taskQueue: home,
          scheduleToStartTimeout: '5s',
          heartbeatTimeout: '20s',
          startToCloseTimeout: `${settings.turn_max_seconds}s`,
          retry: { maximumAttempts: 1 },
          cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
        })
        // This placement (§5.2): the row records it, and an earlier one that still runs stops.
        const attempt = `${workflowInfo().runId}:${cycle}`
        placement = attempt
        return (await onHome[SESSION_TURN_ACTIVITY]!({ ...rest, attempt, ...(continuation ? { continuation } : {}) })) as SessionTurnResult
      } catch (err) {
        // An interrupt cancels the turn; it never moves the session (BudgetExhausted, CredentialRefused, SessionGone: the turn's end).
        if (isCancellation(err) || interrupted !== undefined || !movesWorker(err)) throw err
        if (failureType(err) === PLACEMENT_MOVED && !patched(PLACEMENT_MOVED_PATCH)) throw err
        const dropped = failureType(err) === BACKEND_UNREACHABLE
        if (dropped && !patched(BACKEND_UNREACHABLE_PATCH)) throw err
        placement = undefined
        // The lost placement may still run, but nothing waits on its calls: its entries are
        // cancelled before the next one starts, and its later opens are refused (`placement`).
        if (patched(MOVE_CANCELS_PATCH)) {
          // Not cut short by a Stop that lands meanwhile: each resolve_input runs to its end, as closeTurn's do.
          await CancellationScope.nonCancellable(async () => {
            parkedCalls.clear()
            await gate.cancelAll(THE_TURN_MOVED)
            await gate.settle(THE_TURN_MOVED)
          })
        }
        last = err
        // A kept home whose slots all run turns refused this one as it arrived (session_turn
        // re-reserves there, TurnHost.run): nothing ran, and its place was never this turn's, so
        // the move costs no placement. Only the first cycle's home is kept, so this happens once.
        if (kept && failureType(err) === NO_CAPACITY && patched(FULL_HOME_PATCH)) placements++
        else if (dropped || (err instanceof ActivityFailure ? err.cause : err) instanceof TimeoutFailure) {
          // A timeout (schedule-to-start, heartbeat) is what delivery loss looks like, and a dropped
          // API connection what its rollout does: each waits; a refusal (NoCapacity, ShuttingDown)
          // is a live replica's answer, and the next is tried at once.
          lostPlacements++
          waitFirst = true
        }
        // A home cut off by another placement (PlacementMoved), or that lost the API (BackendUnreachable), answered and is alive: never steered away from.
        if (home && !lost.includes(home) && failureType(err) !== PLACEMENT_MOVED && !dropped) lost.push(home)
        home = undefined
        // `restarted` after a refusal too (a full home, NoCapacity): it only asks the next worker to
        // read the transcript, and the turn's message, not landed there, is sent as itself (§5.5).
        continuation = mergeRestarted(continuation)
      }
    }
    return { status: 'failed', hostQueue: '', error: `the turn could not be placed on a worker: ${lostWhy(last)} (${placements} tries); send the message again` }
  }

  /** acquire_worker on one replica's own session host queue, with no exclusion: its place there, or its refusal. */
  async function reserveOn(queue: string, sessionId: string): Promise<string> {
    const there = proxyActivities<Activities>({ taskQueue: queue, scheduleToStartTimeout: '5s', startToCloseTimeout: SHORT, retry: { maximumAttempts: 1 } })
    return ((await there[ACQUIRE_WORKER_ACTIVITY]!({ sessionId } satisfies AcquireInput)) as { hostQueue: string }).hostQueue
  }

  /** `release_worker` on home (§5.2 "CompleteSession"): best-effort, a home that has gone took its place with it. */
  async function releaseHome(): Promise<void> {
    if (!home) return
    const onHome = proxyActivities<Activities>({ taskQueue: home, scheduleToStartTimeout: '5s', startToCloseTimeout: SHORT, retry: { maximumAttempts: 1 } })
    try {
      await onHome[RELEASE_WORKER_ACTIVITY]!({ sessionId: start.session_id })
    } catch (err) {
      if (isCancellation(err)) throw err
    }
    home = undefined
  }

  async function runTurn(current: TurnStart, continuation: Continuation | undefined): Promise<TurnEnd> {
    // Taken first: a Stop that lands while the settings are read ends the turn before it runs,
    // and its message is spent with it, never run as the next turn (STOPPED_BEFORE_RUN).
    const sent = message
    message = undefined
    const settings = await local[SESSION_SETTINGS_ACTIVITY]()
    if (interrupted !== undefined) return { outcome: 'interrupted' }
    // The entries' timers as Settings has them now (Python's gate_settings).
    if (patched(GATE_SETTINGS_PATCH)) await gate.loadSettings()
    if (interrupted !== undefined) return { outcome: 'interrupted' }
    let input: SessionTurnInput = {
      sessionId: start.session_id,
      turnId: current.turn_id,
      parkHoldSeconds: settings.park_hold_seconds,
      ...(sent ? { message: sent } : {}),
      ...(continuation ? { continuation } : {}),
    }
    running = new CancellationScope()
    let outcome: TurnEnd
    try {
      let result = await running.run(() => placeTurn(input, settings))
      // Released (§5.4 "Release"): the turn's process closed on a long park, and nothing runs
      // while its entries wait. Once every one is decided the turn is placed again, to run the
      // decided calls and go on; a Stop meanwhile ends it. A continuation may park and release again.
      while (result.status === 'released') {
        running = undefined
        const next = await decided(result.parked ?? [])
        if (next === undefined) {
          result = { status: 'interrupted', hostQueue: result.hostQueue }
          break
        }
        input = { sessionId: start.session_id, turnId: current.turn_id, parkHoldSeconds: settings.park_hold_seconds, continuation: next }
        running = new CancellationScope()
        result = await running.run(() => placeTurn(input, settings))
      }
      if (result.hostQueue) home = result.hostQueue
      // The session turn's error code, when it wrote one (turnCore.ts `tallyTurn`), is the session's too.
      const said = result.code !== undefined ? { code: result.code, ...(result.error !== undefined ? { message: result.error.slice(0, MESSAGE_MAX) } : {}) } : {}
      const tail = result.tail?.length ? { tail: result.tail } : {}
      // The loop above continues every release; the types cannot see that a Stop's `break` set `interrupted`.
      if (result.status === 'released') outcome = { outcome: 'failed', message: 'the turn was released and not continued' }
      else if (result.status === 'failed') outcome = { outcome: 'failed', message: (result.error ?? 'the turn ended without a result').slice(0, MESSAGE_MAX), ...said, ...tail }
      else if (result.status === 'done') outcome = { outcome: 'done', ...said, ...tail }
      else outcome = { outcome: result.status, ...tail }
    } catch (err) {
      if (interrupted !== undefined) outcome = { outcome: 'interrupted' }
      else if (isCancellation(err)) throw err
      else if (err instanceof ActivityFailure && err.cause instanceof ApplicationFailure && err.cause.type === BUDGET_EXHAUSTED) outcome = { outcome: 'budget_exhausted' }
      // Past its wall clock: over, idle, and said, as classic's error_max_turns (spec D5).
      else if (overTime(err)) outcome = { outcome: 'done', code: TURN_MAX_SECONDS, message: `the turn ran past its ${settings.turn_max_seconds} s limit` }
      else outcome = { outcome: 'failed', message: failureText(err) }
    } finally {
      running = undefined
      placement = undefined
    }
    return outcome
  }

  /**
   * The continuation of a released turn, once each of its parked entries is decided (by a
   * person, a grant or its timer, all in the gate): each call with how it ended. Undefined
   * when a Stop came first; closeTurn then cancels the entries still waiting. A released
   * turn with no entry the workflow knows (it parked none) continues as restarted.
   */
  async function decided(requestIds: readonly string[]): Promise<Continuation | undefined> {
    const known = requestIds.filter((rid) => parkedCalls.has(rid))
    const resolutions = new Map<string, Resolution>()
    for (const rid of known) void gate.resolution(rid).then((r) => resolutions.set(rid, r))
    await condition(() => interrupted !== undefined || resolutions.size === known.length)
    if (interrupted !== undefined) return undefined
    if (known.length === 0) return { kind: 'restarted' }
    return { kind: 'parked', calls: known.map((rid) => ({ requestId: rid, ...parkedCalls.get(rid)!, resolution: resolutions.get(rid)! })) }
  }

  /**
   * Writes the turn's end. With a queue, its head is started in the same transaction (#6386):
   * its message is returned when it did, and the head leaves the queue when it started or was
   * dropped. A head the row is not free for stays (the loop starts it once it is).
   */
  async function closeTurn(current: TurnStart, result: TurnEnd): Promise<Message | undefined> {
    const reason = interrupted ?? THE_TURN_ENDED
    parkedCalls.clear()
    await gate.cancelAll(reason)
    await gate.settle(reason)
    // Once this is written the row is idle, and a send may come before it returns.
    closing = true
    const next = !ended && queue.length > 0 && patched(QUEUE_PATCH) ? queue[0] : undefined
    starting = next?.turn_id
    let answer: unknown
    try {
      answer = await finish[SESSION_FINISH_ACTIVITY]!({
        sessionId: start.session_id,
        turnId: current.turn_id,
        outcome: result.outcome,
        ...(result.message !== undefined ? { message: result.message } : {}),
        ...(result.code !== undefined ? { code: result.code } : {}),
        ...(result.tail ? { tail: result.tail } : {}),
        ...(next ? { next } : {}),
      } satisfies FinishTurnInput)
    } finally {
      starting = undefined
    }
    if (!next) return undefined
    // A worker of an older build answers a bare boolean: it started nothing, and the loop starts the head.
    const outcome = typeof answer === 'object' && answer !== null ? (answer as FinishTurnResult).next : undefined
    return leaveQueue(next, outcome)
  }

  /** The head after its claim: out of the queue once it started or was dropped; its message when it started. */
  function leaveQueue(next: QueuedMessage, outcome: BeginOutcome | undefined): Message | undefined {
    if (outcome !== 'started' && outcome !== 'dropped') return undefined
    const at = queue.findIndex((q) => q.turn_id === next.turn_id)
    if (at >= 0) queue.splice(at, 1)
    if (outcome === 'dropped') leftUnrun([next])
    leave(next.turn_id)
    changed()
    return outcome === 'started' ? queuedTurnMessage(next) : undefined
  }

  /**
   * Starts the queue's head while no turn runs (#6386): its message once the row is its turn's.
   * Undefined when it was dropped, or the row runs another turn (a send that claimed it meanwhile,
   * whose message runs first, or a lost turn the sweep ends): the head waits, and is asked again.
   */
  async function beginQueued(): Promise<Message | undefined> {
    const next = queue[0]!
    starting = next.turn_id
    let outcome: BeginOutcome
    try {
      outcome = (await finish[SESSION_BEGIN_TURN_ACTIVITY]!({ sessionId: start.session_id, next } satisfies BeginTurnInput)) as BeginOutcome
    } finally {
      starting = undefined
    }
    if (outcome === 'busy') {
      const wait = Math.min(BEGIN_RETRY_MS * 2 ** beginWaits, BEGIN_RETRY_MAX_MS)
      beginWaits++
      await condition(() => message !== undefined || ended || queue[0] !== next, wait)
      return undefined
    }
    beginWaits = 0
    return leaveQueue(next, outcome)
  }

  /** `end`: the messages still waiting go with the session. */
  function dropQueue(): void {
    if (queue.length === 0) return
    leave(...queue.map((q) => q.turn_id))
    leftUnrun(queue)
    queue.length = 0
    changed()
  }

  /** Every handler finished and every queue change written: what a run waits for before it ends. */
  const settled = (): boolean => allHandlersFinished() && publishing === undefined

  let continuation: Continuation | undefined = start.continuation ?? undefined
  for (;;) {
    if (turn !== undefined) {
      // A turn handed over by continue-as-new: its message was sent already.
      continuation ??= { kind: 'restarted' }
    } else {
      await condition(() => message !== undefined || ended || queue.length > 0)
      if (message === undefined && !ended && queue.length > 0 && patched(QUEUE_PATCH)) {
        const begun = await beginQueued()
        if (begun) {
          message = begun
          inTurn = true
        }
        if (message === undefined) continue
      }
      if (message === undefined) {
        await releaseHome()
        // Marked done: the messages still waiting go with it.
        dropQueue()
        await condition(() => publishing === undefined)
        return
      }
      turn = {
        turn_id: message.turn_id,
        author: message.author as Owner,
        images: message.images,
        system_append: message.system_append,
        refusals: {},
        started_at: new Date().toISOString(),
        flow: message.flow ?? null,
      }
    }
    const current = turn
    // The queue's head, when the turn's end started it: its row is claimed, so no send took it meanwhile.
    const fromQueue = await closeTurn(current, await runTurn(current, continuation))
    turn = undefined
    continuation = undefined
    withdrawn.clear()
    interrupted = interruptNext ? INTERRUPTED : undefined
    interruptNext = false
    closing = false
    if (fromQueue) message = fromQueue
    // A message taken while the turn closed is the next turn's (it runs below, before an `end`).
    inTurn = message !== undefined
    if (ended && message === undefined) {
      await releaseHome()
      dropQueue()
      await condition(settled)
      return
    }
    if (message === undefined || fromQueue) {
      await condition(settled)
      // An `end` while the handlers finished: the session ends here, never in a new run.
      if (message === undefined && ended && patched(END_WHILE_FINISHING_PATCH)) {
        await releaseHome()
        dropQueue()
        await condition(settled)
        return
      }
      // A queued turn runs in a run of its own, as a sent one does, unless an `end` came (it runs here, then the session ends).
      if (message === undefined || (fromQueue && !ended)) {
        const next: SessionStart = { ...start, ...(home ? { host_queue: home } : {}) }
        delete next.turn
        delete next.interrupted
        delete next.continuation
        delete next.queue
        delete next.queue_version
        delete next.queue_left
        delete next.queue_unrun
        delete next.message
        if (queueVersion > 0) Object.assign(next, { queue: [...queue], queue_version: queueVersion })
        if (left.length > 0) next.queue_left = [...left]
        if (unrun.length > 0) next.queue_unrun = [...unrun]
        if (message !== undefined) {
          next.message = message
          // A Stop since the turn's end is for that message's turn.
          if (interrupted !== undefined) next.interrupted = interrupted
        }
        await continueAsNew<typeof AgentSession>(next)
      }
    }
  }
}
