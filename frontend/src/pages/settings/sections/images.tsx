import { ImageSettingsSetting } from '../../../components/ImageSettingsSetting'
import { Section } from '../controls'
import type { GroupId } from '../registry'

export const id = 'images'
export const group: GroupId = 'assistant'
export const page = 'sessions'
export const title = 'Images'
export const order = 60
export const entries = [
  { title: 'Image long edge (px)', help: 'How large an image the assistant sees is scaled.' },
  { title: 'Largest image the assistant sees at once (KB)' },
] as const
export const hideWhenEmpty = true

/** Saves on its own; hidden without the agent's database. */
export function Component() {
  return (
    <Section id={id} title={title}>
      <ImageSettingsSetting />
    </Section>
  )
}
