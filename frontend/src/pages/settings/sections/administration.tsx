import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { SwitchField } from '../../../components/settings/form'
import { NEW_TAB } from '../../../lib/embed'
import { safeHttpUrl } from '../../../lib/safeUrl'
import { FieldRow } from '../controls'
import { docOf } from '../fields'
import { Advanced, RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import {
  ACTIVITY_REPAIR,
  ACTIVITY_TTL,
  CREDENTIAL_RETENTION,
  FLEET_UPLOAD_AGE,
  FLEET_UPLOAD_BYTES,
  fieldsOf,
  personAlsoValue,
} from '../values'

/** #9412 — the callers `person_routes_also_allow` may name, with the switch that names each. */
const PERSON_ALSO = [
  { entry: 'delegated', label: "The assistant's browser, for its person" },
  { entry: 'write_token', label: 'A write access token, for its person' },
  { entry: 'anonymous', label: 'A browser that is not signed in, acting as you' },
] as const

/** #9444 — the front door's text settings, each with an example of its value. */
const FRONT_DOOR_TEXT = [
  { name: 'front_door_issuer', placeholder: 'scadbuddy.sso.example.com' },
  { name: 'front_door_audience', placeholder: 'scadbuddy.sso.example.com' },
  {
    name: 'front_door_jwks_url',
    placeholder: 'https://authenticate.sso.example.com/.well-known/pomerium/jwks.json',
  },
] as const

export const id = 'administration'
export const group: GroupId = 'system'
export const page = 'administration'
export const title = 'Administration'
export const order = 20
/** Shown here read-only; the form does not save it. */
export const keys = ['person_routes_anonymous_as'] as const

export const fieldIds = {
  activity_follow: 'activity-follow',
  activity_ttl_seconds: 'activity-ttl',
  activity_repair_window_seconds: 'activity-repair',
  service_credential_retention_days: 'credential-retention',
  fleet_uploads_max_age_days: 'fleet-upload-age',
  fleet_uploads_max_total_bytes: 'fleet-upload-bytes',
} as const

/**
 * Who the activity bell follows, how long activity and ended service credentials are kept
 * (#8539), whether fleetd uploads session files (#8612) and how long they are kept (#9617), who else passes the fleet person routes
 * (#9412), whom the front door signs in (#9444), and the Temporal UI (#668).
 */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  const { value, setField, errors } = form
  const temporalUi = safeHttpUrl(form.settings.temporal_ui_url)
  const personAlso = value('person_routes_also_allow').split(',').filter(Boolean)
  const setPersonAlso = (entry: string, on: boolean) =>
    setField(
      'person_routes_also_allow',
      personAlsoValue(on ? [...personAlso, entry] : personAlso.filter((name) => name !== entry)),
    )
  return (
    <SavedSection form={form} id={id} title={title}>
      <FieldRow
        id="activity-follow"
        {...docOf(form.settings, 'activity_follow')}
        error={errors.activity_follow}
      >
        <Input
          id="activity-follow"
          type="text"
          placeholder="browser"
          value={value('activity_follow')}
          onChange={(event) => setField('activity_follow', event.target.value)}
        />
      </FieldRow>
      <Advanced
        label="Advanced: activity retention"
        invalid={Boolean(errors.activity_ttl_seconds || errors.activity_repair_window_seconds)}
      >
        <FieldRow
          id="activity-ttl"
          {...docOf(form.settings, 'activity_ttl_seconds')}
          error={errors.activity_ttl_seconds}
        >
          <Input
            id="activity-ttl"
            type="number"
            min={ACTIVITY_TTL.min}
            max={ACTIVITY_TTL.max}
            step={1}
            inputMode="numeric"
            placeholder={String(ACTIVITY_TTL.default)}
            value={value('activity_ttl_seconds')}
            onChange={(event) => setField('activity_ttl_seconds', event.target.value)}
            className="sb-num"
          />
        </FieldRow>
        <FieldRow
          id="activity-repair"
          {...docOf(form.settings, 'activity_repair_window_seconds')}
          error={errors.activity_repair_window_seconds}
        >
          <Input
            id="activity-repair"
            type="number"
            min={ACTIVITY_REPAIR.min}
            max={ACTIVITY_REPAIR.max}
            step={1}
            inputMode="numeric"
            placeholder={String(ACTIVITY_REPAIR.default)}
            value={value('activity_repair_window_seconds')}
            onChange={(event) => setField('activity_repair_window_seconds', event.target.value)}
            className="sb-num"
          />
        </FieldRow>
      </Advanced>
      <Advanced
        label="Advanced: service credential retention"
        invalid={Boolean(errors.service_credential_retention_days)}
      >
        <FieldRow
          id="credential-retention"
          {...docOf(form.settings, 'service_credential_retention_days')}
          error={errors.service_credential_retention_days}
        >
          <Input
            id="credential-retention"
            type="number"
            min={CREDENTIAL_RETENTION.min}
            max={CREDENTIAL_RETENTION.max}
            step={1}
            inputMode="numeric"
            placeholder="Default"
            value={value('service_credential_retention_days')}
            onChange={(event) => setField('service_credential_retention_days', event.target.value)}
            className="sb-num"
          />
        </FieldRow>
      </Advanced>
      <FieldRow
        id="setting-fleet_session_files_upload"
        {...docOf(form.settings, 'fleet_session_files_upload')}
        error={errors.fleet_session_files_upload}
      >
        <SwitchField
          id="setting-fleet_session_files_upload"
          label="Upload session transcripts and files"
          userOnly={false}
          checked={value('fleet_session_files_upload') === 'true'}
          onCheckedChange={(checked) => setField('fleet_session_files_upload', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <Advanced
        label="Advanced: fleet upload retention"
        invalid={Boolean(errors.fleet_uploads_max_age_days || errors.fleet_uploads_max_total_bytes)}
      >
        <FieldRow
          id="fleet-upload-age"
          {...docOf(form.settings, 'fleet_uploads_max_age_days')}
          error={errors.fleet_uploads_max_age_days}
        >
          <Input
            id="fleet-upload-age"
            type="number"
            min={FLEET_UPLOAD_AGE.min}
            max={FLEET_UPLOAD_AGE.max}
            step={1}
            inputMode="numeric"
            placeholder="Forever"
            value={value('fleet_uploads_max_age_days')}
            onChange={(event) => setField('fleet_uploads_max_age_days', event.target.value)}
            className="sb-num"
          />
        </FieldRow>
        <FieldRow
          id="fleet-upload-bytes"
          {...docOf(form.settings, 'fleet_uploads_max_total_bytes')}
          error={errors.fleet_uploads_max_total_bytes}
        >
          <Input
            id="fleet-upload-bytes"
            type="number"
            min={FLEET_UPLOAD_BYTES.min}
            max={FLEET_UPLOAD_BYTES.max}
            step={1}
            inputMode="numeric"
            placeholder="No limit"
            value={value('fleet_uploads_max_total_bytes')}
            onChange={(event) => setField('fleet_uploads_max_total_bytes', event.target.value)}
            className="sb-num"
          />
        </FieldRow>
      </Advanced>
      <FieldRow
        id="setting-fleet_capture_logins"
        {...docOf(form.settings, 'fleet_capture_logins')}
        error={errors.fleet_capture_logins}
      >
        <SwitchField
          id="setting-fleet_capture_logins"
          label="Capture each machine's Claude login"
          userOnly={false}
          checked={value('fleet_capture_logins') === 'true'}
          onCheckedChange={(checked) => setField('fleet_capture_logins', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_forget_any_machine"
        {...docOf(form.settings, 'fleet_forget_any_machine')}
        error={errors.fleet_forget_any_machine}
      >
        <SwitchField
          id="setting-fleet_forget_any_machine"
          label="Anyone may forget any fleet machine"
          userOnly={false}
          checked={value('fleet_forget_any_machine') === 'true'}
          onCheckedChange={(checked) => setField('fleet_forget_any_machine', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_rescan_any_machine"
        {...docOf(form.settings, 'fleet_rescan_any_machine')}
        error={errors.fleet_rescan_any_machine}
      >
        <SwitchField
          id="setting-fleet_rescan_any_machine"
          label="Anyone may rescan any fleet machine's logins"
          userOnly={false}
          checked={value('fleet_rescan_any_machine') === 'true'}
          onCheckedChange={(checked) => setField('fleet_rescan_any_machine', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_login_any_machine"
        {...docOf(form.settings, 'fleet_login_any_machine')}
        error={errors.fleet_login_any_machine}
      >
        <SwitchField
          id="setting-fleet_login_any_machine"
          label="Anyone may choose any fleet machine's login"
          userOnly={false}
          checked={value('fleet_login_any_machine') === 'true'}
          onCheckedChange={(checked) => setField('fleet_login_any_machine', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-person_routes_also_allow"
        {...docOf(form.settings, 'person_routes_also_allow')}
        error={errors.person_routes_also_allow}
      >
        <div id="setting-person_routes_also_allow" className="grid gap-2">
          {PERSON_ALSO.map(({ entry, label }) => (
            <SwitchField
              key={entry}
              id={`setting-person_routes_also_allow-${entry}`}
              label={label}
              userOnly={false}
              checked={personAlso.includes(entry)}
              onCheckedChange={(checked) => setPersonAlso(entry, checked)}
            />
          ))}
        </div>
      </FieldRow>
      <FieldRow
        id="setting-front_door_identity"
        {...docOf(form.settings, 'front_door_identity')}
        error={errors.front_door_identity}
      >
        <SwitchField
          id="setting-front_door_identity"
          label="Sign in people the front door signed in"
          userOnly={false}
          checked={value('front_door_identity') === 'true'}
          onCheckedChange={(checked) => setField('front_door_identity', checked ? 'true' : 'false')}
        />
      </FieldRow>
      {FRONT_DOOR_TEXT.map(({ name, placeholder }) => (
        <FieldRow key={name} id={`setting-${name}`} {...docOf(form.settings, name)} error={errors[name]}>
          <Input
            id={`setting-${name}`}
            type={name === 'front_door_jwks_url' ? 'url' : 'text'}
            placeholder={placeholder}
            value={value(name)}
            onChange={(event) => setField(name, event.target.value)}
          />
        </FieldRow>
      ))}
      <FieldRow
        id="setting-front_door_people"
        {...docOf(form.settings, 'front_door_people')}
        error={errors.front_door_people}
      >
        <Textarea
          id="setting-front_door_people"
          rows={3}
          placeholder="you@example.com=user:break-glass#break-glass"
          value={value('front_door_people')}
          onChange={(event) => setField('front_door_people', event.target.value)}
        />
      </FieldRow>
      <FieldRow id="setting-person_routes_anonymous_as" {...docOf(form.settings, 'person_routes_anonymous_as')}>
        <output id="setting-person_routes_anonymous_as" className="font-mono text-sm">
          {form.settings.person_routes_anonymous_as ?? 'No one'}
        </output>
      </FieldRow>
      {personAlso.includes('anonymous') && (
        <p role="alert" className="text-sm text-destructive">
          Anyone who reaches ScadBuddy past the front door gets your fleet powers: fleet logins, your
          machines, your sessions’ transcripts and files. Saving needs you signed in yourself; the
          browser that is not signed in then acts as you.
        </p>
      )}
      <FieldRow
        id="setting-fleet_remote_control_after_rotation"
        {...docOf(form.settings, 'fleet_remote_control_after_rotation')}
        error={errors.fleet_remote_control_after_rotation}
      >
        <SwitchField
          id="setting-fleet_remote_control_after_rotation"
          label="Type /remote-control after a login rotation"
          userOnly={false}
          checked={value('fleet_remote_control_after_rotation') === 'true'}
          onCheckedChange={(checked) => setField('fleet_remote_control_after_rotation', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_tmux_spawn"
        {...docOf(form.settings, 'fleet_tmux_spawn')}
        error={errors.fleet_tmux_spawn}
      >
        <SwitchField
          id="setting-fleet_tmux_spawn"
          label="Let people start fleet tmux sessions"
          userOnly={false}
          checked={value('fleet_tmux_spawn') === 'true'}
          onCheckedChange={(checked) => setField('fleet_tmux_spawn', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_tmux_send"
        {...docOf(form.settings, 'fleet_tmux_send')}
        error={errors.fleet_tmux_send}
      >
        <SwitchField
          id="setting-fleet_tmux_send"
          label="Let people type into fleet tmux sessions"
          userOnly={false}
          checked={value('fleet_tmux_send') === 'true'}
          onCheckedChange={(checked) => setField('fleet_tmux_send', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_tmux_terminal"
        {...docOf(form.settings, 'fleet_tmux_terminal')}
        error={errors.fleet_tmux_terminal}
      >
        <SwitchField
          id="setting-fleet_tmux_terminal"
          label="Live terminals in the browser"
          userOnly={false}
          checked={value('fleet_tmux_terminal') === 'true'}
          onCheckedChange={(checked) => setField('fleet_tmux_terminal', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_tmux_shell"
        {...docOf(form.settings, 'fleet_tmux_shell')}
        error={errors.fleet_tmux_shell}
      >
        <SwitchField
          id="setting-fleet_tmux_shell"
          label="Let people open shells on fleet machines"
          userOnly={false}
          checked={value('fleet_tmux_shell') === 'true'}
          onCheckedChange={(checked) => setField('fleet_tmux_shell', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_desktops"
        {...docOf(form.settings, 'fleet_desktops')}
        error={errors.fleet_desktops}
      >
        <SwitchField
          id="setting-fleet_desktops"
          label="Let people open remote desktops"
          userOnly={false}
          checked={value('fleet_desktops') === 'true'}
          onCheckedChange={(checked) => setField('fleet_desktops', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-fleet_tmux_any_person"
        {...docOf(form.settings, 'fleet_tmux_any_person')}
        error={errors.fleet_tmux_any_person}
      >
        <SwitchField
          id="setting-fleet_tmux_any_person"
          label="Let anyone use any fleet machine's tmux"
          userOnly={false}
          checked={value('fleet_tmux_any_person') === 'true'}
          onCheckedChange={(checked) => setField('fleet_tmux_any_person', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <RuntimeRows form={form} section="administration" />
      {temporalUi && (
        // Not ScadBuddy's page: a new tab, which also escapes Bambuddy's sandbox.
        <Button asChild variant="link" className="h-auto px-0">
          <a href={temporalUi} {...NEW_TAB}>
            Temporal UI ↗
          </a>
        </Button>
      )}
    </SavedSection>
  )
}
