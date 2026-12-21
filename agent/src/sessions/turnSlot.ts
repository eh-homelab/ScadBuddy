// The turn a session's Claude Code is serving now (unified runtime spec
// 2026-10-13 §5.3, "Turn-scoped callbacks go through a slot").
//
// Every option `query()` is spawned with is fixed for the life of its process,
// so no callback in it may hold one turn's state. TurnRunner (turnRunner.ts)
// assembles callbacks that read `slot.current` instead: the approval and
// question gates, the memory and trace hooks, the in-process servers' turn
// context and tab wait, and the http tool's turn id and abort signal. A warm
// process (warm.ts) serves many turns: each sets the slot before it pushes its
// prompt and clears it once it has finished, its events written
// (turnCore.ts), so a hook Claude Code fires after that, between turns, finds no
// turn and fails closed. A retain the Stop hook started before the result
// goes on without the slot (memory/hindsight.ts: fire-and-forget, with the
// turn's own closures).

import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk'
import type { TurnAuditor } from '../audit/turn.js'
import type { WebContext } from '../builtins/web.js'
import type { PooledCredential } from '../harness/fallback.js'
import type { HttpRequestContext } from '../harness/httpRequest.js'
import type { ApprovalGate } from '../harness/permissions.js'
import type { QuestionGate } from '../harness/questions.js'
import type { MemoryHooks } from '../memory/hindsight.js'
import type { TurnTrace } from '../telemetry/turn.js'
import type { WaitForTab } from '../tools/registry.js'
import type { Pull } from '../workspace/directory.js'
import type { TurnPrincipal } from './manager.js'

/** What every slot-reading callback answers, or is refused with, when no turn is running. */
export const NO_TURN = 'no turn is running'

/** The http tool's per-turn state (harness/httpRequest.ts `HttpRequestContext`). */
export type HttpState = {
  turnId: string
  /** Aborts the turn's requests in flight. */
  signal: AbortSignal
}

export type TurnContext = {
  turnId: string
  principal: TurnPrincipal
  /** The turn's approval gate, already wrapped by its auditor when there is one. */
  approvalGate: ApprovalGate
  /** Only in a session the browser user owns (#940). */
  questionGate?: QuestionGate
  auditor?: TurnAuditor
  trace: TurnTrace
  http?: HttpState
  /** What the turn's WebFetch model calls cost (builtins/nested.ts), which no result prices (#2684). */
  nested?: { usd: number }
  /**
   * What the process's model requests cost this turn as the credential gateway priced them
   * (gateway/server.ts): every request made with its token, a command's too, which Claude Code
   * prices only for its own (Step 9.4).
   */
  metered?: { usd: number }
  /** The credential the turn is on now, which a fallback moves (#2973): WebFetch's model call asks on it. */
  credential?: { current: PooledCredential | undefined }
  /** #815 §2: how this turn's browser_* calls wait for a missing tab; only with a question gate. */
  waitForTab?: WaitForTab
  /** The turn's automatic memory hooks (memory/hindsight.ts), built for its own prompt. */
  memory?: MemoryHooks
  /**
   * The record's changes since the placement or the last pull, brought into the session
   * directory (workspace/directory.ts `pull`, #8360): before each native file tool and sandbox
   * command. Undefined when the turn has no placed directory or the pull failed (logged).
   */
  pull?: () => Promise<Pull | undefined>
  signalInterrupt(): void
}

export type TurnSlot = {
  current?: TurnContext
  set(ctx: TurnContext): void
  clear(): void
  /**
   * What the credential gateway priced for the process (run.ts `onSpend`): the turn's
   * `metered`, or, between turns (a command still running after its turn ended), held and
   * given to the next turn the slot is set for, so `cost_usd` still counts it.
   */
  meter(usd: number): void
}

export function createTurnSlot(): TurnSlot {
  let between = 0
  const slot: TurnSlot = {
    set(ctx) {
      slot.current = ctx
      if (between > 0 && ctx.metered) {
        ctx.metered.usd += between
        between = 0
      }
    },
    clear() {
      delete slot.current
    },
    meter(usd) {
      const metered = slot.current?.metered
      if (metered) metered.usd += usd
      else between += usd
    },
  }
  return slot
}

/**
 * The http tool's context (harness/httpRequest.ts): `fixed`, with the turn's
 * id and abort signal read from the slot as each request runs. With no turn
 * the signal is already aborted, so a request is never sent.
 */
export function slotHttpContext(fixed: Omit<HttpRequestContext, 'turnId' | 'signal'>, slot: TurnSlot): HttpRequestContext {
  return {
    ...fixed,
    get turnId() {
      return slot.current?.http?.turnId
    },
    get signal() {
      return slot.current?.http?.signal ?? AbortSignal.abort(new Error(NO_TURN))
    },
  }
}

/**
 * WebFetch's context (builtins/web.ts), as `slotHttpContext`: the turn's id and
 * abort signal read from the slot as each fetch runs.
 */
export function slotWebContext(fixed: Omit<WebContext, 'turnId' | 'signal'>, slot: TurnSlot): WebContext {
  return {
    ...fixed,
    get turnId() {
      return slot.current?.http?.turnId
    },
    get signal() {
      return slot.current?.http?.signal ?? AbortSignal.abort(new Error(NO_TURN))
    },
  }
}

type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>

/**
 * Hooks shaped like `shape` (the same events, matchers and timeouts), each
 * callback running the one in the same place of the current turn's hooks
 * (`pick`). With no turn, or none there, a callback does nothing.
 */
export function slotHooks(shape: Hooks, slot: TurnSlot, pick: (turn: TurnContext) => Hooks | undefined): Hooks {
  const hooks: Hooks = {}
  for (const [event, matchers] of Object.entries(shape) as [HookEvent, HookCallbackMatcher[]][]) {
    hooks[event] = matchers.map((m, i) => ({
      ...m,
      hooks: m.hooks.map((_, j) => (input, toolUseId, options) => {
        const turn = slot.current
        const hook = turn ? pick(turn)?.[event]?.[i]?.hooks[j] : undefined
        return hook ? hook(input, toolUseId, options) : Promise.resolve({})
      }),
    }))
  }
  return hooks
}
