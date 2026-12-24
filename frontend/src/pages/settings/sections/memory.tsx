import { useAiAvailability } from '../../../agent/chat/availability'
import { MemorySettingsSetting } from '../../../components/MemorySettingsSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'memory'
export const group: GroupId = 'assistant'
export const page = 'memory'
export const title = 'Memory'
export const order = 100
export const entries = [
  { title: 'Hindsight memory', help: 'Recall settings for the assistant.' },
  { title: 'Add memories to my messages', help: 'Turn automatic memory recall (injection) on or off.' },
  { title: 'Recall query limit (characters)' },
] as const
export const hideWhenEmpty = true

/** Saves on its own, read at each turn; shown only where the assistant is available. */
export function Component() {
  const ai = useAiAvailability()
  return <Section id={id} title={title}>{ai.available && <MemorySettingsSetting />}</Section>
}
