import { RenderLimitsSetting } from '../../../components/RenderLimitsSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'render-limits'
export const group: GroupId = 'assistant'
export const page = 'sessions'
export const title = 'Render limits'
export const order = 50
export const entries = [
  { title: 'Renders at once, per caller' },
  { title: 'Renders at once, in all' },
  { title: 'Renders per 10 min, per caller' },
  { title: 'Per-caller overrides', help: 'Limits for you and your chats, and for anonymous MCP sessions.' },
] as const
export const hideWhenEmpty = true

/** Saves on its own; hidden without the agent's database. */
export function Component() {
  return (
    <Section id={id} title={title}>
      <RenderLimitsSetting />
    </Section>
  )
}
