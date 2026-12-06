import { ApiError } from '../../api/client'
import { charCount, isBlank, MESSAGE_MAX, problemCode, subjectOf, SUBJECT_MAX, type MirrorOutcome, type PresetRow } from '../../api/filamentPresets'

/** What a failed write says, and what the page does about it. */
export interface WriteFailure {
  text: string
  /** The server has no writes yet (503 `writes_not_configured`): offer no retry. */
  off: boolean
  /** 503 `preset_write_pending`: the write may still run, so it goes again (a copy, an edit or a restore with the same key and body). */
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

/** Texts that name what the server refused: the key of `key_refused`, the detail of `invalid_input`. */
function refusal(code: string | null, key: string | null, detail: string): string | null {
  if (code === 'key_refused' && key !== null) return `The key ${key} is not allowed in this edit. Change it or take it out.`
  if (code === 'invalid_input' && detail) return `The change is not valid: ${detail}.`
  return null
}

export function writeFailure(cause: unknown): WriteFailure {
  const code = problemCode(cause)
  const own = code ? TEXT[code] : undefined
  const extra = cause instanceof ApiError ? (cause.problem as unknown as { key?: unknown }) : {}
  const refusedKey = typeof extra.key === 'string' ? extra.key : null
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
}

/** A failed restore: as `writeFailure`, with the restore's own words for its codes. */
export function restoreFailure(cause: unknown): WriteFailure {
  const failure = writeFailure(cause)
  const own = RESTORE_TEXT[problemCode(cause) ?? '']
  return own ? { ...failure, text: own } : failure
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
