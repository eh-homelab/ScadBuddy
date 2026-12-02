import { AnswerersPicker } from '../../../components/flows/AnswerersPicker'
import { SwitchField } from '../../../components/settings/form'
import { FieldRow } from '../controls'
import { docOf } from '../fields'
import { SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { answerersValue, fieldsOf } from '../values'

export const id = 'flow-answerers'
export const group: GroupId = 'assistant'
export const page = 'flow-answerers'
export const title = "Flows' questions"
export const order = 120
export const fieldIds = {
  flow_answerers: 'flow-answerers-who',
} as const

/**
 * #7471 — who besides a person may answer a flow's question (`AnswerersPicker`). Empty is
 * people only. Only a person saves it (the API refuses an agent with 403 `person_only`).
 */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  const { value, setField, errors } = form
  const raw = value('flow_answerers')
  const rules = raw === '' ? [] : raw.split(',')

  return (
    <SavedSection form={form} id={id} title={title}>
      <FieldRow id="flow-answerers-who" {...docOf(form.settings, 'flow_answerers')} error={errors.flow_answerers}>
        <AnswerersPicker
          id="flow-answerers-who"
          rules={rules}
          onChange={(next) => setField('flow_answerers', answerersValue(next))}
        />
      </FieldRow>
      {/* #8574 — a paired phone answers as its owner; each phone has its own switch on Devices. */}
      <FieldRow id="setting-device_task_answers" {...docOf(form.settings, 'device_task_answers')} error={errors.device_task_answers}>
        <SwitchField
          id="setting-device_task_answers"
          label="Let paired phones answer"
          checked={value('device_task_answers') === 'true'}
          onCheckedChange={(checked) => setField('device_task_answers', checked ? 'true' : 'false')}
        />
      </FieldRow>
    </SavedSection>
  )
}
