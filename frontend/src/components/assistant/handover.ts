import type { BrowserDraft } from '../../agent/chat/browserDraft'
import type { PreparedImage } from '../../agent/chat/images'
import type { TagScanRef } from '../../agent/chat/protocol'
import type { TagReadView } from '../../api/tagReads'

/**
 * #1866 — an image waiting in the composer to go with the next message: uploaded when it
 * was attached (#1941), so the message sends `id`; `image` is kept for the caps and the
 * thumbnail.
 */
export interface Attached {
  key: number
  name: string
  image: PreparedImage
  id: string
}

/**
 * #7905 — a tag scan waiting in the composer: core's read id, the read when its source answered
 * it, and its tag's id when core named one.
 */
export interface AttachedScan {
  key: number
  ref: TagScanRef
  view?: TagReadView
  tagId?: string
}

/**
 * #11491 — what the chat takes with it between the panel and its own window: the session on
 * screen (null for a new chat) and what the composer holds unsent. The transcript is not in
 * it: attaching the session replays that.
 */
export interface ChatHandover {
  sessionId: string | null
  draft: string
  images: Attached[]
  scans: AttachedScan[]
  /** #7027 — a new chat's browser options, which go with its first message. */
  browser: BrowserDraft
}

const copyBlob = (blob: Blob): Blob => new Blob([blob], { type: blob.type })
const copyJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * A handover made by another window, copied into this one's own objects. Holding the other
 * window's would keep all of it in memory for as long as this page lives, closed or not.
 */
export function copyHandover(from: ChatHandover): ChatHandover {
  return {
    sessionId: from.sessionId,
    draft: from.draft,
    images: Array.from(from.images, ({ key, name, id, image }) => ({
      key,
      name,
      id,
      image: {
        mediaType: image.mediaType,
        blob: copyBlob(image.blob),
        preview: { mediaType: image.preview.mediaType, blob: copyBlob(image.preview.blob) },
      },
    })),
    scans: copyJson(from.scans),
    browser: copyJson(from.browser),
  }
}
