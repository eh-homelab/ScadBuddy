import type { Owner } from '../sessions/protocol.js'
import type { WorkspaceFiles } from '../workspace/store.js'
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

/** The text the model gets after the message: where the attached images are, then `context`. */
export function withAttachmentNote(context: string | undefined, attached: readonly ResolvedAttachment[] | undefined): string | undefined {
  if (!attached?.length) return context
  const paths = attached.map((a) => attachmentPath(a.blob.name)).join(', ')
  const note = `The images attached to this message are also files of the session's workspace and working directory: ${paths}.`
  return context ? `${note}\n\n${context}` : note
}

/** `withAttachmentNote` when `store` writes the files (`AttachmentsWithFiles`), else `context` as it is. */
export function attachmentContext(
  store: Attachments | undefined,
  context: string | undefined,
  attached: readonly ResolvedAttachment[] | undefined,
): string | undefined {
  return store instanceof AttachmentsWithFiles ? withAttachmentNote(context, attached) : context
}

/**
 * The staged attachments, whose `claim` also writes each image to the session's workspace
 * (`attachmentPath`). The two run apart: a refused write keeps the blob copy, and a failed
 * claim still writes the files. Either failure rejects the claim, naming what failed.
 */
export class AttachmentsWithFiles implements Attachments {
  readonly #inner: Attachments
  readonly #files: Pick<WorkspaceFiles, 'write'>
  constructor(inner: Attachments, files: Pick<WorkspaceFiles, 'write'>) {
    this.#inner = inner
    this.#files = files
  }

  put(owner: Owner, image: UserImage): Promise<AttachmentView> {
    return this.#inner.put(owner, image)
  }

  resolve(owner: Owner, refs: readonly AttachmentRef[]): Promise<ResolvedAttachment[]> {
    return this.#inner.resolve(owner, refs)
  }

  async claim(sessionId: string, owner: Owner, attachments: readonly ResolvedAttachment[]): Promise<void> {
    if (attachments.length === 0) return
    const ws = { kind: 'session' as const, sessionId }
    const [claimed, ...written] = await Promise.allSettled([
      this.#inner.claim(sessionId, owner, attachments),
      ...attachments.map((a) =>
        this.#files.write(ws, attachmentPath(a.blob.name), a.blob.bytes, {
          mediaType: a.blob.mediaType,
          source: { kind: 'attachment', attachment: a.id },
        }),
      ),
    ])
    const failed = [
      ...(claimed?.status === 'rejected' ? [`the blobs: ${reason(claimed.reason)}`] : []),
      ...written.flatMap((w, i) => (w.status === 'rejected' ? [`${attachmentPath(attachments[i]!.blob.name)}: ${reason(w.reason)}`] : [])),
    ]
    if (failed.length) throw new Error(`attachments not all moved: ${failed.join('; ')}`)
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
