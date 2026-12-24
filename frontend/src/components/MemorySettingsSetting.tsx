import { useState, type FormEvent } from 'react'
import { api, ApiError } from '../api/client'
import { useAsync } from '../lib/useAsync'
import { LabeledInput, SaveFooter, SettingBody, SettingCard, SwitchField } from './settings/form'

/**
 * Automatic Hindsight memory's recall, stored by the agent service
 * (`/api/v1/ai/settings/memory`): whether memories are added to a message at all (#11559, on
 * by default), and the longest query they are recalled with, in characters (the Claude Code
 * Hindsight plugin's `recallMaxQueryChars`, 800 by default, 0 for no cut). Every turn reads
 * both, so a change applies to the next message.
 *
 * Hidden when the agent service or its database is not there, like the other assistant
 * settings. Save is user-only.
 */
export function MemorySettingsSetting() {
  const settings = useAsync(() => api.getMemorySettings(), [])
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [chars, setChars] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  if (settings.error || !settings.data) return null
  const current = settings.data
  const charsText = chars ?? String(current.recall_max_query_chars)
  const recall = enabled ?? current.recall_enabled
  const enabledChanged = recall !== current.recall_enabled
  // The limit cannot be edited while recall is off, so an unsaved edit to it is not sent then.
  const charsChanged = recall && Number(charsText) !== current.recall_max_query_chars
  const changed = enabledChanged || charsChanged

  async function save(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      settings.setData(
        await api.putMemorySettings({
          ...(enabledChanged ? { recall_enabled: recall } : {}),
          ...(charsChanged ? { recall_max_query_chars: Number(charsText) } : {}),
        }),
      )
      setEnabled(null)
      setChars(null)
      setSaved(true)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.detail : 'Could not save the memory setting')
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingCard title="Hindsight memory">
      <form className="contents" onSubmit={(event) => void save(event)}>
        <SettingBody className="space-y-3">
          <SwitchField
            label="Add memories to my messages"
            checked={recall}
            onCheckedChange={setEnabled}
            describedBy="memory-recall-help"
          />
          <p id="memory-recall-help" className="text-xs text-muted-foreground">
            With a <code>hindsight</code> plugin enabled, the assistant looks up memories for each message and adds the
            closest ones to it. Off, it adds none: conversations are still saved to memory, and the assistant can
            still search it with the plugin&apos;s tools. Memories already added to a conversation stay in it.
          </p>
          <LabeledInput
            label="Recall query limit (characters)"
            type="number"
            inputMode="numeric"
            min={0}
            max={current.max}
            step={1}
            required
            disabled={!recall}
            value={charsText}
            onChange={(event) => setChars(event.target.value)}
            className="w-36"
            aria-describedby="memory-settings-help"
          />
          <p id="memory-settings-help" className="text-xs text-muted-foreground">
            Each message is recalled against the bank using its first this many characters, as the Claude Code
            Hindsight plugin does (<code>recallMaxQueryChars</code>). {current.default} is the default; 0 sends the
            whole message. The bank has its own limit in tokens (<code>HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS</code>,
            500 by default): a query it still finds too long is retried once, shorter. Changes apply from the next
            message.
          </p>
        </SettingBody>
        <SaveFooter
          saving={saving}
          disabled={!changed}
          saved={saved && !changed ? 'Saved. The next message uses it.' : null}
          error={error}
        />
      </form>
    </SettingCard>
  )
}
