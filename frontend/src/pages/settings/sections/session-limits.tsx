import { SessionLimitsSetting } from '../../../components/SessionLimitsSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'session-limits'
export const group: GroupId = 'assistant'
export const page = 'sessions'
export const title = 'Session limits'
export const order = 30
export const entries = [
  { title: 'Session budget (USD)', help: 'What one assistant chat may spend.' },
  { title: 'Max turns per reply' },
] as const
export const hideWhenEmpty = true

/** Saves on its own; hidden without the agent's database. */
export function Component() {
  return (
    <Section id={id} title={title}>
      <SessionLimitsSetting />
    </Section>
  )
}
