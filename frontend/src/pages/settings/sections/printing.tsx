import { Input } from '@/components/ui/input'
import { ChoiceSelect, SwitchField } from '../../../components/settings/form'
import { useSettingsAgentField } from '../agentFields'
import { api } from '../../../api/client'
import { useAsync } from '../../../lib/useAsync'
import { FieldRow } from '../controls'
import { docOf } from '../fields'
import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { RETENTION_MAX_DAYS, fieldsOf } from '../values'

export const id = 'printing'
export const group: GroupId = 'printing'
export const page = 'defaults'
export const title = 'Printing defaults'
export const order = 10
export const fieldIds = {
  default_printer: 'printer',
  print_run_retention_seconds: 'print-run-retention',
  operation_retention_seconds: 'operation-retention',
  render_mesh_check: 'setting-render_mesh_check',
  render_mesh_check_severity: 'setting-render_mesh_check_severity',
} as const

/**
 * The printer a print starts on, and how long finished print runs and operations are kept.
 * #5167 — the printer is a registry printer, a LAN-only one too, saved as `default_printer`.
 */
export function Component() {
  const registry = useAsync(() => api.listPrinters(), [])
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  const { value, setField, errors } = form
  const printers = (registry.data ?? []).filter((printer) => printer.kind === 'physical')
  const current = value('default_printer')
  // A default the list does not hold (the list still loading, or a printer gone) stays a
  // choice, so the select never shows a value it does not offer.
  const unlisted = current !== '' && !printers.some((printer) => printer.id === current)

  useSettingsAgentField('default_printer', {
    value: () => value('default_printer'),
    set: (next) => setField('default_printer', next),
    allowed: () => ['', ...printers.map((printer) => printer.id)],
    listed: () => printers.map((printer) => ({ value: printer.id, name: printer.name })),
  })

  return (
    <SavedSection form={form} id={id} title={title}>
      <FieldRow id="printer" {...docOf(form.settings, 'default_printer')}>
        <ChoiceSelect
          id="printer"
          value={current}
          onValueChange={(next) => setField('default_printer', next)}
          choices={[
            { value: '', label: 'None' },
            ...printers.map((printer) => ({
              value: printer.id,
              label: `${printer.name}${printer.model ? ` (${printer.model})` : ''}`,
            })),
            ...(unlisted ? [{ value: current, label: registry.data ? 'A printer that is gone' : 'Loading…' }] : []),
          ]}
        />
      </FieldRow>
      <FieldRow
        id="print-run-retention"
        {...docOf(form.settings, 'print_run_retention_seconds')}
        error={errors.print_run_retention_seconds}
      >
        <Input
          id="print-run-retention"
          type="number"
          min="1"
          max={RETENTION_MAX_DAYS}
          step="any"
          inputMode="decimal"
          placeholder="Forever"
          value={value('print_run_retention_seconds')}
          onChange={(event) => setField('print_run_retention_seconds', event.target.value)}
        />
      </FieldRow>
      {/* The operations record (#1053). */}
      <FieldRow
        id="operation-retention"
        {...docOf(form.settings, 'operation_retention_seconds')}
        error={errors.operation_retention_seconds}
      >
        <Input
          id="operation-retention"
          type="number"
          min="1"
          max={RETENTION_MAX_DAYS}
          step="any"
          inputMode="decimal"
          placeholder="Forever"
          value={value('operation_retention_seconds')}
          onChange={(event) => setField('operation_retention_seconds', event.target.value)}
        />
      </FieldRow>
      {/* #10216 — the background mesh check of each saved output: stored choices, so no badge. */}
      <FieldRow
        id="setting-render_mesh_check"
        {...docOf(form.settings, 'render_mesh_check')}
        error={errors.render_mesh_check}
      >
        <SwitchField
          id="setting-render_mesh_check"
          label="Check in the background"
          userOnly={false}
          checked={value('render_mesh_check') === 'true'}
          onCheckedChange={(checked) => setField('render_mesh_check', checked ? 'true' : 'false')}
        />
      </FieldRow>
      <FieldRow
        id="setting-render_mesh_check_severity"
        {...docOf(form.settings, 'render_mesh_check_severity')}
        error={errors.render_mesh_check_severity}
      >
        <ChoiceSelect
          id="setting-render_mesh_check_severity"
          value={value('render_mesh_check_severity')}
          onValueChange={(next) => setField('render_mesh_check_severity', next)}
          disabled={value('render_mesh_check') !== 'true'}
          choices={[
            { value: 'error', label: 'Errors only' },
            { value: 'warning', label: 'Warnings and errors' },
            { value: 'info', label: 'Suggestions, warnings and errors' },
          ]}
        />
      </FieldRow>
      <RuntimeRows form={form} section="printing" />
    </SavedSection>
  )
}
