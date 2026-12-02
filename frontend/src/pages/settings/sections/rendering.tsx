import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'rendering'
export const group: GroupId = 'library'
export const page = 'rendering'
export const title = 'Rendering'
export const order = 50

/** How renders and editor checks run: their limits, how many at once, the queue, and a worker's cache. */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection form={form} id={id} title={title}>
      <RuntimeRows form={form} section={id} />
    </SavedSection>
  )
}
