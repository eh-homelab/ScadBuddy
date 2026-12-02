import { useAiAvailability } from '../../../agent/chat/availability'
import { PluginPackagesPanel } from '../../../components/settings/PluginPackages'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'packages'
export const group: GroupId = 'tools'
export const page = 'packages'
export const title = 'Packages'
export const order = 20
export const entries = [
  { title: 'Plugin packages', help: 'Install, review, re-pin, approve or remove a plugin package.' },
  { title: 'Install a plugin package' },
] as const
export const hideWhenEmpty = true

/** Each action is its own request, applied at once; shown only where the assistant is available. */
export function Component() {
  const ai = useAiAvailability()
  return (
    <Section id={id} title={title}>
      {ai.available && (
        <div>
          <p className="text-sm font-medium">Assistant plugins</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Plugin packages the assistant may load. Install and approve a pin here; then set each hook, skill, subagent,
            built-in and server tool.
          </p>
          <PluginPackagesPanel />
        </div>
      )}
    </Section>
  )
}
