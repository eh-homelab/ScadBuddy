import { useState, type FormEvent, type KeyboardEvent } from 'react'
import { PencilIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { MESSAGE_MAX, type QueuedEntry } from '../../agent/chat/protocol'
import { SentImages } from './SentImages'
import { TagScanChip } from './TagScanChip'
import { Tip } from './Tip'

/**
 * #6386 — the messages sent while a turn runs, below it, oldest first: each waits to run
 * as its own turn once the turns before it end. Drawn as a user message not yet sent (a
 * dashed outline, not the filled bubble), marked "Queued". Until it starts, its sender
 * may give it new words or remove it; the agent's next `session.queue` event is what
 * changes the list, and a message that starts leaves it for the transcript.
 */
export function QueuedMessages({
  entries,
  sessionId,
  canChange,
  refusals,
  onRemove,
  onEdit,
}: {
  entries: QueuedEntry[]
  sessionId: string
  /** The viewer may send to the session, so may change its queue. */
  canChange: boolean
  /** Per entry, how many removes or edits of it the agent refused (`error` events naming it). */
  refusals: Record<string, number>
  /** False when the change was not sent (the agent is unreachable and too much waits). */
  onRemove: (id: string) => boolean
  onEdit: (id: string, text: string) => boolean
}) {
  if (entries.length === 0) return null
  return (
    <ol aria-label="Queued messages" className="space-y-2">
      {entries.map((entry, index) => (
        <QueuedMessage
          key={entry.id}
          entry={entry}
          next={index === 0}
          sessionId={sessionId}
          canChange={canChange}
          refused={refusals[entry.id] ?? 0}
          onRemove={() => onRemove(entry.id)}
          onEdit={(text) => onEdit(entry.id, text)}
        />
      ))}
    </ol>
  )
}

function QueuedMessage({
  entry,
  next,
  sessionId,
  canChange,
  refused,
  onRemove,
  onEdit,
}: {
  entry: QueuedEntry
  next: boolean
  sessionId: string
  canChange: boolean
  refused: number
  onRemove: () => boolean
  onEdit: (text: string) => boolean
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(entry.text)
  /**
   * The entry's refusal count when Remove was sent. The buttons wait until the next
   * `session.queue` drops the entry, or until the agent refuses this remove (the entry
   * stays), so they work again.
   */
  const [removingAt, setRemovingAt] = useState<number | undefined>(undefined)
  const removing = removingAt === refused
  /**
   * New words sent, shown dimmed while the entry still has the words they replace (`from`):
   * until a `session.queue` carries them, or any other change of the entry, or until the
   * agent refuses the edit (the old words stay).
   */
  const [saved, setSaved] = useState<{ text: string; from: string; at: number } | undefined>(undefined)
  const saving = saved !== undefined && saved.at === refused && entry.text === saved.from
  const shown = saving ? saved.text : entry.text
  const label = next ? 'Queued, runs next' : 'Queued'

  const startEditing = () => {
    setDraft(shown)
    setEditing(true)
  }
  const save = (event?: FormEvent) => {
    event?.preventDefault()
    const text = draft.trim()
    if (!text) return
    // The agent trims the words too: a change of surrounding white space only sends nothing.
    if (text !== entry.text && onEdit(text)) setSaved({ text, from: entry.text, at: refused })
    setEditing(false)
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setEditing(false)
    } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      save(event)
    }
  }

  return (
    <li
      data-feed-item="queued"
      aria-label={`${label}: ${shown}`}
      aria-busy={removing || saving}
      className={`ml-8 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-[13px] ${removing ? 'opacity-50' : ''}`}
    >
      <div className="mb-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
        <span className="min-w-0 flex-1">
          {entry.author.kind !== 'browser' && `${entry.author.label}, `}
          {label}
        </span>
        {canChange && !editing && (
          <>
            <Tip content="Edit before it runs">
              <Button variant="ghost" size="icon-xs" aria-label="Edit queued message" disabled={removing || saving} onClick={startEditing}>
                <PencilIcon />
              </Button>
            </Tip>
            <Tip content="Remove from the queue">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Remove queued message"
                // While an edit is saving too: both wait on the entry's one refusal count.
                disabled={removing || saving}
                onClick={() => {
                  if (onRemove()) setRemovingAt(refused)
                }}
              >
                <XIcon />
              </Button>
            </Tip>
          </>
        )}
      </div>
      {entry.images && <SentImages images={entry.images} sessionId={sessionId} />}
      {entry.tagScans && entry.tagScans.length > 0 && (
        <ul aria-label="Tag scans queued" className="mb-1 flex flex-wrap gap-1.5">
          {entry.tagScans.map((scan) => (
            <li key={scan.id}>
              <TagScanChip scan={scan} />
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <form onSubmit={save} className="space-y-1.5">
          <Textarea
            aria-label="Queued message"
            value={draft}
            autoFocus
            maxLength={MESSAGE_MAX}
            rows={2}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKey}
            className="max-h-48 min-h-14 resize-none text-[13px] md:text-[13px]"
          />
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!draft.trim()}>
              Save
            </Button>
          </div>
        </form>
      ) : (
        <p className={`whitespace-pre-wrap ${saving ? 'text-muted-foreground' : 'text-foreground/80'}`}>
          {shown}
          {saving && <span className="ml-1.5 text-[11px] text-muted-foreground">Saving…</span>}
        </p>
      )}
    </li>
  )
}
