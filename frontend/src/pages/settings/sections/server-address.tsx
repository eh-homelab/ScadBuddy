import { Input } from '@/components/ui/input'
import { useSettingsAgentField } from '../agentFields'
import { FieldRow } from '../controls'
import { docOf } from '../fields'
import { FieldBadge, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'server-address'
export const group: GroupId = 'system'
export const page = 'server-address'
export const title = 'Server address'
export const order = 10
export const fieldIds = { public_url: 'public-url', device_away_url: 'device-away-url' } as const

/**
 * `public_url`: the address that links leaving the browser use, Bambuddy's among them.
 * `device_away_url` (#8709): the address a paired phone tries away from home.
 */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  const { value, setField, errors } = form
  useSettingsAgentField('public_url', {
    value: () => value('public_url'),
    set: (next) => setField('public_url', next),
  })
  return (
    <SavedSection
      form={form}
      id={id}
      title={title}
      description="ScadBuddy's address for links that leave the browser: Bambuddy's sidebar entry, payments, sign-in, the customer mail and the filament labels use it."
    >
      <FieldRow
        id="public-url"
        {...docOf(form.settings, 'public_url')}
        badge={<FieldBadge form={form} name="public_url" />}
        error={errors.public_url}
      >
        <Input
          id="public-url"
          type="url"
          value={value('public_url')}
          onChange={(event) => setField('public_url', event.target.value)}
          placeholder="https://scadbuddy.internal.example"
          className="sb-num"
        />
      </FieldRow>
      <FieldRow id="device-away-url" {...docOf(form.settings, 'device_away_url')} error={errors.device_away_url}>
        <Input
          id="device-away-url"
          type="url"
          value={value('device_away_url')}
          onChange={(event) => setField('device_away_url', event.target.value)}
          placeholder="https://scadbuddy.example.com"
          className="sb-num"
        />
      </FieldRow>
    </SavedSection>
  )
}
