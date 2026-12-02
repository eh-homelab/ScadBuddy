import { RuntimeRows, SavedSection } from '../formParts'
import type { GroupId } from '../registry'
import { useBackendSettings } from '../useBackendSettings'
import { fieldsOf } from '../values'

export const id = 'live-updates'
export const group: GroupId = 'system'
export const page = 'administration'
export const title = 'Live updates'
export const order = 30

/** #9591 — how long the live-update events are kept for replay, and how many tabs may connect. */
export function Component() {
  const form = useBackendSettings(id, (s) => fieldsOf(id, s))
  return (
    <SavedSection
      form={form}
      id={id}
      title={title}
      description="Each open tab follows the server's events over one connection. A tab that reconnects is sent the events it missed, while they are kept."
    >
      <RuntimeRows form={form} section={id} />
    </SavedSection>
  )
}
