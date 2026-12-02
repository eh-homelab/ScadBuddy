import { ModelSetting } from '../../../components/ModelSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'model'
export const group: GroupId = 'assistant'
export const page = 'status'
export const title = 'Model'
export const order = 20
export const entries = [
  { title: 'Assistant model', help: 'The model the assistant replies with.' },
] as const
export const hideWhenEmpty = true

/** Saves on its own; hidden without the agent's database. */
export function Component() {
  return (
    <Section id={id} title={title}>
      <ModelSetting />
    </Section>
  )
}
