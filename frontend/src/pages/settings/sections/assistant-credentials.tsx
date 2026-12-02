import { AiCredentialSection } from '../../../components/assistant/AiCredentialSection'
import { AiStatusSection } from '../../../components/assistant/AiStatusSection'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'assistant-credentials'
export const group: GroupId = 'assistant'
export const page = 'status'
export const title = 'Status & credentials'
export const order = 10
export const entries = [
  { title: 'Assistant status', help: 'Whether the assistant can answer, with a check you can run again.' },
  { title: 'Claude credentials', help: 'Save, rename, replace, test, reorder or delete the keys the assistant tries in order.' },
  { title: 'Add another credential', help: 'A name, a key and an optional base URL.' },
] as const

/** Applied at once. Not behind `ai.available`: a missing credential is why the assistant is off (#1000). */
export function Component() {
  return (
    <Section id={id} title={title} description="Applied at once; not part of any saved section.">
      <AiStatusSection />
      <AiCredentialSection />
    </Section>
  )
}
