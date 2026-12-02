import { useAiAvailability } from '../../../agent/chat/availability'
import { HostedPluginsPanel } from '../../../components/settings/HostedPlugins'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'hosted-plugins'
export const group: GroupId = 'tools'
export const page = 'hosted'
export const title = 'Hosted plugins'
export const order = 25
export const entries = [
  { title: 'Your plugins', help: 'Plugins ScadBuddy hosts for you: create, edit, publish and offer them.' },
  { title: 'New hosted plugin' },
] as const
export const hideWhenEmpty = true

/** Claude plugins written and published in ScadBuddy (#6937); offered to the assistant, so shown only where it is available. */
export function Component() {
  const ai = useAiAvailability()
  return <Section id={id} title={title}>{ai.available && <HostedPluginsPanel />}</Section>
}
