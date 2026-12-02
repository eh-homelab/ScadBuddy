import { useAiAvailability } from '../../../agent/chat/availability'
import { McpOidcSettings } from '../../../components/McpOidcSettings'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'mcp-oidc'
export const group: GroupId = 'access'
export const page = 'mcp'
export const title = 'OIDC sign-in'
export const order = 30
export const entries = [
  { title: 'Let MCP clients sign in with this identity provider' },
  { title: 'Scope for each tier' },
  { title: 'Allowed signing algorithms' },
] as const
export const hideWhenEmpty = true

/** Saved on its own: the agent service owns it, not the backend's settings. */
export function Component() {
  const ai = useAiAvailability()
  return (
    <Section id={id} title={title}>
      {ai.available && (
        <div>
          <p className="mb-3 text-sm font-medium">Sign-in through your identity provider</p>
          <McpOidcSettings />
        </div>
      )}
    </Section>
  )
}
