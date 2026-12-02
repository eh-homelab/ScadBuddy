import { useAiAvailability } from '../../../agent/chat/availability'
import { PluginFeedSection } from '../../../components/PluginFeedSection'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'mcp-plugin-feed'
export const group: GroupId = 'access'
export const page = 'mcp'
export const title = 'Plugin feed'
export const order = 50
export const entries = [
  { title: 'Plugins in the feed', help: 'The plugin feed Claude Code can add.' },
  { title: 'Add the feed in Claude Code' },
  { title: 'Install a plugin' },
] as const
export const hideWhenEmpty = true

/** The marketplace feed Claude Code installs plugins from (#6933); served by the agent, so shown only where it is available. */
export function Component() {
  const ai = useAiAvailability()
  return <Section id={id} title={title}>{ai.available && <PluginFeedSection />}</Section>
}
