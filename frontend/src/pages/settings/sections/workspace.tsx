import { WorkspaceSettingsSetting } from '../../../components/WorkspaceSettingsSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'workspace'
export const group: GroupId = 'assistant'
export const page = 'sessions'
export const title = 'Workspace'
export const order = 70
export const entries = [
  { title: 'Assistant workspace', help: 'Limits on the files a chat keeps.' },
  { title: 'Largest file (MiB)' },
  { title: 'Per chat, in all (MiB)' },
] as const
export const hideWhenEmpty = true

/** Saves on its own; hidden without the agent's database. */
export function Component() {
  return (
    <Section id={id} title={title}>
      <WorkspaceSettingsSetting />
    </Section>
  )
}
