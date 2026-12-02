import { useId, useState, type FormEvent } from 'react'
import { PencilIcon, PlusIcon } from 'lucide-react'
import { ApiError } from '../../api/client'
import { SUMMARY_MAX, setSessionSummary, trimSummary, type FleetSession, type SessionSummary as Saved } from '../../api/fleet'
import { formatFullTime, timeAgo } from '../../lib/format'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { sessionLabel } from './fleetView'

/**
 * #8613 — a session's summary on its Fleet row: what the session says it works on, which it
 * sets itself through fleet chat (`fleet_set_summary`). The person who owns the session edits
 * or clears it here (core's `PUT /api/v1/fleet/sessions/{id}/summary`). The text is a
 * session's own words: it is rendered as text, never as markup.
 */
export function SessionSummary({ session, onSaved }: { session: FleetSession; onSaved: (saved: Saved) => void }) {
  const label = sessionLabel(session)
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const counterId = useId()

  const close = () => {
    setDraft(null)
    setError(undefined)
  }

  const save = (text: string) => {
    setSaving(true)
    setError(undefined)
    setSessionSummary(session.session_id, text)
      .then((saved) => {
        onSaved(saved)
        close()
      })
      .catch((cause: unknown) => setError(refusal(cause)))
      .finally(() => setSaving(false))
  }

  if (draft === null) {
    return session.summary ? (
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p aria-label="Summary" className="leading-relaxed break-words whitespace-pre-line">
            {session.summary}
          </p>
          {session.summary_updated_at && (
            <span className="text-xs text-muted-foreground" title={formatFullTime(Date.parse(session.summary_updated_at))}>
              Updated {timeAgo(session.summary_updated_at)}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Edit the summary of session ${label}`}
          title="Edit summary"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          onClick={() => setDraft(session.summary ?? '')}
        >
          <PencilIcon aria-hidden="true" />
        </Button>
      </div>
    ) : (
      <div>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Add a summary to session ${label}`}
          className="-ml-2 text-muted-foreground hover:text-foreground"
          onClick={() => setDraft('')}
        >
          <PlusIcon aria-hidden="true" />
          Add summary
        </Button>
      </div>
    )
  }

  const text = trimSummary(draft)
  const count = [...text].length
  const over = count > SUMMARY_MAX
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!over && !saving) save(text)
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <Textarea
        aria-label={`Summary of session ${label}`}
        aria-describedby={counterId}
        aria-invalid={over || undefined}
        value={draft}
        rows={3}
        autoFocus
        placeholder="What this session works on, in a sentence or two"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            close()
          }
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={over || saving} aria-busy={saving}>
          {saving && <Spinner />}
          Save summary
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={close} disabled={saving}>
          Cancel
        </Button>
        {session.summary && (
          <Button type="button" variant="ghost" size="sm" onClick={() => save('')} disabled={saving}>
            Clear summary
          </Button>
        )}
        <span id={counterId} className={cn('ml-auto text-xs tabular-nums', over ? 'text-warn' : 'text-muted-foreground')}>
          {count} of {SUMMARY_MAX} characters
        </span>
      </div>
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
    </form>
  )
}

function refusal(cause: unknown): string {
  if (cause instanceof ApiError && cause.status === 404) return 'Only the session’s owner can change its summary, or the session no longer exists.'
  if (cause instanceof ApiError && cause.status === 422) return `The summary was not saved: ${cause.detail || 'it must be plain text.'}`
  return `Could not save the summary: ${cause instanceof Error ? cause.message : String(cause)}`
}
