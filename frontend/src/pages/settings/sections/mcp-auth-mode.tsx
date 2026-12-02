import { useAiAvailability } from '../../../agent/chat/availability'
import { McpAuthSection } from '../../../components/McpAuthSection'
import { mcpAuthChanged } from '../../../lib/mcpAuthChanges'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'mcp-auth-mode'
export const group: GroupId = 'access'
export const page = 'mcp'
export const title = 'Auth mode'
export const order = 10
export const entries = [
  { title: 'MCP authentication', help: 'Whether an MCP client needs an access token.' },
  { title: 'Require an access token', help: 'The default. A call without a valid token is refused.' },
  { title: 'Allow calls without a token', help: 'Only for a network you trust.' },
] as const
export const hideWhenEmpty = true

/**
 * The agent service serves these routes, so they show only where the assistant would
 * (#251). A save tells every reader of the mode on the page (#1921).
 */
export function Component() {
  const ai = useAiAvailability()
  return <Section id={id} title={title}>{ai.available && <McpAuthSection onSaved={() => mcpAuthChanged()} />}</Section>
}
