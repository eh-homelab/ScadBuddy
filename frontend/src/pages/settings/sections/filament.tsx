import { AppLink } from '../../../components/AppLink'
import { filamentLinks } from '../../../lib/filamentLinks'
import { SwitchField } from '../../../components/settings/form'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { pageHref } from '../areas'
import { FieldRow, LINK } from '../controls'
import { docOf } from '../fields'
import { FieldBadge, RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings, type BackendSettings } from '../useBackendSettings'
import { FETCH_NOZZLES, LABEL_JOB_WAIT, fieldsOf, nozzlesValue } from '../values'

export const id = 'filament'
export const group: GroupId = 'filament'
export const page = 'filament'
export const title = 'Filament'
export const order = 30

/**
 * #7170 — the CUPS server the Labels page prints to. A stored choice with no env seed, so no
 * source badge and no reset; only a person's session saves it.
 */
function LabelServerRow({ form }: { form: BackendSettings }) {
  return (
    <FieldRow
      id="setting-filament_label_server_url"
      {...docOf(form.settings, 'filament_label_server_url')}
      error={form.errors.filament_label_server_url}
    >
      <Input
        id="setting-filament_label_server_url"
        type="text"
        value={form.value('filament_label_server_url')}
        onChange={(event) => form.setField('filament_label_server_url', event.target.value)}
        className="sb-num"
      />
    </FieldRow>
  )
}

/**
 * #9037 — how many minutes a label job waits in CUPS before "Needs you" shows it. A stored
 * choice with no env seed; empty is Go core's default.
 */
function LabelJobWaitRow({ form }: { form: BackendSettings }) {
  return (
    <FieldRow
      id="setting-filament_label_job_wait_minutes"
      {...docOf(form.settings, 'filament_label_job_wait_minutes')}
      error={form.errors.filament_label_job_wait_minutes}
    >
      <Input
        id="setting-filament_label_job_wait_minutes"
        type="number"
        min={LABEL_JOB_WAIT.min}
        max={LABEL_JOB_WAIT.max}
        step={1}
        inputMode="numeric"
        placeholder={String(LABEL_JOB_WAIT.default)}
        value={form.value('filament_label_job_wait_minutes')}
        onChange={(event) => form.setField('filament_label_job_wait_minutes', event.target.value)}
        className="sb-num max-w-32"
      />
    </FieldRow>
  )
}

/**
 * #9437 — whether a scale reading that leaves a spool finished archives it. A stored choice
 * (no environment value, so no badge), on by default, saved with "Save Filament".
 */
function AutoArchiveRow({ form }: { form: BackendSettings }) {
  return (
    <FieldRow
      id="setting-filament_auto_archive_empty"
      {...docOf(form.settings, 'filament_auto_archive_empty')}
      error={form.errors.filament_auto_archive_empty}
    >
      <SwitchField
        id="setting-filament_auto_archive_empty"
        label="Archive a spool the scale finds empty"
        userOnly={false}
        checked={form.value('filament_auto_archive_empty') === 'true'}
        onCheckedChange={(checked) => form.setField('filament_auto_archive_empty', checked ? 'true' : 'false')}
      />
    </FieldRow>
  )
}

/**
 * #6868 — whether a spool that reaches 0 g, or is archived, adds its type to the shopping
 * list. A stored choice (no environment value, so no badge), on by default, saved with
 * "Save Filament".
 */
function AutoShoppingRow({ form }: { form: BackendSettings }) {
  return (
    <FieldRow
      id="setting-filament_shopping_auto_add_empty"
      {...docOf(form.settings, 'filament_shopping_auto_add_empty')}
      error={form.errors.filament_shopping_auto_add_empty}
    >
      <SwitchField
        id="setting-filament_shopping_auto_add_empty"
        label="Add a spool's type when it runs out"
        userOnly={false}
        checked={form.value('filament_shopping_auto_add_empty') === 'true'}
        onCheckedChange={(checked) => form.setField('filament_shopping_auto_add_empty', checked ? 'true' : 'false')}
      />
    </FieldRow>
  )
}

/**
 * #6625 — the nozzles a 3DFP preset fetch exports for each printer model, one checkbox
 * each. `profile_fetch_nozzles` is held in the form comma-joined and saved with "Save
 * Filament"; none ticked is refused before the save.
 */
function FetchNozzlesRow({ form }: { form: BackendSettings }) {
  const raw = form.value('profile_fetch_nozzles')
  const ticked = raw === '' ? [] : raw.split(',')
  const toggle = (nozzle: string, checked: boolean) =>
    form.setField('profile_fetch_nozzles', nozzlesValue(checked ? [...ticked, nozzle] : ticked.filter((one) => one !== nozzle)))
  const doc = docOf(form.settings, 'profile_fetch_nozzles')
  return (
    <FieldRow
      id="setting-profile_fetch_nozzles"
      {...doc}
      badge={<FieldBadge form={form} name="profile_fetch_nozzles" />}
      error={form.errors.profile_fetch_nozzles}
    >
      <fieldset id="setting-profile_fetch_nozzles" aria-label={doc.label} className="flex flex-wrap gap-x-5 gap-y-2">
        {FETCH_NOZZLES.map((nozzle) => (
          <label key={nozzle} className="flex items-center gap-2 text-sm">
            <Checkbox aria-label={`${nozzle} mm`} checked={ticked.includes(nozzle)} onCheckedChange={(checked) => toggle(nozzle, checked === true)} />
            <span className="sb-num">{nozzle} mm</span>
          </label>
        ))}
      </fieldset>
    </FieldRow>
  )
}

/**
 * #6262 — the configuration the Filament page leans on: the numbers a spool falls back on, its
 * labels and tags, and the 3DFP fetch. The spools themselves, their types and tags are on the
 * Filament page; what moves to and from Bambuddy is in the Bambuddy group.
 */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection
      form={form}
      id={id}
      title={title}
      description={
        <>
          Spools, types and tags are in{' '}
          <AppLink href={filamentLinks.spools} className={LINK}>
            Filament
          </AppLink>
          . The sync with Bambuddy is in{' '}
          <AppLink href={pageHref({ group: 'bambuddy', page: 'filament-sync' }, 'bambuddy-sync')} className={LINK}>
            Filament sync
          </AppLink>
          , and a one-time copy of Bambuddy&rsquo;s spools or presets in{' '}
          <AppLink href={pageHref({ group: 'bambuddy', page: 'imports' }, 'bambuddy-imports')} className={LINK}>
            Imports
          </AppLink>
          .
        </>
      }
    >
      <RuntimeRows form={form} section="filament" />
      <LabelServerRow form={form} />
      <LabelJobWaitRow form={form} />
      <FetchNozzlesRow form={form} />
      <AutoShoppingRow form={form} />
      <AutoArchiveRow form={form} />
      <FieldRow
        id="filament-currency"
        label="Currency"
        help="Costs are in the shop's currency, which an order copies when it is made."
      >
        <p id="filament-currency" className="text-sm">
          <span className="sb-num font-medium">{form.settings.orders_currency}</span>
          {' · '}
          <AppLink href="/settings/shop/orders#orders" className={LINK}>
            Change it in Orders
          </AppLink>
        </p>
      </FieldRow>
    </SavedSection>
  )
}
