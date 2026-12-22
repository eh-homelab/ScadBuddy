import { event, type Owner, type ServerEvent } from '../sessions/protocol.js'
import { WorkspaceError, type WorkspaceFiles } from '../workspace/store.js'
import type { AttachmentRef, Attachments, AttachmentView, ResolvedAttachment } from './store.js'
import type { UserImage } from '../sessions/images.js'

// #8360: a claimed attachment is a file of the session's workspace too, at
// `attachments/<name>` (`<sha256>.<ext>`, the name of its `ai_session_blobs` copy, which the
// transcript reloads). A plain directory, not a dot-directory, so the session directory's
// placement and pull bring it in and Read, Glob, Grep and a sandboxed Bash find it.

/** The workspace directory a turn's attachments are written to. */
export const ATTACHMENTS_DIR = 'attachments'

/** Where attachment `name` is in the session's workspace. */
export function attachmentPath(name: string): string {
  return `${ATTACHMENTS_DIR}/${name}`
}

/** Each attachment once by its workspace path: the same image attached twice is one file. */
function byPath(attached: readonly ResolvedAttachment[]): Map<string, ResolvedAttachment> {
  return new Map(attached.map((a) => [attachmentPath(a.blob.name), a]))
}

/** The text the model gets after the message: where the attached images are, then `context`. */
export function withAttachmentNote(context: string | undefined, attached: readonly ResolvedAttachment[] | undefined): string | undefined {
  if (!attached?.length) return context
  const paths = [...byPath(attached).keys()].join(', ')
  const note =
    `The images attached to this message are also written to the session's workspace and working directory: ${paths}. ` +
    'A path that is not there could not be written to the workspace (its caps, or a failed write); the image itself is in this message.'
  return context ? `${note}\n\n${context}` : note
}

/** `withAttachmentNote` when `store` writes the files (`Attachments.writeFiles`), else `context` as it is. */
export function attachmentContext(
  store: Attachments | undefined,
  context: string | undefined,
  attached: readonly ResolvedAttachment[] | undefined,
): string | undefined {
  return store?.writeFiles ? withAttachmentNote(context, attached) : context
}

/**
 * `store.writeFiles` before a send to a session that exists, so the turn's first file tool
 * finds the files; a failure is logged, and `claim` tries the writes again. It writes only
 * once `maySend` passes, so a principal the send refuses writes nothing; that refusal is
 * left to the send. A refusal that `send` makes after `maySend` (a blank message, a busy
 * flow call, a restart) keeps the files written (#11236): they are the caller's own images
 * in a session it may send to, as an upload to its Files would be, within the workspace's
 * caps, and a send again finds them at their paths and writes no second copy.
 */
export async function writeBeforeSend(
  store: Attachments | undefined,
  maySend: () => Promise<void>,
  sessionId: string,
  owner: Owner,
  attached: readonly ResolvedAttachment[] | undefined,
  log: (message: string) => void,
): Promise<void> {
  if (!store?.writeFiles || !attached?.length) return
  if (!(await maySend().then(() => true, () => false))) return
  await store.writeFiles(sessionId, owner, attached).catch((err: unknown) => {
    log(`session ${sessionId}: could not write its attachments before the send: ${reason(err)}`)
  })
}

/** Hands a session's committed events to its followers (`EventLog.committed`), as the panel's upload does. */
export type CommittedEvents = (sessionId: string, events: readonly ServerEvent[], seqs: readonly number[]) => void

/**
 * The staged attachments, whose `claim` also writes each image to the session's workspace
 * (`attachmentPath`, `writeFiles`), each write with its `workspace.file` event, so the panel's
 * Files list reads again. The two run apart: a refused write keeps the blob copy, and a failed
 * claim still writes the files. Either failure rejects the claim, naming what failed. A write
 * never replaces a file at its path: an image written before (`writeBeforeSend`, or an earlier
 * message), or a file the model changed there, stays as it is. A conflict with no file at the
 * path is a file or directory in its way (a plain file named `attachments`), and fails (#11236).
 */
export class AttachmentsWithFiles implements Attachments {
  readonly #inner: Attachments
  readonly #files: Pick<WorkspaceFiles, 'write' | 'stat'>
  readonly #committed: CommittedEvents | undefined
  constructor(inner: Attachments, files: Pick<WorkspaceFiles, 'write' | 'stat'>, committed?: CommittedEvents) {
    this.#inner = inner
    this.#files = files
    this.#committed = committed
  }

  put(owner: Owner, image: UserImage): Promise<AttachmentView> {
    return this.#inner.put(owner, image)
  }

  resolve(owner: Owner, refs: readonly AttachmentRef[]): Promise<ResolvedAttachment[]> {
    return this.#inner.resolve(owner, refs)
  }

  async claim(sessionId: string, owner: Owner, attachments: readonly ResolvedAttachment[]): Promise<void> {
    if (attachments.length === 0) return
    const [claimed, written] = await Promise.allSettled([this.#inner.claim(sessionId, owner, attachments), this.writeFiles(sessionId, owner, attachments)])
    const failed = [
      ...(claimed.status === 'rejected' ? [`the blobs: ${reason(claimed.reason)}`] : []),
      ...(written.status === 'rejected' ? [reason(written.reason)] : []),
    ]
    if (failed.length) throw new Error(`attachments not all moved: ${failed.join('; ')}`)
  }

  async writeFiles(sessionId: string, owner: Owner, attachments: readonly ResolvedAttachment[]): Promise<void> {
    const ws = { kind: 'session' as const, sessionId }
    const committed = this.#committed
    const files = [...byPath(attachments)]
    const written = await Promise.allSettled(
      files.map(([path, a]) =>
        this.#files.write(ws, path, a.blob.bytes, {
          mediaType: a.blob.mediaType,
          source: { kind: 'attachment', attachment: a.id },
          // "Must not exist yet": a file at the path stays (a conflict, which is no failure here).
          expectedSha256: null,
          ...(committed
            ? {
                log: {
                  events: (file) => [
                    event({ type: 'workspace.file', sessionId, path: file.path, change: 'uploaded', by: owner, size: file.size, mediaType: file.mediaType, sha256: file.sha256 }),
                  ],
                  committed: (events, seqs) => committed(sessionId, events, seqs),
                },
              }
            : {}),
        }),
      ),
    )
    const failed = await Promise.all(
      written.map(async (w, i) => {
        if (w.status === 'fulfilled') return undefined
        const path = files[i]![0]
        if (!(w.reason instanceof WorkspaceError && w.reason.code === 'conflict')) return `${path}: ${reason(w.reason)}`
        const there = await this.#files.stat(ws, path).then(
          (file) => (file ? undefined : 'a file or directory is in the way of this path'),
          (err: unknown) => `could not read what is at this path: ${reason(err)}`,
        )
        return there && `${path}: ${there}`
      }),
    )
    const named = failed.filter((f): f is string => f !== undefined)
    if (named.length) throw new Error(named.join('; '))
  }

  remove(owner: Owner, id: string): Promise<boolean> {
    return this.#inner.remove(owner, id)
  }

  sweep(): Promise<number> {
    return this.#inner.sweep()
  }

  startSweeper(everyMs: number, options?: { log?: (message: string) => void }): () => void {
    return this.#inner.startSweeper(everyMs, options)
  }
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
