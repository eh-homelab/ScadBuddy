import { ApiError } from '../../api/client'
import { charCount, isBlank, MESSAGE_MAX, problemCode, subjectOf, SUBJECT_MAX, type MirrorOutcome, type PresetDeleted, type PresetDetail, type PresetRow, type PresetUsedBy } from '../../api/filamentPresets'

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

/** Words joined as a list is read: `a`, `a and b`, `a, b and c`. */
const listed = (words: string[]) => (words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`)

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/**
 * #10123 — why a preset cannot be deleted, from the page's counts, and what to do; null when nothing uses it. A type, a
 * spool or an AMS slot moves to another preset; a remembered print choice is changed (#10158); an open order quote's item
 * is requoted or closed (#10158); a fork is detached or deleted. The last step says "first".
 */
export function inUseText(preset: Pick<PresetDetail, 'used_by_types' | 'used_by_spools' | 'used_by_slots' | 'used_by_choices' | 'used_by_quotes' | 'forks'>): string | null {
  const all: [number, string][] = [
    [preset.used_by_types, 'type'],
    [preset.used_by_spools, 'spool'],
    [preset.used_by_slots ?? 0, 'AMS slot'],
  ]
  const bindings = all.filter(([n]) => n > 0)
  // A core without #10158 answers neither count; each then counts as none.
  const choices = preset.used_by_choices ?? 0
  const quotes = preset.used_by_quotes ?? 0
  const forks = preset.forks.length
  const parts = [
    ...bindings.map(([n, one]) => counted(n, one)),
    ...(choices > 0 ? [counted(choices, 'remembered print choice')] : []),
    ...(quotes > 0 ? [counted(quotes, 'open order quote')] : []),
    ...(forks > 0 ? [counted(forks, 'fork')] : []),
  ]
  if (parts.length === 0) return null
  const moves = bindings.reduce((sum, [n]) => sum + n, 0)
  const the = (n: number, one: string) => (n === 1 ? `the ${one}` : `the ${n} ${one}s`)
  const onlyBindings = parts.length === bindings.length
  const steps = [
    moves > 0 && (onlyBindings ? `Move ${moves === 1 ? 'it' : 'them'} to another preset` : `Move ${listed(bindings.map(([n, one]) => the(n, one)))} to another preset`),
    choices > 0 && `Change ${the(choices, 'remembered choice')}`,
    quotes > 0 && `Requote or close ${quotes === 1 ? "the quote's order item" : "the quotes' order items"}`,
    forks > 0 && `Detach or delete ${forks === 1 ? 'the fork' : 'the forks'}`,
  ].filter((step): step is string => typeof step === 'string')
  return `In use by ${listed(parts)}. ${steps.map((step, i) => (i === steps.length - 1 ? `${step} first.` : `${step}.`)).join(' ')}`
}

/** #10123 — what a `preset_in_use` problem's `used_by` names, one by one. */
function usedByText(used: Partial<PresetUsedBy> | undefined): string {
  const parts = [
    ...(used?.types ?? []).map((one) => `type ${one.code}`),
    ...(used?.spools ?? []).map((one) => `spool #${one.number}`),
    ...(used?.slots ?? []).map((one) => `AMS slot ${one.ams_id}/${one.tray_id}`),
    ...(used?.forks ?? []).map((one) => `fork ${one.ref}`),
    ...(used?.choices ?? []).map((one) =>
      one.library_file_id != null ? `the remembered print choices of library file ${one.library_file_id}` : `the remembered print choices of template ${one.template ?? one.subject}`,
    ),
  ]
  const quotes = used?.quotes?.length ?? 0
  if (quotes > 0) parts.push(quotes === 1 ? 'a quote of an open order item' : `${quotes} quotes of open order items`)
  return parts.length === 0 ? 'Something uses this preset now. Nothing was deleted.' : `Something uses this preset now: ${parts.join(', ')}. Nothing was deleted.`
}

const DELETE_TEXT: Record<string, string> = {
  preset_write_pending: 'The delete has not finished yet, and it may still run. Try again: it is not done twice.',
  version_moved: 'Another change came first. The preset is loaded again. Check it, then delete it again.',
  preset_busy: 'Another change that uses presets is running now. Try again in a moment.',
  mirror_busy: 'Bambuddy is taking a send of presets now. Try again in a moment.',
}

/**
 * #10123 — a failed delete: as `writeFailure`, with the delete's own words. A preset something
 * uses now counts as moved, so the page closes the confirm, says what uses it and reads it again.
 */
export function deleteFailure(cause: unknown): WriteFailure {
  const failure = writeFailure(cause)
  const code = problemCode(cause)
  if (code === 'preset_in_use') {
    const used = cause instanceof ApiError ? ((cause.problem as unknown as { used_by?: Partial<PresetUsedBy> }).used_by ?? undefined) : undefined
    return { ...failure, text: usedByText(used), moved: true }
  }
  if (code === 'bambuddy_failed') {
    const detail = cause instanceof ApiError ? cause.detail.replace(/\.$/, '') : ''
    return { ...failure, text: `Bambuddy did not delete its copy, so nothing was deleted${detail ? `: ${detail}` : ''}.` }
  }
  const own = DELETE_TEXT[code ?? '']
  return own ? { ...failure, text: own } : failure
}

/** #10123 — what a delete did with the preset's Bambuddy copy, as a sentence; empty when it had none. */
export function deletedCopyText(bambuddy: PresetDeleted['bambuddy']): string {
  if (bambuddy === 'deleted') return 'Its copy in Bambuddy was deleted too.'
  if (bambuddy === 'gone') return 'Bambuddy no longer had its copy.'
  if (bambuddy === 'left') return 'Its copy stays in Bambuddy, as no Bambuddy is set up here. An import of Bambuddy presets does not bring it back.'
  return ''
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
