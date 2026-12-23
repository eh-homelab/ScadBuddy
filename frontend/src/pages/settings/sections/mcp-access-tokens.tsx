import { useAiAvailability } from '../../../agent/chat/availability'
import { McpSessionLimitSetting } from '../../../components/McpSessionLimitSetting'
import { McpTokensSection } from '../../../components/McpTokensSection'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'mcp-access-tokens'
export const group: GroupId = 'access'
export const page = 'mcp'
export const title = 'Tokens'
export const order = 20
export const entries = [
  { title: 'MCP access tokens', help: 'Create and revoke the tokens MCP clients use.' },
  { title: 'Token name' },
  { title: 'Expires after' },
  { title: 'Open connections per caller', help: 'How many MCP client windows one token may keep open.' },
] as const
export const hideWhenEmpty = true

/**
 * Mint, list and revoke, and how many connections one token may keep open; shown only
 * where the assistant is available (#251).
 */
export function Component() {
  const ai = useAiAvailability()
  return (
    <Section id={id} title={title}>
      {ai.available && (
        <>
          <McpTokensSection />
          <McpSessionLimitSetting />
        </>
      )}
    </Section>
  )
}
