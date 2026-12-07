import { ApiError } from '../../api/client'
import { charCount, isBlank, MESSAGE_MAX, problemCode, subjectOf, SUBJECT_MAX, type MirrorOutcome, type PresetRow } from '../../api/filamentPresets'

/** What a failed write says, and what the page does about it. */
export interface WriteFailure {
  text: string
  /** The server has no writes yet (503 `writes_not_configured`): offer no retry. */
  off: boolean
  /** 503 `preset_write_pending`: the write may still run, so it goes again with the same key and body (a copy, an edit, a restore, a fork, a pull, a detach or a re-base). */
  pending: boolean
  /** 409 `version_moved`: another edit came first. */
  moved: boolean
}

export const WRITES_OFF_TEXT = 'Writes are not on yet on this server.'

const TEXT: Record<string, string> = {
  writes_not_configured: WRITES_OFF_TEXT,
  preset_write_pending: 'The write has not finished yet, and it may still run. Try again: a copy or an edit is not done twice.',
  version_moved: 'Another edit came first. The preset is loaded again. Make your change again.',
  not_manual: 'Only a manual preset can be edited. Make a copy first.',
  preset_not_found: 'There is no such preset.',
  idempotency_key_reused: 'This form already sent a different change. Close it and open it again.',
  mirror_off: 'The send to Bambuddy is off in Settings.',
  not_configured: 'Bambuddy is not set up in Settings.',
  instance_changed: 'Bambuddy changed. Reset the Bambuddy links in Settings first.',
  not_mirrored: 'Bambuddy owns this preset. ScadBuddy does not send it.',
}

const IDEMPOTENCY_REQUIRED = 'https://scadbuddy.dev/problems/crud/idempotency-key-required'

/** The `key` a failed call's problem names (`key_refused`, `key_inherited`, `not_a_conflict`), or null. */
function problemKey(cause: unknown): string | null {
  if (!(cause instanceof ApiError)) return null
  const key = (cause.problem as unknown as { key?: unknown }).key
  return typeof key === 'string' ? key : null
}

/** Texts that name what the server refused: the key of `key_refused`, the detail of `invalid_input`. */
function refusal(code: string | null, key: string | null, detail: string): string | null {
  if (code === 'key_refused' && key !== null) return `The key ${key} is not allowed in this edit. Change it or take it out.`
  if (code === 'invalid_input' && detail) return `The change is not valid: ${detail}.`
  return null
}

export function writeFailure(cause: unknown): WriteFailure {
  const code = problemCode(cause)
  const own = code ? TEXT[code] : undefined
  const refusedKey = problemKey(cause)
  const detail = cause instanceof ApiError ? cause.detail.replace(/\.$/, '') : ''
  const required = cause instanceof ApiError && cause.problem.type === IDEMPOTENCY_REQUIRED
  const fallback = cause instanceof ApiError ? cause.detail : 'The write failed. Try again.'
  return {
    text: refusal(code, refusedKey, detail) ?? own ?? (required ? 'The server needs a key for this write. Reload the page and try again.' : fallback),
    off: code === 'writes_not_configured',
    pending: code === 'preset_write_pending',
    moved: code === 'version_moved',
  }
}

const RESTORE_TEXT: Record<string, string> = {
  preset_write_pending: 'The restore has not finished yet, and it may still run. Try again: a restore is not done twice.',
  version_moved: 'Another change came first. The preset is loaded again. Choose the version to restore again.',
  not_manual: 'Only a manual preset can be restored. Make a copy first.',
  version_not_found: 'There is no such version of this preset.',
  document_missing: 'The settings of that version are not in the store, so it cannot be restored.',
  cycle: 'This restore would make the preset follow itself or one of its own forks. Restore another version.',
  depth_exceeded: 'This restore would make a chain of forks that is at its longest. Restore another version.',
}

/** A failed restore: as `writeFailure`, with the restore's own words for its codes. */
export function restoreFailure(cause: unknown): WriteFailure {
  const failure = writeFailure(cause)
  const own = RESTORE_TEXT[problemCode(cause) ?? '']
  return own ? { ...failure, text: own } : failure
}

const FORK_TEXT: Record<string, string> = {
  preset_write_pending: 'The write has not finished yet, and it may still run. Try again: it is not done twice.',
  not_a_fork: 'This preset is not a fork. It has no base.',
  base_moved: 'The base has a newer version: check its changes and pull again.',
  cycle: 'A preset cannot follow itself or one of its own forks. Choose another base.',
  depth_exceeded: 'A chain of forks is at its longest. Fork a preset higher up the chain.',
  same_base: 'This preset already follows that base. Pull its changes instead.',
  base_not_found: 'There is no such base preset.',
  kind_mismatch: 'A filament preset and a process preset cannot follow each other. Choose a base of the same kind.',
}

/** Texts that name the key of `key_inherited` and `not_a_conflict`. */
function forkKeyText(code: string | null, key: string | null): string | null {
  if (key === null) return null
  if (code === 'key_inherited') return `The key ${key} comes from the base, so it cannot be removed. Set your own value, or detach the preset first.`
  if (code === 'not_a_conflict') return `The key ${key} is not a conflict of this pull. Load the preset again and check its changes.`
  return null
}

/** A failed fork, pull, detach or re-base, or an edit of a fork: as `writeFailure`, with the forks' own words for their codes. */
export function forkFailure(cause: unknown): WriteFailure {
  const failure = writeFailure(cause)
  const code = problemCode(cause)
  const own = forkKeyText(code, problemKey(cause)) ?? FORK_TEXT[code ?? '']
  return own ? { ...failure, text: own } : failure
}

const FROM_SYSTEM_TEXT: Record<string, string> = {
  preset_write_pending: 'The copy has not finished yet, and it may still run. Try again: it is not made twice.',
  system_preset_not_found: 'Bambu Studio on this server has no process of that name. Pick another one.',
  no_system_presets: 'This server has no Bambu Studio presets to copy from.',
}

/** A failed copy of a Bambu process, or a failed read of the list: as `writeFailure`, with the copy's own words for its codes. */
export function fromSystemFailure(cause: unknown): WriteFailure {
  const failure = writeFailure(cause)
  const code = problemCode(cause)
  if (code === 'invalid_input' && cause instanceof ApiError && cause.detail) return { ...failure, text: `The copy is not valid: ${cause.detail.replace(/\.$/, '')}.` }
  const own = FROM_SYSTEM_TEXT[code ?? '']
  return own ? { ...failure, text: own } : failure
}

/** A Bambu printer as `<model> <size> mm` (`Bambu Lab H2C 0.4 nozzle` is `H2C 0.4 mm`); any other name as it is. */
export function printerLabel(printer: string): string {
  const match = /^Bambu Lab (.+) (\d+(?:\.\d+)?) nozzle$/.exec(printer)
  return match ? `${match[1]} ${match[2]} mm` : printer
}

/** The printer models the printers name (`Bambu Lab H2C 0.4 nozzle` is `H2C`), once each, in their order; any other name as it is. */
export function printerModels(printers: string[]): string[] {
  return [...new Set(printers.map((printer) => /^Bambu Lab (.+) \d+(?:\.\d+)? nozzle$/.exec(printer)?.[1] ?? printer))]
}

/** The nozzle sizes the printers name, once each, smallest first. */
export function nozzleSizes(printers: string[]): string[] {
  const sizes = new Set(printers.map((printer) => /(\d+(?:\.\d+)?) nozzle$/.exec(printer)?.[1]).filter((size): size is string => size !== undefined))
  return [...sizes].sort((a, b) => Number(a) - Number(b))
}

/**
 * The tone of a fork that is behind and of a pull's conflict: the brand amber, which asks for a
 * look, apart from the red of a failure (`text-warn`).
 */
export const BEHIND_TONE = 'border-primary/50 text-primary'

/** How far behind its base a fork is, for the chip beside its name; null when it is not behind. */
export function behindText(row: Pick<PresetRow, 'behind' | 'changes'>): string | null {
  if (!row.behind) return null
  const changed = row.changes?.length ?? 0
  if (changed === 0) return 'Behind'
  return changed === 1 ? '1 change behind' : `${changed} changes behind`
}

/**
 * What is wrong with a commit message as typed, or null. An empty field (or one of only spaces)
 * is no message: the server writes the default one. The rules are the server's (`MESSAGE_MAX`,
 * `SUBJECT_MAX`, no NUL); a field that passes here is sent as typed.
 */
export function messageProblem(text: string): string | null {
  if (isBlank(text)) return null
  const length = charCount(text)
  if (length > MESSAGE_MAX) return `A commit message is at most ${MESSAGE_MAX} characters. It has ${length}.`
  if (text.includes('\0')) return 'A commit message cannot hold a NUL character. Take it out.'
  const subject = subjectOf(text)
  if (isBlank(subject)) return 'The first line, the summary, cannot be blank.'
  const subjectLength = charCount(subject)
  if (subjectLength > SUBJECT_MAX) return `The first line, the summary, is at most ${SUBJECT_MAX} characters. It has ${subjectLength}.`
  return null
}

/** The most characters a preset name holds, counted in code points as the server counts them. */
export const NAME_MAX = 200

/** A name cut to `NAME_MAX` code points, so a surrogate pair is never split. */
export const cutName = (name: string) => Array.from(name).slice(0, NAME_MAX).join('')

/**
 * A colour fork's default name: the colour before the name's last ` @` suffix (Bambu Studio's
 * `@<printer> <nozzle>`), else after the name. A name too long for `NAME_MAX` loses the end of
 * its own words; only a colour and suffix that alone exceed `NAME_MAX` lose their end.
 */
export function colourForkName(presetName: string, colour: string): string {
  const at = presetName.lastIndexOf(' @')
  const head = at === -1 ? presetName : presetName.slice(0, at)
  const tail = ` ${colour}${at === -1 ? '' : presetName.slice(at)}`
  return Array.from(head).slice(0, Math.max(0, NAME_MAX - Array.from(tail).length)).join('') + cutName(tail)
}

/** The message to send: none for an empty field. */
export const messageOf = (text: string): string | undefined => (isBlank(text) ? undefined : text)

export const SEND_PENDING_TEXT = 'The send has not finished yet, and it may still run. Wait a moment, then send again. If the first send finished, the second finds the preset in sync.'

/** A failed send again: as `writeFailure`, but a pending write reads as a send, not as a copy or an edit. */
export function sendFailure(cause: unknown): WriteFailure {
  const failure = writeFailure(cause)
  return failure.pending ? { ...failure, text: SEND_PENDING_TEXT } : failure
}

export const OUTCOME_TEXT: Record<MirrorOutcome, string> = {
  sent: 'Sent to Bambuddy.',
  failed: 'The send failed. See the reason with the preset.',
  busy: 'A send is running now. Wait a moment, then send again.',
  in_sync: 'Bambuddy already has this version.',
  pending: 'The send is queued. Bambuddy has not got this version yet.',
}

/** A preset can be sent again only when its last send failed or has not run. */
export const canSendAgain = (row: Pick<PresetRow, 'mirror'>) => row.mirror === 'failed' || row.mirror === 'pending'
