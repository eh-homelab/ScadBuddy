import { useAiAvailability } from '../../../agent/chat/availability'
import { RemotePluginsPanel } from '../../../components/settings/RemotePlugins'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'remote'
export const group: GroupId = 'tools'
export const page = 'remote'
export const title = 'Remote MCP plugins'
export const order = 30
export const entries = [
  { title: 'Plugins', help: 'Remote MCP plugin endpoints and their sign-in.' },
  { title: 'MCP endpoint URL' },
  { title: 'Auth header' },
  { title: 'Header value' },
] as const
export const hideWhenEmpty = true

/** Each action is its own request, applied at once; shown only where the assistant is available. */
export function Component() {
  const ai = useAiAvailability()
  return <Section id={id} title={title}>{ai.available && <RemotePluginsPanel />}</Section>
}
