import { useState, type FormEvent } from 'react'
import { USER_ONLY } from '../agent/dom'
import { api, ApiError } from '../api/client'
import { useAsync } from '../lib/useAsync'
import { LabeledInput, SaveFooter, SettingBody, SettingCard } from './settings/form'
import { Button } from './ui/button'

/**
 * How many MCP connections one caller (an access token, or a client address while
 * tokens are off) may keep open at once, stored by the agent service
 * (`/api/v1/ai/settings/mcp-sessions`). Each Claude Code window is one connection,
 * and one left without a goodbye stays open until it has been idle for an hour.
 *
 * Hidden when the agent service or its database is not there. Save is user-only, as
 * every MCP access setting is.
 */
export function McpSessionLimitSetting() {
  const limit = useAsync(() => api.getMcpSessionLimit(), [])
  const [text, setText] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)

  if (limit.error || !limit.data) return null
  const current = limit.data
  const shown = text ?? String(current.max_sessions_per_caller)
  const changed = Number(shown) !== current.max_sessions_per_caller

  async function send(max: number | null, done: string) {
    setSaving(true)
    setError(null)
    setSaved(null)
    try {
      limit.setData(await api.putMcpSessionLimit(max))
      setText(null)
      setSaved(done)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.detail : 'Could not save the limit')
    } finally {
      setSaving(false)
    }
  }

  function save(event: FormEvent) {
    event.preventDefault()
    void send(Number(shown), 'Saved. New connections use this limit.')
  }

  return (
    <SettingCard title="Connections per caller">
      <form className="contents" onSubmit={save}>
        <SettingBody className="space-y-3">
          <LabeledInput
            label="Open connections per caller"
            type="number"
            inputMode="numeric"
            min={1}
            max={current.max}
            step={1}
            required
            value={shown}
            onChange={(event) => {
              setText(event.target.value)
              setSaved(null)
            }}
            className="w-36"
            aria-describedby="mcp-sessions-help"
          />
          <p id="mcp-sessions-help" className="text-xs text-muted-foreground">
            Each MCP client window, such as one Claude Code session, holds one connection. A caller is one access
            token, or one address while tokens are off. A connection with no request for an hour closes by itself.
            The most is {current.max}, the limit for all callers together.{' '}
            {current.stored
              ? `The default is ${current.default}.`
              : `This is the default, ${current.default}, set where ScadBuddy is deployed.`}
          </p>
        </SettingBody>
        <SaveFooter saving={saving} disabled={!changed} saved={saved && !changed ? saved : null} error={error}>
          {current.stored && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void send(null, `Saved. New connections use the default, ${current.default}.`)}
              {...USER_ONLY}
            >
              Use the default
            </Button>
          )}
        </SaveFooter>
      </form>
    </SettingCard>
  )
}
