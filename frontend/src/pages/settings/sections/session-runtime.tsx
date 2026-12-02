import { SessionRuntimeSetting } from '../../../components/SessionRuntimeSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'session-runtime'
export const group: GroupId = 'assistant'
export const page = 'sessions'
export const title = 'Runtime'
export const order = 40
export const entries = [
  { title: 'Park hold (seconds)', help: 'How long a turn that waits for your answer keeps its process.' },
  { title: 'Warm processes per replica', help: 'Assistant processes kept warm between turns.' },
  { title: 'Warm process idle time (seconds)' },
  { title: 'Longest turn (seconds)', help: 'A turn that runs past this ends.' },
  { title: 'Tool search', help: 'Whether the assistant defers tools instead of sending all of them on every request.' },
] as const
export const hideWhenEmpty = true

/** Saves on its own; hidden without the agent's database. */
export function Component() {
  return (
    <Section id={id} title={title}>
      <SessionRuntimeSetting />
    </Section>
  )
}
